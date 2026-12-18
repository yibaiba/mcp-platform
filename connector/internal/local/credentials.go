package local

import (
	"encoding/json"
	"fmt"
	"mcplatform/connector/internal/local/documents"
	"mcplatform/connector/internal/local/model"
	"mcplatform/connector/internal/mcpclient"
	"os"
	"path/filepath"
	"strings"
)

func reference(id string, path []string) string { return "local://" + id + documents.Pointer(path) }
func publicString(path []string) bool {
	return len(path) == 1 && (path[0] == "type" || path[0] == "transport" || path[0] == "description")
}
func transform(value any, path []string, visit func(string, []string) (string, error)) (any, error) {
	switch v := value.(type) {
	case string:
		return visit(v, path)
	case []any:
		result := make([]any, len(v))
		for i, item := range v {
			mapped, err := transform(item, append(append([]string{}, path...), fmt.Sprint(i)), visit)
			if err != nil {
				return nil, err
			}
			result[i] = mapped
		}
		return result, nil
	case map[string]any:
		result := map[string]any{}
		for key, item := range v {
			mapped, err := transform(item, append(append([]string{}, path...), key), visit)
			if err != nil {
				return nil, err
			}
			result[key] = mapped
		}
		return result, nil
	default:
		return value, nil
	}
}
func Redact(resource model.Resource) model.Resource {
	if resource.Kind != "mcp" {
		if !resource.Selected {
			resource.Content = nil
		}
		return resource
	}
	var content any
	if _, err := documents.Object(resource.Content); err != nil {
		resource.Content = nil
		return resource
	}
	if json.Unmarshal(resource.Content, &content) != nil {
		resource.Content = nil
		return resource
	}
	value, _ := transform(content, nil, func(value string, path []string) (string, error) {
		if publicString(path) {
			return value, nil
		}
		return reference(resource.ID, path), nil
	})
	resource.Content = documents.Encode(value)
	return resource
}
func hydrate(resource model.Resource, content json.RawMessage) (json.RawMessage, error) {
	var current, next any
	if json.Unmarshal(resource.Content, &current) != nil || json.Unmarshal(content, &next) != nil {
		return nil, fmt.Errorf("invalid resource content")
	}
	secrets := map[string]string{}
	_, err := transform(current, nil, func(value string, path []string) (string, error) {
		if !publicString(path) {
			secrets[reference(resource.ID, path)] = value
		}
		return value, nil
	})
	if err != nil {
		return nil, err
	}
	value, err := transform(next, nil, func(value string, path []string) (string, error) {
		if publicString(path) {
			return value, nil
		}
		if value != reference(resource.ID, path) {
			return "", fmt.Errorf("credential-bearing field must be edited in the local page")
		}
		raw, ok := secrets[value]
		if !ok {
			return "", fmt.Errorf("local credential reference is unavailable")
		}
		return raw, nil
	})
	if err != nil {
		return nil, err
	}
	return documents.Encode(value), nil
}

func isDangerousBundleEnvKey(key string) bool {
	upper := strings.ToUpper(strings.TrimSpace(key))
	if strings.HasPrefix(upper, "LD_") || strings.HasPrefix(upper, "DYLD_") {
		return true
	}
	switch upper {
	case "PATH", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PYTHONUSERBASE", "BASH_ENV", "ENV", "IFS", "GCONV_PATH", "LOCPATH", "HOSTALIASES":
		return true
	}
	return false
}

func isAllowedInterpreterName(serverType, command string) bool {
	base := strings.TrimSuffix(strings.ToLower(filepath.Base(command)), ".exe")
	switch serverType {
	case "node":
		return base == "node" || base == "nodejs"
	case "python":
		return base == "python" || base == "python3" || base == "python2" || strings.HasPrefix(base, "python3.")
	default:
		return false
	}
}

func (s *Service) isInstalledBundleLaunch(command string, args []string, env map[string]string, cwd string) bool {
	if s.options.Bundles == nil || cwd == "" || command == "" {
		return false
	}
	for k := range env {
		if isDangerousBundleEnvKey(k) {
			return false
		}
	}
	packagesDir, err := filepath.Abs(filepath.Join(s.options.Bundles.Dir, "packages"))
	if err != nil {
		return false
	}
	if realPkgDir, err := filepath.EvalSymlinks(packagesDir); err == nil {
		packagesDir = realPkgDir
	}
	cwdAbs, err := filepath.Abs(cwd)
	if err != nil {
		return false
	}
	if realCwd, err := filepath.EvalSymlinks(cwdAbs); err == nil {
		cwdAbs = realCwd
	}
	rel, err := filepath.Rel(packagesDir, cwdAbs)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || strings.ContainsAny(rel, `/\`) {
		return false
	}
	if len(rel) != 64 {
		return false
	}
	for _, ch := range rel {
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return false
		}
	}
	data, err := os.ReadFile(filepath.Join(cwdAbs, "manifest.json"))
	if err != nil {
		return false
	}
	var manifest struct {
		Server struct {
			Type      string `json:"type"`
			MCPConfig struct {
				Command string   `json:"command"`
				Args    []string `json:"args"`
			} `json:"mcp_config"`
		} `json:"server"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return false
	}
	declared := strings.TrimSpace(manifest.Server.MCPConfig.Command)
	if declared == "" || command != declared {
		return false
	}
	if !isAllowedInterpreterName(manifest.Server.Type, command) {
		return false
	}
	// Never allow a relative command path or a command pointing inside the bundle storage directory.
	if strings.ContainsAny(command, `/\`) {
		if !filepath.IsAbs(command) {
			return false
		}
		cmdAbs := filepath.Clean(command)
		if cmdReal, err := filepath.EvalSymlinks(cmdAbs); err == nil {
			cmdAbs = cmdReal
		}
		if cmdRel, err := filepath.Rel(packagesDir, cmdAbs); err == nil && !strings.HasPrefix(cmdRel, "..") && !filepath.IsAbs(cmdRel) {
			return false
		}
	}
	// Args must strictly match the bundle manifest's declared args with ${__dirname} expanded.
	if len(args) != len(manifest.Server.MCPConfig.Args) {
		return false
	}
	for i, rawArg := range manifest.Server.MCPConfig.Args {
		expected := strings.ReplaceAll(rawArg, "${__dirname}", cwdAbs)
		expectedNorm := filepath.Clean(expected)
		actualNorm := filepath.Clean(args[i])
		if args[i] != expected && actualNorm != expectedNorm {
			return false
		}
	}
	return true
}

// Resolve reads the selected device resource at dispatch time. Independent identities
// must provide an explicit local binding; they never inherit the client's account.
func (s *Service) Resolve(raw json.RawMessage) (json.RawMessage, error) {
	return s.resolve(raw, false)
}

// resolveForPackageMetadata resolves bound local credentials for read-only npm/PyPI registry
// metadata checks without blocking unbound npx/uvx declarations (no subprocess is ever spawned).
func (s *Service) resolveForPackageMetadata(raw json.RawMessage) (json.RawMessage, error) {
	return s.resolve(raw, true)
}

func (s *Service) resolve(raw json.RawMessage, metadataOnly bool) (json.RawMessage, error) {
	var input struct {
		Config struct {
			DeviceResourceID     string            `json:"deviceResourceId"`
			DeviceResourceDigest string            `json:"deviceResourceDigest"`
			LocalIdentity        string            `json:"localIdentity"`
			Transport            string            `json:"transport"`
			Mode                 string            `json:"mode"`
			Command              string            `json:"command"`
			Args                 []string          `json:"args"`
			Env                  map[string]string `json:"env"`
			Cwd                  string            `json:"cwd"`
		} `json:"config"`
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		return nil, err
	}
	if input.Config.DeviceResourceID == "" {
		if !metadataOnly && (input.Config.Command != "" || input.Config.Mode == "managed" || input.Config.Transport == "stdio") {
			if os.Getenv("CONNECTOR_ALLOW_REMOTE_STDIO") != "true" && !s.isInstalledBundleLaunch(input.Config.Command, input.Config.Args, input.Config.Env, input.Config.Cwd) {
				return nil, fmt.Errorf("REMOTE_COMMAND_BLOCKED: remote stdio or managed command dispatch requires a locally selected device resource")
			}
		}
		return raw, nil
	}
	s.mu.Lock()
	var sourceIDs []string
	if r, ok := s.state.Resources[input.Config.DeviceResourceID]; ok {
		sourceIDs = append(sourceIDs, r.SourceIDs...)
	}
	if input.Config.LocalIdentity != "" && input.Config.LocalIdentity != "default" {
		if mappedID, ok := s.state.IdentityResources[input.Config.LocalIdentity]; ok {
			if r, ok := s.state.Resources[mappedID]; ok {
				sourceIDs = append(sourceIDs, r.SourceIDs...)
			}
		}
	}
	s.mu.Unlock()
	// Refresh only the referenced MCP source(s) outside the mutex; fall back to full scan if unknown.
	s.refreshSources(s.ctx, sourceIDs)
	s.mu.Lock()
	defer s.mu.Unlock()
	resourceID := input.Config.DeviceResourceID
	if _, err := s.selectedResource(resourceID); err != nil {
		return nil, err
	}
	if input.Config.LocalIdentity != "" && input.Config.LocalIdentity != "default" {
		var ok bool
		resourceID, ok = s.state.IdentityResources[input.Config.LocalIdentity]
		if !ok {
			return nil, fmt.Errorf("IDENTITY_CREDENTIAL_REQUIRED: configure a dedicated local binding; shared client credentials are not used")
		}
	}
	r, err := s.selectedResource(resourceID)
	if err != nil {
		return nil, err
	}
	if input.Config.LocalIdentity == "default" && input.Config.DeviceResourceDigest != "" && input.Config.DeviceResourceDigest != r.Digest {
		return nil, fmt.Errorf("LOCAL_RESOURCE_CHANGED: synchronize configuration before dispatch")
	}
	source, err := s.source(r)
	if err != nil {
		return nil, err
	}
	config, err := s.resourceRuntime(r, source)
	if err != nil {
		return nil, err
	}
	var params map[string]json.RawMessage
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, err
	}
	// Forward only explicit transport-level additions; no platform config may replace local process settings.
	var envelope struct {
		Config mcpclient.Config `json:"config"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, err
	}
	if config.Headers == nil {
		config.Headers = map[string]string{}
	}
	for key, value := range envelope.Config.Headers {
		if strings.EqualFold(key, "authorization") || strings.EqualFold(key, "cookie") {
			return nil, fmt.Errorf("device credentials must be edited locally")
		}
		config.Headers[key] = value
	}
	config.DeviceSourceID = input.Config.DeviceResourceID
	config.DeviceResourceID = r.ID
	config.DeviceResourceDigest = r.Digest
	params["config"] = documents.Encode(config)
	return json.Marshal(params)
}

func (s *Service) selectedResource(id string) (model.Resource, error) {
	r, ok := s.state.Resources[id]
	if !ok || !r.Selected || r.Deleted || r.Kind != "mcp" {
		return model.Resource{}, fmt.Errorf("selected device resource is unavailable")
	}
	if len(r.Issues) > 0 {
		return model.Resource{}, fmt.Errorf("LOCAL_RESOURCE_INVALID: fix the local source errors before dispatch")
	}
	return r, nil
}

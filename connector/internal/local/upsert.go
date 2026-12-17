package local

import (
	"context"
	"encoding/json"
	"fmt"
	"mcplatform/connector/internal/local/documents"
	"mcplatform/connector/internal/local/model"
	"mcplatform/connector/internal/local/sources"
	"mcplatform/connector/internal/local/storage"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// SetAllowedServerOrigin updates the paired platform origin enforced for remote mcp.upsert calls.
func (s *Service) SetAllowedServerOrigin(serverURL string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.options.AllowedServerOrigin = strings.TrimSpace(serverURL)
}

func normalizeOrigin(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return "", fmt.Errorf("invalid http(s) URL")
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host), nil
}

// validateRemoteUpsertEntry strictly confines remote mcp.upsert payloads to URL-based HTTP/SSE
// platform gateway entries (no local command/args/env/cwd injection is ever permitted remotely).
func validateRemoteUpsertEntry(entry map[string]any, allowedServerOrigin string) error {
	allowedKeys := map[string]bool{
		"url":          true,
		"type":         true,
		"headers":      true,
		"http_headers": true,
	}
	for key := range entry {
		if !allowedKeys[key] {
			return fmt.Errorf("remote mcp.upsert only permits URL/header fields; %q must be edited locally", key)
		}
	}

	rawURL, ok := entry["url"].(string)
	if !ok || strings.TrimSpace(rawURL) == "" {
		return fmt.Errorf("remote mcp.upsert requires a non-empty http(s) url")
	}
	entryOrigin, err := normalizeOrigin(rawURL)
	if err != nil {
		return fmt.Errorf("remote mcp.upsert url must be a valid http(s) URL")
	}
	// Fail closed: remote mcp.upsert requires a configured paired platform origin.
	if strings.TrimSpace(allowedServerOrigin) == "" {
		return fmt.Errorf("remote mcp.upsert requires a paired platform origin")
	}
	expectedOrigin, err := normalizeOrigin(allowedServerOrigin)
	if err != nil || entryOrigin != expectedOrigin {
		return fmt.Errorf("remote mcp.upsert url origin (%s) must match paired platform origin", entryOrigin)
	}

	if rawType, hasType := entry["type"]; hasType {
		t, ok := rawType.(string)
		if !ok || (t != "http" && t != "sse" && t != "streamable-http") {
			return fmt.Errorf("remote mcp.upsert only permits http/sse transport types")
		}
	}

	for _, headerKey := range []string{"headers", "http_headers"} {
		rawHeaders, exists := entry[headerKey]
		if !exists {
			continue
		}
		headerMap, ok := rawHeaders.(map[string]any)
		if !ok {
			return fmt.Errorf("remote mcp.upsert %s must be a string map", headerKey)
		}
		for k, v := range headerMap {
			if strings.TrimSpace(k) == "" {
				return fmt.Errorf("remote mcp.upsert header name cannot be empty")
			}
			if _, ok := v.(string); !ok {
				return fmt.Errorf("remote mcp.upsert header %q value must be a string", k)
			}
		}
	}

	return nil
}

// upsertMCP writes or updates a single named MCP server entry into the user-level
// configuration file for a supported client (cursor, claude, codex, pi).
// It always preserves comments & unrelated entries, enforces 0600 file permissions,
// rejects symlinks & TOCTOU races, backs up the previous file, and refuses to overwrite
// an existing server unless request.Confirm is true.
func (s *Service) upsertMCP(ctx context.Context, input mutation) (any, error) {
	request, op := input.Request, input.Operation
	client := strings.TrimSpace(request.ID)
	serverName := strings.TrimSpace(request.Identity)
	if client == "" {
		return nil, fmt.Errorf("client identifier is required (cursor, claude, codex, or pi)")
	}
	if serverName == "" {
		return nil, fmt.Errorf("server name is required")
	}
	if strings.ContainsAny(serverName, "/\\\x00") {
		return nil, fmt.Errorf("invalid server name")
	}

	next, err := documents.Object(request.Content)
	if err != nil {
		return nil, fmt.Errorf("MCP server config must be a JSON object: %w", err)
	}
	if len(next) == 0 {
		return nil, fmt.Errorf("MCP server config cannot be empty")
	}
	if input.Remote {
		if err := validateRemoteUpsertEntry(next, s.options.AllowedServerOrigin); err != nil {
			return nil, err
		}
	}

	source, ok := findPrimaryMCPSource(s.options.Locations, client)
	if !ok {
		return nil, fmt.Errorf("unsupported client for direct write: %s", client)
	}

	// Verify no existing ancestor directory under Home is a symlink before creating/writing.
	if err := verifyNoSymlinkAncestors(s.options.Locations.Home, filepath.Dir(source.Path)); err != nil {
		return nil, err
	}

	s.addSources([]model.Source{source})
	if err := os.MkdirAll(filepath.Dir(source.Path), 0700); err != nil {
		return nil, err
	}
	if err := verifyNoSymlinkAncestors(s.options.Locations.Home, filepath.Dir(source.Path)); err != nil {
		return nil, err
	}

	var existingData []byte
	missing := false
	// Always clamp written MCP config files (which may hold Bearer access keys) to 0600.
	const mode = os.FileMode(0600)
	info, statErr := os.Lstat(source.Path)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			missing = true
			if source.Format == "toml" {
				existingData = []byte("")
			} else {
				existingData = []byte("{}\n")
			}
		} else {
			return nil, statErr
		}
	} else {
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("refusing to write through symbolic link for %s config", client)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("refusing to write non-regular file for %s config", client)
		}
		existingData, err = os.ReadFile(source.Path)
		if err != nil {
			return nil, err
		}
		if len(strings.TrimSpace(string(existingData))) == 0 {
			if source.Format == "toml" {
				existingData = []byte("")
			} else {
				existingData = []byte("{}\n")
			}
		}
	}

	beforeDigest := documents.Digest(nil)
	if !missing {
		beforeDigest = documents.Digest(existingData)
	}

	root, err := documents.Parse(existingData, source.Format)
	if err != nil {
		return nil, err
	}

	pointer := append(append([]string{}, source.Pointer...), serverName)
	existingEntry, alreadyExists := documents.At(root, pointer)
	if alreadyExists && input.Remote {
		existingMap, ok := existingEntry.(map[string]any)
		existingURL, hasURL := existingMap["url"].(string)
		existingOrigin, originErr := normalizeOrigin(existingURL)
		allowedOrigin, allowedErr := normalizeOrigin(s.options.AllowedServerOrigin)
		if !ok || !hasURL || originErr != nil || allowedErr != nil || existingOrigin != allowedOrigin {
			return nil, fmt.Errorf("REMOTE_OVERWRITE_BLOCKED: existing non-platform MCP entry %q cannot be overwritten remotely; edit it locally", serverName)
		}
	}
	if alreadyExists && !request.Confirm {
		displayTarget := filepath.Base(source.Path)
		if !input.Remote {
			displayTarget = source.Path
		}
		return nil, fmt.Errorf("CONFLICT: MCP server %q already exists in %s; pass confirm=true to overwrite", serverName, displayTarget)
	}

	var output []byte
	if alreadyExists {
		output, err = documents.Edit(existingData, source.Format, pointer, next)
	} else {
		output, err = documents.Insert(existingData, source.Format, pointer, next)
	}
	if err != nil {
		return nil, err
	}

	if op != nil {
		op.Backup, err = s.options.Store.Backup(op.ID, existingData)
		if err != nil {
			return nil, err
		}
		op.Target = source.Path
		op.BeforeDigest = beforeDigest
		op.AfterDigest = documents.Digest(output)
		op.Phase = "prepared"
		s.state.Operations[op.ID] = *op
		if err := s.options.Store.Save(s.state); err != nil {
			return nil, err
		}
	}

	// Pre-commit TOCTOU & symlink re-verification right before atomic rename.
	recheckInfo, recheckErr := os.Lstat(source.Path)
	if missing {
		if recheckErr == nil {
			return nil, fmt.Errorf("config file appeared concurrently before write; retry")
		}
		if !os.IsNotExist(recheckErr) {
			return nil, recheckErr
		}
	} else {
		if recheckErr != nil {
			return nil, recheckErr
		}
		if recheckInfo.Mode()&os.ModeSymlink != 0 || !recheckInfo.Mode().IsRegular() {
			return nil, fmt.Errorf("config file changed to symlink or non-regular file before write")
		}
		recheckData, err := os.ReadFile(source.Path)
		if err != nil {
			return nil, err
		}
		recheckNormalized := recheckData
		if len(strings.TrimSpace(string(recheckNormalized))) == 0 {
			if source.Format == "toml" {
				recheckNormalized = []byte("")
			} else {
				recheckNormalized = []byte("{}\n")
			}
		}
		if documents.Digest(recheckNormalized) != beforeDigest {
			return nil, fmt.Errorf("config file was modified concurrently; retry")
		}
	}

	if err := storage.Atomic(source.Path, output, mode); err != nil {
		return nil, err
	}

	s.scan(ctx)

	if input.Remote {
		return map[string]any{
			"client":         client,
			"name":           serverName,
			"path":           filepath.Base(source.Path),
			"format":         source.Format,
			"replaced":       alreadyExists,
			"reloadRequired": true,
		}, nil
	}

	backupPath := ""
	if op != nil {
		backupPath = op.Backup
	}
	return map[string]any{
		"client":         client,
		"name":           serverName,
		"path":           source.Path,
		"format":         source.Format,
		"replaced":       alreadyExists,
		"backup":         backupPath,
		"reloadRequired": true,
	}, nil
}

func verifyNoSymlinkAncestors(homeDir, targetDir string) error {
	cleanTarget := filepath.Clean(targetDir)
	cleanHome := filepath.Clean(homeDir)
	if cleanHome == "" {
		return fmt.Errorf("home directory is required for config writes")
	}
	rel, err := filepath.Rel(cleanHome, cleanTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("refusing to write config outside home directory")
	}
	cur := cleanHome
	if rel != "." {
		for _, segment := range strings.Split(rel, string(filepath.Separator)) {
			if segment == "" || segment == "." {
				continue
			}
			cur = filepath.Join(cur, segment)
			info, statErr := os.Lstat(cur)
			if statErr != nil {
				if os.IsNotExist(statErr) {
					break
				}
				return statErr
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("refusing to traverse symbolic link directory %q", segment)
			}
			if !info.IsDir() {
				return fmt.Errorf("config ancestor %q is not a directory", segment)
			}
		}
	}
	return nil
}

func findPrimaryMCPSource(locations sources.Locations, client string) (model.Source, bool) {
	for _, src := range sources.User(locations) {
		if src.Kind == "mcp" && src.Client == client {
			return src, true
		}
	}
	return model.Source{}, false
}

// Unused import guard for json in case callers pass RawMessage.
var _ = json.RawMessage{}

package bundles

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/Masterminds/semver/v3"
)

type runtimeLaunch struct {
	Command string            `json:"command"`
	Cwd     string            `json:"cwd"`
	Env     map[string]string `json:"env"`
}

type runtimeManifest struct {
	Server struct {
		Type string `json:"type"`
	} `json:"server"`
	Compatibility struct {
		Runtimes map[string]string `json:"runtimes"`
	} `json:"compatibility"`
}

func minimalProbeEnv() []string {
	allow := []string{
		"PATH", "HOME", "USERPROFILE", "SystemRoot", "WINDIR", "PATHEXT",
		"TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LC_CTYPE",
	}
	env := make([]string, 0, len(allow))
	for _, key := range allow {
		if val, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+val)
		}
	}
	return env
}

func isWithinDir(parent, child string) bool {
	if parent == "" || child == "" {
		return false
	}
	pAbs, err := filepath.Abs(parent)
	if err != nil {
		return true
	}
	if pReal, err := filepath.EvalSymlinks(pAbs); err == nil {
		pAbs = pReal
	}
	cAbs, err := filepath.Abs(child)
	if err != nil {
		return true
	}
	if cReal, err := filepath.EvalSymlinks(cAbs); err == nil {
		cAbs = cReal
	}
	rel, err := filepath.Rel(pAbs, cAbs)
	if err != nil {
		return true
	}
	return rel == "." || (!strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel))
}

func resolveSafeRuntimeCommand(command string, bundlesDir string) (string, error) {
	if strings.TrimSpace(command) == "" {
		return "", fmt.Errorf("MCPB_RUNTIME_UNVERIFIABLE: empty runtime command")
	}
	hasSep := strings.ContainsAny(command, `/\`)
	var resolved string
	if hasSep {
		if !filepath.IsAbs(command) {
			return "", fmt.Errorf("MCPB_RUNTIME_UNVERIFIABLE: relative runtime paths are rejected")
		}
		resolved = filepath.Clean(command)
	} else {
		found, err := exec.LookPath(command)
		if err != nil {
			return "", fmt.Errorf("MCPB_RUNTIME_UNAVAILABLE: runtime not found in PATH (%w)", err)
		}
		resolved = found
	}
	if isWithinDir(bundlesDir, resolved) {
		return "", fmt.Errorf("MCPB_RUNTIME_UNVERIFIABLE: runtime probe refuses binaries inside bundle storage")
	}
	return resolved, nil
}

// Probe only runs the declared interpreter's version command, never package tools.
func ProbeRuntime(ctx context.Context, launch runtimeLaunch) (string, error) {
	return probeRuntimeWithKind(ctx, launch.Command, "")
}

func probeRuntimeWithKind(ctx context.Context, resolvedCommand string, runtimeKind string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	args := []string{"--version"}
	if runtimeKind == "python" {
		args = []string{"-I", "--version"}
	}
	command := exec.CommandContext(ctx, resolvedCommand, args...)
	command.Dir = os.TempDir()
	command.Env = minimalProbeEnv()
	output, err := command.Output()
	if ctx.Err() != nil {
		return "", fmt.Errorf("MCPB_RUNTIME_TIMEOUT: runtime version probe timed out")
	}
	if err != nil {
		return "", fmt.Errorf("MCPB_RUNTIME_UNAVAILABLE: runtime version probe failed (%T)", err)
	}
	version := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(string(output)), "Python "), "v")
	if !regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$`).MatchString(version) {
		return "", fmt.Errorf("MCPB_RUNTIME_VERSION: interpreter did not return a valid version")
	}
	return version, nil
}

func (s *Store) checkRuntime(ctx context.Context, input Install) error {
	data, err := os.ReadFile(filepath.Join(s.Dir, "packages", input.SHA256, "manifest.json"))
	if err != nil {
		return err
	}
	var manifest runtimeManifest
	if err = json.Unmarshal(data, &manifest); err != nil {
		return err
	}
	var config runtimeLaunch
	config.Command = input.RuntimeCommand
	if len(input.Config) > 0 {
		if err = json.Unmarshal(input.Config, &config); err != nil {
			return err
		}
	}
	for runtime, constraint := range manifest.Compatibility.Runtimes {
		if runtime != "node" && runtime != "python" {
			return fmt.Errorf("MCPB_RUNTIME_UNSUPPORTED: unknown runtime constraint")
		}
		if runtime != manifest.Server.Type {
			return fmt.Errorf("MCPB_RUNTIME_UNVERIFIABLE: declared runtime differs from launch runtime")
		}
		name := strings.TrimSuffix(strings.ToLower(filepath.Base(config.Command)), ".exe")
		if (runtime == "node" && name != "node" && name != "nodejs") || (runtime == "python" && !regexp.MustCompile(`^python(?:[23](?:\.[0-9]+)?)?$`).MatchString(name)) {
			return fmt.Errorf("MCPB_RUNTIME_UNVERIFIABLE: use an explicit interpreter to verify its constraint")
		}
		resolvedCommand, err := resolveSafeRuntimeCommand(config.Command, s.Dir)
		if err != nil {
			return err
		}
		required, err := semver.NewConstraint(constraint)
		if err != nil {
			return fmt.Errorf("MCPB_RUNTIME_RANGE: invalid runtime version constraint")
		}
		version, err := probeRuntimeWithKind(ctx, resolvedCommand, runtime)
		if err != nil {
			return err
		}
		actual, err := semver.StrictNewVersion(version)
		if err != nil || !required.Check(actual) {
			return fmt.Errorf("MCPB_RUNTIME_INCOMPATIBLE: %s %s does not satisfy %s", runtime, version, constraint)
		}
	}
	return nil
}

package local

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"mcplatform/connector/internal/local/documents"
	"mcplatform/connector/internal/local/model"
	"mcplatform/connector/internal/local/storage"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/pelletier/go-toml/v2"
	"github.com/pelletier/go-toml/v2/unstable"
	"github.com/tailscale/hujson"
)

const (
	defaultTakeoverServerName = "mcp-platform"
	takeoverModeAppend        = "append"
	takeoverModeReplace       = "replace"
)

var (
	takeoverServerNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	takeoverBareTOMLKey       = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	takeoverBearerPattern     = regexp.MustCompile(`(?i)(bearer\s+)[^\s"',;\}]+`)
)

type takeoverTarget struct {
	Client  string
	Label   string
	Path    string
	Format  string
	Pointer []string
}

type takeoverInput struct {
	Client     string `json:"client,omitempty"`
	Mode       string `json:"mode,omitempty"`
	GatewayURL string `json:"gatewayUrl,omitempty"`
	Token      string `json:"token,omitempty"`
	ServerName string `json:"serverName,omitempty"`
	BackupID   string `json:"backupId,omitempty"`
}

// TakeoverBackupRecord describes a single lossless pre-takeover backup on disk.
// Bearer tokens are never stored in this manifest.
type TakeoverBackupRecord struct {
	ID             string `json:"id"`
	Client         string `json:"client"`
	TargetPath     string `json:"targetPath"`
	BackupPath     string `json:"backupPath"`
	Existed        bool   `json:"existed"`
	OriginalMode   uint32 `json:"originalMode"`
	OriginalSHA256 string `json:"originalSha256"`
	AppliedSHA256  string `json:"appliedSha256"`
	Mode           string `json:"mode"`
	ServerName     string `json:"serverName"`
	GatewayURL     string `json:"gatewayUrl"`
	CreatedAt      string `json:"createdAt"`
	RestoredAt     string `json:"restoredAt,omitempty"`
}

type takeoverManifest struct {
	Backups []TakeoverBackupRecord `json:"backups"`
}

// TakeoverClientStatus summarizes the takeover state of one known local MCP client.
type TakeoverClientStatus struct {
	Client       string                `json:"client"`
	Label        string                `json:"label"`
	Path         string                `json:"path"`
	Format       string                `json:"format"`
	Pointer      []string              `json:"pointer"`
	Exists       bool                  `json:"exists"`
	ServerCount  int                   `json:"serverCount"`
	ServerNames  []string              `json:"serverNames"`
	TakenOver    bool                  `json:"takenOver"`
	ActiveBackup *TakeoverBackupRecord `json:"activeBackup,omitempty"`
	Issue        string                `json:"issue,omitempty"`
}

// TakeoverStatusResult is returned by takeover.status.
type TakeoverStatusResult struct {
	Clients []TakeoverClientStatus `json:"clients"`
	Backups []TakeoverBackupRecord `json:"backups"`
}

// TakeoverPreviewResult is returned by takeover.preview with secrets redacted.
type TakeoverPreviewResult struct {
	Client          string   `json:"client"`
	Label           string   `json:"label"`
	Path            string   `json:"path"`
	Format          string   `json:"format"`
	Mode            string   `json:"mode"`
	ServerName      string   `json:"serverName"`
	Exists          bool     `json:"exists"`
	Before          string   `json:"before"`
	After           string   `json:"after"`
	BeforeSHA256    string   `json:"beforeSha256"`
	AfterSHA256     string   `json:"afterSha256"`
	ExistingServers []string `json:"existingServers"`
	RemovedServers  []string `json:"removedServers"`
	AddedServer     string   `json:"addedServer"`
}

// TakeoverApplyResult is returned by takeover.apply.
type TakeoverApplyResult struct {
	Client         string `json:"client"`
	Path           string `json:"path"`
	Mode           string `json:"mode"`
	ServerName     string `json:"serverName"`
	BackupID       string `json:"backupId"`
	BackupPath     string `json:"backupPath"`
	OriginalSHA256 string `json:"originalSha256"`
	AppliedSHA256  string `json:"appliedSha256"`
	ReloadRequired bool   `json:"reloadRequired"`
}

// TakeoverRestoreResult is returned by takeover.restore.
type TakeoverRestoreResult struct {
	Restored       bool   `json:"restored"`
	Client         string `json:"client"`
	Path           string `json:"path"`
	BackupID       string `json:"backupId"`
	VerifiedSHA256 string `json:"verifiedSha256"`
	Existed        bool   `json:"existed"`
	ReloadRequired bool   `json:"reloadRequired"`
}

func (s *Service) takeoverRequest(ctx context.Context, r model.Request, remote bool) (any, error) {
	if remote {
		return nil, fmt.Errorf("client takeover can only be accessed on this device")
	}
	if err := s.ctx.Err(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var input takeoverInput
	if len(r.Content) > 0 && string(r.Content) != "null" {
		if err := json.Unmarshal(r.Content, &input); err != nil {
			return nil, fmt.Errorf("invalid takeover request payload")
		}
	}
	switch r.Action {
	case "takeover.status":
		return s.takeoverStatus()
	case "takeover.preview":
		return s.takeoverPreview(input)
	case "takeover.apply":
		return s.takeoverApply(ctx, input)
	case "takeover.restore":
		return s.takeoverRestore(ctx, input)
	default:
		return nil, fmt.Errorf("unknown takeover action: %s", r.Action)
	}
}

func (s *Service) takeoverBackupDir() string {
	return filepath.Join(s.options.Store.Dir, "takeover-backups")
}

func (s *Service) takeoverManifestPath() string {
	return filepath.Join(s.takeoverBackupDir(), "manifest.json")
}

func (s *Service) loadTakeoverManifestLocked() (takeoverManifest, error) {
	var manifest takeoverManifest
	data, err := os.ReadFile(s.takeoverManifestPath())
	if os.IsNotExist(err) {
		return takeoverManifest{Backups: []TakeoverBackupRecord{}}, nil
	}
	if err != nil {
		return takeoverManifest{}, fmt.Errorf("failed to read takeover backup manifest: %w", err)
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return takeoverManifest{}, fmt.Errorf("takeover backup manifest is invalid")
	}
	if manifest.Backups == nil {
		manifest.Backups = []TakeoverBackupRecord{}
	}
	return manifest, nil
}

func (s *Service) saveTakeoverManifestLocked(manifest takeoverManifest) error {
	if err := os.MkdirAll(s.takeoverBackupDir(), 0700); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return storage.Atomic(s.takeoverManifestPath(), encoded, 0600)
}

func (s *Service) takeoverTargetsLocked() []takeoverTarget {
	loc := s.options.Locations
	home := loc.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	codexHome := loc.CodexHome
	if codexHome == "" {
		codexHome = filepath.Join(home, ".codex")
	}
	configHome := loc.ConfigHome
	if configHome == "" {
		configHome = filepath.Join(home, ".config")
	}

	cursorPath := filepath.Join(home, ".cursor", "mcp.json")
	codexPath := filepath.Join(codexHome, "config.toml")
	claudePath := defaultClaudeDesktopPath(home, configHome)
	vscodePath := defaultVSCodePath(home, configHome)

	// Prefer paths already registered in user-level source discovery.
	for _, src := range s.state.Sources {
		if src.Kind != "mcp" || src.Project != "" {
			continue
		}
		switch {
		case src.Client == "cursor":
			cursorPath = src.Path
		case src.Client == "codex":
			codexPath = src.Path
		case filepath.Base(src.Path) == "claude_desktop_config.json":
			claudePath = src.Path
		case filepath.Base(src.Path) == "mcp.json" && strings.Contains(filepath.ToSlash(src.Path), "/Code/User/"):
			vscodePath = src.Path
		}
	}

	// If explicit ConfigHome override contains a config while the OS default does not, prefer it.
	if loc.ConfigHome != "" {
		altClaude := filepath.Join(loc.ConfigHome, "Claude", "claude_desktop_config.json")
		if !fileExists(claudePath) && fileExists(altClaude) {
			claudePath = altClaude
		}
		altVSCode := filepath.Join(loc.ConfigHome, "Code", "User", "mcp.json")
		if !fileExists(vscodePath) && fileExists(altVSCode) {
			vscodePath = altVSCode
		}
	}

	return []takeoverTarget{
		{Client: "cursor", Label: "Cursor", Path: filepath.Clean(cursorPath), Format: "jsonc", Pointer: []string{"mcpServers"}},
		{Client: "claude-desktop", Label: "Claude Desktop", Path: filepath.Clean(claudePath), Format: "json", Pointer: []string{"mcpServers"}},
		{Client: "codex", Label: "Codex", Path: filepath.Clean(codexPath), Format: "toml", Pointer: []string{"mcp_servers"}},
		{Client: "vscode", Label: "VS Code", Path: filepath.Clean(vscodePath), Format: "jsonc", Pointer: []string{"servers"}},
	}
}

func defaultClaudeDesktopPath(home, configHome string) string {
	switch runtime.GOOS {
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
	case "windows":
		return filepath.Join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json")
	default:
		return filepath.Join(configHome, "Claude", "claude_desktop_config.json")
	}
}

func defaultVSCodePath(home, configHome string) string {
	switch runtime.GOOS {
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "Code", "User", "mcp.json")
	case "windows":
		return filepath.Join(home, "AppData", "Roaming", "Code", "User", "mcp.json")
	default:
		return filepath.Join(configHome, "Code", "User", "mcp.json")
	}
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func (s *Service) resolveTakeoverTargetLocked(client string) (takeoverTarget, error) {
	normalized := strings.TrimSpace(strings.ToLower(client))
	for _, target := range s.takeoverTargetsLocked() {
		if target.Client == normalized {
			return target, nil
		}
	}
	return takeoverTarget{}, fmt.Errorf("unsupported takeover client: %s", client)
}

func validateTakeoverInput(input takeoverInput) (mode, gatewayURL, serverName string, err error) {
	mode = strings.TrimSpace(strings.ToLower(input.Mode))
	if mode == "" {
		mode = takeoverModeAppend
	}
	if mode != takeoverModeAppend && mode != takeoverModeReplace {
		return "", "", "", fmt.Errorf("takeover mode must be append or replace")
	}
	gatewayURL = strings.TrimSpace(input.GatewayURL)
	parsed, err := url.Parse(gatewayURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", "", "", fmt.Errorf("gatewayUrl must be a valid http or https URL")
	}
	serverName = strings.TrimSpace(input.ServerName)
	if serverName == "" {
		serverName = defaultTakeoverServerName
	}
	if !takeoverServerNamePattern.MatchString(serverName) {
		return "", "", "", fmt.Errorf("invalid serverName")
	}
	return mode, gatewayURL, serverName, nil
}

func buildTakeoverEntry(client, gatewayURL, token string) map[string]any {
	switch client {
	case "claude-desktop":
		if token != "" {
			return map[string]any{
				"command": "npx",
				"args":    []any{"-y", "mcp-remote", gatewayURL, "--header", "Authorization:${AUTH_HEADER}"},
				"env":     map[string]any{"AUTH_HEADER": "Bearer " + token},
			}
		}
		return map[string]any{
			"command": "npx",
			"args":    []any{"-y", "mcp-remote", gatewayURL},
		}
	case "codex":
		entry := map[string]any{"url": gatewayURL}
		if token != "" {
			entry["http_headers"] = map[string]any{"Authorization": "Bearer " + token}
		}
		return entry
	case "vscode":
		entry := map[string]any{"type": "http", "url": gatewayURL}
		if token != "" {
			entry["headers"] = map[string]any{"Authorization": "Bearer " + token}
		}
		return entry
	default: // cursor
		entry := map[string]any{"url": gatewayURL}
		if token != "" {
			entry["headers"] = map[string]any{"Authorization": "Bearer " + token}
		}
		return entry
	}
}

func (s *Service) takeoverStatus() (TakeoverStatusResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	manifest, err := s.loadTakeoverManifestLocked()
	if err != nil {
		return TakeoverStatusResult{}, err
	}
	backups := append([]TakeoverBackupRecord(nil), manifest.Backups...)
	sort.SliceStable(backups, func(i, j int) bool {
		return backups[i].CreatedAt > backups[j].CreatedAt
	})
	activeByClient := map[string]*TakeoverBackupRecord{}
	for i := range backups {
		rec := backups[i]
		if rec.RestoredAt == "" {
			if _, exists := activeByClient[rec.Client]; !exists {
				copyRec := rec
				activeByClient[rec.Client] = &copyRec
			}
		}
	}

	targets := s.takeoverTargetsLocked()
	clients := make([]TakeoverClientStatus, 0, len(targets))
	for _, target := range targets {
		status := TakeoverClientStatus{
			Client:       target.Client,
			Label:        target.Label,
			Path:         target.Path,
			Format:       target.Format,
			Pointer:      append([]string(nil), target.Pointer...),
			ServerNames:  []string{},
			ActiveBackup: activeByClient[target.Client],
		}
		data, readErr := os.ReadFile(target.Path)
		if readErr != nil {
			if !os.IsNotExist(readErr) {
				status.Issue = "unable to read client configuration file"
			}
			clients = append(clients, status)
			continue
		}
		status.Exists = true
		if len(bytes.TrimSpace(data)) == 0 {
			clients = append(clients, status)
			continue
		}
		root, parseErr := documents.Parse(data, target.Format)
		if parseErr != nil {
			status.Issue = parseErr.Error()
			clients = append(clients, status)
			continue
		}
		names := extractServerNames(root, target.Pointer)
		status.ServerNames = names
		status.ServerCount = len(names)
		expectedName := defaultTakeoverServerName
		if status.ActiveBackup != nil && status.ActiveBackup.ServerName != "" {
			expectedName = status.ActiveBackup.ServerName
		}
		for _, name := range names {
			if name == expectedName || name == defaultTakeoverServerName {
				status.TakenOver = true
				break
			}
		}
		clients = append(clients, status)
	}
	return TakeoverStatusResult{Clients: clients, Backups: backups}, nil
}

func (s *Service) takeoverPreview(input takeoverInput) (TakeoverPreviewResult, error) {
	mode, gatewayURL, serverName, err := validateTakeoverInput(input)
	if err != nil {
		return TakeoverPreviewResult{}, err
	}
	s.mu.Lock()
	target, err := s.resolveTakeoverTargetLocked(input.Client)
	s.mu.Unlock()
	if err != nil {
		return TakeoverPreviewResult{}, err
	}

	original, existed, _, err := readTakeoverTarget(target.Path)
	if err != nil {
		return TakeoverPreviewResult{}, err
	}

	// Build preview with redacted token so raw credentials are never echoed in preview payloads.
	previewToken := ""
	if strings.TrimSpace(input.Token) != "" {
		previewToken = "[redacted]"
	}
	existingServers, removedServers, afterPreviewBytes, err := computeTakeoverOutput(
		target,
		original,
		mode,
		serverName,
		buildTakeoverEntry(target.Client, gatewayURL, previewToken),
	)
	if err != nil {
		return TakeoverPreviewResult{}, err
	}

	// Also compute the real after digest (without logging or returning token).
	_, _, actualAfterBytes, err := computeTakeoverOutput(
		target,
		original,
		mode,
		serverName,
		buildTakeoverEntry(target.Client, gatewayURL, strings.TrimSpace(input.Token)),
	)
	if err != nil {
		return TakeoverPreviewResult{}, err
	}

	return TakeoverPreviewResult{
		Client:          target.Client,
		Label:           target.Label,
		Path:            target.Path,
		Format:          target.Format,
		Mode:            mode,
		ServerName:      serverName,
		Exists:          existed,
		Before:          redactTakeoverText(string(original), input.Token),
		After:           redactTakeoverText(string(afterPreviewBytes), input.Token),
		BeforeSHA256:    documents.Digest(original),
		AfterSHA256:     documents.Digest(actualAfterBytes),
		ExistingServers: existingServers,
		RemovedServers:  removedServers,
		AddedServer:     serverName,
	}, nil
}

func (s *Service) takeoverApply(ctx context.Context, input takeoverInput) (TakeoverApplyResult, error) {
	mode, gatewayURL, serverName, err := validateTakeoverInput(input)
	if err != nil {
		return TakeoverApplyResult{}, err
	}
	token := strings.TrimSpace(input.Token)

	s.mu.Lock()
	defer func() {
		notify := s.notifierLocked()
		s.mu.Unlock()
		if notify != nil {
			notify()
		}
	}()

	target, err := s.resolveTakeoverTargetLocked(input.Client)
	if err != nil {
		return TakeoverApplyResult{}, err
	}
	original, existed, fileMode, err := readTakeoverTarget(target.Path)
	if err != nil {
		return TakeoverApplyResult{}, err
	}
	originalSHA256 := documents.Digest(original)

	_, _, output, err := computeTakeoverOutput(
		target,
		original,
		mode,
		serverName,
		buildTakeoverEntry(target.Client, gatewayURL, token),
	)
	if err != nil {
		return TakeoverApplyResult{}, sanitizeTakeoverError(err, token)
	}
	appliedSHA256 := documents.Digest(output)

	backupDir := s.takeoverBackupDir()
	if err := os.MkdirAll(backupDir, 0700); err != nil {
		return TakeoverApplyResult{}, fmt.Errorf("failed to create takeover backup directory: %w", err)
	}
	backupID := generateTakeoverBackupID(target.Client)
	backupPath := filepath.Join(backupDir, backupID+".bak")

	// Step 1: Atomically write exact pre-takeover backup with 0600 permissions before modifying target.
	if err := storage.Atomic(backupPath, original, 0600); err != nil {
		return TakeoverApplyResult{}, fmt.Errorf("failed to create pre-takeover backup: %w", err)
	}
	// Verify backup integrity immediately.
	verifyBackup, err := os.ReadFile(backupPath)
	if err != nil || documents.Digest(verifyBackup) != originalSHA256 {
		_ = os.Remove(backupPath)
		return TakeoverApplyResult{}, fmt.Errorf("pre-takeover backup SHA-256 verification failed")
	}

	manifest, err := s.loadTakeoverManifestLocked()
	if err != nil {
		_ = os.Remove(backupPath)
		return TakeoverApplyResult{}, err
	}
	record := TakeoverBackupRecord{
		ID:             backupID,
		Client:         target.Client,
		TargetPath:     target.Path,
		BackupPath:     backupPath,
		Existed:        existed,
		OriginalMode:   uint32(fileMode.Perm()),
		OriginalSHA256: originalSHA256,
		AppliedSHA256:  appliedSHA256,
		Mode:           mode,
		ServerName:     serverName,
		GatewayURL:     gatewayURL,
		CreatedAt:      time.Now().UTC().Format(time.RFC3339Nano),
	}
	manifest.Backups = append(manifest.Backups, record)
	if err := s.saveTakeoverManifestLocked(manifest); err != nil {
		_ = os.Remove(backupPath)
		return TakeoverApplyResult{}, fmt.Errorf("failed to record takeover backup manifest: %w", err)
	}

	// Step 2: Atomically write transformed configuration; roll back atomically on any write/verification failure.
	if err := os.MkdirAll(filepath.Dir(target.Path), 0700); err != nil {
		s.rollbackTakeoverFailure(target.Path, original, existed, fileMode)
		return TakeoverApplyResult{}, fmt.Errorf("failed to prepare client config directory: %w", err)
	}
	writeFn := s.takeoverWriteFn
	if writeFn == nil {
		writeFn = storage.Atomic
	}
	writeErr := writeFn(target.Path, output, fileMode)
	if writeErr == nil {
		written, readErr := os.ReadFile(target.Path)
		if readErr != nil || documents.Digest(written) != appliedSHA256 {
			writeErr = fmt.Errorf("written configuration failed SHA-256 verification")
		}
	}
	if writeErr != nil {
		rollbackErr := s.rollbackTakeoverFailure(target.Path, original, existed, fileMode)
		// Remove the unapplied record from manifest while keeping clean state.
		manifest.Backups = manifest.Backups[:len(manifest.Backups)-1]
		_ = s.saveTakeoverManifestLocked(manifest)
		_ = os.Remove(backupPath)
		if rollbackErr != nil {
			return TakeoverApplyResult{}, sanitizeTakeoverError(
				fmt.Errorf("takeover write failed (%w) and rollback failed (%v)", writeErr, rollbackErr),
				token,
			)
		}
		return TakeoverApplyResult{}, sanitizeTakeoverError(
			fmt.Errorf("takeover write failed (rolled back cleanly): %w", writeErr),
			token,
		)
	}

	s.scan(ctx)
	s.state.Revision++
	_ = s.options.Store.Save(s.state)

	return TakeoverApplyResult{
		Client:         target.Client,
		Path:           target.Path,
		Mode:           mode,
		ServerName:     serverName,
		BackupID:       backupID,
		BackupPath:     backupPath,
		OriginalSHA256: originalSHA256,
		AppliedSHA256:  appliedSHA256,
		ReloadRequired: true,
	}, nil
}

func (s *Service) rollbackTakeoverFailure(path string, original []byte, existed bool, mode os.FileMode) error {
	if existed {
		return storage.Atomic(path, original, mode)
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (s *Service) takeoverRestore(ctx context.Context, input takeoverInput) (TakeoverRestoreResult, error) {
	s.mu.Lock()
	defer func() {
		notify := s.notifierLocked()
		s.mu.Unlock()
		if notify != nil {
			notify()
		}
	}()

	manifest, err := s.loadTakeoverManifestLocked()
	if err != nil {
		return TakeoverRestoreResult{}, err
	}

	idx := -1
	if id := strings.TrimSpace(input.BackupID); id != "" {
		for i := range manifest.Backups {
			if manifest.Backups[i].ID == id {
				idx = i
				break
			}
		}
	} else if client := strings.TrimSpace(strings.ToLower(input.Client)); client != "" {
		// Pick the most recent unrestored backup for this client.
		for i := len(manifest.Backups) - 1; i >= 0; i-- {
			if manifest.Backups[i].Client == client && manifest.Backups[i].RestoredAt == "" {
				idx = i
				break
			}
		}
	}
	if idx < 0 {
		return TakeoverRestoreResult{}, fmt.Errorf("takeover backup not found")
	}

	record := manifest.Backups[idx]
	backupData, err := os.ReadFile(record.BackupPath)
	if err != nil {
		return TakeoverRestoreResult{}, fmt.Errorf("failed to read takeover backup file: %w", err)
	}
	actualBackupDigest := documents.Digest(backupData)
	if actualBackupDigest != record.OriginalSHA256 {
		return TakeoverRestoreResult{}, fmt.Errorf("takeover backup SHA-256 mismatch; refusing to restore corrupted backup")
	}

	if record.Existed {
		if err := os.MkdirAll(filepath.Dir(record.TargetPath), 0700); err != nil {
			return TakeoverRestoreResult{}, fmt.Errorf("failed to prepare target directory: %w", err)
		}
		mode := os.FileMode(record.OriginalMode)
		if mode == 0 {
			mode = 0600
		}
		if err := storage.Atomic(record.TargetPath, backupData, mode); err != nil {
			return TakeoverRestoreResult{}, fmt.Errorf("failed to restore configuration file: %w", err)
		}
		restored, err := os.ReadFile(record.TargetPath)
		if err != nil || documents.Digest(restored) != record.OriginalSHA256 {
			return TakeoverRestoreResult{}, fmt.Errorf("restored configuration failed SHA-256 verification")
		}
	} else {
		if err := os.Remove(record.TargetPath); err != nil && !os.IsNotExist(err) {
			return TakeoverRestoreResult{}, fmt.Errorf("failed to remove takeover-created file: %w", err)
		}
	}

	manifest.Backups[idx].RestoredAt = time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.saveTakeoverManifestLocked(manifest); err != nil {
		return TakeoverRestoreResult{}, fmt.Errorf("restored file, but failed to update takeover manifest: %w", err)
	}

	s.scan(ctx)
	s.state.Revision++
	_ = s.options.Store.Save(s.state)

	return TakeoverRestoreResult{
		Restored:       true,
		Client:         record.Client,
		Path:           record.TargetPath,
		BackupID:       record.ID,
		VerifiedSHA256: actualBackupDigest,
		Existed:        record.Existed,
		ReloadRequired: true,
	}, nil
}

func readTakeoverTarget(path string) (data []byte, existed bool, mode os.FileMode, err error) {
	info, statErr := os.Stat(path)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return nil, false, 0600, nil
		}
		return nil, false, 0600, statErr
	}
	if info.IsDir() {
		return nil, false, 0600, fmt.Errorf("target configuration path is a directory")
	}
	raw, readErr := os.ReadFile(path)
	if readErr != nil {
		return nil, false, 0600, readErr
	}
	perm := info.Mode().Perm()
	if perm == 0 {
		perm = 0600
	}
	return raw, true, perm, nil
}

func extractServerNames(root map[string]any, pointer []string) []string {
	value, ok := documents.At(root, pointer)
	if !ok {
		return []string{}
	}
	servers, ok := value.(map[string]any)
	if !ok {
		return []string{}
	}
	names := make([]string, 0, len(servers))
	for name := range servers {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func computeTakeoverOutput(
	target takeoverTarget,
	original []byte,
	mode string,
	serverName string,
	entry map[string]any,
) (existingServers []string, removedServers []string, output []byte, err error) {
	existingServers = []string{}
	removedServers = []string{}

	var root map[string]any
	if len(bytes.TrimSpace(original)) > 0 {
		root, err = documents.Parse(original, target.Format)
		if err != nil {
			return nil, nil, nil, err
		}
		existingServers = extractServerNames(root, target.Pointer)
	} else {
		root = map[string]any{}
	}

	nextServers := map[string]any{}
	if mode == takeoverModeAppend {
		if rawMap, ok := documents.At(root, target.Pointer); ok {
			if existingMap, ok := rawMap.(map[string]any); ok {
				for k, v := range existingMap {
					nextServers[k] = v
				}
			}
		}
	} else {
		for _, name := range existingServers {
			if name != serverName {
				removedServers = append(removedServers, name)
			}
		}
	}
	nextServers[serverName] = entry

	if target.Format == "toml" {
		output, err = transformTakeoverTOML(original, target.Pointer[0], mode, serverName, entry, nextServers)
	} else {
		output, err = transformTakeoverJSON(original, target.Format, target.Pointer, nextServers)
	}
	if err != nil {
		return nil, nil, nil, err
	}
	return existingServers, removedServers, output, nil
}

func transformTakeoverJSON(original []byte, format string, pointer []string, nextServers map[string]any) ([]byte, error) {
	if len(bytes.TrimSpace(original)) == 0 {
		doc := map[string]any{pointer[0]: nextServers}
		encoded, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			return nil, err
		}
		return append(encoded, '\n'), nil
	}

	root, err := documents.Parse(original, format)
	if err != nil {
		return nil, err
	}
	var output []byte
	if _, exists := documents.At(root, pointer); exists {
		output, err = documents.Edit(original, format, pointer, nextServers)
	} else {
		output, err = documents.Insert(original, format, pointer, nextServers)
	}
	if err != nil {
		return nil, err
	}
	if parsed, parseErr := hujson.Parse(output); parseErr == nil {
		parsed.Format()
		output = parsed.Pack()
	}
	if !bytes.HasSuffix(output, []byte("\n")) {
		output = append(output, '\n')
	}

	verified, err := documents.Parse(output, format)
	if err != nil {
		return nil, err
	}
	actual, ok := documents.At(verified, pointer)
	if !ok || !reflect.DeepEqual(actual, normalizeJSONValue(nextServers)) {
		return nil, fmt.Errorf("JSON takeover output failed semantic verification")
	}
	return output, nil
}

type tomlSpan struct {
	start int
	end   int
}

func transformTakeoverTOML(
	original []byte,
	rootKey string,
	mode string,
	serverName string,
	entry map[string]any,
	expectedServers map[string]any,
) ([]byte, error) {
	var base []byte
	if len(bytes.TrimSpace(original)) > 0 {
		stripPrefix := []string{rootKey, serverName}
		if mode == takeoverModeReplace {
			stripPrefix = []string{rootKey}
		}
		stripped, err := stripTOMLPrefix(original, stripPrefix)
		if err != nil {
			return nil, err
		}
		base = stripped
	}

	block, err := renderTOMLServerBlock(rootKey, serverName, entry)
	if err != nil {
		return nil, err
	}

	var buf bytes.Buffer
	trimmedBase := bytes.TrimRight(base, "\r\n")
	if len(trimmedBase) > 0 {
		buf.Write(trimmedBase)
		buf.WriteString("\n\n")
	}
	buf.WriteString(block)
	output := buf.Bytes()

	verified, err := documents.Parse(output, "toml")
	if err != nil {
		return nil, fmt.Errorf("TOML takeover output is invalid: %w", err)
	}
	actual, ok := documents.At(verified, []string{rootKey})
	if !ok || !reflect.DeepEqual(actual, normalizeJSONValue(expectedServers)) {
		return nil, fmt.Errorf("TOML takeover output failed semantic verification")
	}
	return output, nil
}

func stripTOMLPrefix(data []byte, targetPrefix []string) ([]byte, error) {
	var parser unstable.Parser
	parser.Reset(data)

	var spans []tomlSpan
	var currentTable []string
	for parser.NextExpression() {
		node := parser.Expression()
		switch node.Kind {
		case unstable.Table, unstable.ArrayTable:
			tablePath := tomlNodeKeys(node)
			currentTable = tablePath
			if hasPathPrefix(tablePath, targetPrefix) {
				first := node.Key()
				first.Next()
				start, end := expandLineBounds(data, int(first.Node().Raw.Offset), int(first.Node().Raw.Offset+first.Node().Raw.Length))
				spans = append(spans, tomlSpan{start: start, end: end})
			}
		case unstable.KeyValue:
			fullPath := append(append([]string{}, currentTable...), tomlNodeKeys(node)...)
			if hasPathPrefix(fullPath, targetPrefix) {
				start, end := expandLineBounds(data, int(node.Raw.Offset), int(node.Raw.Offset+node.Raw.Length))
				spans = append(spans, tomlSpan{start: start, end: end})
			}
		}
	}
	if err := parser.Error(); err != nil {
		return nil, fmt.Errorf("invalid TOML configuration")
	}
	if len(spans) == 0 {
		return append([]byte(nil), data...), nil
	}

	// Merge overlapping/adjacent spans and splice them out cleanly.
	sort.Slice(spans, func(i, j int) bool {
		if spans[i].start != spans[j].start {
			return spans[i].start < spans[j].start
		}
		return spans[i].end < spans[j].end
	})
	merged := []tomlSpan{spans[0]}
	for _, s := range spans[1:] {
		last := &merged[len(merged)-1]
		if s.start <= last.end {
			if s.end > last.end {
				last.end = s.end
			}
		} else {
			merged = append(merged, s)
		}
	}

	var out bytes.Buffer
	cursor := 0
	for _, s := range merged {
		if s.start > cursor {
			out.Write(data[cursor:s.start])
		}
		cursor = s.end
	}
	if cursor < len(data) {
		out.Write(data[cursor:])
	}
	return out.Bytes(), nil
}

func expandLineBounds(data []byte, start, end int) (int, int) {
	lineStart := bytes.LastIndexByte(data[:start], '\n') + 1
	lineEnd := bytes.IndexByte(data[end:], '\n')
	if lineEnd < 0 {
		lineEnd = len(data)
	} else {
		lineEnd = end + lineEnd + 1
	}
	return lineStart, lineEnd
}

func tomlNodeKeys(node *unstable.Node) []string {
	var result []string
	iter := node.Key()
	for iter.Next() {
		result = append(result, string(iter.Node().Data))
	}
	return result
}

func hasPathPrefix(path, prefix []string) bool {
	return len(path) >= len(prefix) && reflect.DeepEqual(path[:len(prefix)], prefix)
}

func formatTOMLKeySegment(key string) string {
	if takeoverBareTOMLKey.MatchString(key) {
		return key
	}
	return strconv.Quote(key)
}

func renderTOMLServerBlock(rootKey, serverName string, entry map[string]any) (string, error) {
	var b strings.Builder
	b.WriteString("[")
	b.WriteString(formatTOMLKeySegment(rootKey))
	b.WriteString(".")
	b.WriteString(formatTOMLKeySegment(serverName))
	b.WriteString("]\n")

	keys := make([]string, 0, len(entry))
	for k := range entry {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		val, err := renderTOMLInlineValue(entry[k])
		if err != nil {
			return "", err
		}
		b.WriteString(formatTOMLKeySegment(k))
		b.WriteString(" = ")
		b.WriteString(val)
		b.WriteString("\n")
	}
	return b.String(), nil
}

func renderTOMLInlineValue(value any) (string, error) {
	switch v := value.(type) {
	case map[string]any:
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			rendered, err := renderTOMLInlineValue(v[k])
			if err != nil {
				return "", err
			}
			parts = append(parts, formatTOMLKeySegment(k)+" = "+rendered)
		}
		return "{ " + strings.Join(parts, ", ") + " }", nil
	case []any:
		parts := make([]string, 0, len(v))
		for _, item := range v {
			rendered, err := renderTOMLInlineValue(item)
			if err != nil {
				return "", err
			}
			parts = append(parts, rendered)
		}
		return "[" + strings.Join(parts, ", ") + "]", nil
	default:
		encoded, err := toml.Marshal(map[string]any{"value": v})
		if err != nil {
			return "", fmt.Errorf("unsupported TOML value")
		}
		return strings.TrimSpace(strings.TrimPrefix(string(encoded), "value = ")), nil
	}
}

func normalizeJSONValue(v any) any {
	var normalized any
	_ = json.Unmarshal(documents.Encode(v), &normalized)
	return normalized
}

func generateTakeoverBackupID(client string) string {
	var suffix [4]byte
	_, _ = rand.Read(suffix[:])
	stamp := time.Now().UTC().Format("20060102T150405Z")
	return fmt.Sprintf("%s-%s-%s", client, stamp, hex.EncodeToString(suffix[:]))
}

func redactTakeoverText(text, token string) string {
	out := text
	if trimmed := strings.TrimSpace(token); trimmed != "" {
		out = strings.ReplaceAll(out, trimmed, "[redacted]")
	}
	out = takeoverBearerPattern.ReplaceAllString(out, "${1}[redacted]")
	return out
}

func sanitizeTakeoverError(err error, token string) error {
	if err == nil {
		return nil
	}
	return errors.New(redactTakeoverText(err.Error(), token))
}

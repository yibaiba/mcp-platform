package local

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mcplatform/connector/internal/local/documents"
	"mcplatform/connector/internal/local/model"
	"mcplatform/connector/internal/local/sources"
	"mcplatform/connector/internal/local/storage"
	"mcplatform/connector/internal/mcpclient"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type takeoverFixture struct {
	service      *Service
	home         string
	dataDir      string
	cursorPath   string
	claudePath   string
	codexPath    string
	vscodePath   string
	cursorOrig   []byte
	claudeOrig   []byte
	codexOrig    []byte
	vscodeOrig   []byte
}

func newTakeoverFixture(t *testing.T) *takeoverFixture {
	t.Helper()
	home := t.TempDir()
	dataDir := filepath.Join(home, "data")
	configHome := filepath.Join(home, ".config")
	codexHome := filepath.Join(home, ".codex")

	cursorPath := filepath.Join(home, ".cursor", "mcp.json")
	claudePath := defaultClaudeDesktopPath(home, configHome)
	codexPath := filepath.Join(codexHome, "config.toml")
	vscodePath := defaultVSCodePath(home, configHome)

	cursorOrig := []byte("// cursor comment\n{\n  \"theme\": \"keep\",\n  \"mcpServers\": {\n    \"local-fs\": {\n      \"command\": \"npx\",\n      \"args\": [\"-y\", \"@modelcontextprotocol/server-filesystem\"]\n    }\n  }\n}\n")
	claudeOrig := []byte("{\n  \"globalShortcut\": \"Alt+Space\",\n  \"mcpServers\": {\n    \"notes\": {\n      \"command\": \"node\",\n      \"args\": [\"notes.js\"]\n    }\n  }\n}\n")
	codexOrig := []byte("# codex top comment\nmodel = \"o3\"\n\n[features]\nshell_snapshot = true\n\n[mcp_servers.local_tool]\ncommand = \"echo\"\nargs = [\"hi\"]\n")
	vscodeOrig := []byte("{\n  \"inputs\": [],\n  \"servers\": {\n    \"github\": {\n      \"type\": \"http\",\n      \"url\": \"https://api.example.com/mcp\"\n    }\n  }\n}\n")

	for path, content := range map[string][]byte{
		cursorPath: cursorOrig,
		claudePath: claudeOrig,
		codexPath:  codexOrig,
		vscodePath: vscodeOrig,
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, content, 0600); err != nil {
			t.Fatal(err)
		}
	}

	manager := mcpclient.New(t.Context(), io.Discard, http.DefaultTransport)
	t.Cleanup(func() {
		if err := manager.CloseAll(); err != nil {
			t.Error(err)
		}
	})
	svc, err := New(t.Context(), Options{
		Store: storage.Store{Dir: dataDir},
		Locations: sources.Locations{
			Home:       home,
			CodexHome:  codexHome,
			ConfigHome: configHome,
		},
		Runtime: manager,
		Error:   func(err error) { t.Log(err) },
	})
	if err != nil {
		t.Fatal(err)
	}
	return &takeoverFixture{
		service:    svc,
		home:       home,
		dataDir:    dataDir,
		cursorPath: cursorPath,
		claudePath: claudePath,
		codexPath:  codexPath,
		vscodePath: vscodePath,
		cursorOrig: cursorOrig,
		claudeOrig: claudeOrig,
		codexOrig:  codexOrig,
		vscodeOrig: vscodeOrig,
	}
}

func execTakeover[T any](t *testing.T, svc *Service, action string, payload any, remote bool) (T, error) {
	t.Helper()
	var zero T
	var raw json.RawMessage
	if payload != nil {
		raw = documents.Encode(payload)
	}
	res, err := svc.Execute(t.Context(), model.Request{Action: action, Content: raw}, remote)
	if err != nil {
		return zero, err
	}
	return res.(T), nil
}

func TestTakeoverRejectsRemoteRequests(t *testing.T) {
	f := newTakeoverFixture(t)
	for _, action := range []string{"takeover.status", "takeover.preview", "takeover.apply", "takeover.restore"} {
		if _, err := f.service.Execute(t.Context(), model.Request{Action: action}, true); err == nil {
			t.Fatalf("expected remote %s to be rejected", action)
		}
	}
}

func TestTakeoverStatusDetectsKnownClients(t *testing.T) {
	f := newTakeoverFixture(t)
	status, err := execTakeover[TakeoverStatusResult](t, f.service, "takeover.status", nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(status.Clients) != 4 {
		t.Fatalf("expected 4 known clients, got %d", len(status.Clients))
	}
	byClient := map[string]TakeoverClientStatus{}
	for _, c := range status.Clients {
		byClient[c.Client] = c
	}
	for _, id := range []string{"cursor", "claude-desktop", "codex", "vscode"} {
		c, ok := byClient[id]
		if !ok {
			t.Fatalf("missing client %s", id)
		}
		if !c.Exists || c.ServerCount != 1 || c.TakenOver {
			t.Fatalf("unexpected initial client state for %s: %+v", id, c)
		}
	}
}

func TestTakeoverJSONAppendReplaceBackupSHA256AndLosslessRestore(t *testing.T) {
	f := newTakeoverFixture(t)
	secretToken := "secret-bearer-token-998877"
	gatewayURL := "https://mcp.example.com/mcp/profile-1"

	// Preview must never echo the Bearer token.
	preview, err := execTakeover[TakeoverPreviewResult](t, f.service, "takeover.preview", takeoverInput{
		Client:     "cursor",
		Mode:       "append",
		GatewayURL: gatewayURL,
		Token:      secretToken,
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(preview.After, secretToken) || strings.Contains(preview.Before, secretToken) {
		t.Fatalf("preview leaked bearer token")
	}
	if len(preview.RemovedServers) != 0 {
		t.Fatalf("append preview should not remove servers, got %v", preview.RemovedServers)
	}

	// Apply append mode on Cursor.
	applied, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "cursor",
		Mode:       "append",
		GatewayURL: gatewayURL,
		Token:      secretToken,
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if applied.OriginalSHA256 != documents.Digest(f.cursorOrig) {
		t.Fatalf("unexpected original sha256: %s", applied.OriginalSHA256)
	}

	// Verify backup file permissions (0600) and exact original contents.
	info, err := os.Stat(applied.BackupPath)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatalf("backup file permissions must be 0600, got %o", info.Mode().Perm())
	}
	backupData, err := os.ReadFile(applied.BackupPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(backupData, f.cursorOrig) {
		t.Fatalf("backup contents do not match original bytes")
	}

	// Manifest must exist with 0600 perms and MUST NOT contain bearer token.
	manifestPath := filepath.Join(f.dataDir, "takeover-backups", "manifest.json")
	manifestInfo, err := os.Stat(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && manifestInfo.Mode().Perm() != 0600 {
		t.Fatalf("manifest permissions must be 0600, got %o", manifestInfo.Mode().Perm())
	}
	manifestRaw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(manifestRaw), secretToken) {
		t.Fatalf("manifest leaked bearer token")
	}

	// Check transformed Cursor config keeps local-fs AND theme AND adds mcp-platform.
	afterAppend, err := os.ReadFile(f.cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	root, err := documents.Parse(afterAppend, "jsonc")
	if err != nil {
		t.Fatal(err)
	}
	if root["theme"] != "keep" {
		t.Fatalf("unrelated key lost: %v", root)
	}
	servers := root["mcpServers"].(map[string]any)
	if _, ok := servers["local-fs"]; !ok {
		t.Fatalf("append mode dropped existing local-fs entry")
	}
	platformEntry := servers["mcp-platform"].(map[string]any)
	if platformEntry["url"] != gatewayURL {
		t.Fatalf("unexpected gateway url: %v", platformEntry)
	}
	headers := platformEntry["headers"].(map[string]any)
	if headers["Authorization"] != "Bearer "+secretToken {
		t.Fatalf("missing bearer authorization header in written config")
	}

	// Restore Cursor and confirm byte-for-byte identity + SHA-256 verification.
	restored, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{
		Client: "cursor",
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !restored.Restored || restored.VerifiedSHA256 != documents.Digest(f.cursorOrig) {
		t.Fatalf("unexpected restore result: %+v", restored)
	}
	restoredBytes, err := os.ReadFile(f.cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(restoredBytes, f.cursorOrig) {
		t.Fatalf("restore was not lossless:\ngot:\n%s\nwant:\n%s", restoredBytes, f.cursorOrig)
	}

	// Apply replace mode on Cursor: removes local-fs, keeps theme, then restores losslessly.
	replacePreview, err := execTakeover[TakeoverPreviewResult](t, f.service, "takeover.preview", takeoverInput{
		Client:     "cursor",
		Mode:       "replace",
		GatewayURL: gatewayURL,
		Token:      secretToken,
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(replacePreview.RemovedServers) != 1 || replacePreview.RemovedServers[0] != "local-fs" {
		t.Fatalf("expected local-fs in removedServers, got %v", replacePreview.RemovedServers)
	}
	appliedReplace, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "cursor",
		Mode:       "replace",
		GatewayURL: gatewayURL,
		Token:      secretToken,
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	afterReplace, err := os.ReadFile(f.cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	replaceRoot, err := documents.Parse(afterReplace, "jsonc")
	if err != nil {
		t.Fatal(err)
	}
	if replaceRoot["theme"] != "keep" {
		t.Fatalf("replace mode lost unrelated top-level key")
	}
	replaceServers := replaceRoot["mcpServers"].(map[string]any)
	if len(replaceServers) != 1 || replaceServers["mcp-platform"] == nil {
		t.Fatalf("replace mode should leave only mcp-platform, got %v", replaceServers)
	}

	// Restore by explicit backupId.
	if _, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{
		BackupID: appliedReplace.BackupID,
	}, false); err != nil {
		t.Fatal(err)
	}
	restoredReplaceBytes, err := os.ReadFile(f.cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(restoredReplaceBytes, f.cursorOrig) {
		t.Fatalf("replace restore was not lossless")
	}
}

func TestTakeoverClaudeDesktopAndVSCodeFormats(t *testing.T) {
	f := newTakeoverFixture(t)
	token := "tok-claude-vscode"
	gatewayURL := "https://platform.local/mcp/agent-42"

	// Claude Desktop uses mcp-remote + env AUTH_HEADER under mcpServers.
	if _, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "claude-desktop",
		Mode:       "append",
		GatewayURL: gatewayURL,
		Token:      token,
	}, false); err != nil {
		t.Fatal(err)
	}
	claudeBytes, err := os.ReadFile(f.claudePath)
	if err != nil {
		t.Fatal(err)
	}
	claudeRoot, err := documents.Parse(claudeBytes, "json")
	if err != nil {
		t.Fatal(err)
	}
	if claudeRoot["globalShortcut"] != "Alt+Space" {
		t.Fatalf("claude globalShortcut lost")
	}
	claudeServers := claudeRoot["mcpServers"].(map[string]any)
	if claudeServers["notes"] == nil || claudeServers["mcp-platform"] == nil {
		t.Fatalf("expected notes and mcp-platform in claude_desktop_config.json")
	}
	claudeEntry := claudeServers["mcp-platform"].(map[string]any)
	if claudeEntry["command"] != "npx" {
		t.Fatalf("expected npx mcp-remote bridge for claude-desktop, got %v", claudeEntry)
	}

	// VS Code uses "servers" pointer and type:"http".
	if _, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "vscode",
		Mode:       "replace",
		GatewayURL: gatewayURL,
		Token:      token,
	}, false); err != nil {
		t.Fatal(err)
	}
	vscodeBytes, err := os.ReadFile(f.vscodePath)
	if err != nil {
		t.Fatal(err)
	}
	vscodeRoot, err := documents.Parse(vscodeBytes, "jsonc")
	if err != nil {
		t.Fatal(err)
	}
	vscodeServers := vscodeRoot["servers"].(map[string]any)
	if len(vscodeServers) != 1 {
		t.Fatalf("expected 1 server after replace in vscode, got %v", vscodeServers)
	}
	vsEntry := vscodeServers["mcp-platform"].(map[string]any)
	if vsEntry["type"] != "http" || vsEntry["url"] != gatewayURL {
		t.Fatalf("unexpected vscode entry: %v", vsEntry)
	}

	// Restore both and verify byte-for-byte identity.
	if _, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{Client: "claude-desktop"}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{Client: "vscode"}, false); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(f.claudePath); !bytes.Equal(got, f.claudeOrig) {
		t.Fatalf("claude restore mismatch")
	}
	if got, _ := os.ReadFile(f.vscodePath); !bytes.Equal(got, f.vscodeOrig) {
		t.Fatalf("vscode restore mismatch")
	}
}

func TestTakeoverCodexTOMLAppendReplaceAndLosslessRestore(t *testing.T) {
	f := newTakeoverFixture(t)
	token := "codex-secret-token"
	gatewayURL := "https://mcp.example.com/mcp/codex-agent"

	// Append mode preserves model, [features], and [mcp_servers.local_tool].
	appendRes, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "codex",
		Mode:       "append",
		GatewayURL: gatewayURL,
		Token:      token,
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	afterAppend, err := os.ReadFile(f.codexPath)
	if err != nil {
		t.Fatal(err)
	}
	root, err := documents.Parse(afterAppend, "toml")
	if err != nil {
		t.Fatalf("invalid TOML after append: %v\n%s", err, afterAppend)
	}
	if root["model"] != "o3" {
		t.Fatalf("model key lost: %v", root)
	}
	servers := root["mcp_servers"].(map[string]any)
	if servers["local_tool"] == nil || servers["mcp-platform"] == nil {
		t.Fatalf("append TOML missing servers: %v", servers)
	}

	// Re-applying append updates mcp-platform without duplicate TOML tables.
	if _, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "codex",
		Mode:       "append",
		GatewayURL: gatewayURL + "/v2",
		Token:      token,
	}, false); err != nil {
		t.Fatal(err)
	}
	afterUpdate, err := os.ReadFile(f.codexPath)
	if err != nil {
		t.Fatal(err)
	}
	updatedRoot, err := documents.Parse(afterUpdate, "toml")
	if err != nil {
		t.Fatalf("invalid TOML after update: %v\n%s", err, afterUpdate)
	}
	if updatedRoot["mcp_servers"].(map[string]any)["mcp-platform"].(map[string]any)["url"] != gatewayURL+"/v2" {
		t.Fatalf("codex url not updated")
	}

	// Restore back to the first backup (pre-takeover original).
	if _, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{
		BackupID: appendRes.BackupID,
	}, false); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(f.codexPath); !bytes.Equal(got, f.codexOrig) {
		t.Fatalf("codex append restore not lossless:\ngot:\n%s\nwant:\n%s", got, f.codexOrig)
	}

	// Replace mode drops local_tool but keeps model & [features].
	if _, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "codex",
		Mode:       "replace",
		GatewayURL: gatewayURL,
		Token:      token,
	}, false); err != nil {
		t.Fatal(err)
	}
	afterReplace, err := os.ReadFile(f.codexPath)
	if err != nil {
		t.Fatal(err)
	}
	replaceRoot, err := documents.Parse(afterReplace, "toml")
	if err != nil {
		t.Fatalf("invalid TOML after replace: %v\n%s", err, afterReplace)
	}
	if replaceRoot["model"] != "o3" {
		t.Fatalf("replace mode dropped model setting")
	}
	features := replaceRoot["features"].(map[string]any)
	if features["shell_snapshot"] != true {
		t.Fatalf("replace mode dropped [features]")
	}
	replaceServers := replaceRoot["mcp_servers"].(map[string]any)
	if len(replaceServers) != 1 || replaceServers["mcp-platform"] == nil {
		t.Fatalf("replace mode should leave only mcp-platform, got %v", replaceServers)
	}

	// Lossless restore after replace.
	if _, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{
		Client: "codex",
	}, false); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(f.codexPath); !bytes.Equal(got, f.codexOrig) {
		t.Fatalf("codex replace restore not lossless")
	}
}

func TestTakeoverRollsBackAtomicallyOnWriteFailureAndRejectsCorruptBackup(t *testing.T) {
	f := newTakeoverFixture(t)
	secret := "must-never-appear-in-error"

	// Simulate partial/failed write.
	f.service.takeoverWriteFn = func(path string, _ []byte, _ os.FileMode) error {
		_ = os.WriteFile(path, []byte("corrupted-partial-write"), 0600)
		return errors.New("disk full while writing " + secret)
	}
	_, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "cursor",
		Mode:       "replace",
		GatewayURL: "https://mcp.example.com/mcp/p1",
		Token:      secret,
	}, false)
	if err == nil {
		t.Fatal("expected write failure error")
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("error leaked bearer token: %v", err)
	}
	got, readErr := os.ReadFile(f.cursorPath)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, f.cursorOrig) {
		t.Fatalf("atomic rollback did not restore original file")
	}
	status, err := execTakeover[TakeoverStatusResult](t, f.service, "takeover.status", nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(status.Backups) != 0 {
		t.Fatalf("failed apply should not leave stale backup records, got %d", len(status.Backups))
	}

	// Restore succeeds normally, then test tampered backup SHA-256 rejection.
	f.service.takeoverWriteFn = nil
	applied, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "cursor",
		Mode:       "append",
		GatewayURL: "https://mcp.example.com/mcp/p1",
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(applied.BackupPath, []byte("tampered"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{
		BackupID: applied.BackupID,
	}, false); err == nil || !strings.Contains(err.Error(), "SHA-256 mismatch") {
		t.Fatalf("expected SHA-256 mismatch error, got %v", err)
	}
}

func TestTakeoverNewFileCreatedAndRemovedOnRestore(t *testing.T) {
	f := newTakeoverFixture(t)
	if err := os.Remove(f.cursorPath); err != nil {
		t.Fatal(err)
	}
	applied, err := execTakeover[TakeoverApplyResult](t, f.service, "takeover.apply", takeoverInput{
		Client:     "cursor",
		Mode:       "append",
		GatewayURL: "https://mcp.example.com/mcp/new",
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !fileExists(f.cursorPath) {
		t.Fatalf("expected cursor config to be created")
	}
	res, err := execTakeover[TakeoverRestoreResult](t, f.service, "takeover.restore", takeoverInput{
		BackupID: applied.BackupID,
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if res.Existed || fileExists(f.cursorPath) {
		t.Fatalf("expected restore of newly created config to remove file")
	}
}

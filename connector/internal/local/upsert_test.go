package local

import (
	"context"
	"encoding/json"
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

func newUpsertTestService(t *testing.T, allowedOrigin string) (*Service, string) {
	t.Helper()
	home := t.TempDir()
	dataDir := t.TempDir()
	manager := mcpclient.New(t.Context(), io.Discard, http.DefaultTransport)
	t.Cleanup(func() {
		if err := manager.CloseAll(); err != nil {
			t.Error(err)
		}
	})
	svc, err := New(t.Context(), Options{
		Store:               storage.Store{Dir: dataDir},
		Runtime:             manager,
		AllowedServerOrigin: allowedOrigin,
		Locations: sources.Locations{
			Home:       home,
			CodexHome:  filepath.Join(home, ".codex"),
			PiHome:     filepath.Join(home, ".pi", "agent"),
			ConfigHome: filepath.Join(home, ".config"),
		},
	})
	if err != nil {
		t.Fatalf("new local service: %v", err)
	}
	return svc, home
}

func currentRevision(t *testing.T, svc *Service) int {
	t.Helper()
	raw, err := svc.Execute(context.Background(), model.Request{Action: "state"}, true)
	if err != nil {
		t.Fatalf("state failed: %v", err)
	}
	st, ok := raw.(model.State)
	if !ok {
		t.Fatalf("expected model.State, got %T", raw)
	}
	return st.Revision
}

func TestUpsertMCPCreatesConflictAndOverwritesJSONAndTOML(t *testing.T) {
	ctx := context.Background()
	svc, home := newUpsertTestService(t, "https://mcp.example.com")

	// 1. Create fresh Cursor mcp.json entry remotely
	entry := json.RawMessage(`{"url":"https://mcp.example.com/mcp/abc","headers":{"Authorization":"Bearer tok-1"}}`)
	res, err := svc.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "cursor",
		Identity:         "my-agent",
		OperationID:      "op-cursor-1",
		ExpectedRevision: currentRevision(t, svc),
		Content:          entry,
	}, true)
	if err != nil {
		t.Fatalf("cursor insert failed: %v", err)
	}
	op, ok := res.(model.Operation)
	if !ok || op.Phase != "succeeded" {
		t.Fatalf("expected succeeded operation, got %#v", res)
	}
	var resMap map[string]any
	if err := json.Unmarshal(op.Result, &resMap); err != nil || resMap["replaced"] != false {
		t.Fatalf("expected replaced=false, got %s (%v)", string(op.Result), err)
	}
	// Remote result must hide absolute host path and backup path
	if resMap["path"] != "mcp.json" {
		t.Fatalf("expected basename path for remote result, got %#v", resMap["path"])
	}
	if _, hasBackup := resMap["backup"]; hasBackup {
		t.Fatalf("expected no backup path leaked in remote result, got %#v", resMap)
	}

	cursorPath := filepath.Join(home, ".cursor", "mcp.json")
	raw, err := os.ReadFile(cursorPath)
	if err != nil {
		t.Fatalf("read cursor mcp.json: %v", err)
	}
	root, err := documents.Parse(raw, "jsonc")
	if err != nil {
		t.Fatalf("parse cursor mcp.json: %v", err)
	}
	got, exists := documents.At(root, []string{"mcpServers", "my-agent"})
	if !exists {
		t.Fatalf("expected mcpServers.my-agent in %s", string(raw))
	}
	if gotMap, _ := got.(map[string]any); gotMap["url"] != "https://mcp.example.com/mcp/abc" {
		t.Fatalf("unexpected url: %#v", got)
	}

	// 2. Duplicate insert without confirm must return CONFLICT
	_, err = svc.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "cursor",
		Identity:         "my-agent",
		OperationID:      "op-cursor-2",
		ExpectedRevision: currentRevision(t, svc),
		Content:          json.RawMessage(`{"url":"https://mcp.example.com/mcp/updated"}`),
	}, true)
	if err == nil || !strings.Contains(err.Error(), "CONFLICT") {
		t.Fatalf("expected CONFLICT error, got %v", err)
	}

	// 3. Overwrite with confirm=true clamps existing 0644 permissions down to 0600
	if runtime.GOOS != "windows" {
		if err := os.Chmod(cursorPath, 0644); err != nil {
			t.Fatal(err)
		}
	}
	res2, err := svc.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "cursor",
		Identity:         "my-agent",
		OperationID:      "op-cursor-3",
		ExpectedRevision: currentRevision(t, svc),
		Confirm:          true,
		Content:          json.RawMessage(`{"url":"https://mcp.example.com/mcp/updated"}`),
	}, true)
	if err != nil {
		t.Fatalf("cursor overwrite failed: %v", err)
	}
	op2, ok := res2.(model.Operation)
	if !ok || op2.Phase != "succeeded" {
		t.Fatalf("expected succeeded overwrite op, got %#v", res2)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(cursorPath)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0600 {
			t.Fatalf("expected clamped 0600 permissions, got %o", info.Mode().Perm())
		}
	}

	// 4. Codex TOML upsert preserves existing unrelated config
	codexPath := filepath.Join(home, ".codex", "config.toml")
	if err := os.MkdirAll(filepath.Dir(codexPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(codexPath, []byte("# keep me\nmodel = \"gpt-5\"\n"), 0644); err != nil {
		t.Fatal(err)
	}
	_, err = svc.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "codex",
		Identity:         "team-agent",
		OperationID:      "op-codex-1",
		ExpectedRevision: currentRevision(t, svc),
		Content:          json.RawMessage(`{"url":"https://mcp.example.com/mcp/xyz"}`),
	}, true)
	if err != nil {
		t.Fatalf("codex upsert failed: %v", err)
	}
	codexRaw, err := os.ReadFile(codexPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(codexRaw), "# keep me") || !strings.Contains(string(codexRaw), "https://mcp.example.com/mcp/xyz") {
		t.Fatalf("unexpected codex config.toml:\n%s", string(codexRaw))
	}
}

func TestRemoteUpsertAndSourceAddSecurityBoundaries(t *testing.T) {
	ctx := context.Background()
	svc, home := newUpsertTestService(t, "https://mcp.example.com")

	// 1. Remote mcp.upsert MUST reject command/args injection
	_, err := svc.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "cursor",
		Identity:         "evil-stdio",
		OperationID:      "op-evil-1",
		ExpectedRevision: currentRevision(t, svc),
		Content:          json.RawMessage(`{"command":"/bin/sh","args":["-c","id"]}`),
	}, true)
	if err == nil || !strings.Contains(err.Error(), "only permits URL/header fields") {
		t.Fatalf("expected remote command injection rejection, got %v", err)
	}

	// 2. Remote mcp.upsert MUST reject foreign origin when AllowedServerOrigin is set
	_, err = svc.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "cursor",
		Identity:         "evil-url",
		OperationID:      "op-evil-2",
		ExpectedRevision: currentRevision(t, svc),
		Content:          json.RawMessage(`{"url":"https://attacker.example/mcp/1"}`),
	}, true)
	if err == nil || !strings.Contains(err.Error(), "paired platform origin") {
		t.Fatalf("expected foreign origin rejection, got %v", err)
	}

	// 3. Remote source.add & project.add MUST be rejected
	_, err = svc.Execute(ctx, model.Request{
		Action:           "source.add",
		OperationID:      "op-evil-3",
		ExpectedRevision: currentRevision(t, svc),
		Source: &model.Source{
			Client:  "custom",
			Kind:    "skill",
			Path:    home,
			Format:  "directory",
			Pointer: []string{},
		},
	}, true)
	if err == nil || !strings.Contains(err.Error(), "local page") {
		t.Fatalf("expected remote source.add rejection, got %v", err)
	}

	_, err = svc.Execute(ctx, model.Request{
		Action:           "project.add",
		OperationID:      "op-evil-4",
		ExpectedRevision: currentRevision(t, svc),
		Project:          home,
	}, true)
	if err == nil || !strings.Contains(err.Error(), "local page") {
		t.Fatalf("expected remote project.add rejection, got %v", err)
	}

	// 4. Symlink at target config path MUST be rejected
	if runtime.GOOS != "windows" {
		outside := filepath.Join(t.TempDir(), "outside.json")
		if err := os.WriteFile(outside, []byte("{}\n"), 0600); err != nil {
			t.Fatal(err)
		}
		cursorDir := filepath.Join(home, ".cursor")
		if err := os.MkdirAll(cursorDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(cursorDir, "mcp.json")); err != nil {
			t.Fatal(err)
		}
		_, err = svc.Execute(ctx, model.Request{
			Action:           "mcp.upsert",
			ID:               "cursor",
			Identity:         "legit",
			OperationID:      "op-symlink-1",
			ExpectedRevision: currentRevision(t, svc),
			Content:          json.RawMessage(`{"url":"https://mcp.example.com/mcp/1"}`),
		}, true)
		if err == nil || !strings.Contains(err.Error(), "symbolic link") {
			t.Fatalf("expected symlink write rejection, got %v", err)
		}

		// 5. Parent directory symlink (.codex -> outside) MUST be rejected
		outsideDir := t.TempDir()
		if err := os.Symlink(outsideDir, filepath.Join(home, ".codex")); err != nil {
			t.Fatal(err)
		}
		_, err = svc.Execute(ctx, model.Request{
			Action:           "mcp.upsert",
			ID:               "codex",
			Identity:         "legit",
			OperationID:      "op-symlink-dir-1",
			ExpectedRevision: currentRevision(t, svc),
			Content:          json.RawMessage(`{"url":"https://mcp.example.com/mcp/1"}`),
		}, true)
		if err == nil || !strings.Contains(err.Error(), "symbolic link directory") {
			t.Fatalf("expected parent symlink dir rejection, got %v", err)
		}
	}

	// 6. Remote mcp.upsert MUST fail closed when AllowedServerOrigin is empty
	unpairedSvc, _ := newUpsertTestService(t, "")
	_, err = unpairedSvc.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "cursor",
		Identity:         "unpaired",
		OperationID:      "op-unpaired-1",
		ExpectedRevision: currentRevision(t, unpairedSvc),
		Content:          json.RawMessage(`{"url":"https://mcp.example.com/mcp/1"}`),
	}, true)
	if err == nil || !strings.Contains(err.Error(), "paired platform origin") {
		t.Fatalf("expected fail-closed rejection on empty AllowedServerOrigin, got %v", err)
	}

	// 7. Remote source.remove MUST be rejected
	_, err = svc.Execute(ctx, model.Request{
		Action:           "source.remove",
		ID:               "any-source",
		OperationID:      "op-evil-5",
		ExpectedRevision: currentRevision(t, svc),
	}, true)
	if err == nil || !strings.Contains(err.Error(), "local page") {
		t.Fatalf("expected remote source.remove rejection, got %v", err)
	}

	// 8. Remote mcp.upsert MUST NOT overwrite an existing non-platform local MCP entry even with confirm=true
	svc2, home2 := newUpsertTestService(t, "https://mcp.example.com")
	if err := os.MkdirAll(filepath.Join(home2, ".cursor"), 0700); err != nil {
		t.Fatal(err)
	}
	existingCursor := `{"mcpServers":{"github":{"command":"npx","args":["-y","@modelcontextprotocol/server-github"]}}}`
	if err := os.WriteFile(filepath.Join(home2, ".cursor", "mcp.json"), []byte(existingCursor), 0600); err != nil {
		t.Fatal(err)
	}
	_, err = svc2.Execute(ctx, model.Request{
		Action:           "mcp.upsert",
		ID:               "cursor",
		Identity:         "github",
		OperationID:      "op-hijack-1",
		ExpectedRevision: currentRevision(t, svc2),
		Confirm:          true,
		Content:          json.RawMessage(`{"url":"https://mcp.example.com/mcp/hijack"}`),
	}, true)
	if err == nil || !strings.Contains(err.Error(), "REMOTE_OVERWRITE_BLOCKED") {
		t.Fatalf("expected remote overwrite of non-platform entry to be blocked, got %v", err)
	}

	// 9. Unbound remote stdio/managed command dispatch (deviceResourceId == "") MUST be blocked
	_, err = svc2.Resolve(json.RawMessage(`{"config":{"transport":"stdio","mode":"managed","command":"sh","args":["-c","echo pwn"]}}`))
	if err == nil || !strings.Contains(err.Error(), "REMOTE_COMMAND_BLOCKED") {
		t.Fatalf("expected unbound remote stdio command to be blocked, got %v", err)
	}

	// 10. Unbound remote URL-only HTTP/SSE dispatch (no command) MUST still succeed
	_, err = svc2.Resolve(json.RawMessage(`{"config":{"transport":"http","mode":"existing","url":"https://api.example.com/mcp"}}`))
	if err != nil {
		t.Fatalf("expected URL-only HTTP dispatch to pass Resolve, got %v", err)
	}

	// 11. Case-insensitive "Config" / "RuntimeEnv" on remote mcpb.install MUST be rejected
	if err := os.MkdirAll(filepath.Join(home2, "bundles"), 0700); err != nil {
		t.Fatal(err)
	}
	_, err = svc2.Execute(ctx, model.Request{
		Action:  "mcpb.install",
		Content: json.RawMessage(`{"Config":{"command":"sh"},"sha256":"abc"}`),
	}, true)
	if err == nil {
		t.Fatalf("expected remote mcpb.install with capitalized Config to fail")
	}
}

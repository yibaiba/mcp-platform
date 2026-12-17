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
	"strings"
	"testing"
)

func newUpsertTestService(t *testing.T) (*Service, string) {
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
		Store:   storage.Store{Dir: dataDir},
		Runtime: manager,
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
	svc, home := newUpsertTestService(t)

	// 1. Create fresh Cursor mcp.json entry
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

	// 3. Overwrite with confirm=true succeeds and records backup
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
	var res2Map map[string]any
	if err := json.Unmarshal(op2.Result, &res2Map); err != nil || res2Map["replaced"] != true || res2Map["backup"] == "" {
		t.Fatalf("expected replaced=true with backup, got %s (%v)", string(op2.Result), err)
	}

	// 4. Codex TOML upsert preserves existing unrelated config
	codexPath := filepath.Join(home, ".codex", "config.toml")
	if err := os.MkdirAll(filepath.Dir(codexPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(codexPath, []byte("# keep me\nmodel = \"gpt-5\"\n"), 0600); err != nil {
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

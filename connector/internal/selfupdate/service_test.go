package selfupdate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestCheckApplyAndRollbackFlow(t *testing.T) {
	assetName, err := AssetName(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Fatalf("asset name: %v", err)
	}

	oldBytes := []byte("connector-binary-v0.4.2")
	newBytes := []byte("connector-binary-v0.4.3-new-payload")
	olderBytes := []byte("connector-binary-v0.4.1-rollback")

	var serverURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/yibaiba/mcp-platform/releases":
			releases := []Release{
				{
					TagName:     "v0.4.4-rc.1",
					Prerelease:  true,
					PublishedAt: "2026-12-20T00:00:00Z",
				},
				{
					TagName:     "v0.4.3",
					PublishedAt: "2026-12-19T00:00:00Z",
					Body:        "Release notes for v0.4.3",
					HTMLURL:     "https://github.com/yibaiba/mcp-platform/releases/tag/v0.4.3",
					Assets: []Asset{
						{Name: assetName, BrowserDownloadURL: serverURL + "/dl/v0.4.3/" + assetName, Size: int64(len(newBytes))},
						{Name: "SHA256SUMS", BrowserDownloadURL: serverURL + "/dl/v0.4.3/SHA256SUMS"},
					},
				},
				{
					TagName:     "v0.4.1",
					PublishedAt: "2026-12-17T00:00:00Z",
					HTMLURL:     "https://github.com/yibaiba/mcp-platform/releases/tag/v0.4.1",
					Assets: []Asset{
						{Name: assetName, BrowserDownloadURL: serverURL + "/dl/v0.4.1/" + assetName, Size: int64(len(olderBytes))},
						{Name: "SHA256SUMS", BrowserDownloadURL: serverURL + "/dl/v0.4.1/SHA256SUMS"},
					},
				},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(releases)
		case "/dl/v0.4.3/" + assetName:
			_, _ = w.Write(newBytes)
		case "/dl/v0.4.3/SHA256SUMS":
			_, _ = fmt.Fprintf(w, "%s  %s\n", sha256Hex(newBytes), assetName)
		case "/dl/v0.4.1/" + assetName:
			_, _ = w.Write(olderBytes)
		case "/dl/v0.4.1/SHA256SUMS":
			_, _ = fmt.Fprintf(w, "%s  %s\n", sha256Hex(olderBytes), assetName)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL
	parsed, _ := url.Parse(serverURL)

	tmpDir := t.TempDir()
	exePath := filepath.Join(tmpDir, "connector")
	if err := os.WriteFile(exePath, oldBytes, 0o755); err != nil {
		t.Fatalf("write fake exe: %v", err)
	}

	var restarted atomic.Bool
	svc := New(Options{
		CurrentVersion:    "0.4.2",
		ExecutablePath:    exePath,
		Client:            srv.Client(),
		APIBase:           serverURL,
		AllowHTTPForTest:  true,
		ExtraAllowedHosts: []string{parsed.Hostname()},
		OnRestart:         func() { restarted.Store(true) },
	})

	// 1. Check
	st, err := svc.Check(context.Background(), true)
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if !st.HasUpdate || st.LatestVersion != "v0.4.3" || !st.CanSelfUpdate {
		t.Fatalf("unexpected check status: %+v", st)
	}
	if len(st.RollbackVersions) != 1 || st.RollbackVersions[0].Version != "v0.4.1" {
		t.Fatalf("unexpected rollback versions: %+v", st.RollbackVersions)
	}

	// 2. Apply atomic update
	applied, err := svc.Apply(context.Background(), "")
	if err != nil {
		t.Fatalf("Apply failed: %v", err)
	}
	if !applied.NeedRestart || !applied.HasBackup || applied.Phase != "need_restart" {
		t.Fatalf("unexpected applied status: %+v", applied)
	}
	got, err := os.ReadFile(exePath)
	if err != nil || string(got) != string(newBytes) {
		t.Fatalf("expected replaced binary %q, got %q (err=%v)", newBytes, got, err)
	}
	backupGot, err := os.ReadFile(exePath + ".backup")
	if err != nil || string(backupGot) != string(oldBytes) {
		t.Fatalf("expected backup binary %q, got %q (err=%v)", oldBytes, backupGot, err)
	}

	// 3. Offline rollback from .backup
	rolled, err := svc.Rollback(context.Background(), "")
	if err != nil {
		t.Fatalf("Rollback from backup failed: %v", err)
	}
	if !rolled.NeedRestart {
		t.Fatalf("expected NeedRestart after rollback")
	}
	restoredGot, _ := os.ReadFile(exePath)
	if string(restoredGot) != string(oldBytes) {
		t.Fatalf("expected restored binary %q, got %q", oldBytes, restoredGot)
	}

	// 4. Explicit older release rollback (v0.4.1)
	rolledVer, err := svc.Rollback(context.Background(), "v0.4.1")
	if err != nil {
		t.Fatalf("Rollback to v0.4.1 failed: %v", err)
	}
	if rolledVer.TargetVersion != "v0.4.1" {
		t.Fatalf("unexpected rollback target: %+v", rolledVer)
	}
	v41Got, _ := os.ReadFile(exePath)
	if string(v41Got) != string(olderBytes) {
		t.Fatalf("expected v0.4.1 binary %q, got %q", olderBytes, v41Got)
	}

	// 5. Delayed restart
	if err := svc.Restart(); err != nil {
		t.Fatalf("Restart failed: %v", err)
	}
	if restarted.Load() {
		t.Fatalf("Restart should be delayed by 500ms")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !restarted.Load() {
		time.Sleep(25 * time.Millisecond)
	}
	if !restarted.Load() {
		t.Fatalf("Restart handler was never invoked")
	}
}

func TestRejectsChecksumMismatchAndUntrustedHosts(t *testing.T) {
	assetName, _ := AssetName(runtime.GOOS, runtime.GOARCH)
	origBytes := []byte("original-binary")

	var serverURL string
	var badMode string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/yibaiba/mcp-platform/releases":
			dlURL := serverURL + "/dl/" + assetName
			if badMode == "untrusted_host" {
				dlURL = "https://evil.example.com/" + assetName
			}
			_ = json.NewEncoder(w).Encode([]Release{{
				TagName: "v0.4.9",
				Assets: []Asset{
					{Name: assetName, BrowserDownloadURL: dlURL},
					{Name: "SHA256SUMS", BrowserDownloadURL: serverURL + "/dl/SHA256SUMS"},
				},
			}})
		case "/dl/" + assetName:
			_, _ = w.Write([]byte("tampered-payload"))
		case "/dl/SHA256SUMS":
			_, _ = fmt.Fprintf(w, "%s  %s\n", strings.Repeat("a", 64), assetName)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL
	parsed, _ := url.Parse(serverURL)

	tmpDir := t.TempDir()
	exePath := filepath.Join(tmpDir, "connector")
	_ = os.WriteFile(exePath, origBytes, 0o755)

	svc := New(Options{
		CurrentVersion:    "0.4.2",
		ExecutablePath:    exePath,
		Client:            srv.Client(),
		APIBase:           serverURL,
		AllowHTTPForTest:  true,
		ExtraAllowedHosts: []string{parsed.Hostname()},
	})

	// 1. Checksum mismatch must fail and leave original binary untouched
	badMode = "checksum"
	if _, err := svc.Apply(context.Background(), "v0.4.9"); err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("expected SHA-256 mismatch error, got %v", err)
	}
	afterMismatch, _ := os.ReadFile(exePath)
	if string(afterMismatch) != string(origBytes) {
		t.Fatalf("original binary was modified on checksum mismatch")
	}

	// 2. Untrusted download host must be rejected
	badMode = "untrusted_host"
	if _, err := svc.Apply(context.Background(), "v0.4.9"); err == nil || !strings.Contains(err.Error(), "untrusted download host") {
		t.Fatalf("expected untrusted host error, got %v", err)
	}
}

func TestStartApplyAsyncAndAPIRedirect(t *testing.T) {
	assetName, _ := AssetName(runtime.GOOS, runtime.GOARCH)
	origBytes := []byte("v0.4.2-orig")
	newBytes := []byte("v0.4.5-async-redirected")

	var serverURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/yibaiba/mcp-platform/releases":
			http.Redirect(w, r, serverURL+"/mirror/releases", http.StatusFound)
		case "/mirror/releases":
			_ = json.NewEncoder(w).Encode([]Release{{
				TagName: "v0.4.5",
				HTMLURL: "https://github.com/yibaiba/mcp-platform/releases/tag/v0.4.5",
				Assets: []Asset{
					{Name: assetName, BrowserDownloadURL: serverURL + "/dl/" + assetName},
					{Name: "SHA256SUMS", BrowserDownloadURL: serverURL + "/dl/SHA256SUMS"},
				},
			}})
		case "/dl/" + assetName:
			_, _ = w.Write(newBytes)
		case "/dl/SHA256SUMS":
			_, _ = fmt.Fprintf(w, "%s  %s\n", sha256Hex(newBytes), assetName)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL
	parsed, _ := url.Parse(serverURL)

	tmpDir := t.TempDir()
	exePath := filepath.Join(tmpDir, "connector")
	_ = os.WriteFile(exePath, origBytes, 0o755)

	// Simulate platformclient.New which disables redirects on the base client.
	baseClient := *srv.Client()
	baseClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

	svc := New(Options{
		CurrentVersion:    "0.4.2",
		ExecutablePath:    exePath,
		Client:            &baseClient,
		APIBase:           serverURL,
		AllowHTTPForTest:  true,
		ExtraAllowedHosts: []string{parsed.Hostname()},
	})

	// Check must follow safe redirect to allowed mirror host.
	st, err := svc.Check(context.Background(), true)
	if err != nil || !st.HasUpdate || st.LatestVersion != "v0.4.5" {
		t.Fatalf("Check across redirect failed: st=%+v err=%v", st, err)
	}

	// StartApply returns immediately with Updating=true and completes in background.
	started, err := svc.StartApply("v0.4.5")
	if err != nil || !started.Updating {
		t.Fatalf("StartApply failed: st=%+v err=%v", started, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cur := svc.Status()
		if !cur.Updating {
			if !cur.NeedRestart || cur.Error != "" {
				t.Fatalf("unexpected final async status: %+v", cur)
			}
			got, _ := os.ReadFile(exePath)
			if string(got) != string(newBytes) {
				t.Fatalf("expected %q, got %q", newBytes, got)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for async StartApply")
}

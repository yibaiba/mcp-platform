package local

import (
	"context"
	"mcplatform/connector/internal/local/model"
	"mcplatform/connector/internal/local/sources"
	"mcplatform/connector/internal/local/storage"
	"mcplatform/connector/internal/selfupdate"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUpdateActionsRejectRemoteCalls(t *testing.T) {
	dir := t.TempDir()
	fakeExe := filepath.Join(dir, "connector")
	if err := os.WriteFile(fakeExe, []byte("bin"), 0o755); err != nil {
		t.Fatalf("write exe: %v", err)
	}
	updater := selfupdate.New(selfupdate.Options{
		CurrentVersion: "0.4.3",
		ExecutablePath: fakeExe,
	})
	svc, err := New(context.Background(), Options{
		Store:     storage.Store{Dir: filepath.Join(dir, "state")},
		Locations: sources.Locations{Home: dir},
		Updater:   updater,
		Error:     func(error) {},
	})
	if err != nil {
		t.Fatalf("local.New: %v", err)
	}

	for _, action := range []string{"update.status", "update.check", "update.apply", "update.rollback", "update.restart"} {
		if _, err := svc.Execute(context.Background(), model.Request{Action: action}, true); err == nil || !strings.Contains(err.Error(), "this device") {
			t.Fatalf("expected remote %s to be rejected, got %v", action, err)
		}
	}

	res, err := svc.Execute(context.Background(), model.Request{Action: "update.status"}, false)
	if err != nil {
		t.Fatalf("local update.status failed: %v", err)
	}
	st, ok := res.(selfupdate.Status)
	if !ok || st.CurrentVersion != "0.4.3" || !st.CanSelfUpdate {
		t.Fatalf("unexpected local update status: %#v", res)
	}
}

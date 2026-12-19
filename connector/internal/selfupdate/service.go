package selfupdate

import (
	"context"
	"fmt"
	"mcplatform/connector/internal/network"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const checkCacheTTL = 15 * time.Minute

type Options struct {
	CurrentVersion    string
	ExecutablePath    string
	Client            *http.Client
	Network           *network.Store
	APIBase           string
	Repo              string
	GOOS              string
	GOARCH            string
	AllowHTTPForTest  bool
	ExtraAllowedHosts []string
	OnRestart         func()
}

type Status struct {
	CurrentVersion   string            `json:"currentVersion"`
	LatestVersion    string            `json:"latestVersion,omitempty"`
	HasUpdate        bool              `json:"hasUpdate"`
	CanSelfUpdate    bool              `json:"canSelfUpdate"`
	Reason           string            `json:"reason,omitempty"`
	HasBackup        bool              `json:"hasBackup"`
	BackupPath       string            `json:"backupPath,omitempty"`
	NeedRestart      bool              `json:"needRestart"`
	Updating         bool              `json:"updating"`
	Phase            string            `json:"phase"`
	TargetVersion    string            `json:"targetVersion,omitempty"`
	Error            string            `json:"error,omitempty"`
	ReleaseURL       string            `json:"releaseUrl,omitempty"`
	ReleaseNotes     string            `json:"releaseNotes,omitempty"`
	PublishedAt      string            `json:"publishedAt,omitempty"`
	CheckedAt        string            `json:"checkedAt,omitempty"`
	RollbackVersions []RollbackVersion `json:"rollbackVersions"`
}

type Service struct {
	opts Options

	mu         sync.Mutex
	opMu       sync.Mutex
	updating   bool
	phase      string
	targetVer  string
	lastErr    string
	needRest   bool
	cachedAt   time.Time
	releases   []Release
	lastStatus Status
}

func New(opts Options) *Service {
	if opts.CurrentVersion == "" {
		opts.CurrentVersion = "dev"
	}
	if opts.APIBase == "" {
		opts.APIBase = DefaultAPIBase
	}
	if opts.Repo == "" {
		opts.Repo = DefaultRepo
	}
	if opts.GOOS == "" {
		opts.GOOS = runtime.GOOS
	}
	if opts.GOARCH == "" {
		opts.GOARCH = runtime.GOARCH
	}
	if opts.Client == nil {
		opts.Client = &http.Client{Timeout: 2 * time.Minute, CheckRedirect: network.Redirect}
	}
	return &Service{
		opts:  opts,
		phase: "idle",
	}
}

func (s *Service) SetRestartHandler(fn func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.opts.OnRestart = fn
}

func (s *Service) resolveExecutable() (string, error) {
	if s.opts.ExecutablePath != "" {
		return s.opts.ExecutablePath, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	return exe, nil
}

func (s *Service) extraAllowedHosts() map[string]bool {
	hosts := map[string]bool{}
	for _, h := range s.opts.ExtraAllowedHosts {
		if trimmed := strings.ToLower(strings.TrimSpace(h)); trimmed != "" {
			hosts[trimmed] = true
		}
	}
	if s.opts.Network != nil {
		cfg, _ := s.opts.Network.Snapshot()
		for _, raw := range []string{cfg.GitHubAPI, cfg.GitHubDownload} {
			if raw == "" {
				continue
			}
			sample := strings.NewReplacer("{url}", "https://github.com/a/b", "{encodedUrl}", "https%3A%2F%2Fgithub.com%2Fa%2Fb").Replace(raw)
			if u, err := url.Parse(sample); err == nil && u.Hostname() != "" {
				hosts[strings.ToLower(u.Hostname())] = true
			}
		}
	}
	return hosts
}

func (s *Service) hardenedClient(extraHosts map[string]bool) *http.Client {
	base := *s.opts.Client
	if base.Timeout == 0 {
		base.Timeout = 5 * time.Minute
	}
	base.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if err := network.Redirect(req, via); err != nil {
			return err
		}
		if _, err := validateDownloadURL(req.URL.String(), extraHosts, s.opts.AllowHTTPForTest); err != nil {
			return fmt.Errorf("redirect target rejected: %w", err)
		}
		return nil
	}
	return &base
}

func (s *Service) capability() (bool, string, string, bool) {
	exe, err := s.resolveExecutable()
	if err != nil {
		return false, fmt.Sprintf("无法解析当前可执行文件路径: %v", err), "", false
	}
	backupPath := exe + ".backup"
	_, backupErr := os.Stat(backupPath)
	hasBackup := backupErr == nil
	if _, err := AssetName(s.opts.GOOS, s.opts.GOARCH); err != nil {
		return false, err.Error(), backupPath, hasBackup
	}
	writable, reason := checkExecutableWritable(exe)
	return writable, reason, backupPath, hasBackup
}

// Status returns the current known update status without making network calls.
func (s *Service) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buildStatusLocked()
}

func (s *Service) buildStatusLocked() Status {
	canUpdate, reason, backupPath, hasBackup := s.capability()
	st := s.lastStatus
	st.CurrentVersion = s.opts.CurrentVersion
	st.CanSelfUpdate = canUpdate
	st.Reason = reason
	st.HasBackup = hasBackup
	if hasBackup {
		st.BackupPath = backupPath
	} else {
		st.BackupPath = ""
	}
	st.NeedRestart = s.needRest
	st.Updating = s.updating
	st.Phase = s.phase
	st.TargetVersion = s.targetVer
	st.Error = s.lastErr
	if st.RollbackVersions == nil {
		st.RollbackVersions = []RollbackVersion{}
	}
	return st
}

// Check queries GitHub Releases (with 15m cache unless force=true) and computes update & rollback options.
func (s *Service) Check(ctx context.Context, force bool) (Status, error) {
	s.mu.Lock()
	if !force && !s.cachedAt.IsZero() && time.Since(s.cachedAt) < checkCacheTTL {
		st := s.buildStatusLocked()
		s.mu.Unlock()
		return st, nil
	}
	s.mu.Unlock()

	apiClient := s.hardenedClient(s.extraAllowedHosts())
	stable, err := fetchStableReleases(ctx, apiClient, s.opts.APIBase, s.opts.Repo)
	if err != nil {
		s.mu.Lock()
		s.lastErr = err.Error()
		st := s.buildStatusLocked()
		s.mu.Unlock()
		return st, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.releases = stable
	s.cachedAt = time.Now().UTC()
	s.lastErr = ""

	curVer, hasCur := parseSemver(s.opts.CurrentVersion)
	st := Status{
		CurrentVersion:   s.opts.CurrentVersion,
		CheckedAt:        s.cachedAt.Format(time.RFC3339),
		RollbackVersions: selectRollbackVersions(s.opts.CurrentVersion, stable, 3),
	}
	if len(stable) > 0 {
		latest := stable[0]
		st.LatestVersion = latest.TagName
		st.ReleaseURL = latest.HTMLURL
		st.ReleaseNotes = latest.Body
		st.PublishedAt = latest.PublishedAt
		if latestVer, ok := parseSemver(latest.TagName); ok && hasCur {
			st.HasUpdate = compareSemver(latestVer, curVer) > 0
		}
	}
	s.lastStatus = st
	return s.buildStatusLocked(), nil
}

// Apply synchronously downloads, verifies SHA-256, and atomically replaces the current binary (used by CLI).
func (s *Service) Apply(ctx context.Context, targetVersion string) (Status, error) {
	if !s.opMu.TryLock() {
		return s.Status(), fmt.Errorf("another self-update or rollback operation is already running")
	}
	defer s.opMu.Unlock()
	return s.installReleaseLocked(ctx, targetVersion, false)
}

// StartApply detaches download/verify/swap into a background goroutine so local HTTP timeouts never abort it.
func (s *Service) StartApply(targetVersion string) (Status, error) {
	if !s.opMu.TryLock() {
		return s.Status(), fmt.Errorf("another self-update or rollback operation is already running")
	}
	if exe, err := s.resolveExecutable(); err != nil {
		s.opMu.Unlock()
		return s.Status(), err
	} else if ok, reason := checkExecutableWritable(exe); !ok {
		s.opMu.Unlock()
		return s.Status(), fmt.Errorf("%s", reason)
	}
	s.setPhase("checking", targetVersion, true, "")
	st := s.Status()
	go func() {
		defer s.opMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		_, _ = s.installReleaseLocked(ctx, targetVersion, false)
	}()
	return st, nil
}

// Rollback synchronously restores local .backup (when targetVersion == "") or downloads an older release (CLI).
func (s *Service) Rollback(ctx context.Context, targetVersion string) (Status, error) {
	if !s.opMu.TryLock() {
		return s.Status(), fmt.Errorf("another self-update or rollback operation is already running")
	}
	defer s.opMu.Unlock()
	if strings.TrimSpace(targetVersion) == "" {
		return s.rollbackFromBackupLocked()
	}
	return s.installReleaseLocked(ctx, targetVersion, true)
}

// StartRollback runs offline .backup restore or historical release rollback asynchronously for local UI callers.
func (s *Service) StartRollback(targetVersion string) (Status, error) {
	if !s.opMu.TryLock() {
		return s.Status(), fmt.Errorf("another self-update or rollback operation is already running")
	}
	if exe, err := s.resolveExecutable(); err != nil {
		s.opMu.Unlock()
		return s.Status(), err
	} else if ok, reason := checkExecutableWritable(exe); !ok {
		s.opMu.Unlock()
		return s.Status(), fmt.Errorf("%s", reason)
	}
	phase := "rollback"
	target := "backup"
	if strings.TrimSpace(targetVersion) != "" {
		phase = "checking"
		target = strings.TrimSpace(targetVersion)
	}
	s.setPhase(phase, target, true, "")
	st := s.Status()
	go func() {
		defer s.opMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		if strings.TrimSpace(targetVersion) == "" {
			_, _ = s.rollbackFromBackupLocked()
		} else {
			_, _ = s.installReleaseLocked(ctx, targetVersion, true)
		}
	}()
	return st, nil
}

func (s *Service) rollbackFromBackupLocked() (Status, error) {
	s.mu.Lock()
	s.updating = true
	s.phase = "rollback"
	s.targetVer = "backup"
	s.lastErr = ""
	s.mu.Unlock()

	exe, err := s.resolveExecutable()
	if err == nil {
		if ok, reason := checkExecutableWritable(exe); !ok {
			err = fmt.Errorf("%s", reason)
		}
	}
	if err == nil {
		_, err = restoreBackup(exe)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.updating = false
	if err != nil {
		s.phase = "failed"
		s.lastErr = err.Error()
		return s.buildStatusLocked(), err
	}
	s.phase = "need_restart"
	s.needRest = true
	s.lastErr = ""
	return s.buildStatusLocked(), nil
}

func (s *Service) installReleaseLocked(ctx context.Context, targetVersion string, rollback bool) (Status, error) {
	exe, err := s.resolveExecutable()
	if err != nil {
		return s.fail(err)
	}
	if ok, reason := checkExecutableWritable(exe); !ok {
		return s.fail(fmt.Errorf("%s", reason))
	}
	assetName, err := AssetName(s.opts.GOOS, s.opts.GOARCH)
	if err != nil {
		return s.fail(err)
	}

	s.setPhase("checking", targetVersion, true, "")

	extraHosts := s.extraAllowedHosts()
	dlClient := s.hardenedClient(extraHosts)

	stable, err := fetchStableReleases(ctx, dlClient, s.opts.APIBase, s.opts.Repo)
	if err != nil {
		return s.fail(err)
	}
	if len(stable) == 0 {
		return s.fail(fmt.Errorf("no stable GitHub releases available"))
	}

	var chosen *Release
	if strings.TrimSpace(targetVersion) == "" {
		chosen = &stable[0]
	} else {
		norm, normErr := normalizeTag(targetVersion)
		if normErr != nil {
			return s.fail(normErr)
		}
		for i := range stable {
			if stable[i].TagName == norm {
				chosen = &stable[i]
				break
			}
		}
		if chosen == nil {
			return s.fail(fmt.Errorf("release %s was not found in stable GitHub Releases", norm))
		}
	}

	if rollback {
		if curVer, ok := parseSemver(s.opts.CurrentVersion); ok {
			if tgtVer, ok2 := parseSemver(chosen.TagName); ok2 && compareSemver(tgtVer, curVer) >= 0 {
				return s.fail(fmt.Errorf("rollback target %s must be older than current version %s", chosen.TagName, s.opts.CurrentVersion))
			}
		}
	}

	binaryAsset, ok := findAsset(*chosen, assetName)
	if !ok {
		return s.fail(fmt.Errorf("release %s does not include binary asset %s", chosen.TagName, assetName))
	}
	checksumAsset, ok := findAsset(*chosen, "SHA256SUMS")
	if !ok {
		return s.fail(fmt.Errorf("release %s does not include mandatory SHA256SUMS asset", chosen.TagName))
	}

	s.setPhase("verifying_checksums", chosen.TagName, true, "")
	expectedSHA, err := fetchExpectedSHA256(ctx, dlClient, checksumAsset.BrowserDownloadURL, assetName, extraHosts, s.opts.AllowHTTPForTest)
	if err != nil {
		return s.fail(err)
	}

	s.setPhase("downloading", chosen.TagName, true, "")
	stagedPath, err := downloadAndVerify(ctx, dlClient, binaryAsset.BrowserDownloadURL, expectedSHA, filepath.Dir(exe), extraHosts, s.opts.AllowHTTPForTest)
	if err != nil {
		return s.fail(err)
	}

	s.setPhase("replacing", chosen.TagName, true, "")
	if _, err := atomicReplace(exe, stagedPath); err != nil {
		_ = os.Remove(stagedPath)
		return s.fail(err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.releases = stable
	s.cachedAt = time.Now().UTC()
	s.updating = false
	s.phase = "need_restart"
	s.targetVer = chosen.TagName
	s.needRest = true
	s.lastErr = ""
	return s.buildStatusLocked(), nil
}

// Restart triggers the configured graceful shutdown/restart callback after 500ms.
func (s *Service) Restart() error {
	s.mu.Lock()
	if s.updating {
		s.mu.Unlock()
		return fmt.Errorf("cannot restart while an update is in progress")
	}
	handler := s.opts.OnRestart
	s.mu.Unlock()

	if handler == nil {
		return fmt.Errorf("restart handler is not configured; please restart the connector manually")
	}
	go func() {
		time.Sleep(500 * time.Millisecond)
		handler()
	}()
	return nil
}

func (s *Service) setPhase(phase, target string, updating bool, errMsg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.phase = phase
	s.targetVer = target
	s.updating = updating
	s.lastErr = errMsg
}

func (s *Service) fail(err error) (Status, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updating = false
	s.phase = "failed"
	s.lastErr = err.Error()
	return s.buildStatusLocked(), err
}

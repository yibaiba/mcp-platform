// Package selfupdate implements verified, atomic binary self-update and rollback for the Go connector.
package selfupdate

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

const (
	DefaultRepo    = "yibaiba/mcp-platform"
	DefaultAPIBase = "https://api.github.com"
	maxAPIBytes    = 4 << 20 // 4 MiB
)

var strictSemver = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)$`)

type Asset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size"`
}

type Release struct {
	TagName     string  `json:"tag_name"`
	Draft       bool    `json:"draft"`
	Prerelease  bool    `json:"prerelease"`
	PublishedAt string  `json:"published_at"`
	Body        string  `json:"body"`
	HTMLURL     string  `json:"html_url"`
	Assets      []Asset `json:"assets"`
}

type RollbackVersion struct {
	Version     string `json:"version"`
	PublishedAt string `json:"publishedAt,omitempty"`
	HTMLURL     string `json:"htmlUrl"`
}

type semver struct {
	major, minor, patch int
}

func parseSemver(raw string) (semver, bool) {
	m := strictSemver.FindStringSubmatch(strings.TrimSpace(raw))
	if m == nil {
		return semver{}, false
	}
	maj, err1 := strconv.Atoi(m[1])
	min, err2 := strconv.Atoi(m[2])
	pat, err3 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return semver{}, false
	}
	return semver{major: maj, minor: min, patch: pat}, true
}

func compareSemver(a, b semver) int {
	if a.major != b.major {
		if a.major < b.major {
			return -1
		}
		return 1
	}
	if a.minor != b.minor {
		if a.minor < b.minor {
			return -1
		}
		return 1
	}
	if a.patch != b.patch {
		if a.patch < b.patch {
			return -1
		}
		return 1
	}
	return 0
}

func normalizeTag(raw string) (string, error) {
	v, ok := parseSemver(raw)
	if !ok {
		return "", fmt.Errorf("invalid release version %q (expected vX.Y.Z)", raw)
	}
	return fmt.Sprintf("v%d.%d.%d", v.major, v.minor, v.patch), nil
}

// AssetName returns the expected CLI binary filename on GitHub Releases for the given target.
func AssetName(goos, goarch string) (string, error) {
	if goos == "" {
		goos = runtime.GOOS
	}
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	switch goos {
	case "linux", "darwin", "windows":
	default:
		return "", fmt.Errorf("unsupported operating system for binary self-update: %s", goos)
	}
	switch goarch {
	case "amd64", "arm64":
	default:
		return "", fmt.Errorf("unsupported architecture for binary self-update: %s", goarch)
	}
	name := fmt.Sprintf("connector-%s-%s", goos, goarch)
	if goos == "windows" {
		name += ".exe"
	}
	return name, nil
}

func findAsset(release Release, name string) (Asset, bool) {
	for _, asset := range release.Assets {
		if asset.Name == name {
			return asset, true
		}
	}
	return Asset{}, false
}

func fetchStableReleases(ctx context.Context, client *http.Client, apiBase, repo string) ([]Release, error) {
	if apiBase == "" {
		apiBase = DefaultAPIBase
	}
	if repo == "" {
		repo = DefaultRepo
	}
	endpoint := strings.TrimRight(apiBase, "/") + "/repos/" + repo + "/releases?per_page=20"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "mcp-platform-connector")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch GitHub releases failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusForbidden && resp.Header.Get("X-RateLimit-Remaining") == "0" {
		return nil, fmt.Errorf("GitHub API rate limit exceeded; configure a GitHub API token or mirror in network settings")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GitHub releases API returned HTTP %d", resp.StatusCode)
	}
	var all []Release
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAPIBytes)).Decode(&all); err != nil {
		return nil, fmt.Errorf("decode GitHub releases response: %w", err)
	}
	stable := make([]Release, 0, len(all))
	for _, r := range all {
		if r.Draft || r.Prerelease {
			continue
		}
		if _, ok := parseSemver(r.TagName); !ok {
			continue
		}
		stable = append(stable, r)
	}
	sort.Slice(stable, func(i, j int) bool {
		vi, _ := parseSemver(stable[i].TagName)
		vj, _ := parseSemver(stable[j].TagName)
		return compareSemver(vi, vj) > 0
	})
	return stable, nil
}

func selectRollbackVersions(currentVersion string, stable []Release, limit int) []RollbackVersion {
	if limit <= 0 {
		limit = 3
	}
	cur, hasCur := parseSemver(currentVersion)
	out := make([]RollbackVersion, 0, limit)
	for _, r := range stable {
		v, ok := parseSemver(r.TagName)
		if !ok {
			continue
		}
		if hasCur && compareSemver(v, cur) >= 0 {
			continue
		}
		out = append(out, RollbackVersion{
			Version:     r.TagName,
			PublishedAt: r.PublishedAt,
			HTMLURL:     r.HTMLURL,
		})
		if len(out) >= limit {
			break
		}
	}
	return out
}

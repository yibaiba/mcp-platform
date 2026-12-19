package selfupdate

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

const (
	maxBinaryBytes   = 128 << 20 // 128 MiB
	maxChecksumBytes = 1 << 20   // 1 MiB
)

var defaultTrustedHosts = map[string]bool{
	"api.github.com":                       true,
	"github.com":                           true,
	"objects.githubusercontent.com":        true,
	"release-assets.githubusercontent.com": true,
	"github-releases.githubusercontent.com": true,
	"raw.githubusercontent.com":            true,
}

func validateDownloadURL(raw string, extraAllowedHosts map[string]bool, allowHTTP bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, fmt.Errorf("invalid download URL: %w", err)
	}
	if u.User != nil {
		return nil, fmt.Errorf("download URL must not contain embedded credentials")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && !(allowHTTP && scheme == "http") {
		return nil, fmt.Errorf("untrusted download scheme %q (HTTPS required)", u.Scheme)
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return nil, fmt.Errorf("download URL missing host")
	}
	if defaultTrustedHosts[host] || extraAllowedHosts[host] {
		return u, nil
	}
	return nil, fmt.Errorf("untrusted download host %q", host)
}

func parseChecksums(r io.Reader) (map[string]string, error) {
	sums := map[string]string{}
	scanner := bufio.NewScanner(io.LimitReader(r, maxChecksumBytes))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		digest := strings.ToLower(fields[0])
		if len(digest) != 64 {
			continue
		}
		if _, err := hex.DecodeString(digest); err != nil {
			continue
		}
		name := strings.TrimPrefix(fields[len(fields)-1], "*")
		name = filepath.Base(name)
		sums[name] = digest
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return sums, nil
}

func fetchExpectedSHA256(
	ctx context.Context,
	client *http.Client,
	checksumURL string,
	assetName string,
	extraAllowedHosts map[string]bool,
	allowHTTP bool,
) (string, error) {
	if _, err := validateDownloadURL(checksumURL, extraAllowedHosts, allowHTTP); err != nil {
		return "", fmt.Errorf("checksum URL rejected: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, checksumURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "mcp-platform-connector")
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("download SHA256SUMS failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download SHA256SUMS returned HTTP %d", resp.StatusCode)
	}
	sums, err := parseChecksums(resp.Body)
	if err != nil {
		return "", fmt.Errorf("parse SHA256SUMS failed: %w", err)
	}
	expected, ok := sums[assetName]
	if !ok {
		return "", fmt.Errorf("SHA256SUMS does not contain checksum for %s", assetName)
	}
	return expected, nil
}

// downloadAndVerify streams the binary into a temp file inside targetDir, enforcing maxBinaryBytes and SHA-256.
func downloadAndVerify(
	ctx context.Context,
	client *http.Client,
	downloadURL string,
	expectedSHA256 string,
	targetDir string,
	extraAllowedHosts map[string]bool,
	allowHTTP bool,
) (string, error) {
	if _, err := validateDownloadURL(downloadURL, extraAllowedHosts, allowHTTP); err != nil {
		return "", fmt.Errorf("binary download URL rejected: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "mcp-platform-connector")
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("download binary failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download binary returned HTTP %d", resp.StatusCode)
	}

	tmp, err := os.CreateTemp(targetDir, ".connector-update-*")
	if err != nil {
		return "", fmt.Errorf("create staging file in %s: %w", targetDir, err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	limited := io.LimitReader(resp.Body, maxBinaryBytes+1)
	written, err := io.Copy(io.MultiWriter(tmp, hasher), limited)
	if err != nil {
		_ = tmp.Close()
		return "", fmt.Errorf("write staging binary: %w", err)
	}
	if written == 0 {
		_ = tmp.Close()
		return "", fmt.Errorf("downloaded binary is empty")
	}
	if written > maxBinaryBytes {
		_ = tmp.Close()
		return "", fmt.Errorf("downloaded binary exceeds %d bytes safety cap", maxBinaryBytes)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return "", fmt.Errorf("sync staging binary: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return "", fmt.Errorf("close staging binary: %w", err)
	}

	actual := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(actual, strings.TrimSpace(expectedSHA256)) {
		return "", fmt.Errorf("SHA-256 checksum mismatch: expected %s, got %s", expectedSHA256, actual)
	}
	cleanup = false
	return tmpPath, nil
}

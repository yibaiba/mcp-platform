package bundles

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mcplatform/connector/internal/files"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
)

var hashPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

const (
	maxArchiveBytes        = 50 << 20
	maxBundleEntries       = 2000
	maxEntryBytes          = 20 << 20
	maxTotalExtractedBytes = 100 << 20
)

type Store struct {
	Dir string
	mu  sync.Mutex
}
type Install struct {
	SHA256         string            `json:"sha256"`
	Archive        string            `json:"archive"`
	OperationID    string            `json:"operationId"`
	Revision       string            `json:"revision,omitempty"`
	Config         json.RawMessage   `json:"config,omitempty"`
	RuntimeCommand string            `json:"runtimeCommand,omitempty"`
	RuntimeEnv     map[string]string `json:"runtimeEnv,omitempty"`
}

func (s *Store) Environment(hash string) (any, error) {
	if !hashPattern.MatchString(hash) {
		return nil, fmt.Errorf("invalid bundle digest")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	platform := runtime.GOOS
	if platform == "windows" {
		platform = "win32"
	}
	revision, err := s.configurationRevision(hash)
	if err != nil {
		return nil, err
	}
	return map[string]string{"platform": platform, "home": home, "root": filepath.Join(s.Dir, "packages", hash), "configurationRevision": revision}, nil
}
func (s *Store) Install(raw json.RawMessage) (any, error) {
	return s.InstallContext(context.Background(), raw)
}
func (s *Store) InstallContext(ctx context.Context, raw json.RawMessage) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var input Install
	if err := json.Unmarshal(raw, &input); err != nil {
		return nil, err
	}
	if !hashPattern.MatchString(input.SHA256) || input.OperationID == "" {
		return nil, fmt.Errorf("bundle digest and operationId are required")
	}
	if base64.StdEncoding.DecodedLen(len(input.Archive)) > maxArchiveBytes {
		return nil, fmt.Errorf("bundle archive exceeds size limit")
	}
	data, err := base64.StdEncoding.Strict().DecodeString(input.Archive)
	if err != nil {
		return nil, err
	}
	if len(data) > maxArchiveBytes {
		return nil, fmt.Errorf("bundle archive exceeds size limit")
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != input.SHA256 {
		return nil, fmt.Errorf("bundle checksum mismatch")
	}
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	root := filepath.Join(s.Dir, "packages")
	if err = os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	target := filepath.Join(root, input.SHA256)
	stage, err := os.MkdirTemp(root, ".stage-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(stage)
	if err = extract(archive, stage); err != nil {
		return nil, err
	}
	if _, err = os.Lstat(target); err == nil {
		if err = verify(archive, target); err != nil {
			return nil, err
		}
	} else if os.IsNotExist(err) {
		if err = os.Rename(stage, target); err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}
	if len(input.Config) > 0 || input.RuntimeCommand != "" {
		if err = s.checkRuntime(ctx, input); err != nil {
			return nil, err
		}
	}
	if len(input.Config) > 0 {
		if err = s.saveConfiguration(input); err != nil {
			return nil, err
		}
	}
	return map[string]any{"installed": true, "sha256": input.SHA256, "root": target}, nil
}
func extract(archive *zip.Reader, root string) error {
	if len(archive.File) > maxBundleEntries {
		return fmt.Errorf("archive entry count exceeds limit")
	}
	seen := map[string]bool{}
	var total int64
	for _, entry := range archive.File {
		path, err := files.SafePath(root, strings.TrimSuffix(entry.Name, "/"))
		if err != nil {
			return err
		}
		key := strings.ToLower(path)
		if seen[key] {
			return fmt.Errorf("duplicate archive entry")
		}
		seen[key] = true
		if entry.Mode()&os.ModeSymlink != 0 || (!entry.Mode().IsRegular() && !entry.FileInfo().IsDir()) {
			return fmt.Errorf("archive links and special files are unsupported")
		}
		if entry.FileInfo().IsDir() {
			if err = os.MkdirAll(path, 0700); err != nil {
				return err
			}
			continue
		}
		if entry.UncompressedSize64 > maxEntryBytes {
			return fmt.Errorf("archive entry exceeds size limit")
		}
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		remaining := maxTotalExtractedBytes - total
		if remaining < 0 {
			return fmt.Errorf("archive extracted size exceeds limit")
		}
		limit := int64(maxEntryBytes)
		if remaining < limit {
			limit = remaining
		}
		written, err := writeEntry(entry, path, limit)
		if err != nil {
			return err
		}
		total += written
	}
	if _, err := os.Stat(filepath.Join(root, "manifest.json")); err != nil {
		return fmt.Errorf("manifest.json missing")
	}
	return nil
}
func writeEntry(entry *zip.File, path string, limit int64) (int64, error) {
	reader, err := entry.Open()
	if err != nil {
		return 0, err
	}
	defer reader.Close()
	mode := os.FileMode(0600)
	if entry.Mode()&0111 != 0 {
		mode = 0700
	}
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return 0, err
	}
	written, copyErr := io.Copy(out, io.LimitReader(reader, limit+1))
	syncErr := out.Sync()
	closeErr := out.Close()
	if copyErr != nil {
		return 0, copyErr
	}
	if written > limit {
		return 0, fmt.Errorf("archive extracted size exceeds limit")
	}
	if syncErr != nil {
		return 0, syncErr
	}
	return written, closeErr
}
func verify(archive *zip.Reader, root string) error {
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() {
		return fmt.Errorf("bundle directory changed")
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return err
	}
	for _, entry := range archive.File {
		if entry.FileInfo().IsDir() {
			continue
		}
		path, err := files.SafePath(root, strings.TrimSuffix(entry.Name, "/"))
		if err != nil {
			return err
		}
		real, err := filepath.EvalSymlinks(path)
		if err != nil || real != path {
			return fmt.Errorf("installed bundle path changed")
		}
		actualHash, actualSize, err := hashFile(path, maxEntryBytes)
		if err != nil {
			return err
		}
		reader, err := entry.Open()
		if err != nil {
			return err
		}
		expectedHash, expectedSize, readErr := hashReader(reader, maxEntryBytes)
		reader.Close()
		if readErr != nil {
			return readErr
		}
		if actualSize != expectedSize || actualHash != expectedHash {
			return fmt.Errorf("installed bundle was modified")
		}
	}
	return nil
}
func hashFile(path string, limit int64) ([sha256.Size]byte, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return [sha256.Size]byte{}, 0, err
	}
	defer f.Close()
	return hashReader(f, limit)
}
func hashReader(r io.Reader, limit int64) ([sha256.Size]byte, int64, error) {
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(r, limit+1))
	if err != nil {
		return [sha256.Size]byte{}, 0, err
	}
	if n > limit {
		return [sha256.Size]byte{}, 0, fmt.Errorf("bundle entry exceeds size limit")
	}
	var sum [sha256.Size]byte
	copy(sum[:], h.Sum(nil))
	return sum, n, nil
}

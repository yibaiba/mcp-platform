//go:build !windows

package selfupdate

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func checkExecutableWritable(exePath string) (bool, string) {
	if strings.Contains(exePath, ".app/Contents/MacOS/") {
		return false, "macOS 桌面应用包（.app）请下载官方 .dmg / .pkg 安装包完成升级"
	}
	dir := filepath.Dir(exePath)
	probe, err := os.CreateTemp(dir, ".connector-writecheck-*")
	if err != nil {
		return false, fmt.Sprintf("当前目录 %s 无写入权限，请使用包管理器或管理员权限升级", dir)
	}
	name := probe.Name()
	_ = probe.Close()
	_ = os.Remove(name)
	return true, ""
}

// atomicReplace swaps exePath with stagedPath on the same filesystem, preserving exePath.backup.
func atomicReplace(exePath, stagedPath string) (string, error) {
	info, err := os.Stat(exePath)
	if err != nil {
		return "", fmt.Errorf("stat current executable: %w", err)
	}
	mode := info.Mode().Perm()
	if mode == 0 {
		mode = 0o755
	}
	if err := os.Chmod(stagedPath, mode); err != nil {
		return "", fmt.Errorf("chmod staged executable: %w", err)
	}

	backupPath := exePath + ".backup"
	_ = os.Remove(backupPath)

	if err := os.Rename(exePath, backupPath); err != nil {
		return "", fmt.Errorf("backup current executable: %w", err)
	}
	if err := os.Rename(stagedPath, exePath); err != nil {
		// Auto-restore backup so the host is never left without a working binary.
		if restoreErr := os.Rename(backupPath, exePath); restoreErr != nil {
			return "", fmt.Errorf("install staged binary failed (%v) and restore backup failed (%v)", err, restoreErr)
		}
		return "", fmt.Errorf("install staged binary failed (restored previous binary): %w", err)
	}
	return backupPath, nil
}

// restoreBackup atomically swaps exePath.backup back into exePath.
func restoreBackup(exePath string) (string, error) {
	backupPath := exePath + ".backup"
	if _, err := os.Stat(backupPath); err != nil {
		return "", fmt.Errorf("no local backup found at %s", backupPath)
	}
	failedPath := exePath + ".failed"
	_ = os.Remove(failedPath)
	if err := os.Rename(exePath, failedPath); err != nil {
		return "", fmt.Errorf("move current binary aside: %w", err)
	}
	if err := os.Rename(backupPath, exePath); err != nil {
		_ = os.Rename(failedPath, exePath)
		return "", fmt.Errorf("restore backup failed: %w", err)
	}
	_ = os.Remove(failedPath)
	return backupPath, nil
}

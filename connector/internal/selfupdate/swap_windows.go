//go:build windows

package selfupdate

import (
	"fmt"
	"os"
	"path/filepath"
)

func checkExecutableWritable(exePath string) (bool, string) {
	dir := filepath.Dir(exePath)
	probe, err := os.CreateTemp(dir, ".connector-writecheck-*")
	if err != nil {
		return false, fmt.Sprintf("当前目录 %s 无写入权限，请以管理员身份或使用官方 Windows 安装包升级", dir)
	}
	name := probe.Name()
	_ = probe.Close()
	_ = os.Remove(name)
	return true, ""
}

// atomicReplace safely swaps a running Windows .exe by renaming it to .backup first
// (Windows allows renaming a running executable even though unlinking it is disallowed).
func atomicReplace(exePath, stagedPath string) (string, error) {
	backupPath := exePath + ".backup"
	staleOld := exePath + ".backup.old"
	_ = os.Remove(staleOld)
	if _, err := os.Stat(backupPath); err == nil {
		_ = os.Rename(backupPath, staleOld)
		_ = os.Remove(staleOld)
	}

	if err := os.Rename(exePath, backupPath); err != nil {
		return "", fmt.Errorf("backup current executable: %w", err)
	}
	if err := os.Rename(stagedPath, exePath); err != nil {
		if restoreErr := os.Rename(backupPath, exePath); restoreErr != nil {
			return "", fmt.Errorf("install staged binary failed (%v) and restore backup failed (%v)", err, restoreErr)
		}
		return "", fmt.Errorf("install staged binary failed (restored previous binary): %w", err)
	}
	return backupPath, nil
}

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

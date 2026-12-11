package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	// ShellConfigSchemaVersion is the current schema version of shell.json.
	ShellConfigSchemaVersion = 1

	// ShellConfigFilename stores the bootstrap DSH_HOME pointer outside $DSH_HOME
	// so changing the data directory avoids the chicken-and-egg problem.
	ShellConfigFilename = "shell.json"

	// DSHHomeSourceCLI indicates --dsh-home CLI flag determined DSH_HOME.
	DSHHomeSourceCLI = "cli"
	// DSHHomeSourceEnv indicates DSH_HOME environment variable determined DSH_HOME.
	DSHHomeSourceEnv = "env"
	// DSHHomeSourceShellConfig indicates shell.json determined DSH_HOME.
	DSHHomeSourceShellConfig = "shell-config"
	// DSHHomeSourceDefault indicates the fallback ~/.dsh path is active.
	DSHHomeSourceDefault = "default"
)

// ShellConfig persists shell-level bootstrap settings outside $DSH_HOME.
type ShellConfig struct {
	SchemaVersion int    `json:"schemaVersion"`
	DSHHome       string `json:"dshHome,omitempty"`
}

// userConfigDirFunc is overridden in tests so unit tests never touch the host's
// real user config directory.
var userConfigDirFunc = os.UserConfigDir

// SanitizeAppID turns an application ID into a safe single directory name.
func SanitizeAppID(appID string) string {
	trimmed := strings.TrimSpace(appID)
	if trimmed == "" {
		return "io.github.dsh-sora.app"
	}
	var b strings.Builder
	b.Grow(len(trimmed))
	for _, r := range trimmed {
		switch {
		case r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z',
			r >= '0' && r <= '9',
			r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), ".")
	if out == "" || out == "." || out == ".." {
		return "io.github.dsh-sora.app"
	}
	return out
}

// ShellConfigDir returns `os.UserConfigDir()/<sanitize(appID)>`.
func ShellConfigDir(appID string) (string, error) {
	base, err := userConfigDirFunc()
	if err != nil {
		return "", fmt.Errorf("resolve user config dir: %w", err)
	}
	base = strings.TrimSpace(base)
	if base == "" {
		return "", errors.New("resolve user config dir: empty path")
	}
	return filepath.Join(base, SanitizeAppID(appID)), nil
}

// ShellConfigPath returns `os.UserConfigDir()/<sanitize(appID)>/shell.json`.
func ShellConfigPath(appID string) (string, error) {
	dir, err := ShellConfigDir(appID)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, ShellConfigFilename), nil
}

// LoadShellConfig reads shell.json for the given appID.
// Returns (ShellConfig{}, false, nil) when shell.json does not exist.
func LoadShellConfig(appID string) (ShellConfig, bool, error) {
	base, err := userConfigDirFunc()
	if err != nil {
		return ShellConfig{}, false, fmt.Errorf("resolve user config dir: %w", err)
	}
	cfgPath := filepath.Join(base, SanitizeAppID(appID), ShellConfigFilename)
	return loadShellConfigFromBase(base, cfgPath)
}

func loadShellConfigFromBase(baseDir, cfgPath string) (ShellConfig, bool, error) {
	if err := verifyNoSymlinksUnderBase(baseDir, cfgPath); err != nil {
		return ShellConfig{}, false, err
	}
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ShellConfig{}, false, nil
		}
		return ShellConfig{}, false, fmt.Errorf("read %s: %w", cfgPath, err)
	}
	var sc ShellConfig
	if err := json.Unmarshal(raw, &sc); err != nil {
		return ShellConfig{}, false, fmt.Errorf("parse %s: %w", cfgPath, err)
	}
	return sc, true, nil
}

// SaveShellConfig atomically persists shell.json with mode 0600 + fsync + os.Rename,
// rejecting any symlink in the parent directory chain or target file.
func SaveShellConfig(appID string, sc ShellConfig) error {
	base, err := userConfigDirFunc()
	if err != nil {
		return fmt.Errorf("resolve user config dir: %w", err)
	}
	cfgPath := filepath.Join(base, SanitizeAppID(appID), ShellConfigFilename)
	return saveShellConfigToBase(base, cfgPath, sc)
}

func saveShellConfigToBase(baseDir, cfgPath string, sc ShellConfig) error {
	if sc.SchemaVersion <= 0 {
		sc.SchemaVersion = ShellConfigSchemaVersion
	}
	if sc.DSHHome != "" {
		abs, err := filepath.Abs(strings.TrimSpace(sc.DSHHome))
		if err != nil {
			return fmt.Errorf("resolve dshHome path: %w", err)
		}
		sc.DSHHome = abs
	}

	if err := verifyNoSymlinksUnderBase(baseDir, cfgPath); err != nil {
		return err
	}

	parentDir := filepath.Dir(cfgPath)
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return fmt.Errorf("create shell config directory %s: %w", parentDir, err)
	}
	// Re-verify after MkdirAll to guard against TOCTOU symlink swaps.
	if err := verifyNoSymlinksUnderBase(baseDir, cfgPath); err != nil {
		return err
	}

	payload, err := json.MarshalIndent(sc, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal shell config: %w", err)
	}
	payload = append(payload, '\n')

	tmpFile, err := os.CreateTemp(parentDir, ".shell-*.json.tmp")
	if err != nil {
		return fmt.Errorf("create temp shell config: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if runtime.GOOS != "windows" {
		if err := tmpFile.Chmod(0o600); err != nil {
			_ = tmpFile.Close()
			return fmt.Errorf("chmod temp shell config: %w", err)
		}
	}
	if _, err := tmpFile.Write(payload); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write temp shell config: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("fsync temp shell config: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp shell config: %w", err)
	}
	if err := os.Rename(tmpPath, cfgPath); err != nil {
		return fmt.Errorf("atomic rename shell config to %s: %w", cfgPath, err)
	}
	cleanupTmp = false
	return nil
}

// verifyNoSymlinksUnderBase checks baseDir itself (if it exists) and every path
// component from baseDir down to targetPath to ensure none is a symlink.
func verifyNoSymlinksUnderBase(baseDir, targetPath string) error {
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return fmt.Errorf("resolve base directory: %w", err)
	}
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		return fmt.Errorf("resolve target path: %w", err)
	}

	// Check if baseDir itself is a symlink (note: ancestor OS symlinks like
	// macOS /var -> /private/var are allowed; only baseDir and descendants are guarded).
	if st, err := os.Lstat(absBase); err == nil {
		if st.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing symlink config base directory: %s", absBase)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("stat config base directory %s: %w", absBase, err)
	}

	rel, err := filepath.Rel(absBase, absTarget)
	if err != nil {
		return fmt.Errorf("relative path from %s to %s: %w", absBase, absTarget, err)
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("path %s escapes base directory %s", absTarget, absBase)
	}
	if rel == "." {
		return nil
	}

	cur := absBase
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		st, err := os.Lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				// Remaining deeper components do not exist yet.
				return nil
			}
			return fmt.Errorf("lstat %s: %w", cur, err)
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing symlink in shell config path: %s", cur)
		}
	}
	return nil
}

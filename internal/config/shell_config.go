package config

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

	// WindowClosePolicyAuto hides the window to the system tray when background
	// tasks, pending approvals, or schedules are active, and exits cleanly when idle.
	WindowClosePolicyAuto = "auto"
	// WindowClosePolicyAlways always hides the window to the system tray on close.
	WindowClosePolicyAlways = "always"
	// WindowClosePolicyQuit always exits cleanly on window close.
	WindowClosePolicyQuit = "quit"

	maxShellConfigBytes = 1 << 20 // 1 MiB safety cap
)

// ShellConfig persists shell-level bootstrap settings outside $DSH_HOME.
type ShellConfig struct {
	SchemaVersion     int    `json:"schemaVersion"`
	DSHHome           string `json:"dshHome,omitempty"`
	WindowClosePolicy string `json:"windowClosePolicy,omitempty"`
}

// IsValidWindowClosePolicy reports whether raw is one of the 3 allowlisted close policies.
func IsValidWindowClosePolicy(raw string) bool {
	switch raw {
	case WindowClosePolicyAuto, WindowClosePolicyAlways, WindowClosePolicyQuit:
		return true
	default:
		return false
	}
}

// NormalizeWindowClosePolicy returns the canonical policy string and true when valid.
// Empty input returns (WindowClosePolicyAuto, true) so missing config defaults to auto.
func NormalizeWindowClosePolicy(raw string) (string, bool) {
	if raw == "" {
		return WindowClosePolicyAuto, true
	}
	if IsValidWindowClosePolicy(raw) {
		return raw, true
	}
	return "", false
}

// LoadWindowClosePolicy loads the persisted window close policy for appID,
// defaulting to WindowClosePolicyAuto when absent or unset.
func LoadWindowClosePolicy(appID string) (string, error) {
	sc, ok, err := LoadShellConfig(appID)
	if err != nil {
		return WindowClosePolicyAuto, err
	}
	if !ok {
		return WindowClosePolicyAuto, nil
	}
	if policy, valid := NormalizeWindowClosePolicy(sc.WindowClosePolicy); valid {
		return policy, nil
	}
	return WindowClosePolicyAuto, nil
}

// SaveWindowClosePolicy validates and persists policy into shell.json while
// preserving any existing shell-level settings (such as dshHome).
func SaveWindowClosePolicy(appID, policy string) error {
	if !IsValidWindowClosePolicy(policy) {
		return fmt.Errorf("invalid window close policy %q: must be auto, always, or quit", policy)
	}
	sc, ok, err := LoadShellConfig(appID)
	if err != nil {
		return err
	}
	if !ok {
		sc = ShellConfig{SchemaVersion: ShellConfigSchemaVersion}
	}
	if sc.SchemaVersion <= 0 {
		sc.SchemaVersion = ShellConfigSchemaVersion
	}
	sc.WindowClosePolicy = policy
	return SaveShellConfig(appID, sc)
}

// ShellConfigSnapshot captures the raw pre-change state of shell.json so a
// failed restart/switch transition can roll back losslessly.
type ShellConfigSnapshot struct {
	Existed bool
	Raw     []byte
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

// SnapshotShellConfig reads the raw bytes (and existence) of shell.json using
// symlink-safe, parent-root-pinned I/O so callers can roll back on failure.
func SnapshotShellConfig(appID string) (ShellConfigSnapshot, error) {
	base, err := userConfigDirFunc()
	if err != nil {
		return ShellConfigSnapshot{}, fmt.Errorf("resolve user config dir: %w", err)
	}
	cfgPath := filepath.Join(base, SanitizeAppID(appID), ShellConfigFilename)
	raw, existed, err := loadShellConfigRawFromBase(base, cfgPath)
	if err != nil {
		return ShellConfigSnapshot{}, err
	}
	return ShellConfigSnapshot{Existed: existed, Raw: raw}, nil
}

// RestoreShellConfig rolls shell.json back to a previously captured snapshot:
// atomically rewriting original bytes if it existed, or removing it otherwise.
func RestoreShellConfig(appID string, snap ShellConfigSnapshot) error {
	base, err := userConfigDirFunc()
	if err != nil {
		return fmt.Errorf("resolve user config dir: %w", err)
	}
	cfgPath := filepath.Join(base, SanitizeAppID(appID), ShellConfigFilename)
	if snap.Existed {
		return atomicWriteBytesToBase(base, cfgPath, snap.Raw)
	}
	return removeShellConfigInBase(base, cfgPath)
}

func loadShellConfigFromBase(baseDir, cfgPath string) (ShellConfig, bool, error) {
	raw, existed, err := loadShellConfigRawFromBase(baseDir, cfgPath)
	if err != nil || !existed {
		return ShellConfig{}, existed, err
	}
	var sc ShellConfig
	if err := json.Unmarshal(raw, &sc); err != nil {
		return ShellConfig{}, false, fmt.Errorf("parse %s: %w", cfgPath, err)
	}
	return sc, true, nil
}

func loadShellConfigRawFromBase(baseDir, cfgPath string) ([]byte, bool, error) {
	if err := verifyNoSymlinksFullChain(baseDir, cfgPath); err != nil {
		return nil, false, err
	}
	parentDir := filepath.Dir(cfgPath)
	baseName := filepath.Base(cfgPath)

	parentRoot, err := os.OpenRoot(parentDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("open shell config directory %s: %w", parentDir, err)
	}
	defer parentRoot.Close()

	lst, err := parentRoot.Lstat(baseName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("lstat %s: %w", cfgPath, err)
	}
	if lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
		return nil, false, fmt.Errorf("refusing symlink or non-regular shell config file: %s", cfgPath)
	}

	f, err := parentRoot.OpenFile(baseName, os.O_RDONLY|openNoFollowFlag(), 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("open %s: %w", cfgPath, err)
	}
	defer f.Close()

	fst, err := f.Stat()
	if err != nil {
		return nil, false, fmt.Errorf("fstat %s: %w", cfgPath, err)
	}
	if !fst.Mode().IsRegular() || !os.SameFile(lst, fst) {
		return nil, false, fmt.Errorf("shell config file identity changed during open: %s", cfgPath)
	}

	raw, err := io.ReadAll(io.LimitReader(f, maxShellConfigBytes+1))
	if err != nil {
		return nil, false, fmt.Errorf("read %s: %w", cfgPath, err)
	}
	if len(raw) > maxShellConfigBytes {
		return nil, false, fmt.Errorf("shell config %s exceeds %d byte ceiling", cfgPath, maxShellConfigBytes)
	}
	return raw, true, nil
}

// SaveShellConfig atomically persists shell.json with mode 0600 + fsync + parent-root-pinned Rename,
// rejecting any symlink in the full ancestor directory chain or target file.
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

	payload, err := json.MarshalIndent(sc, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal shell config: %w", err)
	}
	payload = append(payload, '\n')
	return atomicWriteBytesToBase(baseDir, cfgPath, payload)
}

func atomicWriteBytesToBase(baseDir, cfgPath string, payload []byte) error {
	if err := verifyNoSymlinksFullChain(baseDir, cfgPath); err != nil {
		return err
	}

	parentDir := filepath.Dir(cfgPath)
	baseName := filepath.Base(cfgPath)

	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return fmt.Errorf("create shell config directory %s: %w", parentDir, err)
	}
	// Re-verify full ancestor chain after MkdirAll before pinning the parent directory handle.
	if err := verifyNoSymlinksFullChain(baseDir, cfgPath); err != nil {
		return err
	}

	parentRoot, err := os.OpenRoot(parentDir)
	if err != nil {
		return fmt.Errorf("open shell config root %s: %w", parentDir, err)
	}
	defer parentRoot.Close()

	// Reject existing symlink or non-regular target inside the pinned parent root.
	if existing, err := parentRoot.Lstat(baseName); err == nil {
		if existing.Mode()&os.ModeSymlink != 0 || !existing.Mode().IsRegular() {
			return fmt.Errorf("refusing to overwrite symlink or non-regular shell config: %s", cfgPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("lstat %s: %w", cfgPath, err)
	}

	randBytes := make([]byte, 8)
	if _, err := rand.Read(randBytes); err != nil {
		return fmt.Errorf("generate temp shell config suffix: %w", err)
	}
	tmpName := fmt.Sprintf(".shell-%s.json.tmp", hex.EncodeToString(randBytes))

	tmpFile, err := parentRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create temp shell config: %w", err)
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = parentRoot.Remove(tmpName)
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

	// Re-check target immediately before pinned rename to ensure it was not swapped to a symlink.
	if existing, err := parentRoot.Lstat(baseName); err == nil {
		if existing.Mode()&os.ModeSymlink != 0 || !existing.Mode().IsRegular() {
			return fmt.Errorf("refusing to replace symlink or non-regular shell config: %s", cfgPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("re-check %s: %w", cfgPath, err)
	}

	if err := parentRoot.Rename(tmpName, baseName); err != nil {
		return fmt.Errorf("atomic rename shell config to %s: %w", cfgPath, err)
	}
	cleanupTmp = false
	return nil
}

func removeShellConfigInBase(baseDir, cfgPath string) error {
	if err := verifyNoSymlinksFullChain(baseDir, cfgPath); err != nil {
		return err
	}
	parentDir := filepath.Dir(cfgPath)
	baseName := filepath.Base(cfgPath)

	parentRoot, err := os.OpenRoot(parentDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("open shell config root %s: %w", parentDir, err)
	}
	defer parentRoot.Close()

	lst, err := parentRoot.Lstat(baseName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("lstat %s: %w", cfgPath, err)
	}
	if lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
		return fmt.Errorf("refusing to remove symlink or non-regular shell config: %s", cfgPath)
	}
	if err := parentRoot.Remove(baseName); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove %s: %w", cfgPath, err)
	}
	return nil
}

// verifyNoSymlinksFullChain verifies that targetPath stays within baseDir and
// walks every existing path component from the filesystem root down to
// targetPath, rejecting any symlink (permitting only macOS built-in first-level
// system links /var -> private/var, /tmp -> private/tmp, /etc -> private/etc).
func verifyNoSymlinksFullChain(baseDir, targetPath string) error {
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return fmt.Errorf("resolve base directory: %w", err)
	}
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		return fmt.Errorf("resolve target path: %w", err)
	}

	rel, err := filepath.Rel(absBase, absTarget)
	if err != nil {
		return fmt.Errorf("relative path from %s to %s: %w", absBase, absTarget, err)
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("path %s escapes base directory %s", absTarget, absBase)
	}

	return checkPathChainNoSymlinks(absTarget)
}

func checkPathChainNoSymlinks(cleanPath string) error {
	cleanPath = filepath.Clean(cleanPath)
	vol := filepath.VolumeName(cleanPath)
	rest := strings.TrimPrefix(cleanPath, vol)
	rest = strings.TrimLeft(rest, `/\`)

	cur := vol + string(filepath.Separator)
	if rest == "" {
		return nil
	}
	for _, seg := range strings.Split(rest, string(filepath.Separator)) {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		st, err := os.Lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return fmt.Errorf("lstat %s: %w", cur, err)
		}
		if st.Mode()&os.ModeSymlink != 0 {
			if isAllowedDarwinSystemSymlink(cur) {
				continue
			}
			return fmt.Errorf("refusing symlink in shell config path: %s", cur)
		}
	}
	return nil
}

func isAllowedDarwinSystemSymlink(p string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	switch p {
	case "/var", "/tmp", "/etc":
		target, err := os.Readlink(p)
		if err != nil {
			return false
		}
		return target == "private"+p || target == "/private"+p
	default:
		return false
	}
}

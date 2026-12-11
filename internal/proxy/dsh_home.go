package proxy

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	// DSHHomeModeSwitch switches shell.json to targetDir without copying source data.
	DSHHomeModeSwitch = "switch"
	// DSHHomeModeMigrate copies source data to targetDir, verifies integrity, then switches shell.json.
	DSHHomeModeMigrate = "migrate"

	// migrationMinHeadroomBytes adds 16 MiB safety buffer on top of 1.2x source size.
	migrationMinHeadroomBytes uint64 = 16 * 1024 * 1024
)

// DSHHomeApplyRequest describes a validated switch or migrate operation.
type DSHHomeApplyRequest struct {
	TargetDir string `json:"targetDir"`
	Mode      string `json:"mode"`
}

// DSHHomeInspectResult reports path validation, target directory state, and disk-space diagnostics.
type DSHHomeInspectResult struct {
	OK                   bool   `json:"ok"`
	CurrentDir           string `json:"currentDir"`
	TargetDir            string `json:"targetDir"`
	CanSwitch            bool   `json:"canSwitch"`
	CanMigrate           bool   `json:"canMigrate"`
	BlockedCode          string `json:"blockedCode,omitempty"`
	BlockedReason        string `json:"blockedReason,omitempty"`
	MigrateBlockedCode   string `json:"migrateBlockedCode,omitempty"`
	MigrateBlockedReason string `json:"migrateBlockedReason,omitempty"`
	TargetExists         bool   `json:"targetExists"`
	TargetEmpty          bool   `json:"targetEmpty"`
	TargetEntryCount     int    `json:"targetEntryCount"`
	SourceFileCount      int    `json:"sourceFileCount"`
	SourceBytes          uint64 `json:"sourceBytes"`
	FreeBytes            uint64 `json:"freeBytes"`
	RequiredBytes        uint64 `json:"requiredBytes"`
	HasEnoughSpace       bool   `json:"hasEnoughSpace"`
	Writable             bool   `json:"writable"`
}

// MigrationStats reports verified file and byte counts copied during migration.
type MigrationStats struct {
	CopiedFiles int
	CopiedBytes uint64
}

// InspectDSHHome validates targetDir against currentHome, checks symlink safety,
// overlap/nesting, writability, emptiness, and available disk space.
func InspectDSHHome(currentHome, rawTarget string, diskFreeFn func(string) (uint64, error)) DSHHomeInspectResult {
	res := DSHHomeInspectResult{
		OK:         true,
		CurrentDir: currentHome,
	}

	target := strings.TrimSpace(rawTarget)
	if target == "" {
		res.BlockedCode = "empty_path"
		res.BlockedReason = "target directory path is required"
		return res
	}
	if strings.ContainsRune(target, '\x00') {
		res.BlockedCode = "invalid_path"
		res.BlockedReason = "target directory path contains invalid null byte"
		return res
	}
	if isRejectedUNCOrDevicePath(target) {
		res.BlockedCode = "unc_or_device_path"
		res.BlockedReason = "UNC network shares and device paths are not supported"
		return res
	}
	if !filepath.IsAbs(target) {
		res.BlockedCode = "not_absolute"
		res.BlockedReason = "target directory must be an absolute path"
		return res
	}

	cleanTarget := filepath.Clean(target)
	res.TargetDir = cleanTarget

	if err := checkPathChainNoSymlinks(cleanTarget); err != nil {
		res.BlockedCode = "symlink_rejected"
		res.BlockedReason = err.Error()
		return res
	}

	cleanCurrent := filepath.Clean(strings.TrimSpace(currentHome))
	if absCur, err := filepath.Abs(cleanCurrent); err == nil {
		cleanCurrent = absCur
		res.CurrentDir = cleanCurrent
	}

	canonCurrent := canonicalizeWithExistingAncestor(cleanCurrent)
	canonTarget := canonicalizeWithExistingAncestor(cleanTarget)

	if pathsEqualPlatform(canonCurrent, canonTarget) {
		res.BlockedCode = "same_directory"
		res.BlockedReason = "target directory is the same as the current data directory"
		return res
	}
	if isSubPathPlatform(canonCurrent, canonTarget) {
		res.BlockedCode = "target_inside_source"
		res.BlockedReason = "target directory cannot be inside the current data directory"
		return res
	}
	if isSubPathPlatform(canonTarget, canonCurrent) {
		res.BlockedCode = "source_inside_target"
		res.BlockedReason = "target directory cannot be a parent of the current data directory"
		return res
	}

	// Check whether target exists, is a directory, and how many entries it has.
	st, err := os.Lstat(cleanTarget)
	if err == nil {
		if st.Mode()&os.ModeSymlink != 0 {
			res.BlockedCode = "symlink_rejected"
			res.BlockedReason = fmt.Sprintf("refusing symlink target directory: %s", cleanTarget)
			return res
		}
		if !st.IsDir() {
			res.BlockedCode = "target_not_directory"
			res.BlockedReason = "target path exists and is not a directory"
			return res
		}
		res.TargetExists = true
		entries, readErr := os.ReadDir(cleanTarget)
		if readErr != nil {
			res.BlockedCode = "target_not_readable"
			res.BlockedReason = fmt.Sprintf("cannot read target directory: %v", readErr)
			return res
		}
		res.TargetEntryCount = len(entries)
		res.TargetEmpty = len(entries) == 0
	} else if !errors.Is(err, os.ErrNotExist) {
		res.BlockedCode = "target_stat_failed"
		res.BlockedReason = fmt.Sprintf("cannot access target path: %v", err)
		return res
	} else {
		res.TargetExists = false
		res.TargetEmpty = true
	}

	// Find nearest existing ancestor to probe writability and free disk space.
	ancestor, ancErr := nearestExistingDir(cleanTarget)
	if ancErr != nil {
		res.BlockedCode = "parent_not_found"
		res.BlockedReason = ancErr.Error()
		return res
	}
	if err := probeDirWritable(ancestor); err != nil {
		res.BlockedCode = "target_not_writable"
		res.BlockedReason = fmt.Sprintf("target directory is not writable: %v", err)
		return res
	}
	res.Writable = true

	// Calculate source size (skipping symlinks & transient locks/sockets).
	srcFiles, srcBytes, srcErr := measureMigratableSource(cleanCurrent)
	if srcErr != nil && !errors.Is(srcErr, os.ErrNotExist) {
		res.BlockedCode = "source_scan_failed"
		res.BlockedReason = fmt.Sprintf("failed to inspect current data directory: %v", srcErr)
		return res
	}
	res.SourceFileCount = srcFiles
	res.SourceBytes = srcBytes
	res.RequiredBytes = srcBytes + (srcBytes / 5) + migrationMinHeadroomBytes

	if diskFreeFn == nil {
		diskFreeFn = platformDiskFreeBytes
	}
	freeBytes, freeErr := diskFreeFn(ancestor)
	if freeErr != nil {
		res.CanSwitch = true
		res.CanMigrate = false
		res.MigrateBlockedCode = "disk_space_check_failed"
		res.MigrateBlockedReason = fmt.Sprintf("unable to determine free disk space: %v", freeErr)
		return res
	}
	res.FreeBytes = freeBytes
	res.HasEnoughSpace = freeBytes >= res.RequiredBytes

	// Switch is allowed once path validation + writability pass.
	res.CanSwitch = true

	// Migrate requires target directory to be nonexistent or empty, and sufficient free space.
	if res.TargetExists && !res.TargetEmpty {
		res.CanMigrate = false
		res.MigrateBlockedCode = "target_not_empty"
		res.MigrateBlockedReason = fmt.Sprintf("target directory is not empty (%d existing items); choose an empty folder or use switch-only mode", res.TargetEntryCount)
		return res
	}
	if !res.HasEnoughSpace {
		res.CanMigrate = false
		res.MigrateBlockedCode = "insufficient_space"
		res.MigrateBlockedReason = fmt.Sprintf("insufficient free disk space (need %d bytes, available %d bytes)", res.RequiredBytes, res.FreeBytes)
		return res
	}

	res.CanMigrate = true
	return res
}

// MigrateDSHHomeDir safely copies migratable files from sourceDir to targetDir
// through a sibling temporary directory on the same volume, verifies file count,
// total byte count, and key markers, then atomically renames into place.
// The original sourceDir is NEVER deleted and remains intact as a backup.
func MigrateDSHHomeDir(sourceDir, targetDir string) (MigrationStats, error) {
	var stats MigrationStats

	cleanSrc := filepath.Clean(strings.TrimSpace(sourceDir))
	cleanDst := filepath.Clean(strings.TrimSpace(targetDir))
	if cleanSrc == "" || cleanDst == "" {
		return stats, errors.New("source and target directories must not be empty")
	}
	if err := checkPathChainNoSymlinks(cleanDst); err != nil {
		return stats, err
	}

	// Reject non-empty existing target to prevent clobbering user files.
	targetExistedEmpty := false
	if st, err := os.Lstat(cleanDst); err == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return stats, fmt.Errorf("target %s exists and is not a regular directory", cleanDst)
		}
		entries, readErr := os.ReadDir(cleanDst)
		if readErr != nil {
			return stats, fmt.Errorf("read target directory %s: %w", cleanDst, readErr)
		}
		if len(entries) > 0 {
			return stats, fmt.Errorf("refusing to migrate into non-empty directory %s (%d entries)", cleanDst, len(entries))
		}
		targetExistedEmpty = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return stats, fmt.Errorf("stat target %s: %w", cleanDst, err)
	}

	parentDir := filepath.Dir(cleanDst)
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return stats, fmt.Errorf("create target parent %s: %w", parentDir, err)
	}
	if err := checkPathChainNoSymlinks(parentDir); err != nil {
		return stats, err
	}

	tmpDir := fmt.Sprintf("%s.dsh-migrating-%d", cleanDst, time.Now().UTC().UnixNano())
	if err := os.Mkdir(tmpDir, 0o700); err != nil {
		return stats, fmt.Errorf("create staging directory %s: %w", tmpDir, err)
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.RemoveAll(tmpDir)
		}
	}()

	srcHasCreds := isRegularFileLstat(filepath.Join(cleanSrc, ".credentials.yaml"))
	srcHasProfiles := isDirLstat(filepath.Join(cleanSrc, "profiles"))

	// Copy sourceDir tree if it exists (an uninitialized sourceDir yields a clean empty target).
	if srcSt, err := os.Lstat(cleanSrc); err == nil && srcSt.IsDir() {
		expectedFiles, expectedBytes, err := copyTreeSecure(cleanSrc, tmpDir)
		if err != nil {
			return stats, err
		}

		// Verify staged tree regular file count & total bytes match exactly.
		actualFiles, actualBytes, err := countRegularTree(tmpDir)
		if err != nil {
			return stats, fmt.Errorf("verify staged migration tree: %w", err)
		}
		if actualFiles != expectedFiles || actualBytes != expectedBytes {
			return stats, fmt.Errorf(
				"migration verification mismatch: copied %d files (%d bytes), verified %d files (%d bytes)",
				expectedFiles, expectedBytes, actualFiles, actualBytes,
			)
		}
		stats.CopiedFiles = actualFiles
		stats.CopiedBytes = actualBytes
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return stats, fmt.Errorf("stat source directory %s: %w", cleanSrc, err)
	}

	// Verify key artifacts if they existed in source.
	if srcHasCreds && !isRegularFileLstat(filepath.Join(tmpDir, ".credentials.yaml")) {
		return stats, errors.New("migration verification failed: .credentials.yaml missing in target")
	}
	if srcHasProfiles && !isDirLstat(filepath.Join(tmpDir, "profiles")) {
		return stats, errors.New("migration verification failed: profiles/ directory missing in target")
	}

	// Atomically move staging directory into final target location.
	if targetExistedEmpty {
		entries, readErr := os.ReadDir(cleanDst)
		if readErr != nil {
			return stats, fmt.Errorf("re-check empty target %s: %w", cleanDst, readErr)
		}
		if len(entries) > 0 {
			return stats, fmt.Errorf("target directory %s became non-empty during migration", cleanDst)
		}
		if err := os.Remove(cleanDst); err != nil {
			return stats, fmt.Errorf("remove empty placeholder target %s: %w", cleanDst, err)
		}
	}

	if err := os.Rename(tmpDir, cleanDst); err != nil {
		if targetExistedEmpty {
			_ = os.Mkdir(cleanDst, 0o700)
		}
		return stats, fmt.Errorf("atomic rename %s -> %s: %w", tmpDir, cleanDst, err)
	}

	cleanupTmp = false
	return stats, nil
}

func copyTreeSecure(srcRoot, dstRoot string) (int, uint64, error) {
	var fileCount int
	var totalBytes uint64

	var walk func(srcDir, dstDir string) error
	walk = func(srcDir, dstDir string) error {
		entries, err := os.ReadDir(srcDir)
		if err != nil {
			return fmt.Errorf("read source dir %s: %w", srcDir, err)
		}
		for _, entry := range entries {
			name := entry.Name()
			srcPath := filepath.Join(srcDir, name)
			dstPath := filepath.Join(dstDir, name)

			info, err := os.Lstat(srcPath)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return fmt.Errorf("lstat %s: %w", srcPath, err)
			}
			mode := info.Mode()
			// Never follow or copy symlinks to prevent directory escape.
			if mode&os.ModeSymlink != 0 {
				continue
			}
			// Skip transient lock files, sockets, pipes, and device nodes.
			if isTransientMigrationEntry(name, mode) {
				continue
			}

			if info.IsDir() {
				if err := os.MkdirAll(dstPath, 0o700); err != nil {
					return fmt.Errorf("create dir %s: %w", dstPath, err)
				}
				if err := walk(srcPath, dstPath); err != nil {
					return err
				}
				continue
			}

			if !mode.IsRegular() {
				continue
			}

			n, err := copyRegularFileSecure(srcPath, dstPath, mode.Perm())
			if err != nil {
				return err
			}
			fileCount++
			totalBytes += n
		}
		return nil
	}

	if err := walk(srcRoot, dstRoot); err != nil {
		return 0, 0, err
	}
	return fileCount, totalBytes, nil
}

func copyRegularFileSecure(srcPath, dstPath string, srcPerm fs.FileMode) (uint64, error) {
	in, err := os.Open(srcPath)
	if err != nil {
		return 0, fmt.Errorf("open source file %s: %w", srcPath, err)
	}
	defer in.Close()

	// Preserve owner-only permissions (0600 for regular files, 0700 if owner-executable).
	perm := fs.FileMode(0o600)
	if runtime.GOOS != "windows" && srcPerm&0o100 != 0 {
		perm = 0o700
	}

	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, perm)
	if err != nil {
		return 0, fmt.Errorf("create target file %s: %w", dstPath, err)
	}

	written, copyErr := io.Copy(out, in)
	if copyErr != nil {
		_ = out.Close()
		return 0, fmt.Errorf("copy %s -> %s: %w", srcPath, dstPath, copyErr)
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return 0, fmt.Errorf("fsync %s: %w", dstPath, err)
	}
	if err := out.Close(); err != nil {
		return 0, fmt.Errorf("close %s: %w", dstPath, err)
	}
	return uint64(written), nil
}

func countRegularTree(root string) (int, uint64, error) {
	var files int
	var bytes uint64
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root {
			return nil
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("unexpected symlink in staged directory: %s", path)
		}
		if info.Mode().IsRegular() {
			files++
			bytes += uint64(info.Size())
		}
		return nil
	})
	return files, bytes, err
}

func measureMigratableSource(srcRoot string) (int, uint64, error) {
	st, err := os.Lstat(srcRoot)
	if err != nil {
		return 0, 0, err
	}
	if !st.IsDir() {
		return 0, 0, nil
	}

	var files int
	var total uint64
	var walk func(dir string) error
	walk = func(dir string) error {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name := entry.Name()
			full := filepath.Join(dir, name)
			info, err := os.Lstat(full)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return err
			}
			mode := info.Mode()
			if mode&os.ModeSymlink != 0 || isTransientMigrationEntry(name, mode) {
				continue
			}
			if info.IsDir() {
				if err := walk(full); err != nil {
					return err
				}
				continue
			}
			if mode.IsRegular() {
				files++
				total += uint64(info.Size())
			}
		}
		return nil
	}
	if err := walk(srcRoot); err != nil {
		return 0, 0, err
	}
	return files, total, nil
}

func isTransientMigrationEntry(name string, mode fs.FileMode) bool {
	if mode&(os.ModeSocket|os.ModeNamedPipe|os.ModeDevice) != 0 {
		return true
	}
	lower := strings.ToLower(name)
	if lower == ".singleinstance.lock" {
		return true
	}
	if strings.HasSuffix(lower, ".lock") || strings.HasSuffix(lower, ".sock") || strings.HasSuffix(lower, ".wake.json") {
		return true
	}
	return false
}

func isRejectedUNCOrDevicePath(raw string) bool {
	if strings.HasPrefix(raw, `\\`) || strings.HasPrefix(raw, `//`) {
		return true
	}
	if strings.HasPrefix(raw, `\\?\`) || strings.HasPrefix(raw, `\\.\`) {
		return true
	}
	if runtime.GOOS == "windows" {
		// Reject Windows reserved device names like CON, NUL, PRN, AUX, COM1..9, LPT1..9.
		base := strings.ToUpper(strings.TrimSuffix(filepath.Base(raw), filepath.Ext(raw)))
		switch base {
		case "CON", "PRN", "AUX", "NUL",
			"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
			"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
			return true
		}
	}
	return false
}

// checkPathChainNoSymlinks walks every existing path component from the filesystem
// root to cleanPath and rejects any symlink (while permitting macOS built-in
// top-level system aliases /var -> private/var, /tmp -> private/tmp, /etc -> private/etc).
func checkPathChainNoSymlinks(cleanPath string) error {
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
			return fmt.Errorf("inspect path component %s: %w", cur, err)
		}
		if st.Mode()&os.ModeSymlink != 0 {
			if isAllowedDarwinSystemSymlink(cur) {
				continue
			}
			return fmt.Errorf("refusing symlink in path: %s", cur)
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

func canonicalizeWithExistingAncestor(cleanPath string) string {
	cur := cleanPath
	var tail []string
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleanPath
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func nearestExistingDir(cleanPath string) (string, error) {
	cur := cleanPath
	for {
		st, err := os.Stat(cur)
		if err == nil {
			if !st.IsDir() {
				return "", fmt.Errorf("ancestor path %s is not a directory", cur)
			}
			return cur, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("stat ancestor %s: %w", cur, err)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", fmt.Errorf("no existing parent directory for %s", cleanPath)
		}
		cur = parent
	}
}

func probeDirWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".dsh-sora-write-probe-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

func pathsEqualPlatform(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func isSubPathPlatform(parent, child string) bool {
	cleanParent := filepath.Clean(parent)
	cleanChild := filepath.Clean(child)
	if runtime.GOOS == "windows" {
		cleanParent = strings.ToLower(cleanParent)
		cleanChild = strings.ToLower(cleanChild)
	}
	rel, err := filepath.Rel(cleanParent, cleanChild)
	if err != nil || rel == "." || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isRegularFileLstat(p string) bool {
	st, err := os.Lstat(p)
	return err == nil && st.Mode().IsRegular()
}

func isDirLstat(p string) bool {
	st, err := os.Lstat(p)
	return err == nil && st.IsDir()
}

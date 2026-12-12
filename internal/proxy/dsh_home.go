package proxy

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	// DSHHomeModeSwitch switches shell.json to targetDir without copying source data.
	DSHHomeModeSwitch = "switch"
	// DSHHomeModeMigrate copies source data to targetDir, verifies integrity, then switches shell.json.
	DSHHomeModeMigrate = "migrate"

	// migrationMinHeadroomBytes adds 16 MiB safety buffer on top of 1.2x source size.
	migrationMinHeadroomBytes uint64 = 16 * 1024 * 1024
)

var (
	errSourceSymlink         = errors.New("symlink detected in source directory")
	errSourceUnexpectedEntry = errors.New("unexpected non-regular entry in source directory")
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

type migratedFileDigest struct {
	size   uint64
	sha256 string
}

// InspectDSHHome validates targetDir against currentHome, checks full-chain symlink safety
// for both source and target, overlap/nesting, writability, emptiness, and available disk space.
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

	// Switch is allowed once target path validation + writability pass.
	res.CanSwitch = true

	// Validate source path full ancestor chain & directory status before permitting migration.
	srcExists, srcCode, srcPathErr := validateMigratableSourcePath(cleanCurrent)
	if srcPathErr != nil {
		res.CanMigrate = false
		res.MigrateBlockedCode = srcCode
		res.MigrateBlockedReason = srcPathErr.Error()
		return res
	}

	// Calculate source size via os.Root (rejecting symlinks & unexpected entries, skipping transient locks/sockets).
	if srcExists {
		srcFiles, srcBytes, srcErr := measureMigratableSource(cleanCurrent)
		if srcErr != nil {
			res.CanMigrate = false
			switch {
			case errors.Is(srcErr, errSourceSymlink):
				res.MigrateBlockedCode = "source_symlink_rejected"
			case errors.Is(srcErr, errSourceUnexpectedEntry):
				res.MigrateBlockedCode = "source_unexpected_entry"
			default:
				res.MigrateBlockedCode = "source_scan_failed"
			}
			res.MigrateBlockedReason = fmt.Sprintf("failed to inspect current data directory: %v", srcErr)
			return res
		}
		res.SourceFileCount = srcFiles
		res.SourceBytes = srcBytes
	}
	res.RequiredBytes = res.SourceBytes + (res.SourceBytes / 5) + migrationMinHeadroomBytes

	if diskFreeFn == nil {
		diskFreeFn = platformDiskFreeBytes
	}
	freeBytes, freeErr := diskFreeFn(ancestor)
	if freeErr != nil {
		res.CanMigrate = false
		res.MigrateBlockedCode = "disk_space_check_failed"
		res.MigrateBlockedReason = fmt.Sprintf("unable to determine free disk space: %v", freeErr)
		return res
	}
	res.FreeBytes = freeBytes
	res.HasEnoughSpace = freeBytes >= res.RequiredBytes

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

// validateMigratableSourcePath verifies that cleanSrc and all its existing ancestors
// contain no symlinks (except macOS top-level /var, /tmp, /etc) and that if cleanSrc
// exists, it is a regular directory rather than a symlink or file.
func validateMigratableSourcePath(cleanSrc string) (exists bool, blockedCode string, err error) {
	if strings.TrimSpace(cleanSrc) == "" {
		return false, "source_empty", errors.New("source data directory path is empty")
	}
	if err := checkPathChainNoSymlinks(cleanSrc); err != nil {
		return false, "source_symlink_rejected", fmt.Errorf("source directory %s is not migratable: %w", cleanSrc, err)
	}
	st, statErr := os.Lstat(cleanSrc)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return false, "", nil
		}
		return false, "source_stat_failed", fmt.Errorf("stat source directory %s: %w", cleanSrc, statErr)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return false, "source_symlink_rejected", fmt.Errorf("refusing symlink source directory: %s", cleanSrc)
	}
	if !st.IsDir() {
		return false, "source_not_directory", fmt.Errorf("source path %s exists and is not a regular directory", cleanSrc)
	}
	return true, "", nil
}

// MigrateDSHHomeDir safely copies migratable files from sourceDir to targetDir
// using os.OpenRoot-pinned handles on both source and staging trees, verifies
// file count, total byte count, per-file SHA-256 digests, and key markers, then
// atomically renames into place through a pinned parent os.Root.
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
	srcExists, _, srcErr := validateMigratableSourcePath(cleanSrc)
	if srcErr != nil {
		return stats, srcErr
	}

	canonSrc := canonicalizeWithExistingAncestor(cleanSrc)
	canonDst := canonicalizeWithExistingAncestor(cleanDst)
	if pathsEqualPlatform(canonSrc, canonDst) {
		return stats, errors.New("target directory is the same as the current data directory")
	}
	if isSubPathPlatform(canonSrc, canonDst) {
		return stats, errors.New("target directory cannot be inside the current data directory")
	}
	if isSubPathPlatform(canonDst, canonSrc) {
		return stats, errors.New("target directory cannot be a parent of the current data directory")
	}

	// Reject non-empty or non-directory existing target before creating staging dir.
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
	dstBase := filepath.Base(cleanDst)
	if dstBase == "" || dstBase == "." || dstBase == ".." || dstBase == string(filepath.Separator) {
		return stats, fmt.Errorf("invalid target directory name: %s", cleanDst)
	}
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return stats, fmt.Errorf("create target parent %s: %w", parentDir, err)
	}
	if err := checkPathChainNoSymlinks(parentDir); err != nil {
		return stats, err
	}

	parentRoot, err := os.OpenRoot(parentDir)
	if err != nil {
		return stats, fmt.Errorf("open target parent root %s: %w", parentDir, err)
	}
	defer parentRoot.Close()

	randBuf := make([]byte, 8)
	if _, err := rand.Read(randBuf); err != nil {
		return stats, fmt.Errorf("generate staging suffix: %w", err)
	}
	tmpName := fmt.Sprintf("%s.dsh-migrating-%s", dstBase, hex.EncodeToString(randBuf))
	if err := parentRoot.Mkdir(tmpName, 0o700); err != nil {
		return stats, fmt.Errorf("create staging directory %s: %w", filepath.Join(parentDir, tmpName), err)
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = parentRoot.RemoveAll(tmpName)
		}
	}()

	stagingRoot, err := parentRoot.OpenRoot(tmpName)
	if err != nil {
		return stats, fmt.Errorf("open staging root %s: %w", tmpName, err)
	}
	stagingClosed := false
	closeStaging := func() error {
		if stagingClosed {
			return nil
		}
		stagingClosed = true
		return stagingRoot.Close()
	}
	defer func() {
		_ = closeStaging()
	}()

	var srcHasCreds, srcHasProfiles bool
	if srcExists {
		srcRoot, err := os.OpenRoot(cleanSrc)
		if err != nil {
			return stats, fmt.Errorf("open source root %s: %w", cleanSrc, err)
		}
		defer srcRoot.Close()

		srcHasCreds = isRegularFileInRoot(srcRoot, ".credentials.yaml")
		srcHasProfiles = isDirInRoot(srcRoot, "profiles")

		manifest, expectedFiles, expectedBytes, err := copyTreeWithRoots(srcRoot, stagingRoot)
		if err != nil {
			return stats, err
		}

		// Verify every staged regular file's count, size, and SHA-256 hash matches source.
		actualFiles, actualBytes, err := verifyStagedTreeWithRoot(stagingRoot, manifest)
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
	}

	// Verify key artifacts if they existed in source.
	if srcHasCreds && !isRegularFileInRoot(stagingRoot, ".credentials.yaml") {
		return stats, errors.New("migration verification failed: .credentials.yaml missing in target")
	}
	if srcHasProfiles && !isDirInRoot(stagingRoot, "profiles") {
		return stats, errors.New("migration verification failed: profiles/ directory missing in target")
	}

	// Close staging root handle before renaming (required on Windows).
	if err := closeStaging(); err != nil {
		return stats, fmt.Errorf("close staging root: %w", err)
	}

	// Atomically move staging directory into final target location via pinned parentRoot.
	if targetExistedEmpty {
		dstInfo, err := parentRoot.Lstat(dstBase)
		if err != nil {
			return stats, fmt.Errorf("re-check empty target %s: %w", cleanDst, err)
		}
		if dstInfo.Mode()&os.ModeSymlink != 0 || !dstInfo.IsDir() {
			return stats, fmt.Errorf("target %s changed to non-directory during migration", cleanDst)
		}
		empty, err := isRootDirEmpty(parentRoot, dstBase)
		if err != nil {
			return stats, fmt.Errorf("re-check empty target %s: %w", cleanDst, err)
		}
		if !empty {
			return stats, fmt.Errorf("target directory %s became non-empty during migration", cleanDst)
		}
		if err := parentRoot.Remove(dstBase); err != nil {
			return stats, fmt.Errorf("remove empty placeholder target %s: %w", cleanDst, err)
		}
	} else {
		if _, err := parentRoot.Lstat(dstBase); err == nil {
			return stats, fmt.Errorf("target path %s appeared unexpectedly during migration", cleanDst)
		} else if !errors.Is(err, os.ErrNotExist) {
			return stats, fmt.Errorf("check target path %s before publish: %w", cleanDst, err)
		}
	}

	if err := parentRoot.Rename(tmpName, dstBase); err != nil {
		if targetExistedEmpty {
			_ = parentRoot.Mkdir(dstBase, 0o700)
		}
		return stats, fmt.Errorf("atomic rename %s -> %s: %w", tmpName, cleanDst, err)
	}

	cleanupTmp = false
	return stats, nil
}

func readRootDirEntries(r *os.Root) ([]fs.DirEntry, error) {
	f, err := r.Open(".")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return f.ReadDir(-1)
}

func isRootDirEmpty(parentRoot *os.Root, name string) (bool, error) {
	sub, err := parentRoot.OpenRoot(name)
	if err != nil {
		return false, err
	}
	defer sub.Close()
	f, err := sub.Open(".")
	if err != nil {
		return false, err
	}
	defer f.Close()
	entries, err := f.ReadDir(1)
	if errors.Is(err, io.EOF) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return len(entries) == 0, nil
}

func copyTreeWithRoots(srcRoot, dstRoot *os.Root) (map[string]migratedFileDigest, int, uint64, error) {
	manifest := make(map[string]migratedFileDigest)
	var fileCount int
	var totalBytes uint64

	var walk func(curSrc, curDst *os.Root, relPrefix string) error
	walk = func(curSrc, curDst *os.Root, relPrefix string) error {
		entries, err := readRootDirEntries(curSrc)
		if err != nil {
			return fmt.Errorf("read source dir %q: %w", relPrefix, err)
		}
		for _, entry := range entries {
			name := entry.Name()
			relPath := name
			if relPrefix != "" {
				relPath = path.Join(relPrefix, name)
			}

			info, err := curSrc.Lstat(name)
			if err != nil {
				return fmt.Errorf("lstat source %q: %w", relPath, err)
			}
			mode := info.Mode()

			// Explicitly reject symlinks inside source (never follow, never silently drop).
			if mode&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: %s", errSourceSymlink, relPath)
			}

			// Skip known transient lock files, sockets, pipes, and device nodes.
			if isTransientMigrationEntry(relPath, mode) {
				continue
			}

			if info.IsDir() {
				subSrc, err := curSrc.OpenRoot(name)
				if err != nil {
					return fmt.Errorf("open source subdir %q: %w", relPath, err)
				}
				dotInfo, dotErr := subSrc.Lstat(".")
				if dotErr != nil || !dotInfo.IsDir() || !os.SameFile(info, dotInfo) {
					_ = subSrc.Close()
					return fmt.Errorf("source subdirectory identity changed during open: %s", relPath)
				}

				if err := curDst.Mkdir(name, 0o700); err != nil {
					_ = subSrc.Close()
					return fmt.Errorf("create staged dir %q: %w", relPath, err)
				}
				subDst, err := curDst.OpenRoot(name)
				if err != nil {
					_ = subSrc.Close()
					return fmt.Errorf("open staged subdir %q: %w", relPath, err)
				}
				walkErr := walk(subSrc, subDst, relPath)
				closeDstErr := subDst.Close()
				closeSrcErr := subSrc.Close()
				if walkErr != nil {
					return walkErr
				}
				if closeDstErr != nil {
					return closeDstErr
				}
				if closeSrcErr != nil {
					return closeSrcErr
				}
				continue
			}

			if !mode.IsRegular() {
				return fmt.Errorf("%w: %s (mode %s)", errSourceUnexpectedEntry, relPath, mode)
			}

			digest, err := copyRegularFileWithRoots(curSrc, curDst, name, relPath, info)
			if err != nil {
				return err
			}
			manifest[relPath] = digest
			fileCount++
			totalBytes += digest.size
		}
		return nil
	}

	if err := walk(srcRoot, dstRoot, ""); err != nil {
		return nil, 0, 0, err
	}
	return manifest, fileCount, totalBytes, nil
}

func copyRegularFileWithRoots(
	curSrc, curDst *os.Root,
	name, relPath string,
	lstatInfo fs.FileInfo,
) (migratedFileDigest, error) {
	in, err := curSrc.OpenFile(name, os.O_RDONLY|openNoFollowFlag(), 0)
	if err != nil {
		return migratedFileDigest{}, fmt.Errorf("open source file %q: %w", relPath, err)
	}
	defer in.Close()

	fstat, err := in.Stat()
	if err != nil {
		return migratedFileDigest{}, fmt.Errorf("fstat source file %q: %w", relPath, err)
	}
	if !fstat.Mode().IsRegular() || !os.SameFile(lstatInfo, fstat) {
		return migratedFileDigest{}, fmt.Errorf("source file identity changed during open: %s", relPath)
	}

	// Preserve owner-only permissions (0600 for regular files, 0700 if owner-executable).
	perm := fs.FileMode(0o600)
	if runtime.GOOS != "windows" && fstat.Mode().Perm()&0o100 != 0 {
		perm = 0o700
	}

	out, err := curDst.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_EXCL, perm)
	if err != nil {
		return migratedFileDigest{}, fmt.Errorf("create target file %q: %w", relPath, err)
	}

	hasher := sha256.New()
	written, copyErr := io.Copy(out, io.TeeReader(in, hasher))
	if copyErr != nil {
		_ = out.Close()
		return migratedFileDigest{}, fmt.Errorf("copy %q: %w", relPath, copyErr)
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return migratedFileDigest{}, fmt.Errorf("fsync %q: %w", relPath, err)
	}
	if err := out.Close(); err != nil {
		return migratedFileDigest{}, fmt.Errorf("close %q: %w", relPath, err)
	}

	return migratedFileDigest{
		size:   uint64(written),
		sha256: hex.EncodeToString(hasher.Sum(nil)),
	}, nil
}

func verifyStagedTreeWithRoot(
	stagingRoot *os.Root,
	expected map[string]migratedFileDigest,
) (int, uint64, error) {
	var files int
	var totalBytes uint64
	seen := make(map[string]struct{}, len(expected))

	var walk func(cur *os.Root, relPrefix string) error
	walk = func(cur *os.Root, relPrefix string) error {
		entries, err := readRootDirEntries(cur)
		if err != nil {
			return fmt.Errorf("read staged dir %q: %w", relPrefix, err)
		}
		for _, entry := range entries {
			name := entry.Name()
			relPath := name
			if relPrefix != "" {
				relPath = path.Join(relPrefix, name)
			}
			info, err := cur.Lstat(name)
			if err != nil {
				return fmt.Errorf("lstat staged %q: %w", relPath, err)
			}
			mode := info.Mode()
			if mode&os.ModeSymlink != 0 {
				return fmt.Errorf("unexpected symlink in staged directory: %s", relPath)
			}
			if info.IsDir() {
				sub, err := cur.OpenRoot(name)
				if err != nil {
					return fmt.Errorf("open staged subdir %q: %w", relPath, err)
				}
				walkErr := walk(sub, relPath)
				closeErr := sub.Close()
				if walkErr != nil {
					return walkErr
				}
				if closeErr != nil {
					return closeErr
				}
				continue
			}
			if !mode.IsRegular() {
				return fmt.Errorf("unexpected non-regular file in staged directory: %s", relPath)
			}

			want, ok := expected[relPath]
			if !ok {
				return fmt.Errorf("unexpected extra file in staged directory: %s", relPath)
			}
			f, err := cur.OpenFile(name, os.O_RDONLY|openNoFollowFlag(), 0)
			if err != nil {
				return fmt.Errorf("open staged file %q: %w", relPath, err)
			}
			fst, statErr := f.Stat()
			if statErr != nil {
				_ = f.Close()
				return fmt.Errorf("fstat staged file %q: %w", relPath, statErr)
			}
			if !fst.Mode().IsRegular() || !os.SameFile(info, fst) {
				_ = f.Close()
				return fmt.Errorf("staged file identity changed during verify: %s", relPath)
			}
			h := sha256.New()
			n, copyErr := io.Copy(h, f)
			closeErr := f.Close()
			if copyErr != nil {
				return fmt.Errorf("hash staged file %q: %w", relPath, copyErr)
			}
			if closeErr != nil {
				return fmt.Errorf("close staged file %q: %w", relPath, closeErr)
			}
			gotHash := hex.EncodeToString(h.Sum(nil))
			if uint64(n) != want.size || gotHash != want.sha256 {
				return fmt.Errorf(
					"staged file checksum mismatch for %s: got %d bytes (%s), want %d bytes (%s)",
					relPath, n, gotHash, want.size, want.sha256,
				)
			}
			seen[relPath] = struct{}{}
			files++
			totalBytes += uint64(n)
		}
		return nil
	}

	if err := walk(stagingRoot, ""); err != nil {
		return 0, 0, err
	}
	if len(seen) != len(expected) {
		return 0, 0, fmt.Errorf("staged file count mismatch: verified %d of %d expected files", len(seen), len(expected))
	}
	return files, totalBytes, nil
}

func measureMigratableSource(srcPath string) (int, uint64, error) {
	srcRoot, err := os.OpenRoot(srcPath)
	if err != nil {
		return 0, 0, err
	}
	defer srcRoot.Close()

	var files int
	var total uint64
	var walk func(cur *os.Root, relPrefix string) error
	walk = func(cur *os.Root, relPrefix string) error {
		entries, err := readRootDirEntries(cur)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name := entry.Name()
			relPath := name
			if relPrefix != "" {
				relPath = path.Join(relPrefix, name)
			}
			info, err := cur.Lstat(name)
			if err != nil {
				return err
			}
			mode := info.Mode()
			if mode&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: %s", errSourceSymlink, relPath)
			}
			if isTransientMigrationEntry(relPath, mode) {
				continue
			}
			if info.IsDir() {
				sub, err := cur.OpenRoot(name)
				if err != nil {
					return err
				}
				walkErr := walk(sub, relPath)
				closeErr := sub.Close()
				if walkErr != nil {
					return walkErr
				}
				if closeErr != nil {
					return closeErr
				}
				continue
			}
			if !mode.IsRegular() {
				return fmt.Errorf("%w: %s (mode %s)", errSourceUnexpectedEntry, relPath, mode)
			}
			files++
			total += uint64(info.Size())
		}
		return nil
	}
	if err := walk(srcRoot, ""); err != nil {
		return 0, 0, err
	}
	return files, total, nil
}

func isTransientMigrationEntry(name string, mode fs.FileMode) bool {
	if mode&(os.ModeSocket|os.ModeNamedPipe|os.ModeDevice) != 0 {
		return true
	}
	if mode.IsDir() && !strings.Contains(name, "/") {
		if _, suffix, ok := strings.Cut(name, ".dsh-migrating-"); ok && len(suffix) == 16 && strings.Trim(suffix, "0123456789abcdef") == "" {
			return true
		}
	}
	if strings.Contains(name, "/") || !mode.IsRegular() {
		return false
	}
	if name == ".singleinstance.lock" {
		return true
	}
	if !strings.HasPrefix(name, ".dsh-sora-") {
		return false
	}
	for _, suffix := range []string{".lock", ".sock", ".wake.json"} {
		if key, ok := strings.CutSuffix(strings.TrimPrefix(name, ".dsh-sora-"), suffix); ok && key != "" && strings.Trim(key, "0123456789abcdef") == "" {
			return true
		}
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

func isRegularFileInRoot(r *os.Root, name string) bool {
	st, err := r.Lstat(name)
	return err == nil && st.Mode()&os.ModeSymlink == 0 && st.Mode().IsRegular()
}

func isDirInRoot(r *os.Root, name string) bool {
	st, err := r.Lstat(name)
	return err == nil && st.Mode()&os.ModeSymlink == 0 && st.IsDir()
}

package rootfs

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	// CodeSymlinkRejected indicates a symlink or non-expected entry type was refused.
	CodeSymlinkRejected = "SYMLINK_REJECTED"
	// CodeTOCTOUDetected indicates a directory or file identity drifted mid-operation.
	CodeTOCTOUDetected = "TOCTOU_DETECTED"
	// CodeAlreadyExists indicates createIfAbsent refused to overwrite an existing entry.
	CodeAlreadyExists = "ALREADY_EXISTS"
	// CodeStaleVersion indicates an expectedVersion CAS check failed.
	CodeStaleVersion = "STALE_VERSION"
	// CodeInvalidPath indicates a malformed or disallowed path or segment.
	CodeInvalidPath = "INVALID_PATH"
	// CodeFileTooLarge indicates a read or write exceeded its strict byte cap.
	CodeFileTooLarge = "FILE_TOO_LARGE"
	// CodeInvalidRequest indicates a malformed JSON-lines helper request.
	CodeInvalidRequest = "INVALID_REQUEST"
	// CodeFrameTooLarge indicates a JSON-lines frame exceeded MaxFrameBytes.
	CodeFrameTooLarge = "FRAME_TOO_LARGE"
	// CodeIOError indicates an unexpected filesystem I/O failure.
	CodeIOError = "IO_ERROR"
)

// OpError carries a structured error code for the rootfs JSON-lines protocol.
type OpError struct {
	Code    string
	Message string
	Err     error
}

func (e *OpError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return e.Code
}

func (e *OpError) Unwrap() error {
	return e.Err
}

func opErr(code, format string, args ...any) *OpError {
	return &OpError{
		Code:    code,
		Message: fmt.Sprintf(format, args...),
	}
}

func isSymlinkError(err error) bool {
	if err == nil {
		return false
	}
	if isPlatformSymlinkErr(err) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "escapes from parent") ||
		strings.Contains(msg, "symbolic link") ||
		strings.Contains(msg, "symlink") ||
		strings.Contains(msg, "too many levels of symbolic links")
}

// ValidateSegment strictly validates a single relative path segment (no separators,
// no drive colons, no control characters, no empty/dot/dotdot segments).
func ValidateSegment(seg string) error {
	if seg == "" || seg == "." || seg == ".." {
		return opErr(CodeInvalidPath, "invalid path segment %q", seg)
	}
	for _, r := range seg {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' || r == ':' {
			return opErr(CodeInvalidPath, "disallowed character in path segment %q", seg)
		}
	}
	return nil
}

// ParseRelPath strictly validates a forward-slash relative path and splits it
// into individual segments. Backslashes, drive colons, leading/trailing slashes,
// empty segments, ".", "..", and control characters are all rejected.
// When allowEmpty is true, "" or "." returns (nil, nil).
func ParseRelPath(raw string, allowEmpty bool) ([]string, error) {
	if raw == "" || (allowEmpty && raw == ".") {
		if allowEmpty {
			return nil, nil
		}
		return nil, opErr(CodeInvalidPath, "relative path must not be empty")
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return nil, opErr(CodeInvalidPath, "relative path contains control character")
		}
		if r == '\\' || r == ':' {
			return nil, opErr(CodeInvalidPath, "relative path contains disallowed character %q", string(r))
		}
	}
	if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") {
		return nil, opErr(CodeInvalidPath, "relative path must not start or end with '/'")
	}
	parts := strings.Split(raw, "/")
	for _, seg := range parts {
		if err := ValidateSegment(seg); err != nil {
			return nil, err
		}
	}
	return parts, nil
}

// OpenPinnedSubRoot opens rootDir (and optional relative subdir) as a kernel-pinned
// *os.Root by descending segment-by-segment from the filesystem root using os.OpenRoot.
//
// Security invariants:
//   - Never calls string-path os.Lstat followed by string-path os.Open.
//   - Rejects every symlink segment at every ancestor depth (permitting only macOS
//     first-level /var -> private/var, /tmp -> private/tmp, /etc -> private/etc via
//     pinned Readlink + OpenRoot("private") -> OpenRoot(seg)).
//   - Only permits auto-creation (via cur.Mkdir + cur.OpenRoot) when create == true
//     and only for the leaf segment of rootDir and the segments of subdir.
func OpenPinnedSubRoot(rootDir, subdir string, create bool) (*os.Root, error) {
	trimmed := strings.TrimSpace(rootDir)
	if trimmed == "" {
		return nil, opErr(CodeInvalidPath, "root directory must not be empty")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return nil, opErr(CodeInvalidPath, "root directory contains control character")
		}
	}
	if strings.HasPrefix(trimmed, `\\`) || strings.HasPrefix(trimmed, "//") {
		return nil, opErr(CodeInvalidPath, "UNC or network root paths are not allowed")
	}

	subSegs, err := ParseRelPath(subdir, true)
	if err != nil {
		return nil, err
	}

	absRoot, err := filepath.Abs(trimmed)
	if err != nil {
		return nil, opErr(CodeInvalidPath, "resolve absolute root path: %v", err)
	}
	absRoot = filepath.Clean(absRoot)

	var fsRoot string
	var rest string
	if runtime.GOOS == "windows" {
		vol := filepath.VolumeName(absRoot)
		if vol == "" || strings.HasPrefix(vol, `\\`) {
			return nil, opErr(CodeInvalidPath, "unsupported Windows root volume: %q", absRoot)
		}
		fsRoot = vol + string(filepath.Separator)
		rest = strings.TrimPrefix(absRoot, fsRoot)
	} else {
		fsRoot = "/"
		rest = strings.TrimPrefix(absRoot, "/")
	}

	var rootSegs []string
	if rest != "" {
		for _, seg := range strings.Split(rest, string(filepath.Separator)) {
			if seg == "" || seg == "." {
				continue
			}
			if seg == ".." {
				return nil, opErr(CodeInvalidPath, "root path contains parent traversal")
			}
			rootSegs = append(rootSegs, seg)
		}
	}

	cur, err := os.OpenRoot(fsRoot)
	if err != nil {
		return nil, opErr(CodeIOError, "open filesystem root %q: %v", fsRoot, err)
	}

	allSegs := make([]string, 0, len(rootSegs)+len(subSegs))
	allSegs = append(allSegs, rootSegs...)
	allSegs = append(allSegs, subSegs...)

	// Only the leaf segment of rootDir and all segments of subdir may be created.
	creatableFrom := len(rootSegs) - 1
	if creatableFrom < 0 {
		creatableFrom = 0
	}

	for i, seg := range allSegs {
		allowCreate := create && i >= creatableFrom

		// On macOS, /var, /tmp, and /etc are system-level symlinks to private/{var,tmp,etc}.
		// Step through cur.OpenRoot("private") -> OpenRoot(seg) only when depth == 0
		// and cur.Readlink(seg) matches the exact macOS system alias.
		if i == 0 && runtime.GOOS == "darwin" && (seg == "var" || seg == "tmp" || seg == "etc") {
			lst, lerr := cur.Lstat(seg)
			if lerr == nil && lst.Mode()&os.ModeSymlink != 0 {
				target, rerr := cur.Readlink(seg)
				if rerr != nil || (target != "private/"+seg && target != "/private/"+seg) {
					_ = cur.Close()
					return nil, opErr(CodeSymlinkRejected, "refusing unexpected top-level symlink %q", seg)
				}
				privRoot, perr := openChildDirNoFollow(cur, "private", false)
				if perr != nil {
					_ = cur.Close()
					return nil, perr
				}
				_ = cur.Close()
				cur = privRoot

				next, nerr := openChildDirNoFollow(cur, seg, false)
				if nerr != nil {
					_ = cur.Close()
					return nil, nerr
				}
				_ = cur.Close()
				cur = next
				continue
			}
		}

		next, stepErr := openChildDirNoFollow(cur, seg, allowCreate)
		if stepErr != nil {
			_ = cur.Close()
			return nil, stepErr
		}
		_ = cur.Close()
		cur = next
	}

	return cur, nil
}

// openChildDirNoFollow steps one directory segment deeper inside an already-pinned
// *os.Root without following symlinks (neither external/absolute nor relative).
func openChildDirNoFollow(cur *os.Root, seg string, allowCreate bool) (*os.Root, error) {
	if err := ValidateSegment(seg); err != nil {
		return nil, err
	}

	lst, err := cur.Lstat(seg)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if !allowCreate {
				return nil, fmt.Errorf("missing directory segment %q: %w", seg, os.ErrNotExist)
			}
			if mkErr := cur.Mkdir(seg, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				if isSymlinkError(mkErr) {
					return nil, opErr(CodeSymlinkRejected, "refusing symlink during mkdir %q: %v", seg, mkErr)
				}
				return nil, opErr(CodeIOError, "mkdir %q: %v", seg, mkErr)
			}
			lst, err = cur.Lstat(seg)
			if err != nil {
				if isSymlinkError(err) {
					return nil, opErr(CodeSymlinkRejected, "refusing symlink after mkdir %q: %v", seg, err)
				}
				return nil, opErr(CodeIOError, "lstat after mkdir %q: %v", seg, err)
			}
		} else {
			if isSymlinkError(err) {
				return nil, opErr(CodeSymlinkRejected, "refusing symlink %q: %v", seg, err)
			}
			return nil, opErr(CodeIOError, "lstat %q: %v", seg, err)
		}
	}

	if lst.Mode()&os.ModeSymlink != 0 {
		return nil, opErr(CodeSymlinkRejected, "refusing symlink directory segment %q", seg)
	}
	if !lst.IsDir() {
		return nil, opErr(CodeSymlinkRejected, "refusing non-directory segment %q", seg)
	}

	child, err := cur.OpenRoot(seg)
	if err != nil {
		if isSymlinkError(err) {
			return nil, opErr(CodeSymlinkRejected, "refusing symlink or escaping segment %q: %v", seg, err)
		}
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("directory segment %q vanished: %w", seg, os.ErrNotExist)
		}
		return nil, opErr(CodeIOError, "open child root %q: %v", seg, err)
	}

	childStat, err := child.Stat(".")
	if err != nil {
		_ = child.Close()
		return nil, opErr(CodeIOError, "stat opened directory %q: %v", seg, err)
	}
	if !childStat.IsDir() || !os.SameFile(lst, childStat) {
		_ = child.Close()
		return nil, opErr(CodeTOCTOUDetected, "directory identity changed while opening %q", seg)
	}

	return child, nil
}

// openDescendantDir descends a validated list of relative segments starting from
// an already-pinned base *os.Root. Returns (base, false, nil) when segs is empty;
// otherwise returns (subRoot, true, nil) and the caller MUST close subRoot.
func openDescendantDir(base *os.Root, segs []string, create bool) (*os.Root, bool, error) {
	if len(segs) == 0 {
		return base, false, nil
	}
	cur := base
	owned := false
	for _, seg := range segs {
		next, err := openChildDirNoFollow(cur, seg, create)
		if owned {
			_ = cur.Close()
		}
		if err != nil {
			return nil, false, err
		}
		cur = next
		owned = true
	}
	return cur, owned, nil
}

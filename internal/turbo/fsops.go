package turbo

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/boitar/dsh-sora/internal/rootfs"
)

var defaultIgnoredDirs = map[string]struct{}{
	".git":         {},
	"node_modules": {},
	"dist":         {},
	"build":        {},
	"target":       {},
	".next":        {},
	"__pycache__":  {},
	".venv":        {},
	"vendor":       {},
}

var defaultOutlineExts = map[string]string{
	".go":  "go",
	".ts":  "ts",
	".tsx": "ts",
	".mts": "ts",
	".cts": "ts",
	".js":  "js",
	".jsx": "js",
	".mjs": "js",
	".cjs": "js",
	".py":  "python",
	".rs":  "rust",
	".java": "java",
	".md":  "markdown",
	".mdx": "markdown",
}

var windowsReservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {}, "COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {}, "LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

// DefaultWorkers returns the VDI-friendly default worker count: min(NumCPU, 4), clamped to 1..8.
func DefaultWorkers() int {
	n := runtime.NumCPU()
	if n > 4 {
		n = 4
	}
	return clampWorkers(n)
}

func clampWorkers(n int) int {
	if n <= 0 {
		return DefaultWorkers()
	}
	if n < MinWorkers {
		return MinWorkers
	}
	if n > MaxWorkers {
		return MaxWorkers
	}
	return n
}

// workerGate bounds total concurrent disk/CPU workers globally across all
// simultaneous requests handled by one Server instance.
type workerGate struct {
	mu    sync.Mutex
	cond  *sync.Cond
	limit int
	used  int
}

func newWorkerGate(limit int) *workerGate {
	g := &workerGate{limit: clampWorkers(limit)}
	g.cond = sync.NewCond(&g.mu)
	return g
}

func (g *workerGate) SetLimit(n int) {
	g.mu.Lock()
	g.limit = clampWorkers(n)
	g.cond.Broadcast()
	g.mu.Unlock()
}

func (g *workerGate) Limit() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.limit
}

func (g *workerGate) Acquire(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	stopWake := context.AfterFunc(ctx, func() {
		g.mu.Lock()
		g.cond.Broadcast()
		g.mu.Unlock()
	})
	defer stopWake()

	g.mu.Lock()
	defer g.mu.Unlock()
	for g.used >= g.limit && ctx.Err() == nil {
		g.cond.Wait()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	g.used++
	return nil
}

func (g *workerGate) Release() {
	g.mu.Lock()
	if g.used > 0 {
		g.used--
	}
	g.cond.Signal()
	g.mu.Unlock()
}

func mapRootFSErr(err error) error {
	if err == nil {
		return nil
	}
	var pe *ProtoError
	if errors.As(err, &pe) {
		return pe
	}
	var oe *rootfs.OpError
	if errors.As(err, &oe) {
		return &ProtoError{Code: oe.Code, Message: oe.Message, Err: oe}
	}
	if isPlatformSymlinkErr(err) {
		return &ProtoError{Code: CodeSymlinkRejected, Message: err.Error(), Err: err}
	}
	low := strings.ToLower(err.Error())
	if strings.Contains(low, "escapes from parent") ||
		strings.Contains(low, "symbolic link") ||
		strings.Contains(low, "symlink") ||
		strings.Contains(low, "reparse") {
		return &ProtoError{Code: CodeSymlinkRejected, Message: err.Error(), Err: err}
	}
	return &ProtoError{Code: CodeIOError, Message: err.Error(), Err: err}
}

func isWindowsReservedSegment(seg string) bool {
	base := seg
	if idx := strings.IndexByte(base, '.'); idx >= 0 {
		base = base[:idx]
	}
	_, reserved := windowsReservedNames[strings.ToUpper(base)]
	return reserved
}

func validateRelSegmentStrict(seg string) error {
	if err := rootfs.ValidateSegment(seg); err != nil {
		return mapRootFSErr(err)
	}
	if runtime.GOOS == "windows" {
		if strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") {
			return protoErr(CodeInvalidPath, "Windows path segment must not end with dot or space: %q", seg)
		}
		if isWindowsReservedSegment(seg) {
			return protoErr(CodeInvalidPath, "Windows reserved device name disallowed: %q", seg)
		}
	}
	return nil
}

func parseTurboRelPath(raw string, allowEmpty bool) ([]string, error) {
	segs, err := rootfs.ParseRelPath(raw, allowEmpty)
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	for _, seg := range segs {
		if err := validateRelSegmentStrict(seg); err != nil {
			return nil, err
		}
	}
	return segs, nil
}

// openPinnedWorkspace opens workspaceRoot (+ optional relative subpath) as a
// kernel-pinned *os.Root without mutating valid trailing whitespace in root paths.
func openPinnedWorkspace(workspaceRoot, subpath string) (*os.Root, error) {
	if strings.TrimSpace(workspaceRoot) == "" {
		return nil, protoErr(CodeInvalidPath, "workspaceRoot must not be empty")
	}
	for _, r := range workspaceRoot {
		if r < 0x20 || r == 0x7f {
			return nil, protoErr(CodeInvalidPath, "workspaceRoot contains control character")
		}
	}
	if strings.HasPrefix(workspaceRoot, `\\`) || strings.HasPrefix(workspaceRoot, "//") {
		return nil, protoErr(CodeInvalidPath, "UNC or Windows device namespace root paths are not allowed")
	}
	subSegs, err := parseTurboRelPath(subpath, true)
	if err != nil {
		return nil, err
	}

	// Fast path: delegate standard roots directly to internal/rootfs.OpenPinnedSubRoot.
	if workspaceRoot == strings.TrimSpace(workspaceRoot) {
		r, err := rootfs.OpenPinnedSubRoot(workspaceRoot, subpath, false)
		if err != nil {
			return nil, mapRootFSErr(err)
		}
		return r, nil
	}

	// Preserve legitimate leading/trailing whitespace in workspaceRoot by walking
	// segment-by-segment with os.OpenRoot directly (matching rootfs security invariants).
	absRoot, err := filepath.Abs(workspaceRoot)
	if err != nil {
		return nil, protoErr(CodeInvalidPath, "resolve absolute workspaceRoot: %v", err)
	}
	absRoot = filepath.Clean(absRoot)

	var fsRoot, rest string
	if runtime.GOOS == "windows" {
		vol := filepath.VolumeName(absRoot)
		if vol == "" || strings.HasPrefix(vol, `\\`) {
			return nil, protoErr(CodeInvalidPath, "unsupported Windows root volume: %q", absRoot)
		}
		fsRoot = vol + string(filepath.Separator)
		rest = strings.TrimPrefix(absRoot, fsRoot)
	} else {
		fsRoot = "/"
		rest = strings.TrimPrefix(absRoot, "/")
	}

	var allSegs []string
	if rest != "" {
		for _, seg := range strings.Split(rest, string(filepath.Separator)) {
			if seg == "" || seg == "." {
				continue
			}
			if seg == ".." {
				return nil, protoErr(CodeInvalidPath, "workspaceRoot contains parent traversal")
			}
			allSegs = append(allSegs, seg)
		}
	}
	allSegs = append(allSegs, subSegs...)

	cur, err := os.OpenRoot(fsRoot)
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	for i, seg := range allSegs {
		if i == 0 && runtime.GOOS == "darwin" && (seg == "var" || seg == "tmp" || seg == "etc") {
			if lst, lerr := cur.Lstat(seg); lerr == nil && lst.Mode()&os.ModeSymlink != 0 {
				target, rerr := cur.Readlink(seg)
				if rerr != nil || (target != "private/"+seg && target != "/private/"+seg) {
					_ = cur.Close()
					return nil, protoErr(CodeSymlinkRejected, "refusing unexpected top-level symlink %q", seg)
				}
				priv, perr := openChildDirPinned(cur, "private")
				_ = cur.Close()
				if perr != nil {
					return nil, perr
				}
				cur = priv
				next, nerr := openChildDirPinned(cur, seg)
				_ = cur.Close()
				if nerr != nil {
					return nil, nerr
				}
				cur = next
				continue
			}
		}
		next, stepErr := openChildDirPinned(cur, seg)
		_ = cur.Close()
		if stepErr != nil {
			return nil, stepErr
		}
		cur = next
	}
	return cur, nil
}

// openChildDirPinned steps one segment deeper inside an already-pinned *os.Root
// without following symlinks or NTFS junctions, verifying directory identity.
func openChildDirPinned(cur *os.Root, seg string) (*os.Root, error) {
	if err := validateRelSegmentStrict(seg); err != nil {
		return nil, err
	}
	lst, err := cur.Lstat(seg)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		return nil, mapRootFSErr(err)
	}
	// Reject symlinks, NTFS junctions (ModeIrregular/ModeSymlink), and non-dirs.
	if lst.Mode().Type() != os.ModeDir {
		return nil, protoErr(CodeSymlinkRejected, "refusing symlink or non-directory segment %q", seg)
	}
	child, err := cur.OpenRoot(seg)
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	st, err := child.Stat(".")
	if err != nil {
		_ = child.Close()
		return nil, mapRootFSErr(err)
	}
	if st.Mode().Type() != os.ModeDir || !os.SameFile(lst, st) {
		_ = child.Close()
		return nil, protoErr(CodeTOCTOUDetected, "directory identity changed while opening %q", seg)
	}
	return child, nil
}

// openDescendantPinned descends relative segments from base without following symlinks.
// Caller must close the returned *os.Root when owned == true.
func openDescendantPinned(base *os.Root, segs []string) (*os.Root, bool, error) {
	if len(segs) == 0 {
		return base, false, nil
	}
	cur := base
	owned := false
	for _, seg := range segs {
		next, err := openChildDirPinned(cur, seg)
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

func isBinaryBytes(data []byte) bool {
	limit := len(data)
	if limit > 8192 {
		limit = 8192
	}
	return bytes.IndexByte(data[:limit], 0) >= 0
}

// readRegularFilePinned safely opens the regular non-symlink file using
// O_NOFOLLOW|O_NONBLOCK (preventing FIFO blocking & symlink follows), validates
// file identity via f.Stat() + os.SameFile, checks the identity-bound LRU cache
// before reading bytes from disk, and caches misses safely.
func readRegularFilePinned(
	base *os.Root,
	workspaceRoot string,
	cacheRelPath string,
	segs []string,
	maxBytes int64,
	cache *FileCache,
) (data []byte, isBinary bool, size int64, cacheHit bool, err error) {
	if len(segs) == 0 {
		return nil, false, 0, false, protoErr(CodeInvalidPath, "empty relative file path")
	}
	parentSegs := segs[:len(segs)-1]
	fileName := segs[len(segs)-1]

	dirRoot, owned, derr := openDescendantPinned(base, parentSegs)
	if derr != nil {
		return nil, false, 0, false, derr
	}
	if owned {
		defer dirRoot.Close()
	}

	lst, lerr := dirRoot.Lstat(fileName)
	if lerr != nil {
		if errors.Is(lerr, os.ErrNotExist) {
			return nil, false, 0, false, lerr
		}
		return nil, false, 0, false, mapRootFSErr(lerr)
	}
	if !lst.Mode().IsRegular() {
		return nil, false, 0, false, protoErr(CodeSymlinkRejected, "refusing symlink, FIFO, or non-regular file %q", cacheRelPath)
	}
	if lst.Size() > maxBytes {
		return nil, false, lst.Size(), false, protoErr("FILE_TOO_LARGE", "file %q exceeds %d bytes", cacheRelPath, maxBytes)
	}

	// Always open with O_NOFOLLOW|O_NONBLOCK BEFORE consulting cache so we prove
	// the file is still readable, regular (never a swapped FIFO/symlink), and
	// verify os.SameFile(cachedStat, openedStat) for cache hits (I05 + I09).
	f, oerr := dirRoot.OpenFile(fileName, os.O_RDONLY|openReadFlags(), 0)
	if oerr != nil {
		return nil, false, 0, false, mapRootFSErr(oerr)
	}
	defer f.Close()

	fst, serr := f.Stat()
	if serr != nil {
		return nil, false, 0, false, mapRootFSErr(serr)
	}
	if !fst.Mode().IsRegular() {
		return nil, false, 0, false, protoErr(CodeSymlinkRejected, "refusing non-regular file %q", cacheRelPath)
	}
	if !os.SameFile(lst, fst) {
		return nil, false, 0, false, protoErr(CodeTOCTOUDetected, "file identity changed while opening %q", cacheRelPath)
	}
	if fst.Size() > maxBytes {
		return nil, false, fst.Size(), false, protoErr("FILE_TOO_LARGE", "file %q exceeds %d bytes", cacheRelPath, maxBytes)
	}

	key := CacheKey{WorkspaceRoot: workspaceRoot, RelPath: cacheRelPath}
	if cache != nil {
		if cached, bin, ok := cache.Get(key, fst); ok {
			return cached, bin, fst.Size(), true, nil
		}
	}

	raw, rerr := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if rerr != nil {
		return nil, false, 0, false, mapRootFSErr(rerr)
	}
	if int64(len(raw)) > maxBytes {
		return nil, false, int64(len(raw)), false, protoErr("FILE_TOO_LARGE", "file %q exceeds %d bytes", cacheRelPath, maxBytes)
	}

	bin := isBinaryBytes(raw)
	if cache != nil {
		cache.Put(key, fst, raw, bin)
	}
	return raw, bin, int64(len(raw)), false, nil
}

// ── Glob matching (supports *, ?, **, [abc], {a,b}) ──────────────────────────

type globMatcher struct {
	raw      string
	re       *regexp.Regexp
	baseRe   *regexp.Regexp
	hasSlash bool
}

func compileGlob(pattern string) (*globMatcher, error) {
	p := strings.TrimSpace(pattern)
	if p == "" {
		return nil, nil
	}
	if len(p) > 512 {
		return nil, protoErr(CodeInvalidRequest, "glob pattern exceeds 512 character limit")
	}
	p = strings.ReplaceAll(p, "\\", "/")
	p = strings.TrimPrefix(p, "./")
	hasSlash := strings.Contains(p, "/")
	re, err := globToRegexp(p)
	if err != nil {
		return nil, protoErr(CodeInvalidRequest, "invalid glob %q: %v", pattern, err)
	}
	var baseRe *regexp.Regexp
	if !hasSlash {
		baseRe = re
	}
	return &globMatcher{raw: p, re: re, baseRe: baseRe, hasSlash: hasSlash}, nil
}

func (g *globMatcher) Match(relPath string) bool {
	if g == nil {
		return true
	}
	if !g.hasSlash && g.baseRe != nil {
		return g.baseRe.MatchString(path.Base(relPath))
	}
	return g.re.MatchString(relPath)
}

func globToRegexp(glob string) (*regexp.Regexp, error) {
	var b strings.Builder
	b.WriteString("^")
	inBrace := 0
	for i := 0; i < len(glob); i++ {
		c := glob[i]
		switch c {
		case '*':
			if i+1 < len(glob) && glob[i+1] == '*' {
				if i+2 < len(glob) && glob[i+2] == '/' {
					b.WriteString("(?:.*/)?")
					i += 2
				} else {
					b.WriteString(".*")
					i++
				}
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '{':
			inBrace++
			b.WriteString("(?:")
		case '}':
			if inBrace > 0 {
				inBrace--
				b.WriteString(")")
			} else {
				b.WriteString(`}`)
			}
		case ',':
			if inBrace > 0 {
				b.WriteString("|")
			} else {
				b.WriteString(",")
			}
		case '[':
			end := i + 1
			if end < len(glob) && (glob[end] == '!' || glob[end] == '^') {
				end++
			}
			if end < len(glob) && glob[end] == ']' {
				end++
			}
			for end < len(glob) && glob[end] != ']' {
				end++
			}
			if end >= len(glob) {
				b.WriteString(`\[`)
			} else {
				cls := glob[i+1 : end]
				if strings.HasPrefix(cls, "!") {
					cls = "^" + cls[1:]
				}
				b.WriteString("[" + cls + "]")
				i = end
			}
		default:
			if strings.ContainsRune(`.+()|\^$`, rune(c)) {
				b.WriteByte('\\')
			}
			b.WriteByte(c)
		}
	}
	if inBrace != 0 {
		return nil, errors.New("unclosed brace in glob")
	}
	b.WriteString("$")
	return regexp.Compile(b.String())
}

// ── Operation 1: scan ───────────────────────────────────────────────────────

// ScanPayload specifies parameters for the `scan` operation.
type ScanPayload struct {
	Subpath        string `json:"subpath,omitempty"`
	Glob           string `json:"glob,omitempty"`
	MaxEntries     int    `json:"maxEntries,omitempty"`
	MaxDepth       int    `json:"maxDepth,omitempty"`
	IncludeIgnored bool   `json:"includeIgnored,omitempty"`
	IncludeDirs    bool   `json:"includeDirs,omitempty"`
	MaxParallel    int    `json:"maxParallel,omitempty"`
	TimeoutMs      int    `json:"timeoutMs,omitempty"`
}

// ScanEntry describes one discovered file or directory inside the workspace.
type ScanEntry struct {
	Path        string `json:"path"`
	IsDir       bool   `json:"isDir"`
	Size        int64  `json:"size"`
	ModTimeNano int64  `json:"modTimeNano,omitempty"`
}

// ScanResult is returned by the `scan` operation.
type ScanResult struct {
	Entries         []ScanEntry `json:"entries"`
	TotalFound      int         `json:"totalFound"`
	Truncated       bool        `json:"truncated"`
	SkippedSymlinks int         `json:"skippedSymlinks"`
	SkippedIgnored  int         `json:"skippedIgnored"`
	WorkersUsed     int         `json:"workersUsed"`
}

type walkDirJob struct {
	segs  []string
	rel   string
	depth int
}

func withOptionalTimeout(ctx context.Context, timeoutMs int, defaultMs int) (context.Context, context.CancelFunc) {
	ms := timeoutMs
	if ms <= 0 {
		ms = defaultMs
	}
	if ms > 120_000 {
		ms = 120_000
	}
	return context.WithTimeout(ctx, time.Duration(ms)*time.Millisecond)
}

func (s *Server) handleScan(ctx context.Context, workspaceRoot string, p ScanPayload) (*ScanResult, error) {
	opCtx, cancel := withOptionalTimeout(ctx, p.TimeoutMs, 30_000)
	defer cancel()

	glob, err := compileGlob(p.Glob)
	if err != nil {
		return nil, err
	}

	maxEntries := p.MaxEntries
	if maxEntries <= 0 {
		maxEntries = 2000
	}
	if maxEntries > 50_000 {
		maxEntries = 50_000
	}
	maxDepth := p.MaxDepth
	if maxDepth <= 0 {
		maxDepth = 32
	}
	if maxDepth > 64 {
		maxDepth = 64
	}
	workers := s.resolveWorkers(p.MaxParallel)

	base, err := openPinnedWorkspace(workspaceRoot, p.Subpath)
	if err != nil {
		return nil, err
	}
	defer base.Close()

	entries, truncated, skippedSym, skippedIgn, err := walkPinnedWorkspace(
		opCtx,
		base,
		glob,
		maxEntries,
		maxDepth,
		p.IncludeIgnored,
		p.IncludeDirs,
		workers,
		s.workers,
	)
	if err != nil {
		return nil, err
	}
	return &ScanResult{
		Entries:         entries,
		TotalFound:      len(entries),
		Truncated:       truncated,
		SkippedSymlinks: skippedSym,
		SkippedIgnored:  skippedIgn,
		WorkersUsed:     workers,
	}, nil
}

func walkPinnedWorkspace(
	ctx context.Context,
	base *os.Root,
	glob *globMatcher,
	maxEntries int,
	maxDepth int,
	includeIgnored bool,
	includeDirs bool,
	workers int,
	gate *workerGate,
) (entries []ScanEntry, truncated bool, skippedSymlinks int, skippedIgnored int, err error) {
	var (
		mu             sync.Mutex
		queue          = []walkDirJob{{segs: nil, rel: "", depth: 0}}
		visitedDirs    atomic.Int64
		active         = 0
		stopCollecting atomic.Bool
		symCount       atomic.Int64
		ignCount       atomic.Int64
		results        = make([]ScanEntry, 0, 256)
		cond           = sync.NewCond(&mu)
	)
	visitedDirs.Store(1)

	stopWake := context.AfterFunc(ctx, func() {
		mu.Lock()
		cond.Broadcast()
		mu.Unlock()
	})
	defer stopWake()

	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				for len(queue) == 0 && active > 0 && ctx.Err() == nil && !stopCollecting.Load() {
					cond.Wait()
				}
				if ctx.Err() != nil || stopCollecting.Load() || (len(queue) == 0 && active == 0) {
					cond.Broadcast()
					mu.Unlock()
					return
				}
				job := queue[0]
				queue = queue[1:]
				active++
				mu.Unlock()

				if gate != nil {
					if gerr := gate.Acquire(ctx); gerr != nil {
						mu.Lock()
						active--
						cond.Broadcast()
						mu.Unlock()
						return
					}
				}

				subDirs, localEntries, dirTrunc := scanSinglePinnedDir(
					ctx, base, job, glob, maxDepth, maxEntries, includeIgnored, includeDirs,
					&stopCollecting, &visitedDirs, &symCount, &ignCount,
				)

				if gate != nil {
					gate.Release()
				}

				mu.Lock()
				if dirTrunc {
					stopCollecting.Store(true)
				}
				for _, e := range localEntries {
					if len(results) >= maxEntries {
						stopCollecting.Store(true)
						break
					}
					results = append(results, e)
				}
				if !stopCollecting.Load() && ctx.Err() == nil && len(subDirs) > 0 {
					queue = append(queue, subDirs...)
				}
				active--
				cond.Broadcast()
				mu.Unlock()
			}
		}()
	}

	wg.Wait()

	if ctx.Err() != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, false, int(symCount.Load()), int(ignCount.Load()), protoErr(CodeTimeout, "scan timed out")
		}
		return nil, false, int(symCount.Load()), int(ignCount.Load()), protoErr(CodeCancelled, "scan cancelled")
	}

	sort.Slice(results, func(i, j int) bool {
		return results[i].Path < results[j].Path
	})

	return results, stopCollecting.Load(), int(symCount.Load()), int(ignCount.Load()), nil
}

func reserveDirSlot(counter *atomic.Int64, limit int64) bool {
	for {
		cur := counter.Load()
		if cur >= limit {
			return false
		}
		if counter.CompareAndSwap(cur, cur+1) {
			return true
		}
	}
}

// scanSinglePinnedDir reads directory entries in bounded batches of 128 so
// huge directories stop immediately upon cancellation, hitting maxEntries,
// or exhausting the global MaxWalkDirs directory budget (Blocking-05).
func scanSinglePinnedDir(
	ctx context.Context,
	base *os.Root,
	job walkDirJob,
	glob *globMatcher,
	maxDepth int,
	maxEntries int,
	includeIgnored bool,
	includeDirs bool,
	stopCollecting *atomic.Bool,
	visitedDirs *atomic.Int64,
	symCount *atomic.Int64,
	ignCount *atomic.Int64,
) ([]walkDirJob, []ScanEntry, bool) {
	if ctx.Err() != nil || stopCollecting.Load() {
		return nil, nil, false
	}
	dirRoot, owned, err := openDescendantPinned(base, job.segs)
	if err != nil {
		var pe *ProtoError
		if errors.As(err, &pe) && pe.Code == CodeSymlinkRejected {
			symCount.Add(1)
		}
		return nil, nil, false
	}
	if owned {
		defer dirRoot.Close()
	}

	dirFile, err := dirRoot.Open(".")
	if err != nil {
		return nil, nil, false
	}
	defer dirFile.Close()

	var subDirs []walkDirJob
	var found []ScanEntry
	truncated := false

	for {
		if ctx.Err() != nil || stopCollecting.Load() {
			break
		}
		batch, rerr := dirFile.ReadDir(128)
		for _, de := range batch {
			if ctx.Err() != nil || stopCollecting.Load() {
				break
			}
			name := de.Name()
			if validateRelSegmentStrict(name) != nil {
				continue
			}
			lst, lerr := dirRoot.Lstat(name)
			if lerr != nil {
				continue
			}
			modeType := lst.Mode().Type()
			if modeType&os.ModeSymlink != 0 || modeType&os.ModeIrregular != 0 {
				symCount.Add(1)
				continue
			}

			rel := name
			if job.rel != "" {
				rel = job.rel + "/" + name
			}

			if modeType == os.ModeDir {
				if !includeIgnored {
					if _, skip := defaultIgnoredDirs[name]; skip {
						ignCount.Add(1)
						continue
					}
				}
				if includeDirs && glob.Match(rel) {
					if len(found) >= maxEntries {
						truncated = true
						break
					}
					found = append(found, ScanEntry{
						Path:        rel,
						IsDir:       true,
						Size:        0,
						ModTimeNano: lst.ModTime().UnixNano(),
					})
				}
				if job.depth+1 <= maxDepth {
					if !reserveDirSlot(visitedDirs, MaxWalkDirs) {
						truncated = true
						stopCollecting.Store(true)
						break
					}
					childSegs := make([]string, len(job.segs)+1)
					copy(childSegs, job.segs)
					childSegs[len(job.segs)] = name
					subDirs = append(subDirs, walkDirJob{
						segs:  childSegs,
						rel:   rel,
						depth: job.depth + 1,
					})
				}
				continue
			}

			if !lst.Mode().IsRegular() {
				continue
			}
			if glob.Match(rel) {
				if len(found) >= maxEntries {
					truncated = true
					break
				}
				found = append(found, ScanEntry{
					Path:        rel,
					IsDir:       false,
					Size:        lst.Size(),
					ModTimeNano: lst.ModTime().UnixNano(),
				})
			}
		}
		if truncated || errors.Is(rerr, io.EOF) || rerr != nil {
			break
		}
	}
	return subDirs, found, truncated
}

// ── Operation 2: search ─────────────────────────────────────────────────────

// SearchPayload specifies parameters for multi-pattern concurrent `search`.
type SearchPayload struct {
	Patterns       []string `json:"patterns,omitempty"`
	Pattern        string   `json:"pattern,omitempty"`
	Literal        bool     `json:"literal,omitempty"`
	CaseSensitive  bool     `json:"caseSensitive,omitempty"`
	Include        string   `json:"include,omitempty"`
	Subpath        string   `json:"subpath,omitempty"`
	ContextLines   int      `json:"contextLines,omitempty"`
	MaxMatches     int      `json:"maxMatches,omitempty"`
	MaxPerFile     int      `json:"maxPerFile,omitempty"`
	MaxFiles       int      `json:"maxFiles,omitempty"`
	IncludeIgnored bool     `json:"includeIgnored,omitempty"`
	MaxParallel    int      `json:"maxParallel,omitempty"`
	TimeoutMs      int      `json:"timeoutMs,omitempty"`
}

// SearchMatch represents one line match inside a workspace file.
type SearchMatch struct {
	Path         string   `json:"path"`
	Line         int      `json:"line"`
	Column       int      `json:"column"`
	PatternIndex int      `json:"patternIndex"`
	Pattern      string   `json:"pattern"`
	Text         string   `json:"text"`
	Before       []string `json:"before,omitempty"`
	After        []string `json:"after,omitempty"`
}

// SearchResult is returned by the `search` operation.
type SearchResult struct {
	Matches         []SearchMatch `json:"matches"`
	FilesScanned    int           `json:"filesScanned"`
	FilesMatched    int           `json:"filesMatched"`
	Truncated       bool          `json:"truncated"`
	SkippedBinary   int           `json:"skippedBinary"`
	SkippedLarge    int           `json:"skippedLarge"`
	SkippedSymlinks int           `json:"skippedSymlinks"`
	CacheHits       int           `json:"cacheHits"`
	CacheMisses     int           `json:"cacheMisses"`
	WorkersUsed     int           `json:"workersUsed"`
}

type compiledPattern struct {
	raw     string
	re      *regexp.Regexp
	literal string
	fold    bool
}

func (cp compiledPattern) findIndex(line string) int {
	if cp.re != nil {
		loc := cp.re.FindStringIndex(line)
		if loc == nil {
			return -1
		}
		return loc[0]
	}
	if cp.fold {
		return strings.Index(strings.ToLower(line), cp.literal)
	}
	return strings.Index(line, cp.literal)
}

func (s *Server) handleSearch(ctx context.Context, workspaceRoot string, p SearchPayload) (*SearchResult, error) {
	opCtx, cancel := withOptionalTimeout(ctx, p.TimeoutMs, 30_000)
	defer cancel()

	rawPatterns := make([]string, 0, len(p.Patterns)+1)
	for _, pat := range p.Patterns {
		if pat != "" {
			if len(pat) > 512 {
				return nil, protoErr(CodeInvalidRequest, "search pattern exceeds 512 character limit")
			}
			rawPatterns = append(rawPatterns, pat)
		}
	}
	if len(rawPatterns) == 0 && p.Pattern != "" {
		if len(p.Pattern) > 512 {
			return nil, protoErr(CodeInvalidRequest, "search pattern exceeds 512 character limit")
		}
		rawPatterns = append(rawPatterns, p.Pattern)
	}
	if len(rawPatterns) == 0 {
		return nil, protoErr(CodeInvalidRequest, "search requires at least one non-empty pattern")
	}
	if len(rawPatterns) > 32 {
		return nil, protoErr(CodeInvalidRequest, "search accepts at most 32 patterns")
	}

	compiled := make([]compiledPattern, 0, len(rawPatterns))
	for _, pat := range rawPatterns {
		if p.Literal {
			lit := pat
			if !p.CaseSensitive {
				lit = strings.ToLower(pat)
			}
			compiled = append(compiled, compiledPattern{
				raw:     pat,
				literal: lit,
				fold:    !p.CaseSensitive,
			})
		} else {
			expr := pat
			if !p.CaseSensitive {
				expr = "(?i)" + pat
			}
			re, err := regexp.Compile(expr)
			if err != nil {
				return nil, protoErr(CodeInvalidRequest, "invalid search regex %q: %v", pat, err)
			}
			compiled = append(compiled, compiledPattern{raw: pat, re: re})
		}
	}

	includeGlob, err := compileGlob(p.Include)
	if err != nil {
		return nil, err
	}

	maxMatches := p.MaxMatches
	if maxMatches <= 0 {
		maxMatches = 200
	}
	if maxMatches > 5000 {
		maxMatches = 5000
	}
	maxPerFile := p.MaxPerFile
	if maxPerFile <= 0 {
		maxPerFile = 20
	}
	if maxPerFile > 500 {
		maxPerFile = 500
	}
	contextLines := p.ContextLines
	if contextLines < 0 {
		contextLines = 0
	}
	if contextLines > 5 {
		contextLines = 5
	}
	workers := s.resolveWorkers(p.MaxParallel)

	base, err := openPinnedWorkspace(workspaceRoot, p.Subpath)
	if err != nil {
		return nil, err
	}
	defer base.Close()

	maxFiles := p.MaxFiles
	if maxFiles <= 0 || maxFiles > 25_000 {
		maxFiles = 25_000
	}
	files, scanTrunc, skippedSym, _, err := walkPinnedWorkspace(
		opCtx, base, includeGlob, maxFiles, 32, p.IncludeIgnored, false, workers, s.workers,
	)
	if err != nil {
		return nil, err
	}

	var (
		idxCounter    atomic.Int64
		filesScanned  atomic.Int64
		filesMatched  atomic.Int64
		skippedBinary atomic.Int64
		skippedLarge  atomic.Int64
		symExtra      atomic.Int64
		cacheHits     atomic.Int64
		cacheMisses   atomic.Int64
		matchCount    atomic.Int64
		truncated     atomic.Bool
		mu            sync.Mutex
		allMatches    []SearchMatch
	)
	if scanTrunc {
		truncated.Store(true)
	}

	cachePrefix := p.Subpath
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if opCtx.Err() != nil {
					return
				}
				if int(matchCount.Load()) >= maxMatches {
					truncated.Store(true)
					return
				}
				i := int(idxCounter.Add(1) - 1)
				if i >= len(files) {
					return
				}
				ent := files[i]
				if ent.IsDir {
					continue
				}
				if ent.Size > MaxFileInspectBytes {
					skippedLarge.Add(1)
					continue
				}
				segs, serr := parseTurboRelPath(ent.Path, false)
				if serr != nil {
					continue
				}
				if gerr := s.workers.Acquire(opCtx); gerr != nil {
					return
				}
				func() {
					defer s.workers.Release()
					cachePath := ent.Path
					if cachePrefix != "" {
						cachePath = cachePrefix + "/" + ent.Path
					}
					data, bin, _, hit, rerr := readRegularFilePinned(
						base, workspaceRoot, cachePath, segs, MaxFileInspectBytes, s.cache,
					)
					if rerr != nil {
						var pe *ProtoError
						if errors.As(rerr, &pe) {
							switch pe.Code {
							case "FILE_TOO_LARGE":
								skippedLarge.Add(1)
							case CodeSymlinkRejected:
								symExtra.Add(1)
							}
						}
						return
					}
					if hit {
						cacheHits.Add(1)
					} else {
						cacheMisses.Add(1)
					}
					if bin {
						skippedBinary.Add(1)
						return
					}

					filesScanned.Add(1)
					fileMatches := searchLines(ent.Path, data, compiled, contextLines, maxPerFile)
					if len(fileMatches) == 0 {
						return
					}
					filesMatched.Add(1)
					mu.Lock()
					for _, m := range fileMatches {
						if len(allMatches) >= maxMatches {
							truncated.Store(true)
							break
						}
						allMatches = append(allMatches, m)
						matchCount.Add(1)
					}
					mu.Unlock()
				}()
			}
		}()
	}
	wg.Wait()

	if opCtx.Err() != nil {
		if errors.Is(opCtx.Err(), context.DeadlineExceeded) {
			return nil, protoErr(CodeTimeout, "search timed out")
		}
		return nil, protoErr(CodeCancelled, "search cancelled")
	}

	sort.Slice(allMatches, func(i, j int) bool {
		if allMatches[i].Path != allMatches[j].Path {
			return allMatches[i].Path < allMatches[j].Path
		}
		if allMatches[i].Line != allMatches[j].Line {
			return allMatches[i].Line < allMatches[j].Line
		}
		return allMatches[i].PatternIndex < allMatches[j].PatternIndex
	})

	return &SearchResult{
		Matches:         allMatches,
		FilesScanned:    int(filesScanned.Load()),
		FilesMatched:    int(filesMatched.Load()),
		Truncated:       truncated.Load(),
		SkippedBinary:   int(skippedBinary.Load()),
		SkippedLarge:    int(skippedLarge.Load()),
		SkippedSymlinks: skippedSym + int(symExtra.Load()),
		CacheHits:       int(cacheHits.Load()),
		CacheMisses:     int(cacheMisses.Load()),
		WorkersUsed:     workers,
	}, nil
}

func splitLinesClean(data []byte) []string {
	if len(data) == 0 {
		return nil
	}
	s := string(data)
	raw := strings.Split(s, "\n")
	if len(raw) > 0 && raw[len(raw)-1] == "" {
		raw = raw[:len(raw)-1]
	}
	for i := range raw {
		raw[i] = strings.TrimSuffix(raw[i], "\r")
	}
	return raw
}

func searchLines(relPath string, data []byte, patterns []compiledPattern, contextLines, maxPerFile int) []SearchMatch {
	lines := splitLinesClean(data)
	if len(lines) == 0 {
		return nil
	}
	var out []SearchMatch
	for idx, line := range lines {
		scanLine := strings.ToValidUTF8(line, "\uFFFD")
		if len(scanLine) > MaxSliceLineBytes {
			scanLine, _ = truncateUTF8Bytes(scanLine, MaxSliceLineBytes)
		}
		for pi, pat := range patterns {
			col := pat.findIndex(scanLine)
			if col < 0 {
				continue
			}
			var before []string
			if contextLines > 0 {
				start := idx - contextLines
				if start < 0 {
					start = 0
				}
				for k := start; k < idx; k++ {
					before = append(before, strings.Clone(truncateLine(strings.ToValidUTF8(lines[k], "\uFFFD"), 400)))
				}
			}
			var after []string
			if contextLines > 0 {
				end := idx + contextLines + 1
				if end > len(lines) {
					end = len(lines)
				}
				for k := idx + 1; k < end; k++ {
					after = append(after, strings.Clone(truncateLine(strings.ToValidUTF8(lines[k], "\uFFFD"), 400)))
				}
			}
			out = append(out, SearchMatch{
				Path:         relPath,
				Line:         idx + 1,
				Column:       col + 1,
				PatternIndex: pi,
				Pattern:      pat.raw,
				Text:         strings.Clone(truncateLine(scanLine, 500)),
				Before:       before,
				After:        after,
			})
			if len(out) >= maxPerFile {
				return out
			}
		}
	}
	return out
}

// ── Operation 3: read_slices ────────────────────────────────────────────────

// ReadSliceSpec describes one file slice to read.
type ReadSliceSpec struct {
	Path      string `json:"path"`
	StartLine int    `json:"startLine,omitempty"`
	EndLine   int    `json:"endLine,omitempty"`
}

// ReadSlicesPayload specifies a batch of file slice reads.
type ReadSlicesPayload struct {
	Subpath       string          `json:"subpath,omitempty"`
	Requests      []ReadSliceSpec `json:"requests"`
	MaxLines      int             `json:"maxLines,omitempty"`
	MaxTotalBytes int             `json:"maxTotalBytes,omitempty"`
	MaxParallel   int             `json:"maxParallel,omitempty"`
	TimeoutMs     int             `json:"timeoutMs,omitempty"`
}

// ReadSliceItem holds the outcome of one slice read.
type ReadSliceItem struct {
	Path       string `json:"path"`
	OK         bool   `json:"ok"`
	Code       string `json:"code,omitempty"`
	Error      string `json:"error,omitempty"`
	TotalLines int    `json:"totalLines"`
	StartLine  int    `json:"startLine"`
	EndLine    int    `json:"endLine"`
	Binary     bool   `json:"binary"`
	Truncated  bool   `json:"truncated"`
	Content    string `json:"content,omitempty"`
}

// ReadSlicesResult is returned by `read_slices`.
type ReadSlicesResult struct {
	Slices      []ReadSliceItem `json:"slices"`
	Truncated   bool            `json:"truncated"`
	WorkersUsed int             `json:"workersUsed"`
}

func (s *Server) handleReadSlices(ctx context.Context, workspaceRoot string, p ReadSlicesPayload) (*ReadSlicesResult, error) {
	opCtx, cancel := withOptionalTimeout(ctx, p.TimeoutMs, 20_000)
	defer cancel()

	if len(p.Requests) == 0 {
		return nil, protoErr(CodeInvalidRequest, "read_slices requires at least one request")
	}
	if len(p.Requests) > 64 {
		return nil, protoErr(CodeInvalidRequest, "read_slices accepts at most 64 requests per call")
	}

	maxLines := p.MaxLines
	if maxLines <= 0 {
		maxLines = 400
	}
	if maxLines > 2000 {
		maxLines = 2000
	}
	totalBudget := p.MaxTotalBytes
	if totalBudget <= 0 || totalBudget > MaxReadSlicesResponseBytes {
		totalBudget = MaxReadSlicesResponseBytes
	}
	workers := s.resolveWorkers(p.MaxParallel)
	if workers > len(p.Requests) {
		workers = len(p.Requests)
	}

	base, err := openPinnedWorkspace(workspaceRoot, p.Subpath)
	if err != nil {
		return nil, err
	}
	defer base.Close()

	// Atomically reserve cumulative byte budget across all concurrent slice workers
	// BEFORE appending each line so worst-case allocated memory never exceeds totalBudget (R2-B05).
	results := make([]ReadSliceItem, len(p.Requests))
	var (
		idxCounter      atomic.Int64
		remainingBudget atomic.Int64
		budgetTruncated atomic.Bool
	)
	remainingBudget.Store(int64(totalBudget))

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if opCtx.Err() != nil {
					return
				}
				i := int(idxCounter.Add(1) - 1)
				if i >= len(p.Requests) {
					return
				}
				if gerr := s.workers.Acquire(opCtx); gerr != nil {
					return
				}
				func() {
					defer s.workers.Release()
					spec := p.Requests[i]
					if remainingBudget.Load() <= 0 {
						budgetTruncated.Store(true)
						results[i] = ReadSliceItem{
							Path:      spec.Path,
							OK:        true,
							Truncated: true,
						}
						return
					}
					item := s.readOneSlice(base, workspaceRoot, p.Subpath, spec, maxLines, &remainingBudget)
					if item.Truncated {
						budgetTruncated.Store(true)
					}
					results[i] = item
				}()
			}
		}()
	}
	wg.Wait()

	if opCtx.Err() != nil {
		if errors.Is(opCtx.Err(), context.DeadlineExceeded) {
			return nil, protoErr(CodeTimeout, "read_slices timed out")
		}
		return nil, protoErr(CodeCancelled, "read_slices cancelled")
	}

	anyTrunc := budgetTruncated.Load()
	for i := range results {
		if results[i].Truncated {
			anyTrunc = true
		}
	}

	return &ReadSlicesResult{
		Slices:      results,
		Truncated:   anyTrunc,
		WorkersUsed: workers,
	}, nil
}

// reserveBudgetAtomic atomically deducts up to want bytes from remaining (returning
// the exact granted amount in [0..want]) so concurrent workers can never oversubscribe (R2-B05).
func reserveBudgetAtomic(remaining *atomic.Int64, want int64) int64 {
	if want <= 0 {
		return 0
	}
	for {
		cur := remaining.Load()
		if cur <= 0 {
			return 0
		}
		take := want
		if take > cur {
			take = cur
		}
		if remaining.CompareAndSwap(cur, cur-take) {
			return take
		}
	}
}

func (s *Server) readOneSlice(base *os.Root, workspaceRoot, subpath string, spec ReadSliceSpec, maxLines int, remainingBudget *atomic.Int64) ReadSliceItem {
	segs, err := parseTurboRelPath(spec.Path, false)
	if err != nil {
		pe := mapRootFSErr(err).(*ProtoError)
		return ReadSliceItem{Path: spec.Path, OK: false, Code: pe.Code, Error: pe.Message}
	}
	cachePath := spec.Path
	if subpath != "" {
		cachePath = subpath + "/" + spec.Path
	}
	data, bin, _, _, err := readRegularFilePinned(
		base, workspaceRoot, cachePath, segs, MaxFileInspectBytes, s.cache,
	)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ReadSliceItem{Path: spec.Path, OK: false, Code: "NOT_FOUND", Error: fmt.Sprintf("file not found: %s", spec.Path)}
		}
		pe := mapRootFSErr(err).(*ProtoError)
		return ReadSliceItem{Path: spec.Path, OK: false, Code: pe.Code, Error: pe.Message}
	}
	if bin {
		return ReadSliceItem{
			Path:   spec.Path,
			OK:     true,
			Binary: true,
		}
	}

	lines := splitLinesClean(data)
	total := len(lines)
	if total == 0 {
		return ReadSliceItem{
			Path:       spec.Path,
			OK:         true,
			TotalLines: 0,
			StartLine:  0,
			EndLine:    0,
			Content:    "",
		}
	}

	start := spec.StartLine
	if start <= 0 {
		start = 1
	}
	if start > total {
		return ReadSliceItem{
			Path:       spec.Path,
			OK:         true,
			TotalLines: total,
			StartLine:  start,
			EndLine:    total,
			Content:    "",
		}
	}
	end := spec.EndLine
	if end <= 0 || end > total {
		end = total
	}
	if end < start {
		end = start
	}
	truncated := false
	if end-start+1 > maxLines {
		end = start + maxLines - 1
		truncated = true
	}

	var b strings.Builder
	actualEnd := start - 1
	for ln := start; ln <= end; ln++ {
		prefix := fmt.Sprintf("%d: ", ln)
		maxTextBytes := MaxSliceLineBytes - len(prefix)
		if maxTextBytes < 0 {
			maxTextBytes = 0
		}
		// Normalize invalid UTF-8 BEFORE byte budgeting/truncation so json.Marshal
		// cannot amplify 0xFF (1B -> 3B U+FFFD) past 64 KiB / 4 MiB ceilings (Blocking-05).
		lineText := strings.ToValidUTF8(lines[ln-1], "\uFFFD")
		if len(lineText) > maxTextBytes {
			lineText = truncateLine(lineText, maxTextBytes)
			truncated = true
		}
		formatted := prefix + lineText
		need := int64(len(formatted))
		needNewline := b.Len() > 0
		if needNewline {
			need++
		}
		granted := reserveBudgetAtomic(remainingBudget, need)
		if granted < need {
			if b.Len() == 0 && granted > 0 {
				trimmed, _ := truncateUTF8Bytes(formatted, int(granted))
				if len(trimmed) > 0 {
					b.WriteString(trimmed)
					actualEnd = ln
				}
				if unused := granted - int64(len(trimmed)); unused > 0 {
					remainingBudget.Add(unused)
				}
			} else if granted > 0 {
				remainingBudget.Add(granted)
			}
			truncated = true
			break
		}
		if needNewline {
			b.WriteByte('\n')
		}
		b.WriteString(formatted)
		actualEnd = ln
	}
	if actualEnd < total {
		truncated = true
	}
	if actualEnd < start {
		actualEnd = start
	}

	return ReadSliceItem{
		Path:       spec.Path,
		OK:         true,
		TotalLines: total,
		StartLine:  start,
		EndLine:    actualEnd,
		Binary:     false,
		Truncated:  truncated,
		Content:    b.String(),
	}
}

// ── Operation 4: outline ────────────────────────────────────────────────────

// OutlinePayload specifies files or directory to extract code declarations from.
type OutlinePayload struct {
	Paths          []string `json:"paths,omitempty"`
	Subpath        string   `json:"subpath,omitempty"`
	Include        string   `json:"include,omitempty"`
	Match          string   `json:"match,omitempty"`
	MaxFiles       int      `json:"maxFiles,omitempty"`
	MaxSymbols     int      `json:"maxSymbols,omitempty"`
	IncludeIgnored bool     `json:"includeIgnored,omitempty"`
	MaxParallel    int      `json:"maxParallel,omitempty"`
	TimeoutMs      int      `json:"timeoutMs,omitempty"`
}

// OutlineSymbol is one structural declaration extracted from a file.
type OutlineSymbol struct {
	Line int    `json:"line"`
	Kind string `json:"kind"`
	Text string `json:"text"`
}

// OutlineFile holds the extracted outline for one file.
type OutlineFile struct {
	Path       string          `json:"path"`
	Language   string          `json:"language"`
	TotalLines int             `json:"totalLines"`
	Symbols    []OutlineSymbol `json:"symbols"`
	Error      string          `json:"error,omitempty"`
	Code       string          `json:"code,omitempty"`
}

// OutlineResult is returned by `outline`.
type OutlineResult struct {
	Files       []OutlineFile `json:"files"`
	Truncated   bool          `json:"truncated"`
	WorkersUsed int           `json:"workersUsed"`
}

var (
	reGoDecl       = regexp.MustCompile(`^(?:package\s+\w+|func\s+(?:\([^)]*\)\s*)?\w+|type\s+\w+\s+(?:struct|interface|func|\S+)|(?:const|var)\s+\w+)`)
	reTSDecl       = regexp.MustCompile(`^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|enum\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)`)
	reTSMethod     = regexp.MustCompile(`^\s{2,4}(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|async\s+)*(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\{`)
	rePyDecl       = regexp.MustCompile(`^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*`)
	reRustDecl     = regexp.MustCompile(`^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod|type)\b`)
	reJavaDecl     = regexp.MustCompile(`^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|default|sealed|non-sealed)\s+)*(?:(?:class|interface|enum|record)\s+\w+|(?:[\w<>\[\],.?]+\s+)+[a-zA-Z_]\w*\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{)`)
	reMarkdownHead = regexp.MustCompile(`^(#{1,6})\s+\S`)
)

func (s *Server) handleOutline(ctx context.Context, workspaceRoot string, p OutlinePayload) (*OutlineResult, error) {
	opCtx, cancel := withOptionalTimeout(ctx, p.TimeoutMs, 30_000)
	defer cancel()

	var matchRe *regexp.Regexp
	if strings.TrimSpace(p.Match) != "" {
		if len(p.Match) > 512 {
			return nil, protoErr(CodeInvalidRequest, "outline match regex exceeds 512 character limit")
		}
		re, err := regexp.Compile("(?i)" + p.Match)
		if err != nil {
			return nil, protoErr(CodeInvalidRequest, "invalid outline match regex %q: %v", p.Match, err)
		}
		matchRe = re
	}
	maxFiles := p.MaxFiles
	if maxFiles <= 0 {
		maxFiles = 200
	}
	if maxFiles > 2000 {
		maxFiles = 2000
	}
	maxSymbols := p.MaxSymbols
	if maxSymbols <= 0 {
		maxSymbols = 1000
	}
	if maxSymbols > 10_000 {
		maxSymbols = 10_000
	}
	workers := s.resolveWorkers(p.MaxParallel)

	base, err := openPinnedWorkspace(workspaceRoot, p.Subpath)
	if err != nil {
		return nil, err
	}
	defer base.Close()

	var targetPaths []string
	var truncated bool
	if len(p.Paths) > 0 {
		if len(p.Paths) > maxFiles {
			targetPaths = p.Paths[:maxFiles]
			truncated = true
		} else {
			targetPaths = p.Paths
		}
	} else {
		includeGlob, gerr := compileGlob(p.Include)
		if gerr != nil {
			return nil, gerr
		}
		scanned, scanTrunc, _, _, werr := walkPinnedWorkspace(
			opCtx, base, includeGlob, maxFiles*4, 32, p.IncludeIgnored, false, workers, s.workers,
		)
		if werr != nil {
			return nil, werr
		}
		truncated = scanTrunc
		for _, ent := range scanned {
			if ent.IsDir || ent.Size > MaxFileInspectBytes {
				continue
			}
			ext := strings.ToLower(path.Ext(ent.Path))
			if p.Include == "" {
				if _, ok := defaultOutlineExts[ext]; !ok {
					continue
				}
			}
			targetPaths = append(targetPaths, ent.Path)
			if len(targetPaths) >= maxFiles {
				truncated = true
				break
			}
		}
	}

	if len(targetPaths) == 0 {
		return &OutlineResult{Files: []OutlineFile{}, Truncated: truncated, WorkersUsed: workers}, nil
	}
	if workers > len(targetPaths) {
		workers = len(targetPaths)
	}

	outFiles := make([]OutlineFile, len(targetPaths))
	var (
		idxCounter      atomic.Int64
		symRemaining    atomic.Int64
		byteRemaining   atomic.Int64
		budgetTruncated atomic.Bool
	)
	symRemaining.Store(int64(maxSymbols))
	byteRemaining.Store(int64(MaxOutlineResponseBytes))

	var wg sync.WaitGroup
	cachePrefix := p.Subpath
	explicitPaths := len(p.Paths) > 0

	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if opCtx.Err() != nil {
					return
				}
				if symRemaining.Load() <= 0 || byteRemaining.Load() <= 0 {
					budgetTruncated.Store(true)
					return
				}
				i := int(idxCounter.Add(1) - 1)
				if i >= len(targetPaths) {
					return
				}
				rel := targetPaths[i]
				segs, serr := parseTurboRelPath(rel, false)
				if serr != nil {
					pe := mapRootFSErr(serr).(*ProtoError)
					outFiles[i] = OutlineFile{Path: rel, Code: pe.Code, Error: pe.Message}
					continue
				}
				if gerr := s.workers.Acquire(opCtx); gerr != nil {
					return
				}
				func() {
					defer s.workers.Release()
					cachePath := rel
					if cachePrefix != "" {
						cachePath = cachePrefix + "/" + rel
					}
					data, bin, _, _, rerr := readRegularFilePinned(
						base, workspaceRoot, cachePath, segs, MaxFileInspectBytes, s.cache,
					)
					if rerr != nil {
						if explicitPaths {
							if errors.Is(rerr, os.ErrNotExist) {
								outFiles[i] = OutlineFile{Path: rel, Code: "NOT_FOUND", Error: fmt.Sprintf("file not found: %s", rel)}
							} else {
								pe := mapRootFSErr(rerr).(*ProtoError)
								outFiles[i] = OutlineFile{Path: rel, Code: pe.Code, Error: pe.Message}
							}
						}
						return
					}
					if bin {
						return
					}
					lang := detectOutlineLang(rel)
					lines := splitLinesClean(data)
					syms, hitCap := extractOutlineSymbolsBudgeted(lang, lines, matchRe, &symRemaining, &byteRemaining)
					if hitCap {
						budgetTruncated.Store(true)
					}
					outFiles[i] = OutlineFile{
						Path:       rel,
						Language:   lang,
						TotalLines: len(lines),
						Symbols:    syms,
					}
				}()
			}
		}()
	}
	wg.Wait()

	if opCtx.Err() != nil {
		if errors.Is(opCtx.Err(), context.DeadlineExceeded) {
			return nil, protoErr(CodeTimeout, "outline timed out")
		}
		return nil, protoErr(CodeCancelled, "outline cancelled")
	}

	if budgetTruncated.Load() {
		truncated = true
	}

	filtered := make([]OutlineFile, 0, len(outFiles))
	totalSyms := 0
	totalBytes := 0
	for _, f := range outFiles {
		if f.Path == "" {
			continue
		}
		if f.Error != "" {
			filtered = append(filtered, f)
			continue
		}
		if !explicitPaths && len(f.Symbols) == 0 {
			continue
		}
		if totalSyms >= maxSymbols || totalBytes >= MaxOutlineResponseBytes {
			truncated = true
			break
		}
		if totalSyms+len(f.Symbols) > maxSymbols {
			remain := maxSymbols - totalSyms
			f.Symbols = f.Symbols[:remain]
			truncated = true
		}
		kept := make([]OutlineSymbol, 0, len(f.Symbols))
		for _, sym := range f.Symbols {
			cost := len(sym.Text) + 32
			if totalBytes+cost > MaxOutlineResponseBytes {
				truncated = true
				break
			}
			totalBytes += cost
			kept = append(kept, sym)
		}
		f.Symbols = kept
		if !explicitPaths && len(f.Symbols) == 0 {
			continue
		}
		totalSyms += len(f.Symbols)
		filtered = append(filtered, f)
	}

	return &OutlineResult{
		Files:       filtered,
		Truncated:   truncated,
		WorkersUsed: workers,
	}, nil
}

func detectOutlineLang(relPath string) string {
	if lang, ok := defaultOutlineExts[strings.ToLower(path.Ext(relPath))]; ok {
		return lang
	}
	return "generic"
}

func extractOutlineSymbolsBudgeted(
	lang string,
	lines []string,
	matchRe *regexp.Regexp,
	symRemaining *atomic.Int64,
	byteRemaining *atomic.Int64,
) ([]OutlineSymbol, bool) {
	var out []OutlineSymbol
	inCodeFence := false
	for idx, raw := range lines {
		if symRemaining.Load() <= 0 || byteRemaining.Load() <= 0 {
			return out, true
		}
		scanRaw := strings.ToValidUTF8(raw, "\uFFFD")
		if len(scanRaw) > MaxSliceLineBytes {
			scanRaw, _ = truncateUTF8Bytes(scanRaw, MaxSliceLineBytes)
		}
		trimmed := strings.TrimSpace(scanRaw)
		if trimmed == "" {
			continue
		}
		var kind string
		switch lang {
		case "go":
			if reGoDecl.MatchString(scanRaw) {
				kind = classifyPrefix(trimmed)
			}
		case "ts", "js":
			if reTSDecl.MatchString(scanRaw) {
				kind = classifyPrefix(trimmed)
			} else if m := reTSMethod.FindStringSubmatch(scanRaw); len(m) == 2 {
				name := m[1]
				if name != "if" && name != "for" && name != "while" && name != "switch" && name != "catch" && name != "return" {
					kind = "method"
				}
			}
		case "python":
			if rePyDecl.MatchString(scanRaw) {
				kind = classifyPrefix(trimmed)
			}
		case "rust":
			if reRustDecl.MatchString(scanRaw) {
				kind = classifyPrefix(trimmed)
			}
		case "java":
			if !strings.HasPrefix(trimmed, "//") && !strings.HasPrefix(trimmed, "*") && reJavaDecl.MatchString(scanRaw) {
				kind = classifyPrefix(trimmed)
			}
		case "markdown":
			if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
				inCodeFence = !inCodeFence
				continue
			}
			if !inCodeFence && reMarkdownHead.MatchString(trimmed) {
				kind = "heading"
			}
		default:
			if reTSDecl.MatchString(scanRaw) || rePyDecl.MatchString(scanRaw) || reGoDecl.MatchString(scanRaw) || reMarkdownHead.MatchString(trimmed) {
				kind = classifyPrefix(trimmed)
			}
		}
		if kind == "" {
			continue
		}
		text := strings.Clone(truncateLine(trimmed, 240))
		if matchRe != nil && !matchRe.MatchString(text) {
			continue
		}
		cost := int64(len(text)) + 32
		if reserveBudgetAtomic(symRemaining, 1) < 1 {
			return out, true
		}
		if reserveBudgetAtomic(byteRemaining, cost) < cost {
			symRemaining.Add(1)
			return out, true
		}
		out = append(out, OutlineSymbol{
			Line: idx + 1,
			Kind: kind,
			Text: text,
		})
	}
	return out, false
}

func classifyPrefix(trimmed string) string {
	low := strings.ToLower(trimmed)
	switch {
	case strings.HasPrefix(low, "#"):
		return "heading"
	case strings.Contains(low, "interface "):
		return "interface"
	case strings.Contains(low, "struct "):
		return "struct"
	case strings.Contains(low, "class "):
		return "class"
	case strings.Contains(low, "enum "):
		return "enum"
	case strings.Contains(low, "trait "):
		return "trait"
	case strings.Contains(low, "impl ") || strings.HasPrefix(low, "impl<"):
		return "impl"
	case strings.HasPrefix(low, "package "):
		return "package"
	case strings.Contains(low, "type "):
		return "type"
	case strings.Contains(low, "func ") || strings.Contains(low, "function ") || strings.Contains(low, "def ") || strings.Contains(low, "fn "):
		return "function"
	default:
		return "decl"
	}
}

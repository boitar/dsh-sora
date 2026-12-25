package redacthelper

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/boitar/dsh-sora/internal/pii/guard"
	"github.com/boitar/dsh-sora/internal/redact"
)

const maxDownloadRedirects = 5

// guardLabels translates AstrLink Guard BIO labels to redact's Model labels.
var guardLabels = map[string]string{
	"private_person":  "private_person",
	"private_address": "private_address",
	"phone":           "private_phone",
	"email":           "private_email",
	"account":         "account_number",
	"payment_card":    "account_number",
	"common_secret":   "secret",
	"url":             "private_url",
	"ip_address":      "ip_address",
	"private_date":    "private_date",
}

func mapGuardLabel(l string) string {
	if mapped, ok := guardLabels[l]; ok {
		return mapped
	}
	return l
}

// guardRunner abstracts guard.Model so unit tests can inject deterministic finders.
type guardRunner interface {
	Find(text string) []guard.Span
	Close()
}

type verifyCacheEntry struct {
	size      int64
	mtimeNano int64
	ok        bool
}

// ModelManager manages the optional local AstrLink Guard model on disk and in RAM.
type ModelManager struct {
	mu          sync.Mutex
	defaultDir  string
	specs       []guard.ModelFileSpec
	httpClient  *http.Client
	loadFn      func(dir string) (guardRunner, error)
	maxZipBytes int64
	inferSem    chan struct{}

	loadedDir   string
	loadedModel guardRunner

	verifyCache map[string]verifyCacheEntry

	downloading bool
	dlCancel    context.CancelFunc
	dlDir       string
	dlProgress  DownloadProgress
	dlError     string
}

func downloadCheckRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= maxDownloadRedirects {
		return fmt.Errorf("stopped after %d redirects", maxDownloadRedirects)
	}
	if req == nil || req.URL == nil {
		return errors.New("redirect target URL is missing")
	}
	scheme := strings.ToLower(req.URL.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("redirect to disallowed URL scheme %q (only http and https are allowed)", req.URL.Scheme)
	}
	if req.URL.Host == "" {
		return errors.New("redirect target URL must include a host")
	}
	return nil
}

// NewModelManager constructs a ModelManager with official pinned AstrLink Guard specs.
func NewModelManager(defaultDir string) *ModelManager {
	return &ModelManager{
		defaultDir: defaultDir,
		specs:      append([]guard.ModelFileSpec(nil), guard.AstrLinkGuardFiles...),
		httpClient: &http.Client{
			Timeout:       0, // governed by request context
			CheckRedirect: downloadCheckRedirect,
		},
		maxZipBytes: MaxZipExtractBytes,
		inferSem:    make(chan struct{}, 1),
		loadFn: func(dir string) (guardRunner, error) {
			return guard.Load(dir)
		},
		verifyCache: make(map[string]verifyCacheEntry),
	}
}

func (m *ModelManager) resolveDir(dir string) string {
	dir = strings.TrimSpace(dir)
	if dir != "" {
		return filepath.Clean(dir)
	}
	m.mu.Lock()
	d := m.defaultDir
	m.mu.Unlock()
	if strings.TrimSpace(d) != "" {
		return filepath.Clean(d)
	}
	if dshHome := strings.TrimSpace(os.Getenv("DSH_HOME")); dshHome != "" {
		return filepath.Join(dshHome, "models", "astrlink-guard")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".dsh", "models", "astrlink-guard")
	}
	return filepath.Join(os.TempDir(), "dsh-sora-models", "astrlink-guard")
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// isSensitiveSystemDir reports whether p is a filesystem root or a sensitive
// OS system directory (or any subdirectory underneath it).
// macOS per-user temporary folders (/var/folders/... and /private/var/folders/...)
// are explicitly allowed so ephemeral test directories work cleanly.
func isSensitiveSystemDir(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return true
	}
	slash := strings.ReplaceAll(s, `\`, "/")
	for strings.HasSuffix(slash, "/") && len(slash) > 1 {
		// Keep Windows drive root "C:/" intact
		if len(slash) == 3 && slash[1] == ':' {
			break
		}
		slash = strings.TrimSuffix(slash, "/")
	}

	// Reject POSIX root "/"
	if slash == "/" {
		return true
	}

	// Check Windows drive-letter paths (case-insensitive, cross-platform safe)
	if len(slash) >= 2 && ((slash[0] >= 'A' && slash[0] <= 'Z') || (slash[0] >= 'a' && slash[0] <= 'z')) && slash[1] == ':' {
		rest := strings.ToLower(slash[2:])
		if rest == "" || rest == "/" {
			return true
		}
		winBlocked := []string{
			"/windows",
			"/program files",
			"/program files (x86)",
			"/programdata",
			"/system volume information",
		}
		for _, b := range winBlocked {
			if rest == b || strings.HasPrefix(rest, b+"/") {
				return true
			}
		}
		return false
	}

	low := strings.ToLower(slash)

	// Allow macOS per-user temp dirs under /var/folders/... and /private/var/folders/...
	if strings.HasPrefix(low, "/var/folders/") || strings.HasPrefix(low, "/private/var/folders/") {
		return false
	}

	unixBlocked := []string{
		"/system",
		"/library",
		"/usr",
		"/bin",
		"/sbin",
		"/etc",
		"/var",
		"/private/etc",
		"/private/var",
		"/dev",
		"/proc",
		"/sys",
		"/applications",
	}
	for _, b := range unixBlocked {
		if low == b || strings.HasPrefix(low, b+"/") {
			return true
		}
	}
	return false
}

// resolveRealPathForCheck resolves symlinks on p if it exists, or on its
// nearest existing ancestor directory and reattaches the remaining segments.
func resolveRealPathForCheck(absPath string) (string, error) {
	cur := filepath.Clean(absPath)
	var tail []string
	for {
		realCur, err := filepath.EvalSymlinks(cur)
		if err == nil {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, realCur)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return absPath, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

// CleanTargetDir resolves, canonicalizes, and security-checks a target model
// directory. Rejects empty paths, control characters, filesystem roots,
// sensitive OS system directories, and symlinks pointing into sensitive areas.
func (m *ModelManager) CleanTargetDir(rawDir string) (string, error) {
	if hasControlChars(rawDir) {
		return "", protoErr(CodeInvalidRequest, "modelDir contains control characters")
	}
	resolved := m.resolveDir(rawDir)
	if strings.TrimSpace(resolved) == "" || hasControlChars(resolved) {
		return "", protoErr(CodeInvalidRequest, "modelDir is empty or invalid")
	}

	// Check raw Windows-style paths even when running on Unix (and vice versa).
	if isSensitiveSystemDir(resolved) {
		return "", protoErr(CodeInvalidRequest, "modelDir %q points to a protected system directory", resolved)
	}

	absPath, err := filepath.Abs(resolved)
	if err != nil {
		return "", protoErr(CodeInvalidRequest, "resolve modelDir: %v", err)
	}
	absPath = filepath.Clean(absPath)
	if isSensitiveSystemDir(absPath) {
		return "", protoErr(CodeInvalidRequest, "modelDir %q points to a protected system directory", absPath)
	}

	realPath, err := resolveRealPathForCheck(absPath)
	if err != nil {
		return "", protoErr(CodeInvalidRequest, "resolve real modelDir: %v", err)
	}
	if isSensitiveSystemDir(realPath) {
		return "", protoErr(CodeInvalidRequest, "modelDir real path %q points to a protected system directory", realPath)
	}

	// Reject a target leaf that is itself a symlink.
	if fi, err := os.Lstat(absPath); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return "", protoErr(CodeInvalidRequest, "modelDir %q must not be a symbolic link", absPath)
		}
		if !fi.IsDir() {
			return "", protoErr(CodeInvalidRequest, "modelDir %q is not a directory", absPath)
		}
	}

	return realPath, nil
}

func (m *ModelManager) expectedTotalBytes() int64 {
	var total int64
	for _, s := range m.specs {
		total += s.Size
	}
	return total
}

func (m *ModelManager) specMap() map[string]guard.ModelFileSpec {
	out := make(map[string]guard.ModelFileSpec, len(m.specs))
	for _, s := range m.specs {
		out[s.Name] = s
	}
	return out
}

func verifyFileInRoot(root *os.Root, name string, spec guard.ModelFileSpec) (exists bool, size int64, mtime int64, ok bool, isSymlink bool) {
	info, err := root.Lstat(name)
	if err != nil {
		return false, 0, 0, false, false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return true, 0, 0, false, true
	}
	if !info.Mode().IsRegular() {
		return true, 0, 0, false, false
	}
	size = info.Size()
	mtime = info.ModTime().UnixNano()
	if size != spec.Size {
		return true, size, mtime, false, false
	}
	return true, size, mtime, true, false
}

func hashFileInRoot(root *os.Root, name string, spec guard.ModelFileSpec) bool {
	f, err := root.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, spec.Size+1))
	if err != nil || n != spec.Size {
		return false
	}
	got := hex.EncodeToString(h.Sum(nil))
	return strings.EqualFold(got, spec.SHA256)
}

func (m *ModelManager) verifyFileCachedRoot(root *os.Root, dir string, spec guard.ModelFileSpec) (exists bool, size int64, ok bool) {
	if root == nil {
		return false, 0, false
	}
	exists, size, mtime, sizeOK, isSymlink := verifyFileInRoot(root, spec.Name, spec)
	if !exists || isSymlink || !sizeOK {
		return exists && !isSymlink, size, false
	}
	cacheKey := filepath.Join(dir, spec.Name)
	m.mu.Lock()
	cached, hit := m.verifyCache[cacheKey]
	m.mu.Unlock()
	if hit && cached.size == size && cached.mtimeNano == mtime {
		return true, size, cached.ok
	}
	passed := hashFileInRoot(root, spec.Name, spec)
	m.mu.Lock()
	m.verifyCache[cacheKey] = verifyCacheEntry{size: size, mtimeNano: mtime, ok: passed}
	m.mu.Unlock()
	return true, size, passed
}

func (m *ModelManager) invalidateCache(dir string) {
	m.mu.Lock()
	for _, spec := range m.specs {
		delete(m.verifyCache, filepath.Join(dir, spec.Name))
	}
	m.mu.Unlock()
}

// rejectSymlinkTarget ensures name inside root is NOT a symbolic link (or non-regular file).
func rejectSymlinkInRoot(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to touch symbolic link %q inside model directory", name)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("refusing to overwrite non-regular entry %q inside model directory", name)
	}
	return nil
}

// Status inspects disk files (via os.OpenRoot + cached SHA-256 verification),
// RAM load state, and active download progress.
func (m *ModelManager) Status(dir string) ModelStatus {
	target, err := m.CleanTargetDir(dir)
	if err != nil {
		target = m.resolveDir(dir)
	}

	var root *os.Root
	if err == nil {
		if r, rerr := os.OpenRoot(target); rerr == nil {
			root = r
			defer root.Close()
		}
	}

	files := make([]ModelFileStatus, 0, len(m.specs))
	allExist := true
	allVerified := true
	var totalDisk int64
	for _, spec := range m.specs {
		exists, size, ok := m.verifyFileCachedRoot(root, target, spec)
		if !exists {
			allExist = false
			allVerified = false
		} else {
			totalDisk += size
			if !ok {
				allVerified = false
			}
		}
		files = append(files, ModelFileStatus{
			Name:         spec.Name,
			Exists:       exists,
			Size:         size,
			ExpectedSize: spec.Size,
			SHA256OK:     ok,
		})
	}
	m.mu.Lock()
	loaded := m.loadedModel != nil && filepath.Clean(m.loadedDir) == filepath.Clean(target)
	downloading := m.downloading
	prog := m.dlProgress
	dlErr := m.dlError
	m.mu.Unlock()

	backend := ""
	if loaded {
		backend = "cpu-go-simd"
	}
	return ModelStatus{
		ModelDir:      target,
		Installed:     allExist,
		Verified:      allVerified,
		Loaded:        loaded,
		Backend:       backend,
		TotalBytes:    totalDisk,
		ExpectedBytes: m.expectedTotalBytes(),
		Files:         files,
		Downloading:   downloading,
		Progress:      prog,
		Error:         dlErr,
	}
}

// IsLoaded reports whether a model is currently resident in memory.
func (m *ModelManager) IsLoaded() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.loadedModel != nil
}

// Unload releases the loaded model from memory.
func (m *ModelManager) Unload() {
	m.mu.Lock()
	old := m.loadedModel
	m.loadedModel = nil
	m.loadedDir = ""
	m.mu.Unlock()
	if old != nil {
		old.Close()
	}
}

// EnsureLoaded loads the model from dir into RAM if verified (via os.OpenRoot)
// and not already loaded.
func (m *ModelManager) EnsureLoaded(dir string) error {
	target, err := m.CleanTargetDir(dir)
	if err != nil {
		return err
	}
	m.mu.Lock()
	if m.loadedModel != nil && filepath.Clean(m.loadedDir) == filepath.Clean(target) {
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()

	root, err := os.OpenRoot(target)
	if err != nil {
		return fmt.Errorf("open model dir: %w", err)
	}
	defer root.Close()

	for _, spec := range m.specs {
		_, _, ok := m.verifyFileCachedRoot(root, target, spec)
		if !ok {
			return fmt.Errorf("model file %s missing or failed checksum verification", spec.Name)
		}
	}
	loaded, err := m.loadFn(target)
	if err != nil {
		return err
	}
	m.mu.Lock()
	old := m.loadedModel
	m.loadedModel = loaded
	m.loadedDir = target
	m.mu.Unlock()
	if old != nil {
		old.Close()
	}
	return nil
}

// FindWithTimeout runs AstrLink Guard over texts with a hard timeoutMs deadline
// and a non-blocking single-slot concurrency semaphore (inferSem). If another
// inference is already in flight (e.g. a previously timed-out call still finishing),
// this call degrades immediately to rules-only (nil, true) without queuing up CPU work.
func (m *ModelManager) FindWithTimeout(ctx context.Context, texts []string, minScore float64, timeoutMs int) ([][]redact.Found, bool) {
	if len(texts) == 0 {
		return nil, false
	}
	m.mu.Lock()
	mdl := m.loadedModel
	m.mu.Unlock()
	if mdl == nil {
		return nil, true
	}

	// Non-blocking concurrency guard: never pile up background inference goroutines.
	select {
	case m.inferSem <- struct{}{}:
	default:
		return nil, true
	}

	if minScore < guard.Floor {
		minScore = guard.Floor
	}
	if minScore > 0.99 {
		minScore = 0.99
	}
	if timeoutMs <= 0 {
		timeoutMs = 2500
	}

	type inferResult struct {
		found [][]redact.Found
		err   bool
	}
	ch := make(chan inferResult, 1)
	go func() {
		defer func() {
			<-m.inferSem
		}()
		defer func() {
			if recover() != nil {
				ch <- inferResult{err: true}
			}
		}()
		out := make([][]redact.Found, len(texts))
		for i, text := range texts {
			if ctx.Err() != nil {
				ch <- inferResult{err: true}
				return
			}
			spans := mdl.Find(text)
			if len(spans) == 0 {
				continue
			}
			var fs []redact.Found
			for _, sp := range spans {
				if sp.Score < minScore {
					continue
				}
				fs = append(fs, redact.Found{
					Start: sp.Start,
					End:   sp.End,
					Label: mapGuardLabel(sp.Label),
					Score: sp.Score,
				})
			}
			out[i] = fs
		}
		ch <- inferResult{found: out}
	}()

	timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
	defer timer.Stop()
	select {
	case res := <-ch:
		if res.err {
			return nil, true
		}
		return res.found, false
	case <-timer.C:
		return nil, true
	case <-ctx.Done():
		return nil, true
	}
}

func validateHTTPURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("URL is empty")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("unsupported URL scheme %q (only http and https are allowed)", u.Scheme)
	}
	if u.Host == "" {
		return nil, errors.New("URL must include a host")
	}
	return u, nil
}

func (m *ModelManager) cleanupPartFiles(dir string) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return
	}
	defer root.Close()
	for _, spec := range m.specs {
		partName := "." + spec.Name + ".part"
		if info, err := root.Lstat(partName); err == nil && info.Mode()&os.ModeSymlink == 0 {
			_ = root.Remove(partName)
		}
	}
	zipPart := ".astrlink-guard-download.zip.part"
	if info, err := root.Lstat(zipPart); err == nil && info.Mode()&os.ModeSymlink == 0 {
		_ = root.Remove(zipPart)
	}
}

// CancelDownload aborts an active download and cleans up temporary .part files.
func (m *ModelManager) CancelDownload() bool {
	m.mu.Lock()
	cancel := m.dlCancel
	dir := m.dlDir
	active := m.downloading
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if dir != "" {
		m.cleanupPartFiles(dir)
	}
	return active
}

// Download fetches the 3 pinned AstrLink Guard files (either directly from base URL
// or from a single .zip URL), enforces strict redirect + size + SHA-256 verification,
// writes and renames strictly inside an os.OpenRoot handle, and hot-loads the model
// when autoLoad is true.
func (m *ModelManager) Download(parentCtx context.Context, targetDir, sourceMode, customBaseURL string, autoLoad bool) (ModelStatus, error) {
	target, err := m.CleanTargetDir(targetDir)
	if err != nil {
		return m.Status(targetDir), err
	}

	var baseURL string
	switch strings.TrimSpace(sourceMode) {
	case "", "huggingface":
		baseURL = guard.DefaultBaseURL
	case "custom_url":
		u, err := validateHTTPURL(customBaseURL)
		if err != nil {
			return m.Status(target), protoErr(CodeInvalidRequest, "invalid customBaseUrl: %v", err)
		}
		baseURL = u.String()
	default:
		return m.Status(target), protoErr(CodeInvalidRequest, "unsupported sourceMode %q", sourceMode)
	}
	parsedBase, err := validateHTTPURL(baseURL)
	if err != nil {
		return m.Status(target), protoErr(CodeInvalidRequest, "invalid download URL: %v", err)
	}

	if err := os.MkdirAll(target, 0o700); err != nil {
		return m.Status(target), protoErr(CodeIOError, "create model dir: %v", err)
	}
	// Re-verify real path after MkdirAll and pin via os.OpenRoot.
	target, err = m.CleanTargetDir(target)
	if err != nil {
		return m.Status(target), err
	}
	root, err := os.OpenRoot(target)
	if err != nil {
		return m.Status(target), protoErr(CodeIOError, "open model root: %v", err)
	}
	defer root.Close()

	// Reject existing symlinks for any target file before starting network I/O.
	for _, spec := range m.specs {
		if err := rejectSymlinkInRoot(root, spec.Name); err != nil {
			return m.Status(target), protoErr(CodeInvalidRequest, "%v", err)
		}
		if err := rejectSymlinkInRoot(root, "."+spec.Name+".part"); err != nil {
			return m.Status(target), protoErr(CodeInvalidRequest, "%v", err)
		}
	}

	dlCtx, cancel := context.WithCancel(parentCtx)
	m.mu.Lock()
	if m.downloading {
		m.mu.Unlock()
		cancel()
		return m.Status(target), protoErr(CodeBusy, "a model download is already in progress")
	}
	m.downloading = true
	m.dlCancel = cancel
	m.dlDir = target
	m.dlError = ""
	m.dlProgress = DownloadProgress{
		DoneBytes:   0,
		TotalBytes:  m.expectedTotalBytes(),
		CurrentFile: "",
	}
	m.mu.Unlock()

	defer func() {
		cancel()
		m.mu.Lock()
		m.downloading = false
		m.dlCancel = nil
		m.dlDir = ""
		m.mu.Unlock()
	}()

	isZipURL := strings.HasSuffix(strings.ToLower(parsedBase.Path), ".zip")
	var dlErr error
	if isZipURL {
		dlErr = m.downloadZipURL(dlCtx, root, target, parsedBase.String())
	} else {
		dlErr = m.downloadBaseDirURL(dlCtx, root, target, parsedBase.String())
	}
	if dlErr != nil {
		m.cleanupPartFiles(target)
		m.mu.Lock()
		if errors.Is(dlErr, context.Canceled) || dlCtx.Err() != nil {
			m.dlError = "download cancelled"
		} else {
			m.dlError = dlErr.Error()
		}
		m.mu.Unlock()
		if errors.Is(dlErr, context.Canceled) || dlCtx.Err() != nil {
			return m.Status(target), protoErr(CodeCancelled, "model download cancelled")
		}
		return m.Status(target), protoErr(CodeModelError, "%v", dlErr)
	}

	m.invalidateCache(target)
	if autoLoad {
		if err := m.EnsureLoaded(target); err != nil {
			m.mu.Lock()
			m.dlError = err.Error()
			m.mu.Unlock()
			return m.Status(target), protoErr(CodeModelError, "load model after download: %v", err)
		}
	}
	return m.Status(target), nil
}

func (m *ModelManager) downloadBaseDirURL(ctx context.Context, root *os.Root, target, baseURL string) error {
	if !strings.HasSuffix(baseURL, "/") {
		baseURL += "/"
	}
	var baseDone int64
	partNames := make([]string, len(m.specs))
	for idx, spec := range m.specs {
		fileURL := baseURL + spec.Name
		partName := "." + spec.Name + ".part"
		partNames[idx] = partName

		m.mu.Lock()
		m.dlProgress.CurrentFile = spec.Name
		m.mu.Unlock()

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, fileURL, nil)
		if err != nil {
			return fmt.Errorf("build request for %s: %w", spec.Name, err)
		}
		resp, err := m.httpClient.Do(req)
		if err != nil {
			return fmt.Errorf("download %s: %w", spec.Name, err)
		}
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			return fmt.Errorf("download %s: HTTP %d", spec.Name, resp.StatusCode)
		}

		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if idx == 0 && strings.Contains(ct, "application/zip") {
			_ = resp.Body.Close()
			return m.downloadZipURL(ctx, root, target, strings.TrimSuffix(baseURL, "/"))
		}

		// Hard byte ceiling: read at most spec.Size + 1 bytes so oversized responses fail immediately.
		limitedBody := io.LimitReader(resp.Body, spec.Size+1)
		err = m.streamVerifyToRoot(ctx, limitedBody, root, partName, spec, baseDone)
		_ = resp.Body.Close()
		if err != nil {
			return err
		}
		baseDone += spec.Size
	}

	// All 3 files downloaded and SHA-256 verified: rename atomically inside os.Root.
	for idx, spec := range m.specs {
		if err := rejectSymlinkInRoot(root, spec.Name); err != nil {
			return err
		}
		if err := root.Rename(partNames[idx], spec.Name); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
	}
	return nil
}

func (m *ModelManager) downloadZipURL(ctx context.Context, root *os.Root, target, zipURL string) error {
	zipPartName := ".astrlink-guard-download.zip.part"
	if err := rejectSymlinkInRoot(root, zipPartName); err != nil {
		return err
	}
	defer func() {
		if info, err := root.Lstat(zipPartName); err == nil && info.Mode()&os.ModeSymlink == 0 {
			_ = root.Remove(zipPartName)
		}
	}()

	m.mu.Lock()
	m.dlProgress.CurrentFile = filepath.Base(zipURL)
	m.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, zipURL, nil)
	if err != nil {
		return fmt.Errorf("build zip request: %w", err)
	}
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("download zip: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download zip: HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > m.maxZipBytes {
		return fmt.Errorf("zip archive exceeds maximum size limit (%d bytes)", m.maxZipBytes)
	}
	if resp.ContentLength > 0 {
		m.mu.Lock()
		m.dlProgress.TotalBytes = resp.ContentLength
		m.mu.Unlock()
	}

	f, err := root.OpenFile(zipPartName, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("create zip temp file: %w", err)
	}
	limitedBody := io.LimitReader(resp.Body, m.maxZipBytes+1)
	buf := make([]byte, 64*1024)
	var written int64
	for {
		if ctx.Err() != nil {
			_ = f.Close()
			return ctx.Err()
		}
		n, rerr := limitedBody.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > m.maxZipBytes {
				_ = f.Close()
				return fmt.Errorf("zip archive exceeds maximum size limit (%d bytes)", m.maxZipBytes)
			}
			if _, werr := f.Write(buf[:n]); werr != nil {
				_ = f.Close()
				return werr
			}
			m.mu.Lock()
			m.dlProgress.DoneBytes = written
			m.mu.Unlock()
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if rerr != nil {
			_ = f.Close()
			return rerr
		}
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return m.extractZipVerified(filepath.Join(target, zipPartName), root)
}

func (m *ModelManager) streamVerifyToRoot(ctx context.Context, body io.Reader, root *os.Root, partName string, spec guard.ModelFileSpec, baseDone int64) error {
	if err := rejectSymlinkInRoot(root, partName); err != nil {
		return err
	}
	f, err := root.OpenFile(partName, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("create %s: %w", spec.Name, err)
	}
	h := sha256.New()
	buf := make([]byte, 64*1024)
	var written int64
	for {
		if ctx.Err() != nil {
			_ = f.Close()
			return ctx.Err()
		}
		n, rerr := body.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > spec.Size {
				_ = f.Close()
				return fmt.Errorf("%s exceeds expected size %d bytes", spec.Name, spec.Size)
			}
			if _, werr := f.Write(buf[:n]); werr != nil {
				_ = f.Close()
				return werr
			}
			_, _ = h.Write(buf[:n])
			m.mu.Lock()
			m.dlProgress.DoneBytes = baseDone + written
			m.mu.Unlock()
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if rerr != nil {
			_ = f.Close()
			return rerr
		}
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if written != spec.Size {
		return fmt.Errorf("%s size mismatch: got %d bytes, want %d bytes", spec.Name, written, spec.Size)
	}
	gotHash := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(gotHash, spec.SHA256) {
		return fmt.Errorf("%s sha256 mismatch: got %s, want %s", spec.Name, gotHash, spec.SHA256)
	}
	return nil
}

// Import verifies and installs the 3 pinned AstrLink Guard files from either a
// local directory (direct or int8/ subdir) or a local .zip archive using os.OpenRoot.
func (m *ModelManager) Import(sourcePath, targetDir string, autoLoad bool) (ModelStatus, error) {
	sourcePath = strings.TrimSpace(sourcePath)
	if sourcePath == "" || hasControlChars(sourcePath) {
		return m.Status(targetDir), protoErr(CodeInvalidRequest, "sourcePath is required")
	}
	target, err := m.CleanTargetDir(targetDir)
	if err != nil {
		return m.Status(targetDir), err
	}
	info, err := os.Stat(sourcePath)
	if err != nil {
		return m.Status(target), protoErr(CodeIOError, "stat sourcePath: %v", err)
	}
	if err := os.MkdirAll(target, 0o700); err != nil {
		return m.Status(target), protoErr(CodeIOError, "create model dir: %v", err)
	}
	target, err = m.CleanTargetDir(target)
	if err != nil {
		return m.Status(target), err
	}
	root, err := os.OpenRoot(target)
	if err != nil {
		return m.Status(target), protoErr(CodeIOError, "open model root: %v", err)
	}
	defer root.Close()

	for _, spec := range m.specs {
		if err := rejectSymlinkInRoot(root, spec.Name); err != nil {
			return m.Status(target), protoErr(CodeInvalidRequest, "%v", err)
		}
		if err := rejectSymlinkInRoot(root, "."+spec.Name+".part"); err != nil {
			return m.Status(target), protoErr(CodeInvalidRequest, "%v", err)
		}
	}

	if info.IsDir() {
		if err := m.importFromDir(sourcePath, target, root); err != nil {
			m.cleanupPartFiles(target)
			return m.Status(target), protoErr(CodeModelError, "%v", err)
		}
	} else if strings.HasSuffix(strings.ToLower(sourcePath), ".zip") {
		if err := m.extractZipVerified(sourcePath, root); err != nil {
			m.cleanupPartFiles(target)
			return m.Status(target), protoErr(CodeModelError, "%v", err)
		}
	} else {
		return m.Status(target), protoErr(CodeInvalidRequest, "sourcePath must be a directory or a .zip archive")
	}

	m.invalidateCache(target)
	m.mu.Lock()
	m.dlError = ""
	m.mu.Unlock()
	if autoLoad {
		if err := m.EnsureLoaded(target); err != nil {
			return m.Status(target), protoErr(CodeModelError, "load model after import: %v", err)
		}
	}
	return m.Status(target), nil
}

func (m *ModelManager) importFromDir(srcDir, target string, dstRoot *os.Root) error {
	candidateDir := srcDir
	if _, err := os.Stat(filepath.Join(srcDir, m.specs[0].Name)); err != nil {
		sub := filepath.Join(srcDir, "int8")
		if fi, subErr := os.Stat(sub); subErr == nil && fi.IsDir() {
			candidateDir = sub
		}
	}

	srcRoot, err := os.OpenRoot(candidateDir)
	if err != nil {
		return fmt.Errorf("open source directory: %w", err)
	}
	defer srcRoot.Close()

	// Verify all 3 source files (rejecting symlinks) BEFORE copying anything.
	for _, spec := range m.specs {
		exists, _, _, sizeOK, isSymlink := verifyFileInRoot(srcRoot, spec.Name, spec)
		if isSymlink {
			return fmt.Errorf("source file %s must not be a symbolic link", spec.Name)
		}
		if !exists || !sizeOK || !hashFileInRoot(srcRoot, spec.Name, spec) {
			return fmt.Errorf("verify %s: missing or checksum mismatch", spec.Name)
		}
	}

	// If source directory IS target directory, in-place verification succeeded.
	if srcAbs, err1 := filepath.EvalSymlinks(candidateDir); err1 == nil {
		if dstAbs, err2 := filepath.EvalSymlinks(target); err2 == nil && filepath.Clean(srcAbs) == filepath.Clean(dstAbs) {
			return nil
		}
	}

	partNames := make([]string, len(m.specs))
	for idx, spec := range m.specs {
		partName := "." + spec.Name + ".part"
		partNames[idx] = partName

		in, err := srcRoot.Open(spec.Name)
		if err != nil {
			return err
		}
		err = m.streamVerifyToRoot(context.Background(), io.LimitReader(in, spec.Size+1), dstRoot, partName, spec, 0)
		_ = in.Close()
		if err != nil {
			return err
		}
	}
	for idx, spec := range m.specs {
		if err := rejectSymlinkInRoot(dstRoot, spec.Name); err != nil {
			return err
		}
		if err := dstRoot.Rename(partNames[idx], spec.Name); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
	}
	return nil
}

func isUnsafeZipEntryPath(name string) bool {
	if name == "" || hasControlChars(name) {
		return true
	}
	if strings.HasPrefix(name, "/") || strings.HasPrefix(name, `\`) {
		return true
	}
	// Reject Windows drive prefix (e.g. C:\...)
	if len(name) >= 2 && ((name[0] >= 'A' && name[0] <= 'Z') || (name[0] >= 'a' && name[0] <= 'z')) && name[1] == ':' {
		return true
	}
	normalized := strings.ReplaceAll(name, `\`, "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// isAllowedModelZipLayout accepts ONLY:
//   - <file>
//   - int8/<file>
//   - <pkg>/<file>
//   - <pkg>/int8/<file>
func isAllowedModelZipLayout(normalizedPath, expectedName string) bool {
	trimmed := strings.TrimPrefix(normalizedPath, "./")
	parts := strings.Split(trimmed, "/")
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			return false
		}
	}
	switch len(parts) {
	case 1:
		return parts[0] == expectedName
	case 2:
		return parts[1] == expectedName
	case 3:
		return strings.EqualFold(parts[1], "int8") && parts[2] == expectedName
	default:
		return false
	}
}

func (m *ModelManager) extractZipVerified(zipPath string, dstRoot *os.Root) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("open zip archive: %w", err)
	}
	defer zr.Close()

	specs := m.specMap()
	found := make(map[string]*zip.File, len(m.specs))
	var totalUncompressed uint64

	for _, zf := range zr.File {
		// Reject ANY Zip Slip path traversal entry inside the archive immediately.
		if isUnsafeZipEntryPath(zf.Name) {
			return fmt.Errorf("unsafe path traversal entry in zip: %q", zf.Name)
		}
		mode := zf.Mode()
		if mode&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink entry is not allowed in zip: %q", zf.Name)
		}
		if zf.FileInfo().IsDir() {
			continue
		}
		// Reject non-regular special file modes (devices, named pipes, sockets, etc.).
		// Note: mode == 0 occurs in Windows/DOS-created zips for regular files.
		if mode != 0 && !mode.IsRegular() {
			return fmt.Errorf("non-regular file entry is not allowed in zip: %q", zf.Name)
		}
		totalUncompressed += zf.UncompressedSize64
		if totalUncompressed > uint64(m.maxZipBytes) {
			return fmt.Errorf("zip decompressed size exceeds %d bytes limit", m.maxZipBytes)
		}
		normalized := strings.ReplaceAll(zf.Name, `\`, "/")
		base := filepath.Base(normalized)
		if _, wanted := specs[base]; wanted {
			if !isAllowedModelZipLayout(normalized, base) {
				return fmt.Errorf("model file %q is in disallowed zip path layout %q", base, zf.Name)
			}
			if _, dup := found[base]; dup {
				return fmt.Errorf("duplicate model file %q in zip archive", base)
			}
			found[base] = zf
		}
	}

	for _, spec := range m.specs {
		if _, ok := found[spec.Name]; !ok {
			return fmt.Errorf("zip archive is missing required file %q", spec.Name)
		}
	}

	partNames := make([]string, len(m.specs))
	var totalExtracted int64
	for idx, spec := range m.specs {
		zf := found[spec.Name]
		rc, err := zf.Open()
		if err != nil {
			return fmt.Errorf("open %s in zip: %w", spec.Name, err)
		}
		remaining := m.maxZipBytes - totalExtracted
		if remaining < spec.Size {
			_ = rc.Close()
			return fmt.Errorf("zip decompressed size exceeds %d bytes limit", m.maxZipBytes)
		}
		limited := io.LimitReader(rc, spec.Size+1)
		partName := "." + spec.Name + ".part"
		partNames[idx] = partName
		err = m.streamVerifyToRoot(context.Background(), limited, dstRoot, partName, spec, totalExtracted)
		_ = rc.Close()
		if err != nil {
			return err
		}
		totalExtracted += spec.Size
	}

	for idx, spec := range m.specs {
		if err := rejectSymlinkInRoot(dstRoot, spec.Name); err != nil {
			return err
		}
		if err := dstRoot.Rename(partNames[idx], spec.Name); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
	}
	return nil
}

// Delete removes ONLY the allowlisted AstrLink Guard files (and their .part /
// .prep caches) inside modelDir via os.OpenRoot, strictly refusing any symlink
// target, never deleting unrelated user files, and unloads the model from RAM.
func (m *ModelManager) Delete(targetDir string) (ModelStatus, error) {
	target, err := m.CleanTargetDir(targetDir)
	if err != nil {
		return m.Status(targetDir), err
	}
	m.CancelDownload()
	m.Unload()

	root, err := os.OpenRoot(target)
	if err != nil {
		if os.IsNotExist(err) {
			m.invalidateCache(target)
			return m.Status(target), nil
		}
		return m.Status(target), protoErr(CodeIOError, "open model root: %v", err)
	}
	defer root.Close()

	allowNames := make([]string, 0, len(m.specs)*2+2)
	for _, spec := range m.specs {
		allowNames = append(allowNames, spec.Name, "."+spec.Name+".part")
	}
	allowNames = append(allowNames, "model_int8.onnx.prep", ".astrlink-guard-download.zip.part")

	// Pre-flight check: reject deleting any symlink entry before touching disk.
	for _, name := range allowNames {
		if info, lerr := root.Lstat(name); lerr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return m.Status(target), protoErr(CodeInvalidRequest, "refusing to delete symbolic link %q inside model directory", name)
			}
			if !info.Mode().IsRegular() {
				return m.Status(target), protoErr(CodeInvalidRequest, "refusing to delete non-regular entry %q inside model directory", name)
			}
		} else if !os.IsNotExist(lerr) {
			return m.Status(target), protoErr(CodeIOError, "stat %s: %v", name, lerr)
		}
	}

	for _, name := range allowNames {
		if err := root.Remove(name); err != nil && !os.IsNotExist(err) {
			return m.Status(target), protoErr(CodeIOError, "remove %s: %v", name, err)
		}
	}
	m.invalidateCache(target)
	m.mu.Lock()
	m.dlError = ""
	m.dlProgress = DownloadProgress{}
	m.mu.Unlock()
	return m.Status(target), nil
}

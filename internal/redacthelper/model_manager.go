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
	"github.com/boitar/dsh-sora/internal/steady"
)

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
	mu           sync.Mutex
	defaultDir   string
	specs        []guard.ModelFileSpec
	httpClient   *http.Client
	loadFn       func(dir string) (guardRunner, error)
	maxZipBytes  int64

	loadedDir   string
	loadedModel guardRunner

	verifyCache map[string]verifyCacheEntry

	downloading bool
	dlCancel    context.CancelFunc
	dlDir       string
	dlProgress  DownloadProgress
	dlError     string
}

// NewModelManager constructs a ModelManager with official pinned AstrLink Guard specs.
func NewModelManager(defaultDir string) *ModelManager {
	return &ModelManager{
		defaultDir:  defaultDir,
		specs:       append([]guard.ModelFileSpec(nil), guard.AstrLinkGuardFiles...),
		httpClient:  &http.Client{Timeout: 0}, // governed by request context
		maxZipBytes: MaxZipExtractBytes,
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

func (m *ModelManager) verifyFileCached(path string, spec guard.ModelFileSpec) (exists bool, size int64, ok bool) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false, 0, false
	}
	size = info.Size()
	if size != spec.Size {
		return true, size, false
	}
	mtime := info.ModTime().UnixNano()
	m.mu.Lock()
	cached, hit := m.verifyCache[path]
	m.mu.Unlock()
	if hit && cached.size == size && cached.mtimeNano == mtime {
		return true, size, cached.ok
	}
	err = guard.VerifyFile(path, spec)
	passed := err == nil
	m.mu.Lock()
	m.verifyCache[path] = verifyCacheEntry{size: size, mtimeNano: mtime, ok: passed}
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

// Status inspects disk files (with cached SHA-256 verification), RAM load state,
// and active download progress.
func (m *ModelManager) Status(dir string) ModelStatus {
	target := m.resolveDir(dir)
	files := make([]ModelFileStatus, 0, len(m.specs))
	allExist := true
	allVerified := true
	var totalDisk int64
	for _, spec := range m.specs {
		p := filepath.Join(target, spec.Name)
		exists, size, ok := m.verifyFileCached(p, spec)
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

// EnsureLoaded loads the model from dir into RAM if verified and not already loaded.
func (m *ModelManager) EnsureLoaded(dir string) error {
	target := m.resolveDir(dir)
	m.mu.Lock()
	if m.loadedModel != nil && filepath.Clean(m.loadedDir) == filepath.Clean(target) {
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()

	for _, spec := range m.specs {
		_, _, ok := m.verifyFileCached(filepath.Join(target, spec.Name), spec)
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

// FindWithTimeout runs AstrLink Guard over texts with a hard timeoutMs deadline.
// If the model is not loaded, disabled, panics, or exceeds timeoutMs, it returns
// (nil, true) so callers fall back cleanly to rules-only masking.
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
	for _, spec := range m.specs {
		_ = os.Remove(filepath.Join(dir, "."+spec.Name+".part"))
	}
	_ = os.Remove(filepath.Join(dir, ".astrlink-guard-download.zip.part"))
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
// or from a single .zip URL), enforces strict SHA-256 verification, atomically
// renames them into targetDir, and hot-loads the model when autoLoad is true.
func (m *ModelManager) Download(parentCtx context.Context, targetDir, sourceMode, customBaseURL string, autoLoad bool) (ModelStatus, error) {
	target := m.resolveDir(targetDir)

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
		dlErr = m.downloadZipURL(dlCtx, target, parsedBase.String())
	} else {
		dlErr = m.downloadBaseDirURL(dlCtx, target, parsedBase.String())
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

func (m *ModelManager) downloadBaseDirURL(ctx context.Context, target, baseURL string) error {
	if !strings.HasSuffix(baseURL, "/") {
		baseURL += "/"
	}
	var baseDone int64
	partPaths := make([]string, len(m.specs))
	for idx, spec := range m.specs {
		fileURL := baseURL + spec.Name
		partPath := filepath.Join(target, "."+spec.Name+".part")
		partPaths[idx] = partPath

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

		// If the server returned a zip archive even without a .zip extension on first file, handle cleanly.
		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if idx == 0 && strings.Contains(ct, "application/zip") {
			_ = resp.Body.Close()
			return m.downloadZipURL(ctx, target, strings.TrimSuffix(baseURL, "/"))
		}

		err = m.streamVerifyToFile(ctx, resp.Body, partPath, spec, baseDone)
		_ = resp.Body.Close()
		if err != nil {
			return err
		}
		baseDone += spec.Size
	}

	// All 3 files downloaded and SHA-256 verified: atomically rename into place.
	for idx, spec := range m.specs {
		dst := filepath.Join(target, spec.Name)
		if err := steady.Rename(partPaths[idx], dst); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
	}
	return nil
}

func (m *ModelManager) downloadZipURL(ctx context.Context, target, zipURL string) error {
	zipPart := filepath.Join(target, ".astrlink-guard-download.zip.part")
	defer os.Remove(zipPart)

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
	if resp.ContentLength > 0 {
		m.mu.Lock()
		m.dlProgress.TotalBytes = resp.ContentLength
		m.mu.Unlock()
	}

	f, err := os.OpenFile(zipPart, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("create zip temp file: %w", err)
	}
	buf := make([]byte, 64*1024)
	var written int64
	for {
		if ctx.Err() != nil {
			_ = f.Close()
			return ctx.Err()
		}
		n, rerr := resp.Body.Read(buf)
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
	return m.extractZipVerified(zipPart, target)
}

func (m *ModelManager) streamVerifyToFile(ctx context.Context, body io.Reader, partPath string, spec guard.ModelFileSpec, baseDone int64) error {
	f, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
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
// local directory (direct or int8/ subdir) or a local .zip archive.
func (m *ModelManager) Import(sourcePath, targetDir string, autoLoad bool) (ModelStatus, error) {
	sourcePath = strings.TrimSpace(sourcePath)
	if sourcePath == "" {
		return m.Status(targetDir), protoErr(CodeInvalidRequest, "sourcePath is required")
	}
	target := m.resolveDir(targetDir)
	info, err := os.Stat(sourcePath)
	if err != nil {
		return m.Status(target), protoErr(CodeIOError, "stat sourcePath: %v", err)
	}
	if err := os.MkdirAll(target, 0o700); err != nil {
		return m.Status(target), protoErr(CodeIOError, "create model dir: %v", err)
	}

	if info.IsDir() {
		if err := m.importFromDir(sourcePath, target); err != nil {
			m.cleanupPartFiles(target)
			return m.Status(target), protoErr(CodeModelError, "%v", err)
		}
	} else if strings.HasSuffix(strings.ToLower(sourcePath), ".zip") {
		if err := m.extractZipVerified(sourcePath, target); err != nil {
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

func (m *ModelManager) importFromDir(srcDir, target string) error {
	// Support both direct <srcDir>/model_int8.onnx and <srcDir>/int8/model_int8.onnx.
	candidateDir := srcDir
	if _, err := os.Stat(filepath.Join(srcDir, m.specs[0].Name)); err != nil {
		sub := filepath.Join(srcDir, "int8")
		if fi, subErr := os.Stat(sub); subErr == nil && fi.IsDir() {
			candidateDir = sub
		}
	}

	// Verify all 3 source files BEFORE copying anything.
	for _, spec := range m.specs {
		srcFile := filepath.Join(candidateDir, spec.Name)
		if err := guard.VerifyFile(srcFile, spec); err != nil {
			return fmt.Errorf("verify %s: %w", spec.Name, err)
		}
	}

	// If source directory IS target directory, in-place verification succeeded!
	sameDir := false
	if srcAbs, err1 := filepath.EvalSymlinks(candidateDir); err1 == nil {
		if dstAbs, err2 := filepath.EvalSymlinks(target); err2 == nil && filepath.Clean(srcAbs) == filepath.Clean(dstAbs) {
			sameDir = true
		}
	}
	if sameDir {
		return nil
	}

	partPaths := make([]string, len(m.specs))
	for idx, spec := range m.specs {
		srcFile := filepath.Join(candidateDir, spec.Name)
		partPath := filepath.Join(target, "."+spec.Name+".part")
		partPaths[idx] = partPath

		in, err := os.Open(srcFile)
		if err != nil {
			return err
		}
		err = m.streamVerifyToFile(context.Background(), in, partPath, spec, 0)
		_ = in.Close()
		if err != nil {
			return err
		}
	}
	for idx, spec := range m.specs {
		if err := steady.Rename(partPaths[idx], filepath.Join(target, spec.Name)); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
	}
	return nil
}

func isUnsafeZipEntryPath(name string) bool {
	if name == "" {
		return true
	}
	if strings.HasPrefix(name, "/") || strings.HasPrefix(name, `\`) {
		return true
	}
	// Check Windows drive prefix (e.g. C:\...)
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

func (m *ModelManager) extractZipVerified(zipPath, target string) error {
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
		if zf.FileInfo().IsDir() {
			continue
		}
		if zf.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink entry is not allowed in zip: %q", zf.Name)
		}
		totalUncompressed += zf.UncompressedSize64
		if totalUncompressed > uint64(m.maxZipBytes) {
			return fmt.Errorf("zip decompressed size exceeds %d bytes limit", m.maxZipBytes)
		}
		normalized := strings.ReplaceAll(zf.Name, `\`, "/")
		base := filepath.Base(normalized)
		if _, wanted := specs[base]; wanted {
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

	partPaths := make([]string, len(m.specs))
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
		partPath := filepath.Join(target, "."+spec.Name+".part")
		partPaths[idx] = partPath
		err = m.streamVerifyToFile(context.Background(), limited, partPath, spec, totalExtracted)
		_ = rc.Close()
		if err != nil {
			return err
		}
		totalExtracted += spec.Size
	}

	for idx, spec := range m.specs {
		if err := steady.Rename(partPaths[idx], filepath.Join(target, spec.Name)); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
	}
	return nil
}

// Delete removes ONLY the allowlisted AstrLink Guard files (and their .part /
// .prep caches) inside modelDir, never deleting unrelated user files, and
// unloads the model from RAM.
func (m *ModelManager) Delete(targetDir string) (ModelStatus, error) {
	target := m.resolveDir(targetDir)
	m.CancelDownload()
	m.Unload()

	allowNames := make([]string, 0, len(m.specs)*2+2)
	for _, spec := range m.specs {
		allowNames = append(allowNames, spec.Name, "."+spec.Name+".part")
	}
	allowNames = append(allowNames, "model_int8.onnx.prep", ".astrlink-guard-download.zip.part")

	for _, name := range allowNames {
		p := filepath.Join(target, name)
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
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

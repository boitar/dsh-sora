package redacthelper

import (
	"archive/zip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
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

// ModelManager manages the optional local AstrLink Guard model on disk and in RAM.
type ModelManager struct {
	mu                   sync.Mutex
	defaultDir           string
	specs                []guard.ModelFileSpec
	loadBytesFn          func(onnxBytes, dataBytes, tokBytes []byte) (guardRunner, error)
	maxZipBytes          int64
	inferSem             chan struct{}
	allowLoopbackForTest bool
	lookupIPFn           func(ctx context.Context, host string) ([]netip.Addr, error)

	loadedDir   string
	loadedModel guardRunner

	downloading bool
	dlCancel    context.CancelFunc
	dlDir       string
	dlTempFiles []string
	dlProgress  DownloadProgress
	dlError     string
}

// NewModelManager constructs a ModelManager with official pinned AstrLink Guard specs.
func NewModelManager(defaultDir string) *ModelManager {
	return &ModelManager{
		defaultDir:  defaultDir,
		specs:       append([]guard.ModelFileSpec(nil), guard.AstrLinkGuardFiles...),
		maxZipBytes: MaxZipExtractBytes,
		inferSem:    make(chan struct{}, 1),
		loadBytesFn: func(onnxBytes, dataBytes, tokBytes []byte) (guardRunner, error) {
			return guard.LoadBytes(onnxBytes, dataBytes, tokBytes)
		},
		lookupIPFn: defaultLookupIPs,
	}
}

func defaultLookupIPs(ctx context.Context, host string) ([]netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{ip.Unmap()}, nil
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	out := make([]netip.Addr, 0, len(ips))
	for _, ip := range ips {
		out = append(out, ip.Unmap())
	}
	return out, nil
}

func (m *ModelManager) loopbackAllowed() bool {
	return m.allowLoopbackForTest || strings.TrimSpace(os.Getenv("DSH_SORA_REDACT_HELPER_TEST_ALLOW_LOOPBACK")) == "1"
}

var (
	prefixIPv4Unspecified = netip.MustParsePrefix("0.0.0.0/8")
	prefixIPv4CGNAT       = netip.MustParsePrefix("100.64.0.0/10")
	prefixIPv4Reserved    = netip.MustParsePrefix("240.0.0.0/4")
	prefixIPv4LinkLocal   = netip.MustParsePrefix("169.254.0.0/16")
	prefixIPv6LinkLocal   = netip.MustParsePrefix("fe80::/10")
	prefixIPv6ULA         = netip.MustParsePrefix("fc00::/7")
)

func isAlwaysBlockedIP(ip netip.Addr, allowLoopback bool) bool {
	ip = ip.Unmap()
	if !ip.IsValid() {
		return true
	}
	if ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
		return true
	}
	if ip.Is4() {
		if prefixIPv4Unspecified.Contains(ip) || prefixIPv4LinkLocal.Contains(ip) || prefixIPv4Reserved.Contains(ip) {
			return true
		}
	} else {
		if prefixIPv6LinkLocal.Contains(ip) {
			return true
		}
	}
	if ip.IsLoopback() {
		return !allowLoopback
	}
	return false
}

func isPrivateOrInternalIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() {
		return true
	}
	if ip.IsPrivate() {
		return true
	}
	if ip.Is4() {
		return prefixIPv4CGNAT.Contains(ip)
	}
	return prefixIPv6ULA.Contains(ip)
}

func checkIPAllowed(ip netip.Addr, allowPrivate, allowLoopback bool) error {
	ip = ip.Unmap()
	if isAlwaysBlockedIP(ip, allowLoopback) {
		return fmt.Errorf("blocked target IP address %s", ip.String())
	}
	if !allowPrivate && isPrivateOrInternalIP(ip) {
		return fmt.Errorf("blocked private/internal target IP address %s", ip.String())
	}
	return nil
}

// buildPinnedDownloadClient constructs a per-download http.Client with:
//   - Strict http/https scheme + max 5 redirect hops
//   - Initial DNS resolution check + dial-time pinned-IP DialContext (blocks DNS rebinding)
// validateResolvedIPSet classifies and validates an entire resolved IP set for a
// host across initial URL resolution, redirect hops, and final dial-time DNS:
// - Rejects empty sets and any always-blocked IP (unspecified, link-local/metadata,
//   multicast, loopback unless allowLoopback is enabled for local unit tests).
// - ALWAYS rejects mixed public + private IP sets (even when allowPrivate is true)
//   so dual-homed or rebinding DNS responses can never straddle public and intranet.
// - When allowPrivate is false, rejects any private/internal IP.
// Returns allPrivate=true iff every resolved IP is private/internal.
func validateResolvedIPSet(ips []netip.Addr, allowPrivate, allowLoopback bool) (bool, error) {
	if len(ips) == 0 {
		return false, errors.New("resolved zero IP addresses")
	}
	hasPrivate := false
	hasPublic := false
	for _, ip := range ips {
		if isAlwaysBlockedIP(ip, allowLoopback) {
			return false, fmt.Errorf("blocked target IP address %s", ip.String())
		}
		if isPrivateOrInternalIP(ip) {
			if !allowPrivate {
				return false, fmt.Errorf("blocked private/internal IP address %s", ip.String())
			}
			hasPrivate = true
		} else {
			hasPublic = true
		}
	}
	if hasPrivate && hasPublic {
		return false, errors.New("resolved to mixed public and private IP addresses")
	}
	return hasPrivate, nil
}

// buildPinnedDownloadClient constructs an http.Client with:
//   - Redirect policy: max 5 hops, strictly http/https only.
//   - Full SSRF protection: always blocks unspecified/link-local/metadata/multicast/loopback;
//     huggingface mode blocks all private/CGNAT/ULA IPs;
//     custom_url mode allows explicit all-private intranet hosts, rejects mixed public+private
//     DNS sets at initial/redirect/dial phases, and forbids public -> private redirects/rebinding.
func (m *ModelManager) buildPinnedDownloadClient(ctx context.Context, initialURL *url.URL, sourceMode string) (*http.Client, error) {
	allowLoopback := m.loopbackAllowed()
	lookup := m.lookupIPFn
	if lookup == nil {
		lookup = defaultLookupIPs
	}

	initHost := initialURL.Hostname()
	if initHost == "" {
		return nil, errors.New("download URL host is empty")
	}
	initIPs, err := lookup(ctx, initHost)
	if err != nil || len(initIPs) == 0 {
		return nil, fmt.Errorf("resolve download host %q: %w", initHost, err)
	}

	allowPrivate := false
	isHF := strings.TrimSpace(sourceMode) == "" || strings.TrimSpace(sourceMode) == "huggingface"
	if !isHF {
		allPrivate, verr := validateResolvedIPSet(initIPs, true, allowLoopback)
		if verr != nil {
			return nil, fmt.Errorf("download host %q: %w", initHost, verr)
		}
		allowPrivate = allPrivate
	} else {
		if _, verr := validateResolvedIPSet(initIPs, false, allowLoopback); verr != nil {
			return nil, fmt.Errorf("huggingface host %q: %w", initHost, verr)
		}
	}

	dialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
	}

	transport := &http.Transport{
		Proxy: nil, // enforce direct dial-time IP checks so proxy settings cannot bypass SSRF guard
		DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
			host, port, splitErr := net.SplitHostPort(addr)
			if splitErr != nil {
				return nil, splitErr
			}
			ips, lerr := lookup(dctx, host)
			if lerr != nil || len(ips) == 0 {
				return nil, fmt.Errorf("resolve dial host %q: %w", host, lerr)
			}
			if _, verr := validateResolvedIPSet(ips, allowPrivate, allowLoopback); verr != nil {
				return nil, fmt.Errorf("dial host %q: %w", host, verr)
			}
			var lastErr error
			for _, ip := range ips {
				targetAddr := net.JoinHostPort(ip.String(), port)
				conn, derr := dialer.DialContext(dctx, network, targetAddr)
				if derr == nil {
					return conn, nil
				}
				lastErr = derr
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, fmt.Errorf("failed to connect to %q", addr)
		},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          4,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: 2 * time.Second,
	}

	client := &http.Client{
		Transport: transport,
		Timeout:   0, // governed by request context
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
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
			host := req.URL.Hostname()
			if host == "" {
				return errors.New("redirect target URL must include a host")
			}
			ips, lerr := lookup(req.Context(), host)
			if lerr != nil || len(ips) == 0 {
				return fmt.Errorf("resolve redirect host %q: %w", host, lerr)
			}
			if _, verr := validateResolvedIPSet(ips, allowPrivate, allowLoopback); verr != nil {
				return fmt.Errorf("redirect to %q: %w", host, verr)
			}
			return nil
		},
	}
	return client, nil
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
func isSensitiveSystemDir(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return true
	}
	slash := strings.ReplaceAll(s, `\`, "/")
	for strings.HasSuffix(slash, "/") && len(slash) > 1 {
		if len(slash) == 3 && slash[1] == ':' {
			break
		}
		slash = strings.TrimSuffix(slash, "/")
	}
	if slash == "/" {
		return true
	}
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

func verifyFileInRoot(root *os.Root, name string, spec guard.ModelFileSpec) (exists bool, size int64, ok bool, isSymlink bool) {
	info, err := root.Lstat(name)
	if err != nil {
		return false, 0, false, false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return true, 0, false, true
	}
	if !info.Mode().IsRegular() {
		return true, 0, false, false
	}
	size = info.Size()
	if size != spec.Size {
		return true, size, false, false
	}
	return true, size, true, false
}

func readAndVerifyBytesInRoot(root *os.Root, name string, spec guard.ModelFileSpec) ([]byte, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%s is a symbolic link", name)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", name)
	}
	if info.Size() != spec.Size {
		return nil, fmt.Errorf("%s size mismatch: got %d, want %d", name, info.Size(), spec.Size)
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, spec.Size+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) != spec.Size {
		return nil, fmt.Errorf("%s byte count mismatch: got %d, want %d", name, len(data), spec.Size)
	}
	sum := sha256.Sum256(data)
	got := hex.EncodeToString(sum[:])
	if !strings.EqualFold(got, spec.SHA256) {
		return nil, fmt.Errorf("%s sha256 mismatch: got %s, want %s", name, got, spec.SHA256)
	}
	return data, nil
}

func hashFileInRoot(root *os.Root, name string, spec guard.ModelFileSpec) bool {
	info, err := root.Lstat(name)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() != spec.Size {
		return false
	}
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

// createExclusiveTempFile creates a uniquely named 0600 file inside root using
// O_WRONLY|O_CREATE|O_EXCL so pre-planted hardlinks/symlinks can NEVER be truncated.
func createExclusiveTempFile(root *os.Root, prefix string) (string, *os.File, error) {
	var rb [8]byte
	for attempt := 0; attempt < 8; attempt++ {
		if _, err := rand.Read(rb[:]); err != nil {
			return "", nil, err
		}
		name := fmt.Sprintf(".%s.%s.tmp", prefix, hex.EncodeToString(rb[:]))
		f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			return name, f, nil
		}
		if !os.IsExist(err) {
			return "", nil, err
		}
	}
	return "", nil, errors.New("failed to create exclusive temporary file")
}

func removeTempFilesInRoot(root *os.Root, names []string) {
	if root == nil {
		return
	}
	for _, name := range names {
		if name == "" {
			continue
		}
		if info, err := root.Lstat(name); err == nil && info.Mode()&os.ModeSymlink == 0 {
			_ = root.Remove(name)
		}
	}
}

func (m *ModelManager) trackDownloadTemp(name string) {
	m.mu.Lock()
	if m.downloading {
		m.dlTempFiles = append(m.dlTempFiles, name)
	}
	m.mu.Unlock()
}

// Status inspects disk files via os.OpenRoot (computing live SHA-256 without
// relying on stale mtime caches), RAM load state, and active download progress.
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
		exists, size, ok := false, int64(0), false
		if root != nil {
			var sizeOK, isSymlink bool
			exists, size, sizeOK, isSymlink = verifyFileInRoot(root, spec.Name, spec)
			if isSymlink {
				exists = false
				size = 0
				ok = false
			} else if exists && sizeOK {
				ok = hashFileInRoot(root, spec.Name, spec)
			}
		}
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

// EnsureLoaded opens the pinned directory via os.OpenRoot, reads each of the 3
// model files once into memory, verifies their exact size and SHA-256 on those
// in-memory buffers, and passes the verified buffers straight to guard.LoadBytes
// (zero disk re-open, eliminating verify-to-load TOCTOU).
func (m *ModelManager) EnsureLoaded(dir string) error {
	return m.loadVerifiedModel(context.Background(), dir)
}

func (m *ModelManager) loadVerifiedModel(ctx context.Context, dir string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	target, err := m.CleanTargetDir(dir)
	if err != nil {
		return err
	}
	m.mu.Lock()
	if m.loadedModel != nil && filepath.Clean(m.loadedDir) == filepath.Clean(target) {
		m.mu.Unlock()
		return ctx.Err()
	}
	m.mu.Unlock()

	root, err := os.OpenRoot(target)
	if err != nil {
		return fmt.Errorf("open model dir: %w", err)
	}
	defer root.Close()

	blobs := make(map[string][]byte, len(m.specs))
	for _, spec := range m.specs {
		if err := ctx.Err(); err != nil {
			return err
		}
		b, verr := readAndVerifyBytesInRoot(root, spec.Name, spec)
		if verr != nil {
			return fmt.Errorf("verify %s: %w", spec.Name, verr)
		}
		blobs[spec.Name] = b
	}

	if err := ctx.Err(); err != nil {
		return err
	}
	loaded, err := m.loadBytesFn(
		blobs["model_int8.onnx"],
		blobs["model_int8.onnx_data"],
		blobs["tokenizer.json"],
	)
	if err != nil {
		return err
	}

	m.mu.Lock()
	if err := ctx.Err(); err != nil {
		m.mu.Unlock()
		if loaded != nil {
			loaded.Close()
		}
		return err
	}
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
// and a non-blocking single-slot concurrency semaphore (inferSem).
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

func (m *ModelManager) cleanupTrackedTemps(dir string, extra []string) {
	m.mu.Lock()
	names := append([]string(nil), m.dlTempFiles...)
	m.dlTempFiles = nil
	m.mu.Unlock()
	names = append(names, extra...)
	if dir == "" || len(names) == 0 {
		return
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return
	}
	defer root.Close()
	removeTempFilesInRoot(root, names)
}

// CancelDownload aborts an active download and cleans up exclusive temp files.
func (m *ModelManager) CancelDownload() bool {
	m.mu.Lock()
	cancel := m.dlCancel
	dir := m.dlDir
	active := m.downloading
	if cancel != nil {
		cancel()
	}
	m.mu.Unlock()
	if dir != "" {
		m.cleanupTrackedTemps(dir, nil)
	}
	return active
}

// installVerifiedTemps atomically renames verified exclusive temp files into
// their final filenames while holding m.mu so a concurrent CancelDownload
// strictly linearizes before installation (if ctx is already cancelled, zero
// files are renamed and the caller's defer removes all temp files).
func (m *ModelManager) installVerifiedTemps(ctx context.Context, root *os.Root, tmpNames []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	for idx, spec := range m.specs {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := rejectSymlinkInRoot(root, spec.Name); err != nil {
			return err
		}
		if err := root.Rename(tmpNames[idx], spec.Name); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
		tmpNames[idx] = ""
	}
	return nil
}

type preparedDownload struct {
	target     string
	root       *os.Root
	parsedBase *url.URL
	sourceMode string
	httpClient *http.Client
	dlCtx      context.Context
	cancel     context.CancelFunc
	autoLoad   bool
}

// prepareAndClaimDownload validates inputs, pins target via os.OpenRoot,
// builds the SSRF-hardened http.Client, and synchronously claims m.downloading +
// m.dlCancel under m.mu BEFORE returning (eliminating async status/cancel races).
func (m *ModelManager) prepareAndClaimDownload(parentCtx context.Context, targetDir, sourceMode, customBaseURL string, autoLoad bool) (*preparedDownload, error) {
	target, err := m.CleanTargetDir(targetDir)
	if err != nil {
		return nil, err
	}

	var baseURL string
	srcNorm := strings.TrimSpace(sourceMode)
	switch srcNorm {
	case "", "huggingface":
		srcNorm = "huggingface"
		baseURL = guard.DefaultBaseURL
	case "custom_url":
		u, err := validateHTTPURL(customBaseURL)
		if err != nil {
			return nil, protoErr(CodeInvalidRequest, "invalid customBaseUrl: %v", err)
		}
		baseURL = u.String()
	default:
		return nil, protoErr(CodeInvalidRequest, "unsupported sourceMode %q", sourceMode)
	}
	parsedBase, err := validateHTTPURL(baseURL)
	if err != nil {
		return nil, protoErr(CodeInvalidRequest, "invalid download URL: %v", err)
	}

	if err := os.MkdirAll(target, 0o700); err != nil {
		return nil, protoErr(CodeIOError, "create model dir: %v", err)
	}
	target, err = m.CleanTargetDir(target)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(target)
	if err != nil {
		return nil, protoErr(CodeIOError, "open model root: %v", err)
	}

	for _, spec := range m.specs {
		if err := rejectSymlinkInRoot(root, spec.Name); err != nil {
			_ = root.Close()
			return nil, protoErr(CodeInvalidRequest, "%v", err)
		}
	}

	httpClient, err := m.buildPinnedDownloadClient(parentCtx, parsedBase, srcNorm)
	if err != nil {
		_ = root.Close()
		return nil, protoErr(CodeInvalidRequest, "download target blocked: %v", err)
	}

	dlCtx, cancel := context.WithCancel(parentCtx)
	m.mu.Lock()
	if m.downloading {
		m.mu.Unlock()
		cancel()
		_ = root.Close()
		return nil, protoErr(CodeBusy, "a model download is already in progress")
	}
	m.downloading = true
	m.dlCancel = cancel
	m.dlDir = target
	m.dlTempFiles = nil
	m.dlError = ""
	m.dlProgress = DownloadProgress{
		DoneBytes:   0,
		TotalBytes:  m.expectedTotalBytes(),
		CurrentFile: "",
	}
	m.mu.Unlock()

	return &preparedDownload{
		target:     target,
		root:       root,
		parsedBase: parsedBase,
		sourceMode: srcNorm,
		httpClient: httpClient,
		dlCtx:      dlCtx,
		cancel:     cancel,
		autoLoad:   autoLoad,
	}, nil
}

func (m *ModelManager) executeClaimedDownload(p *preparedDownload) (ModelStatus, error) {
	defer func() {
		p.cancel()
		_ = p.root.Close()
		m.mu.Lock()
		m.downloading = false
		m.dlCancel = nil
		m.dlDir = ""
		m.mu.Unlock()
	}()

	isZipURL := strings.HasSuffix(strings.ToLower(p.parsedBase.Path), ".zip")
	var dlErr error
	if isZipURL {
		dlErr = m.downloadZipURL(p.dlCtx, p.httpClient, p.root, p.target, p.parsedBase.String())
	} else {
		dlErr = m.downloadBaseDirURL(p.dlCtx, p.httpClient, p.root, p.target, p.parsedBase.String())
	}
	if dlErr != nil {
		m.cleanupTrackedTemps(p.target, nil)
		m.mu.Lock()
		if errors.Is(dlErr, context.Canceled) || p.dlCtx.Err() != nil {
			m.dlError = "download cancelled"
		} else {
			m.dlError = dlErr.Error()
		}
		m.mu.Unlock()
		if errors.Is(dlErr, context.Canceled) || p.dlCtx.Err() != nil {
			return m.Status(p.target), protoErr(CodeCancelled, "model download cancelled")
		}
		return m.Status(p.target), protoErr(CodeModelError, "%v", dlErr)
	}

	m.cleanupTrackedTemps(p.target, nil)
	m.mu.Lock()
	cancelledBeforeLoad := p.dlCtx.Err() != nil
	if cancelledBeforeLoad {
		m.dlError = "download cancelled"
	}
	m.mu.Unlock()
	if cancelledBeforeLoad {
		return m.Status(p.target), protoErr(CodeCancelled, "model download cancelled")
	}
	if p.autoLoad {
		if err := m.loadVerifiedModel(p.dlCtx, p.target); err != nil {
			m.mu.Lock()
			if errors.Is(err, context.Canceled) || p.dlCtx.Err() != nil {
				m.dlError = "download cancelled"
			} else {
				m.dlError = err.Error()
			}
			m.mu.Unlock()
			if errors.Is(err, context.Canceled) || p.dlCtx.Err() != nil {
				return m.Status(p.target), protoErr(CodeCancelled, "model download cancelled")
			}
			return m.Status(p.target), protoErr(CodeModelError, "load model after download: %v", err)
		}
	}
	return m.Status(p.target), nil
}

// StartDownloadAsync synchronously validates and claims download state + cancel
// handle before spawning the background goroutine, eliminating status/cancel races.
func (m *ModelManager) StartDownloadAsync(targetDir, sourceMode, customBaseURL string, autoLoad bool) (ModelStatus, error) {
	prep, err := m.prepareAndClaimDownload(context.Background(), targetDir, sourceMode, customBaseURL, autoLoad)
	if err != nil {
		return m.Status(targetDir), err
	}
	st := m.Status(prep.target)
	go func() {
		_, _ = m.executeClaimedDownload(prep)
	}()
	return st, nil
}

// Download fetches the 3 pinned AstrLink Guard files synchronously.
func (m *ModelManager) Download(parentCtx context.Context, targetDir, sourceMode, customBaseURL string, autoLoad bool) (ModelStatus, error) {
	prep, err := m.prepareAndClaimDownload(parentCtx, targetDir, sourceMode, customBaseURL, autoLoad)
	if err != nil {
		return m.Status(targetDir), err
	}
	return m.executeClaimedDownload(prep)
}

func (m *ModelManager) downloadBaseDirURL(ctx context.Context, client *http.Client, root *os.Root, target, baseURL string) error {
	if !strings.HasSuffix(baseURL, "/") {
		baseURL += "/"
	}
	var baseDone int64
	tmpNames := make([]string, 0, len(m.specs))
	defer func() {
		if len(tmpNames) > 0 {
			removeTempFilesInRoot(root, tmpNames)
		}
	}()

	for idx, spec := range m.specs {
		fileURL := baseURL + spec.Name

		m.mu.Lock()
		m.dlProgress.CurrentFile = spec.Name
		m.mu.Unlock()

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, fileURL, nil)
		if err != nil {
			return fmt.Errorf("build request for %s: %w", spec.Name, err)
		}
		resp, err := client.Do(req)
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
			return m.downloadZipURL(ctx, client, root, target, strings.TrimSuffix(baseURL, "/"))
		}

		limitedBody := io.LimitReader(resp.Body, spec.Size+1)
		tmpName, err := m.streamVerifyToExclusiveTemp(ctx, limitedBody, root, spec, baseDone)
		_ = resp.Body.Close()
		if tmpName != "" {
			tmpNames = append(tmpNames, tmpName)
			m.trackDownloadTemp(tmpName)
		}
		if err != nil {
			return err
		}
		baseDone += spec.Size
	}

	return m.installVerifiedTemps(ctx, root, tmpNames)
}

func (m *ModelManager) downloadZipURL(ctx context.Context, client *http.Client, root *os.Root, target, zipURL string) error {
	m.mu.Lock()
	m.dlProgress.CurrentFile = filepath.Base(zipURL)
	m.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, zipURL, nil)
	if err != nil {
		return fmt.Errorf("build zip request: %w", err)
	}
	resp, err := client.Do(req)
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

	zipTmpName, f, err := createExclusiveTempFile(root, "astrlink-guard-zip")
	if err != nil {
		return fmt.Errorf("create zip temp file: %w", err)
	}
	m.trackDownloadTemp(zipTmpName)
	defer removeTempFilesInRoot(root, []string{zipTmpName})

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
	return m.extractZipVerified(ctx, filepath.Join(target, zipTmpName), root)
}

func (m *ModelManager) streamVerifyToExclusiveTemp(ctx context.Context, body io.Reader, root *os.Root, spec guard.ModelFileSpec, baseDone int64) (string, error) {
	tmpName, f, err := createExclusiveTempFile(root, spec.Name)
	if err != nil {
		return "", fmt.Errorf("create temp for %s: %w", spec.Name, err)
	}
	h := sha256.New()
	buf := make([]byte, 64*1024)
	var written int64
	for {
		if ctx.Err() != nil {
			_ = f.Close()
			return tmpName, ctx.Err()
		}
		n, rerr := body.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > spec.Size {
				_ = f.Close()
				return tmpName, fmt.Errorf("%s exceeds expected size %d bytes", spec.Name, spec.Size)
			}
			if _, werr := f.Write(buf[:n]); werr != nil {
				_ = f.Close()
				return tmpName, werr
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
			return tmpName, rerr
		}
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return tmpName, err
	}
	if err := f.Close(); err != nil {
		return tmpName, err
	}
	if written != spec.Size {
		return tmpName, fmt.Errorf("%s size mismatch: got %d bytes, want %d bytes", spec.Name, written, spec.Size)
	}
	gotHash := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(gotHash, spec.SHA256) {
		return tmpName, fmt.Errorf("%s sha256 mismatch: got %s, want %s", spec.Name, gotHash, spec.SHA256)
	}
	return tmpName, nil
}

// Import verifies and installs the 3 pinned AstrLink Guard files from either a
// local directory (direct or int8/ subdir) or a local .zip archive using os.OpenRoot
// and exclusive randomized temp files (O_CREAT|O_EXCL).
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
	}

	if info.IsDir() {
		if err := m.importFromDir(sourcePath, target, root); err != nil {
			return m.Status(target), protoErr(CodeModelError, "%v", err)
		}
	} else if strings.HasSuffix(strings.ToLower(sourcePath), ".zip") {
		if err := m.extractZipVerified(context.Background(), sourcePath, root); err != nil {
			return m.Status(target), protoErr(CodeModelError, "%v", err)
		}
	} else {
		return m.Status(target), protoErr(CodeInvalidRequest, "sourcePath must be a directory or a .zip archive")
	}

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

	for _, spec := range m.specs {
		exists, _, sizeOK, isSymlink := verifyFileInRoot(srcRoot, spec.Name, spec)
		if isSymlink {
			return fmt.Errorf("source file %s must not be a symbolic link", spec.Name)
		}
		if !exists || !sizeOK || !hashFileInRoot(srcRoot, spec.Name, spec) {
			return fmt.Errorf("verify %s: missing or checksum mismatch", spec.Name)
		}
	}

	if srcAbs, err1 := filepath.EvalSymlinks(candidateDir); err1 == nil {
		if dstAbs, err2 := filepath.EvalSymlinks(target); err2 == nil && filepath.Clean(srcAbs) == filepath.Clean(dstAbs) {
			return nil
		}
	}

	tmpNames := make([]string, 0, len(m.specs))
	defer func() {
		removeTempFilesInRoot(dstRoot, tmpNames)
	}()

	for _, spec := range m.specs {
		in, err := srcRoot.Open(spec.Name)
		if err != nil {
			return err
		}
		tmpName, err := m.streamVerifyToExclusiveTemp(context.Background(), io.LimitReader(in, spec.Size+1), dstRoot, spec, 0)
		_ = in.Close()
		if tmpName != "" {
			tmpNames = append(tmpNames, tmpName)
		}
		if err != nil {
			return err
		}
	}
	for idx, spec := range m.specs {
		if err := rejectSymlinkInRoot(dstRoot, spec.Name); err != nil {
			return err
		}
		if err := dstRoot.Rename(tmpNames[idx], spec.Name); err != nil {
			return fmt.Errorf("install %s: %w", spec.Name, err)
		}
		tmpNames[idx] = ""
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

func (m *ModelManager) extractZipVerified(ctx context.Context, zipPath string, dstRoot *os.Root) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("open zip archive: %w", err)
	}
	defer zr.Close()

	specs := m.specMap()
	found := make(map[string]*zip.File, len(m.specs))
	var totalUncompressed uint64

	for _, zf := range zr.File {
		if err := ctx.Err(); err != nil {
			return err
		}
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

	tmpNames := make([]string, 0, len(m.specs))
	defer func() {
		removeTempFilesInRoot(dstRoot, tmpNames)
	}()

	var totalExtracted int64
	for _, spec := range m.specs {
		if err := ctx.Err(); err != nil {
			return err
		}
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
		tmpName, err := m.streamVerifyToExclusiveTemp(ctx, limited, dstRoot, spec, totalExtracted)
		_ = rc.Close()
		if tmpName != "" {
			tmpNames = append(tmpNames, tmpName)
			m.trackDownloadTemp(tmpName)
		}
		if err != nil {
			return err
		}
		totalExtracted += spec.Size
	}

	return m.installVerifiedTemps(ctx, dstRoot, tmpNames)
}

// Delete removes ONLY verified AstrLink Guard files inside modelDir via
// os.OpenRoot. Before deleting ANY file, every existing model file MUST pass
// both non-symlink verification AND exact AstrLink Guard SHA-256 ownership
// verification — refusing to delete unrecognized tokenizer.json or third-party
// model weights if the user pointed modelDir at another model's directory.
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
			return m.Status(target), nil
		}
		return m.Status(target), protoErr(CodeIOError, "open model root: %v", err)
	}
	defer root.Close()

	// Pre-flight ownership & symlink verification across ALL 3 pinned model files
	// BEFORE deleting anything.
	verifiedToDelete := make([]string, 0, len(m.specs))
	for _, spec := range m.specs {
		info, lerr := root.Lstat(spec.Name)
		if lerr != nil {
			if os.IsNotExist(lerr) {
				continue
			}
			return m.Status(target), protoErr(CodeIOError, "stat %s: %v", spec.Name, lerr)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return m.Status(target), protoErr(CodeInvalidRequest, "refusing to delete symbolic link %q inside model directory", spec.Name)
		}
		if !info.Mode().IsRegular() {
			return m.Status(target), protoErr(CodeInvalidRequest, "refusing to delete non-regular entry %q inside model directory", spec.Name)
		}
		if !hashFileInRoot(root, spec.Name, spec) {
			return m.Status(target), protoErr(
				CodeInvalidRequest,
				"refusing to delete unrecognized file %q: SHA-256 does not match AstrLink Guard",
				spec.Name,
			)
		}
		verifiedToDelete = append(verifiedToDelete, spec.Name)
	}

	// Only delete verified AstrLink Guard files (plus .prep cache if AstrLink Guard was present).
	for _, name := range verifiedToDelete {
		if err := root.Remove(name); err != nil && !os.IsNotExist(err) {
			return m.Status(target), protoErr(CodeIOError, "remove %s: %v", name, err)
		}
	}
	if len(verifiedToDelete) > 0 {
		if info, lerr := root.Lstat("model_int8.onnx.prep"); lerr == nil && info.Mode()&os.ModeSymlink == 0 && info.Mode().IsRegular() {
			_ = root.Remove("model_int8.onnx.prep")
		}
	}

	m.mu.Lock()
	m.dlError = ""
	m.dlProgress = DownloadProgress{}
	m.mu.Unlock()
	return m.Status(target), nil
}

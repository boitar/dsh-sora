package proxy

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/boitar/dsh-sora/internal/config"
	"github.com/boitar/dsh-sora/internal/credentials"
	"github.com/boitar/dsh-sora/internal/probe"
	"github.com/boitar/dsh-sora/runtime/presets"
	"github.com/gorilla/websocket"
)

const (
	// SetupPath is the local onboarding UI route.
	SetupPath = "/__dsh_sora/setup"
	// CSRFHeaderName is required on all mutating /__dsh_sora/api/* endpoints.
	CSRFHeaderName = "X-DSH-Sora-CSRF"
	// BridgeHeaderName is a non-simple custom header required by same-origin DSH
	// frontend plugins when bootstrapping the desktop shell CSRF token.
	BridgeHeaderName = "X-DSH-Sora-Bridge"
	// PickFilePurposeMCPJSON is an allowlisted purpose for /__dsh_sora/api/pick-file.
	PickFilePurposeMCPJSON = "mcp-json"
	// PickFilePurposeModelZip is an allowlisted purpose for offline local model .zip import.
	PickFilePurposeModelZip = "model-zip"

	maxPickerRequestBodyBytes = 4 * 1024
	maxPickerTitleRunes       = 256
)

// ErrDialogCancelled may be returned by PickDirectory / PickFile callbacks when
// the user explicitly dismisses the native dialog without selecting a path.
var ErrDialogCancelled = errors.New("dialog cancelled")

// PickFileSpec describes server-owned native file dialog parameters mapped from
// an allowlisted purpose identifier. Client payloads never supply title or filters.
type PickFileSpec struct {
	Purpose    string
	Title      string
	FilterName string
	Extensions []string
}

// ResolvePickFileSpec maps an allowlisted pick-file purpose to its immutable
// server-owned dialog specification.
func ResolvePickFileSpec(purpose string) (PickFileSpec, bool) {
	switch strings.TrimSpace(purpose) {
	case PickFilePurposeMCPJSON:
		return PickFileSpec{
			Purpose:    PickFilePurposeMCPJSON,
			Title:      "选择 MCP 配置文件 (.json)",
			FilterName: "JSON 配置文件",
			Extensions: []string{"json"},
		}, true
	case PickFilePurposeModelZip:
		return PickFileSpec{
			Purpose:    PickFilePurposeModelZip,
			Title:      "选择本地模型压缩包 (.zip)",
			FilterName: "ZIP 压缩包",
			Extensions: []string{"zip"},
		}, true
	default:
		return PickFileSpec{}, false
	}
}

// Options configures the local authenticating loopback proxy.
type Options struct {
	AppConfig     config.AppConfig
	BackendURL    string // e.g. http://127.0.0.1:41234
	TokenURL      string // optional http://127.0.0.1:41234/?token=...
	PreferredPort int
	// PickDirectory bridges /__dsh_sora/api/pick-directory to a native folder dialog.
	PickDirectory func(ctx context.Context, title string) (string, error)
	// PickFile bridges /__dsh_sora/api/pick-file to a native file dialog for allowlisted purposes.
	PickFile func(ctx context.Context, spec PickFileSpec) (string, error)
	// FixedDrives overrides fixed-drive probing for /__dsh_sora/api/bridge-config (tests).
	FixedDrives func() []string
	// OnConfigSaved is invoked asynchronously after setup writes credentials & provider patch.
	OnConfigSaved func(providerID, modelID string)
	// ManageDSHHome executes the stop -> optional migrate -> save shell.json -> relaunch lifecycle.
	ManageDSHHome func(req DSHHomeApplyRequest) error
	// DiskFreeBytes overrides free disk space lookup for /__dsh_sora/api/dsh-home/* (tests).
	DiskFreeBytes func(path string) (uint64, error)
	// ProbeHTTPClient allows tests to inject a custom HTTP client for gateway probing.
	ProbeHTTPClient *http.Client
	// TrayBridge exposes desktop system-tray settings and status over /__dsh_sora/api/tray-*.
	TrayBridge TrayBridge
}

// Server is the loopback-only authenticating HTTP + WebSocket reverse proxy.
type Server struct {
	opts       Options
	backendMu  sync.RWMutex
	backendURL *url.URL
	listener   net.Listener
	httpServer *http.Server
	port       int
	csrfToken  string
	revProxy   *httputil.ReverseProxy
	wsUpgrader websocket.Upgrader

	cookieMu sync.RWMutex
	cookies  map[string]*http.Cookie

	dshHomeMu       sync.Mutex
	dshHomeApplying bool
	dshHomeOps      map[string]map[string]string
	dshHomeOrder    []string

	dialogMu   sync.Mutex
	dialogBusy bool
}

// Start creates and starts the loopback reverse proxy. If opts.TokenURL is
// provided, Start exchanges it immediately for DSH's `dsh-auth-*` session cookie
// and stores it exclusively in process memory.
func Start(ctx context.Context, opts Options) (*Server, error) {
	if strings.TrimSpace(opts.BackendURL) == "" {
		return nil, errors.New("proxy: BackendURL is required")
	}
	backend, err := url.Parse(opts.BackendURL)
	if err != nil {
		return nil, fmt.Errorf("proxy: parse BackendURL: %w", err)
	}
	if !isLoopbackHost(backend.Hostname()) {
		return nil, fmt.Errorf("proxy: refusing non-loopback backend host %q", backend.Hostname())
	}

	csrfBytes := make([]byte, 32)
	if _, err := rand.Read(csrfBytes); err != nil {
		return nil, fmt.Errorf("proxy: generate CSRF token: %w", err)
	}

	ln, err := listenLoopback(opts.PreferredPort)
	if err != nil {
		return nil, err
	}
	port := ln.Addr().(*net.TCPAddr).Port

	s := &Server{
		opts:       opts,
		backendURL: backend,
		listener:   ln,
		port:       port,
		csrfToken:  hex.EncodeToString(csrfBytes),
		cookies:    map[string]*http.Cookie{},
	}

	if strings.TrimSpace(opts.TokenURL) != "" {
		if err := s.ExchangeAuthCookie(ctx, opts.TokenURL); err != nil {
			_ = ln.Close()
			return nil, fmt.Errorf("proxy: exchange launch token for auth cookie: %w", err)
		}
	}

	s.wsUpgrader = websocket.Upgrader{
		// Loopback Host & Origin validation already ran before Upgrade.
		CheckOrigin: func(r *http.Request) bool {
			return s.validateOrigin(r.Header.Get("Origin"))
		},
		ReadBufferSize:  16 * 1024,
		WriteBufferSize: 16 * 1024,
	}

	s.revProxy = &httputil.ReverseProxy{
		// FlushInterval: -1 guarantees zero-latency streaming for SSE / chunked output.
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			target := s.getBackendURL()
			pr.SetURL(target)
			pr.Out.Host = target.Host
			if pr.In.Header.Get("Origin") != "" {
				pr.Out.Header.Set("Origin", target.Scheme+"://"+target.Host)
			}
			if pr.In.Header.Get("Referer") != "" {
				if ref, err := url.Parse(pr.In.Header.Get("Referer")); err == nil {
					ref.Scheme = target.Scheme
					ref.Host = target.Host
					pr.Out.Header.Set("Referer", ref.String())
				}
			}
			pr.Out.Header.Set("Cookie", s.mergedCookieHeader(pr.In.Header.Values("Cookie")))
		},
		ModifyResponse: func(resp *http.Response) error {
			s.captureSetCookies(resp.Cookies())
			// Rewrite backend loopback redirects back through the proxy authority.
			target := s.getBackendURL()
			if loc := resp.Header.Get("Location"); loc != "" {
				if u, err := url.Parse(loc); err == nil && u.Host == target.Host {
					u.Host = fmt.Sprintf("127.0.0.1:%d", s.port)
					resp.Header.Set("Location", u.String())
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				return
			}
			http.Error(w, "DSH backend unavailable: "+err.Error(), http.StatusBadGateway)
		},
	}

	s.httpServer = &http.Server{
		Handler:           http.HandlerFunc(s.serveHTTP),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		_ = s.httpServer.Serve(ln)
	}()

	return s, nil
}

// BaseURL returns the clean loopback URL exposed to the WebView (never containing a token).
func (s *Server) BaseURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d", s.port)
}

// SetupURL returns the local first-run onboarding URL.
func (s *Server) SetupURL() string {
	return s.BaseURL() + SetupPath
}

// Port returns the bound loopback TCP port.
func (s *Server) Port() int {
	return s.port
}

// CSRFToken returns the process-local CSRF token required for /__dsh_sora/api/* writes.
func (s *Server) CSRFToken() string {
	return s.csrfToken
}

// HasAuthCookie reports whether at least one dsh-auth-* (or session) cookie is cached.
func (s *Server) HasAuthCookie() bool {
	s.cookieMu.RLock()
	defer s.cookieMu.RUnlock()
	return len(s.cookies) > 0
}

func (s *Server) getBackendURL() *url.URL {
	s.backendMu.RLock()
	defer s.backendMu.RUnlock()
	return s.backendURL
}

// UpdateBackend switches the upstream loopback target and refreshes its auth cookie,
// used for self-healing recovery if a DSH_HOME migration fails after stopping the child.
func (s *Server) UpdateBackend(ctx context.Context, rawBaseURL, tokenURL string) error {
	parsed, err := url.Parse(rawBaseURL)
	if err != nil {
		return fmt.Errorf("proxy: parse updated BackendURL: %w", err)
	}
	if !isLoopbackHost(parsed.Hostname()) {
		return fmt.Errorf("proxy: refusing non-loopback backend host %q", parsed.Hostname())
	}
	s.backendMu.Lock()
	s.backendURL = parsed
	s.backendMu.Unlock()

	s.cookieMu.Lock()
	s.cookies = map[string]*http.Cookie{}
	s.cookieMu.Unlock()

	if strings.TrimSpace(tokenURL) != "" {
		return s.ExchangeAuthCookie(ctx, tokenURL)
	}
	return nil
}

// ExchangeAuthCookie redeems the DSH launch `?token=...` URL for a signed
// `dsh-auth-*` cookie and stores it in process memory.
func (s *Server) ExchangeAuthCookie(ctx context.Context, tokenURL string) error {
	parsed, err := url.Parse(tokenURL)
	if err != nil {
		return fmt.Errorf("invalid tokenURL: %w", err)
	}
	if !isLoopbackHost(parsed.Hostname()) {
		return fmt.Errorf("refusing non-loopback tokenURL host %q", parsed.Hostname())
	}

	client := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, tokenURL, nil)
	if err != nil {
		return err
	}
	req.Host = s.getBackendURL().Host

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode >= 400 {
		return fmt.Errorf("token exchange failed with HTTP %d", resp.StatusCode)
	}

	cookies := resp.Cookies()
	s.captureSetCookies(cookies)
	if len(cookies) == 0 {
		return errors.New("backend did not return any auth cookie during token exchange")
	}
	return nil
}

// Close gracefully stops the proxy server.
func (s *Server) Close(ctx context.Context) error {
	if s == nil || s.httpServer == nil {
		return nil
	}
	return s.httpServer.Shutdown(ctx)
}

func (s *Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	// Strict loopback Host & Origin guard against DNS Rebinding and cross-site access.
	if !s.validateHost(r.Host) {
		http.Error(w, "forbidden: invalid Host header", http.StatusForbidden)
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" && !s.validateOrigin(origin) {
		http.Error(w, "forbidden: invalid Origin header", http.StatusForbidden)
		return
	}

	// Internal setup UI & local API routes
	if r.URL.Path == SetupPath {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'")
		logoSVG := loadRuntimeLogoSVG(s.opts.AppConfig.RuntimeDir)
		_, _ = io.WriteString(w, renderSetupHTML(s.opts.AppConfig.AppName, s.csrfToken, logoSVG))
		return
	}

	if strings.HasPrefix(r.URL.Path, "/__dsh_sora/api/") {
		s.handleInternalAPI(w, r)
		return
	}

	// WebSocket upgrade path
	if isWebSocketUpgrade(r) {
		s.proxyWebSocket(w, r)
		return
	}

	s.revProxy.ServeHTTP(w, r)
}

func (s *Server) handleInternalAPI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	switch r.URL.Path {
	case "/__dsh_sora/api/bridge-config":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateSameOriginBridge(r) {
			writeJSONError(w, http.StatusForbidden, "forbidden: same-origin bridge header required")
			return
		}
		w.Header().Set("Vary", "Origin, Sec-Fetch-Site, Sec-Fetch-Mode")
		fixedDrives := detectFixedDrives()
		if s.opts.FixedDrives != nil {
			fixedDrives = s.opts.FixedDrives()
		}
		if fixedDrives == nil {
			fixedDrives = []string{}
		}
		dshHomeSource := s.opts.AppConfig.DSHHomeSource
		if dshHomeSource == "" {
			dshHomeSource = config.DSHHomeSourceDefault
		}
		defaultDshHome := s.opts.AppConfig.DefaultDSHHome
		if defaultDshHome == "" {
			if def, err := config.DefaultDSHHomePath(); err == nil {
				defaultDshHome = def
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":               true,
			"csrfToken":        s.csrfToken,
			"dshHome":          s.opts.AppConfig.DSHHome,
			"dshHomeSource":    dshHomeSource,
			"defaultDshHome":   defaultDshHome,
			"canChangeDshHome": s.opts.AppConfig.CanChangeDSHHome,
			"capabilities": map[string]bool{
				"pickDirectory": s.opts.PickDirectory != nil,
				"pickFile":      s.opts.PickFile != nil,
				"manageDshHome": s.opts.ManageDSHHome != nil,
				"traySettings":  s.opts.TrayBridge != nil,
			},
			"fixedDrives": fixedDrives,
		})
		return

	case "/__dsh_sora/api/state":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		cat, err := presets.Load()
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		hasCreds, doc, credErr := credentials.HasAnyCredential(s.opts.AppConfig.DSHHome, s.opts.AppConfig.DefaultApiKeyEnv)
		state := map[string]any{
			"appName":        s.opts.AppConfig.AppName,
			"appId":          s.opts.AppConfig.AppID,
			"presets":        cat.Presets,
			"defaults":       s.opts.AppConfig,
			"hasCredentials": hasCreds,
		}
		if doc != nil && doc.LegacyFlatDetected {
			state["legacyFlatDetected"] = true
			state["legacyWarning"] = doc.LegacyWarning
		}
		if credErr != nil {
			state["credentialsError"] = credErr.Error()
		}
		writeJSON(w, http.StatusOK, state)
		return

	case "/__dsh_sora/api/probe":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		var req probe.Request
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid JSON payload")
			return
		}
		report, err := probe.Run(r.Context(), req, s.opts.ProbeHTTPClient)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, report)
		return

	case "/__dsh_sora/api/save":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		var in ProviderSetupInput
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&in); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid JSON payload")
			return
		}
		preset, ok, err := presets.Find(in.PresetID)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if !ok {
			writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("unknown gateway preset %q", in.PresetID))
			return
		}
		if _, err := probe.NormalizeEndpoint(in.BaseURL); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		if strings.TrimSpace(in.Model) == "" {
			writeJSONError(w, http.StatusBadRequest, "model is required")
			return
		}
		apiKeyEnv := strings.TrimSpace(in.ApiKeyEnv)
		if apiKeyEnv == "" {
			apiKeyEnv = preset.DefaultApiKeyEnv
		}
		if err := credentials.ValidateRef(apiKeyEnv); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		if strings.TrimSpace(in.APIKey) == "" {
			writeJSONError(w, http.StatusBadRequest, "apiKey is required")
			return
		}

		if _, err := credentials.SetRef(s.opts.AppConfig.DSHHome, apiKeyEnv, strings.TrimSpace(in.APIKey)); err != nil {
			writeJSONError(w, http.StatusInternalServerError, fmt.Sprintf("save credentials: %v", err))
			return
		}
		in.ApiKeyEnv = apiKeyEnv
		patchPath, err := WriteUserProviderPatchWithBundle(s.opts.AppConfig.DSHHome, s.opts.AppConfig.RuntimeDir, preset, in)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, fmt.Sprintf("write provider profile: %v", err))
			return
		}

		if s.opts.OnConfigSaved != nil {
			go s.opts.OnConfigSaved(in.ProviderID, in.Model)
		}

		writeJSON(w, http.StatusOK, map[string]any{
			"ok":          true,
			"patchPath":   patchPath,
			"redirectUrl": "/",
		})
		return

	case "/__dsh_sora/api/pick-directory":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateSameOriginBridge(r) {
			writeJSONError(w, http.StatusForbidden, "forbidden: same-origin bridge header required")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		fields, err := decodeStrictStringObject(r.Body, maxPickerRequestBodyBytes, map[string]struct{}{"title": {}})
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		rawTitle := fields["title"]
		if err := validatePickerTitle(rawTitle); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		if s.opts.PickDirectory == nil {
			writeJSONError(w, http.StatusNotImplemented, "native directory picker is not available in this mode")
			return
		}
		title := strings.TrimSpace(rawTitle)
		s.serveNativePicker(w, r, nil, func(ctx context.Context) (string, error) {
			return s.opts.PickDirectory(ctx, title)
		})
		return

	case "/__dsh_sora/api/pick-file":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateSameOriginBridge(r) {
			writeJSONError(w, http.StatusForbidden, "forbidden: same-origin bridge header required")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		fields, err := decodeStrictStringObject(r.Body, maxPickerRequestBodyBytes, map[string]struct{}{"purpose": {}})
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		spec, ok := ResolvePickFileSpec(fields["purpose"])
		if !ok {
			writeJSONError(w, http.StatusBadRequest, "unsupported or missing pick-file purpose")
			return
		}
		if s.opts.PickFile == nil {
			writeJSONError(w, http.StatusNotImplemented, "native file picker is not available in this mode")
			return
		}
		s.serveNativePicker(w, r, spec.Extensions, func(ctx context.Context) (string, error) {
			return s.opts.PickFile(ctx, spec)
		})
		return

	case "/__dsh_sora/api/dsh-home/inspect":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateSameOriginBridge(r) {
			writeJSONError(w, http.StatusForbidden, "forbidden: same-origin bridge header required")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		var body struct {
			TargetDir string `json:"targetDir"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid JSON payload")
			return
		}
		diag := InspectDSHHome(s.opts.AppConfig.DSHHome, body.TargetDir, s.opts.DiskFreeBytes)
		writeJSON(w, http.StatusOK, diag)
		return

	case "/__dsh_sora/api/dsh-home/status":
		if r.Method != http.MethodGet {
			writeJSONError(w, 405, "method not allowed")
			return
		}
		if !s.validateSameOriginBridge(r) || !s.validateCSRF(r) {
			writeJSONError(w, 403, "forbidden")
			return
		}
		s.dshHomeMu.Lock()
		op := s.dshHomeOps[r.URL.Query().Get("opId")]
		s.dshHomeMu.Unlock()
		if op == nil {
			writeJSONError(w, 404, "unknown operation")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, op)
		return
	case "/__dsh_sora/api/dsh-home/apply":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateSameOriginBridge(r) {
			writeJSONError(w, http.StatusForbidden, "forbidden: same-origin bridge header required")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		if s.opts.ManageDSHHome == nil {
			writeJSONError(w, http.StatusNotImplemented, "data directory management is not available in this mode")
			return
		}
		if !s.opts.AppConfig.CanChangeDSHHome {
			writeJSONError(w, http.StatusConflict, "data directory is locked by CLI flag or DSH_HOME environment variable")
			return
		}
		var req DSHHomeApplyRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid JSON payload")
			return
		}
		req.Mode = strings.TrimSpace(req.Mode)
		if req.Mode != DSHHomeModeSwitch && req.Mode != DSHHomeModeMigrate {
			writeJSONError(w, http.StatusBadRequest, "mode must be \"switch\" or \"migrate\"")
			return
		}

		s.dshHomeMu.Lock()
		if s.dshHomeApplying {
			s.dshHomeMu.Unlock()
			writeJSONError(w, http.StatusConflict, "a data directory change is already in progress")
			return
		}
		s.dshHomeApplying = true
		s.dshHomeMu.Unlock()

		diag := InspectDSHHome(s.opts.AppConfig.DSHHome, req.TargetDir, s.opts.DiskFreeBytes)
		if req.Mode == DSHHomeModeSwitch && !diag.CanSwitch {
			s.dshHomeMu.Lock()
			s.dshHomeApplying = false
			s.dshHomeMu.Unlock()
			reason := diag.BlockedReason
			if reason == "" {
				reason = "target directory is not eligible"
			}
			writeJSONError(w, http.StatusBadRequest, reason)
			return
		}
		if req.Mode == DSHHomeModeMigrate && !diag.CanMigrate {
			s.dshHomeMu.Lock()
			s.dshHomeApplying = false
			s.dshHomeMu.Unlock()
			reason := diag.BlockedReason
			if reason == "" {
				reason = diag.MigrateBlockedReason
			}
			if reason == "" {
				reason = "target directory is not eligible for migration"
			}
			status := http.StatusBadRequest
			if diag.MigrateBlockedCode == "target_not_empty" || diag.MigrateBlockedCode == "insufficient_space" {
				status = http.StatusConflict
			}
			writeJSONError(w, status, reason)
			return
		}

		applyReq := DSHHomeApplyRequest{
			TargetDir: diag.TargetDir,
			Mode:      req.Mode,
		}
		opID := rand.Text()
		s.dshHomeMu.Lock()
		if s.dshHomeOps == nil {
			s.dshHomeOps = make(map[string]map[string]string)
		}
		if len(s.dshHomeOrder) >= 32 {
			delete(s.dshHomeOps, s.dshHomeOrder[0])
			s.dshHomeOrder = s.dshHomeOrder[1:]
		}
		s.dshHomeOrder = append(s.dshHomeOrder, opID)
		s.dshHomeOps[opID] = map[string]string{"opId": opID, "status": "running"}
		s.dshHomeMu.Unlock()
		writeJSON(w, http.StatusAccepted, map[string]any{
			"opId":      opID,
			"ok":        true,
			"accepted":  true,
			"mode":      applyReq.Mode,
			"targetDir": applyReq.TargetDir,
		})
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}

		go func() {
			err := s.opts.ManageDSHHome(applyReq)
			s.dshHomeMu.Lock()
			defer s.dshHomeMu.Unlock()
			if err != nil {
				s.dshHomeApplying = false
				s.dshHomeOps[opID] = map[string]string{"opId": opID, "status": "failed", "error": err.Error()}
			} else {
				s.dshHomeOps[opID] = map[string]string{"opId": opID, "status": "succeeded"}
			}
		}()
		return

	case TraySettingsPath:
		s.handleTraySettings(w, r)
		return

	case TrayStatusPath:
		s.handleTrayStatus(w, r)
		return

	default:
		writeJSONError(w, http.StatusNotFound, "unknown internal endpoint")
	}
}

func (s *Server) proxyWebSocket(w http.ResponseWriter, r *http.Request) {
	target := s.getBackendURL()
	wsScheme := "ws"
	if target.Scheme == "https" {
		wsScheme = "wss"
	}
	targetURL := url.URL{
		Scheme:   wsScheme,
		Host:     target.Host,
		Path:     r.URL.Path,
		RawQuery: r.URL.RawQuery,
	}

	dialHeaders := http.Header{}
	dialHeaders.Set("Origin", target.Scheme+"://"+target.Host)
	if cookieHeader := s.mergedCookieHeader(r.Header.Values("Cookie")); cookieHeader != "" {
		dialHeaders.Set("Cookie", cookieHeader)
	}
	var subprotocols []string
	if proto := r.Header.Get("Sec-WebSocket-Protocol"); proto != "" {
		for _, part := range strings.Split(proto, ",") {
			if p := strings.TrimSpace(part); p != "" {
				subprotocols = append(subprotocols, p)
			}
		}
	}

	dialer := websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
		Subprotocols:     subprotocols,
	}
	backendConn, backendResp, err := dialer.DialContext(r.Context(), targetURL.String(), dialHeaders)
	if err != nil {
		status := http.StatusBadGateway
		if backendResp != nil {
			status = backendResp.StatusCode
		}
		http.Error(w, "websocket upstream dial failed: "+err.Error(), status)
		return
	}
	if backendResp != nil {
		s.captureSetCookies(backendResp.Cookies())
	}

	respHeaders := http.Header{}
	if negotiated := backendConn.Subprotocol(); negotiated != "" {
		respHeaders.Set("Sec-WebSocket-Protocol", negotiated)
	}
	clientConn, err := s.wsUpgrader.Upgrade(w, r, respHeaders)
	if err != nil {
		_ = backendConn.Close()
		return
	}

	// Bidirectional full-duplex pump with guaranteed cleanup and zero goroutine leaks.
	var closeOnce sync.Once
	closeBoth := func() {
		closeOnce.Do(func() {
			_ = clientConn.Close()
			_ = backendConn.Close()
		})
	}
	defer closeBoth()

	var wg sync.WaitGroup
	wg.Add(2)

	pump := func(dst, src *websocket.Conn) {
		defer wg.Done()
		defer closeBoth()
		for {
			msgType, payload, err := src.ReadMessage()
			if err != nil {
				var closeErr *websocket.CloseError
				if errors.As(err, &closeErr) {
					_ = dst.WriteControl(
						websocket.CloseMessage,
						websocket.FormatCloseMessage(closeErr.Code, closeErr.Text),
						time.Now().Add(time.Second),
					)
				}
				return
			}
			if err := dst.WriteMessage(msgType, payload); err != nil {
				return
			}
		}
	}

	go pump(backendConn, clientConn)
	go pump(clientConn, backendConn)
	wg.Wait()
}

func (s *Server) validateCSRF(r *http.Request) bool {
	got := r.Header.Get(CSRFHeaderName)
	if len(got) != len(s.csrfToken) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.csrfToken)) == 1
}

// validateSameOriginBridge guards the desktop-shell bridge bootstrap endpoint so
// only same-origin JavaScript inside the DSH WebView (never cross-site requests,
// top-level navigations, or simple CORS requests) can obtain the session CSRF token.
func (s *Server) validateSameOriginBridge(r *http.Request) bool {
	if strings.TrimSpace(r.Header.Get(BridgeHeaderName)) != "1" {
		return false
	}
	if sfs := strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")); sfs != "" && !strings.EqualFold(sfs, "same-origin") {
		return false
	}
	if sfm := strings.TrimSpace(r.Header.Get("Sec-Fetch-Mode")); sfm != "" {
		if !strings.EqualFold(sfm, "cors") && !strings.EqualFold(sfm, "same-origin") {
			return false
		}
	}
	if ref := strings.TrimSpace(r.Header.Get("Referer")); ref != "" {
		u, err := url.Parse(ref)
		if err != nil || !s.validateOrigin(u.Scheme+"://"+u.Host) {
			return false
		}
	}
	return true
}

func (s *Server) validateHost(hostHeader string) bool {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(hostHeader))
	if err != nil {
		return false
	}
	if !isLoopbackHost(host) {
		return false
	}
	p, err := strconv.Atoi(portStr)
	return err == nil && p == s.port
}

func (s *Server) validateOrigin(originHeader string) bool {
	u, err := url.Parse(strings.TrimSpace(originHeader))
	if err != nil {
		return false
	}
	if u.Scheme != "http" {
		return false
	}
	if !isLoopbackHost(u.Hostname()) {
		return false
	}
	p, err := strconv.Atoi(u.Port())
	return err == nil && p == s.port
}

func (s *Server) captureSetCookies(list []*http.Cookie) {
	if len(list) == 0 {
		return
	}
	s.cookieMu.Lock()
	defer s.cookieMu.Unlock()
	for _, c := range list {
		if c == nil || c.Name == "" {
			continue
		}
		if c.MaxAge < 0 {
			delete(s.cookies, c.Name)
			continue
		}
		clone := *c
		s.cookies[c.Name] = &clone
	}
}

func (s *Server) mergedCookieHeader(incoming []string) string {
	merged := map[string]string{}
	for _, hdr := range incoming {
		for _, part := range strings.Split(hdr, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
			if ok && k != "" {
				merged[k] = v
			}
		}
	}
	s.cookieMu.RLock()
	for name, c := range s.cookies {
		merged[name] = c.Value
	}
	s.cookieMu.RUnlock()

	if len(merged) == 0 {
		return ""
	}
	parts := make([]string, 0, len(merged))
	for k, v := range merged {
		parts = append(parts, k+"="+v)
	}
	return strings.Join(parts, "; ")
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func isWebSocketUpgrade(r *http.Request) bool {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}
	for _, token := range strings.Split(r.Header.Get("Connection"), ",") {
		if strings.EqualFold(strings.TrimSpace(token), "upgrade") {
			return true
		}
	}
	return false
}

func listenLoopback(preferredPort int) (net.Listener, error) {
	if preferredPort > 0 {
		if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", preferredPort)); err == nil {
			return ln, nil
		}
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("proxy: bind loopback listener: %w", err)
	}
	return ln, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"ok": false, "error": msg})
}

func (s *Server) tryAcquireDialog() bool {
	s.dialogMu.Lock()
	defer s.dialogMu.Unlock()
	if s.dialogBusy {
		return false
	}
	s.dialogBusy = true
	return true
}

func (s *Server) releaseDialog() {
	s.dialogMu.Lock()
	s.dialogBusy = false
	s.dialogMu.Unlock()
}

type nativePickerOutcome struct {
	path string
	err  error
}

func (s *Server) serveNativePicker(
	w http.ResponseWriter,
	r *http.Request,
	allowedExts []string,
	run func(ctx context.Context) (string, error),
) {
	if !s.tryAcquireDialog() {
		writeJSONError(w, http.StatusConflict, "another native picker dialog is already open")
		return
	}

	resCh := make(chan nativePickerOutcome, 1)
	var releaseOnce sync.Once
	release := func() {
		releaseOnce.Do(s.releaseDialog)
	}

	go func() {
		var out nativePickerOutcome
		defer func() {
			if rec := recover(); rec != nil {
				out = nativePickerOutcome{err: fmt.Errorf("native picker panic: %v", rec)}
			}
			release()
			resCh <- out
		}()
		out.path, out.err = run(r.Context())
	}()

	select {
	case <-r.Context().Done():
		// Client disconnected or cancelled request: discard late picker result.
		// The picker goroutine always releases dialogBusy when the OS dialog closes.
		return
	case out := <-resCh:
		if r.Context().Err() != nil {
			return
		}
		if out.err != nil {
			if errors.Is(out.err, ErrDialogCancelled) {
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":        true,
					"cancelled": true,
					"canceled":  true,
					"path":      "",
				})
				return
			}
			writeJSONError(w, http.StatusInternalServerError, out.err.Error())
			return
		}
		// Inspect raw picker path BEFORE any whitespace trimming so a filename
		// carrying control characters (e.g. `data.JSON\n`) is rejected with 400
		// instead of silently redirecting to a sibling `data.JSON` (R2-02).
		rawSelected := out.path
		if rawSelected == "" {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":        true,
				"cancelled": true,
				"canceled":  true,
				"path":      "",
			})
			return
		}
		if hasControlChars(rawSelected) {
			writeJSONError(w, http.StatusBadRequest, "selected path must not contain control characters")
			return
		}
		if strings.TrimSpace(rawSelected) == "" {
			writeJSONError(w, http.StatusBadRequest, "selected path is invalid")
			return
		}
		if len(allowedExts) > 0 {
			if err := validatePickedRegularFile(r.Context(), rawSelected, allowedExts); err != nil {
				if r.Context().Err() != nil {
					return
				}
				writeJSONError(w, http.StatusBadRequest, err.Error())
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"cancelled": false,
			"canceled":  false,
			"path":      rawSelected,
		})
	}
}

const pickedFileStatTimeout = 2 * time.Second

func validatePickedRegularFile(ctx context.Context, selected string, allowedExts []string) error {
	if !matchesAllowedExtension(selected, allowedExts) {
		return errors.New("selected file extension is not permitted for this purpose")
	}
	statCtx, cancel := context.WithTimeout(ctx, pickedFileStatTimeout)
	defer cancel()

	errCh := make(chan error, 1)
	go func() {
		errCh <- inspectRegularFileNoSymlink(selected)
	}()
	select {
	case <-statCtx.Done():
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("timed out verifying selected file")
	case err := <-errCh:
		return err
	}
}

func inspectRegularFileNoSymlink(targetPath string) error {
	if targetPath == "" || hasControlChars(targetPath) {
		return errors.New("selected file path is invalid")
	}
	cleaned := filepath.Clean(targetPath)
	if cleaned == "" || cleaned == "." || hasControlChars(cleaned) {
		return errors.New("selected file path is invalid")
	}
	// Strictly top-down: walk all ancestor directory components via Lstat FIRST
	// BEFORE probing the leaf path, so a symlinked ancestor always fails with
	// the exact same error regardless of whether the leaf exists.
	if err := assertNoSymlinkAncestors(cleaned); err != nil {
		return err
	}
	// Only after every ancestor directory is verified non-symlink, Lstat the leaf
	// so directories (e.g. folder.json), symlinks, and non-regular files are rejected.
	leafInfo, err := os.Lstat(cleaned)
	if err != nil {
		return errors.New("selected file is not accessible")
	}
	if leafInfo.Mode()&os.ModeSymlink != 0 {
		return errors.New("selected path must not be a symbolic link")
	}
	if !leafInfo.Mode().IsRegular() {
		return errors.New("selected path must be a regular file")
	}
	return nil
}

func assertNoSymlinkAncestors(absPath string) error {
	vol := filepath.VolumeName(absPath)
	rest := absPath[len(vol):]
	sep := string(filepath.Separator)
	trimmed := strings.TrimPrefix(rest, sep)
	if trimmed == "" {
		return nil
	}
	parts := strings.Split(trimmed, sep)
	if len(parts) <= 1 {
		return nil
	}
	// Inspect ancestor directory components (excluding the leaf, already Lstat-checked).
	cursor := vol
	if strings.HasPrefix(rest, sep) {
		cursor += sep
	}
	for i := 0; i < len(parts)-1; i++ {
		seg := parts[i]
		if seg == "" || seg == "." {
			continue
		}
		next := filepath.Join(cursor, seg)
		fi, err := os.Lstat(next)
		if err != nil {
			return errors.New("selected file ancestor directory is not accessible")
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			if runtime.GOOS == "darwin" && vol == "" && i == 0 && (seg == "var" || seg == "tmp" || seg == "etc") {
				if linkTarget, rerr := os.Readlink(next); rerr == nil && (linkTarget == "private/"+seg || linkTarget == "/private/"+seg) {
					cursor = "/private/" + seg
					continue
				}
			}
			return errors.New("selected path must not traverse a symbolic link directory")
		}
		if !fi.IsDir() {
			return errors.New("selected path ancestor is not a directory")
		}
		cursor = next
	}
	return nil
}

// decodeStrictStringObject decodes a flat JSON object whose keys must match
// `allowedKeys` with exact case sensitivity, zero duplicate keys, string-only
// values, bounded size, and zero trailing tokens.
func decodeStrictStringObject(r io.Reader, maxBytes int64, allowedKeys map[string]struct{}) (map[string]string, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return nil, errors.New("failed to read JSON payload")
	}
	if int64(len(raw)) > maxBytes {
		return nil, errors.New("request body exceeds maximum allowed size")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, errors.New("invalid JSON object payload")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	tok, err := dec.Token()
	if err != nil {
		return nil, errors.New("invalid JSON payload")
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return nil, errors.New("invalid JSON object payload")
	}
	out := make(map[string]string, len(allowedKeys))
	seen := make(map[string]struct{}, len(allowedKeys))
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil, errors.New("invalid JSON payload")
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil, errors.New("invalid JSON key")
		}
		if _, dup := seen[key]; dup {
			return nil, errors.New("duplicate JSON field")
		}
		seen[key] = struct{}{}
		if _, allowed := allowedKeys[key]; !allowed {
			return nil, errors.New("unknown JSON field")
		}
		valTok, err := dec.Token()
		if err != nil {
			return nil, errors.New("invalid JSON payload")
		}
		val, ok := valTok.(string)
		if !ok {
			return nil, errors.New("JSON field value must be a string")
		}
		out[key] = val
	}
	endTok, err := dec.Token()
	if err != nil {
		return nil, errors.New("invalid JSON payload")
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return nil, errors.New("invalid JSON object payload")
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("unexpected trailing content in JSON payload")
	}
	return out, nil
}

func hasControlChars(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validatePickerTitle(title string) error {
	if utf8.RuneCountInString(title) > maxPickerTitleRunes {
		return errors.New("picker title exceeds maximum length")
	}
	if hasControlChars(title) {
		return errors.New("picker title must not contain control characters")
	}
	return nil
}

func matchesAllowedExtension(rawPath string, allowedExts []string) bool {
	if rawPath == "" || hasControlChars(rawPath) {
		return false
	}
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(rawPath)), ".")
	if ext == "" {
		return false
	}
	for _, a := range allowedExts {
		if strings.TrimPrefix(strings.ToLower(strings.TrimSpace(a)), ".") == ext {
			return true
		}
	}
	return false
}

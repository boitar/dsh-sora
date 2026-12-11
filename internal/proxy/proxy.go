package proxy

import (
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
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/dsh-mygo/dsh-mygo/internal/config"
	"github.com/dsh-mygo/dsh-mygo/internal/credentials"
	"github.com/dsh-mygo/dsh-mygo/internal/probe"
	"github.com/dsh-mygo/dsh-mygo/runtime/presets"
	"github.com/gorilla/websocket"
)

const (
	// SetupPath is the local onboarding UI route.
	SetupPath = "/__dsh_mygo/setup"
	// CSRFHeaderName is required on all mutating /__dsh_mygo/api/* endpoints.
	CSRFHeaderName = "X-DSH-MyGo-CSRF"
	// BridgeHeaderName is a non-simple custom header required by same-origin DSH
	// frontend plugins when bootstrapping the desktop shell CSRF token.
	BridgeHeaderName = "X-DSH-MyGo-Bridge"
)

// Options configures the local authenticating loopback proxy.
type Options struct {
	AppConfig     config.AppConfig
	BackendURL    string // e.g. http://127.0.0.1:41234
	TokenURL      string // optional http://127.0.0.1:41234/?token=...
	PreferredPort int
	// PickDirectory bridges /__dsh_mygo/api/pick-directory to a native folder dialog.
	PickDirectory func(ctx context.Context, title string) (string, error)
	// FixedDrives overrides fixed-drive probing for /__dsh_mygo/api/bridge-config (tests).
	FixedDrives func() []string
	// OnConfigSaved is invoked asynchronously after setup writes credentials & provider patch.
	OnConfigSaved func(providerID, modelID string)
	// ProbeHTTPClient allows tests to inject a custom HTTP client for gateway probing.
	ProbeHTTPClient *http.Client
}

// Server is the loopback-only authenticating HTTP + WebSocket reverse proxy.
type Server struct {
	opts        Options
	backendURL  *url.URL
	listener    net.Listener
	httpServer  *http.Server
	port        int
	csrfToken   string
	revProxy    *httputil.ReverseProxy
	wsUpgrader  websocket.Upgrader

	cookieMu sync.RWMutex
	cookies  map[string]*http.Cookie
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
			pr.SetURL(s.backendURL)
			pr.Out.Host = s.backendURL.Host
			if pr.In.Header.Get("Origin") != "" {
				pr.Out.Header.Set("Origin", s.backendURL.Scheme+"://"+s.backendURL.Host)
			}
			if pr.In.Header.Get("Referer") != "" {
				if ref, err := url.Parse(pr.In.Header.Get("Referer")); err == nil {
					ref.Scheme = s.backendURL.Scheme
					ref.Host = s.backendURL.Host
					pr.Out.Header.Set("Referer", ref.String())
				}
			}
			pr.Out.Header.Set("Cookie", s.mergedCookieHeader(pr.In.Header.Values("Cookie")))
		},
		ModifyResponse: func(resp *http.Response) error {
			s.captureSetCookies(resp.Cookies())
			// Rewrite backend loopback redirects back through the proxy authority.
			if loc := resp.Header.Get("Location"); loc != "" {
				if u, err := url.Parse(loc); err == nil && u.Host == s.backendURL.Host {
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

// CSRFToken returns the process-local CSRF token required for /__dsh_mygo/api/* writes.
func (s *Server) CSRFToken() string {
	return s.csrfToken
}

// HasAuthCookie reports whether at least one dsh-auth-* (or session) cookie is cached.
func (s *Server) HasAuthCookie() bool {
	s.cookieMu.RLock()
	defer s.cookieMu.RUnlock()
	return len(s.cookies) > 0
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
	req.Host = s.backendURL.Host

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

	if strings.HasPrefix(r.URL.Path, "/__dsh_mygo/api/") {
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
	case "/__dsh_mygo/api/bridge-config":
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
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"csrfToken": s.csrfToken,
			"capabilities": map[string]bool{
				"pickDirectory": s.opts.PickDirectory != nil,
			},
			"fixedDrives": fixedDrives,
		})
		return

	case "/__dsh_mygo/api/state":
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

	case "/__dsh_mygo/api/probe":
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

	case "/__dsh_mygo/api/save":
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

	case "/__dsh_mygo/api/pick-directory":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		if s.opts.PickDirectory == nil {
			writeJSONError(w, http.StatusNotImplemented, "native directory picker is not available in this mode")
			return
		}
		var body struct {
			Title string `json:"title"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 8*1024)).Decode(&body)
		selected, err := s.opts.PickDirectory(r.Context(), body.Title)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"canceled": selected == "",
			"path":     selected,
		})
		return

	default:
		writeJSONError(w, http.StatusNotFound, "unknown internal endpoint")
	}
}

func (s *Server) proxyWebSocket(w http.ResponseWriter, r *http.Request) {
	wsScheme := "ws"
	if s.backendURL.Scheme == "https" {
		wsScheme = "wss"
	}
	targetURL := url.URL{
		Scheme:   wsScheme,
		Host:     s.backendURL.Host,
		Path:     r.URL.Path,
		RawQuery: r.URL.RawQuery,
	}

	dialHeaders := http.Header{}
	dialHeaders.Set("Origin", s.backendURL.Scheme+"://"+s.backendURL.Host)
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

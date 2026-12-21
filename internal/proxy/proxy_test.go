package proxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/boitar/dsh-sora/internal/config"
	"github.com/boitar/dsh-sora/internal/credentials"
	"github.com/boitar/dsh-sora/runtime/presets"
	"github.com/gorilla/websocket"
	"gopkg.in/yaml.v3"
)

func newMockDSHBackend(t *testing.T) *httptest.Server {
	t.Helper()
	const expectedToken = "boot-token-abc123"
	const cookieName = "dsh-auth-127-0-0-1"
	const cookieVal = "signed-session-cookie-xyz"

	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Token exchange on GET /?token=...
		if r.URL.Path == "/" && r.URL.Query().Get("token") == expectedToken {
			http.SetCookie(w, &http.Cookie{
				Name:     cookieName,
				Value:    cookieVal,
				Path:     "/",
				HttpOnly: true,
				SameSite: http.SameSiteStrictMode,
			})
			http.Redirect(w, r, "./", http.StatusFound)
			return
		}

		// Require valid auth cookie for all protected routes
		c, err := r.Cookie(cookieName)
		if err != nil || c.Value != cookieVal {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<h1>DSH Ready</h1>"))
		case "/api/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			_, _ = w.Write([]byte("data: chunk-1\n\n"))
			flusher.Flush()
			_, _ = w.Write([]byte("data: chunk-2\n\n"))
			flusher.Flush()
		case "/api/ws":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				mt, msg, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if err := conn.WriteMessage(mt, append([]byte("echo:"), msg...)); err != nil {
					return
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
}

func TestProxyCookieExchangeSSEWebSocketAndSecurityGuards(t *testing.T) {
	backend := newMockDSHBackend(t)
	defer backend.Close()

	dshHome := t.TempDir()
	cfg, _ := config.Defaults()
	cfg.DSHHome = dshHome

	pickedDir := "/tmp/example-selected-dir"
	srv, err := Start(context.Background(), Options{
		AppConfig:  cfg,
		BackendURL: backend.URL,
		TokenURL:   backend.URL + "/?token=boot-token-abc123",
		PickDirectory: func(ctx context.Context, title string) (string, error) {
			return pickedDir, nil
		},
	})
	if err != nil {
		t.Fatalf("proxy.Start() error = %v", err)
	}
	defer srv.Close(context.Background())

	if !srv.HasAuthCookie() {
		t.Fatalf("expected proxy to hold exchanged dsh-auth cookie")
	}

	// 1. Clean URL without token reaches authenticated backend seamlessly.
	resp, err := http.Get(srv.BaseURL() + "/")
	if err != nil {
		t.Fatalf("GET / error = %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET / status = %d, want 200", resp.StatusCode)
	}

	// 2. SSE streaming flushes chunks cleanly.
	sseResp, err := http.Get(srv.BaseURL() + "/api/stream")
	if err != nil {
		t.Fatalf("GET /api/stream error = %v", err)
	}
	scanner := bufio.NewScanner(sseResp.Body)
	var lines []string
	for scanner.Scan() {
		if l := strings.TrimSpace(scanner.Text()); l != "" {
			lines = append(lines, l)
		}
	}
	sseResp.Body.Close()
	if len(lines) != 2 || lines[0] != "data: chunk-1" || lines[1] != "data: chunk-2" {
		t.Fatalf("unexpected SSE lines: %v", lines)
	}

	// 3. Full-duplex WebSocket proxy works with auth cookie automatically attached.
	wsURL := strings.Replace(srv.BaseURL(), "http://", "ws://", 1) + "/api/ws"
	wsHeaders := http.Header{"Origin": []string{srv.BaseURL()}}
	wsConn, _, err := websocket.DefaultDialer.Dial(wsURL, wsHeaders)
	if err != nil {
		t.Fatalf("WS dial error = %v", err)
	}
	if err := wsConn.WriteMessage(websocket.TextMessage, []byte("hello")); err != nil {
		t.Fatalf("WS write error = %v", err)
	}
	_, msg, err := wsConn.ReadMessage()
	if err != nil {
		t.Fatalf("WS read error = %v", err)
	}
	if string(msg) != "echo:hello" {
		t.Fatalf("WS echo = %q, want echo:hello", string(msg))
	}
	_ = wsConn.Close()

	// 4. DNS Rebinding / hostile Host & Origin must be blocked with 403.
	rebindReq, _ := http.NewRequest(http.MethodGet, srv.BaseURL()+"/", nil)
	rebindReq.Host = "evil.example.com:80"
	rebindResp, err := http.DefaultClient.Do(rebindReq)
	if err != nil {
		t.Fatalf("rebind request error = %v", err)
	}
	rebindResp.Body.Close()
	if rebindResp.StatusCode != http.StatusForbidden {
		t.Fatalf("hostile Host status = %d, want 403", rebindResp.StatusCode)
	}

	crossOriginReq, _ := http.NewRequest(http.MethodGet, srv.BaseURL()+"/", nil)
	crossOriginReq.Header.Set("Origin", "https://attacker.example")
	crossOriginResp, err := http.DefaultClient.Do(crossOriginReq)
	if err != nil {
		t.Fatalf("cross-origin request error = %v", err)
	}
	crossOriginResp.Body.Close()
	if crossOriginResp.StatusCode != http.StatusForbidden {
		t.Fatalf("hostile Origin status = %d, want 403", crossOriginResp.StatusCode)
	}

	// 5. Mutating internal API requires valid CSRF token.
	noCSRFResp, err := http.Post(srv.BaseURL()+"/__dsh_sora/api/pick-directory", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("pick-directory without CSRF error = %v", err)
	}
	noCSRFResp.Body.Close()
	if noCSRFResp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing CSRF status = %d, want 403", noCSRFResp.StatusCode)
	}

	pickReq, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/pick-directory", strings.NewReader(`{"title":"Select"}`))
	pickReq.Header.Set("Content-Type", "application/json")
	pickReq.Header.Set(BridgeHeaderName, "1")
	pickReq.Header.Set(CSRFHeaderName, srv.CSRFToken())
	pickResp, err := http.DefaultClient.Do(pickReq)
	if err != nil {
		t.Fatalf("pick-directory with CSRF error = %v", err)
	}
	var pickOut struct {
		OK   bool   `json:"ok"`
		Path string `json:"path"`
	}
	_ = json.NewDecoder(pickResp.Body).Decode(&pickOut)
	pickResp.Body.Close()
	if pickResp.StatusCode != http.StatusOK || !pickOut.OK || pickOut.Path != pickedDir {
		t.Fatalf("unexpected pick-directory response: status=%d body=%+v", pickResp.StatusCode, pickOut)
	}

	// 6. Save endpoint writes version: 1 .credentials.yaml and cordis.patch.yml atomically.
	savePayload := map[string]any{
		"presetId":   "vllm-qwen4",
		"providerId": "local-qwen4",
		"baseURL":    "http://127.0.0.1:8000/v1",
		"model":      "qwen4-35b",
		"apiKeyEnv":  "VLLM_API_KEY",
		"apiKey":     "local-demo-token-9999",
	}
	saveBytes, _ := json.Marshal(savePayload)
	saveReq, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/save", bytes.NewReader(saveBytes))
	saveReq.Header.Set("Content-Type", "application/json")
	saveReq.Header.Set(CSRFHeaderName, srv.CSRFToken())
	saveResp, err := http.DefaultClient.Do(saveReq)
	if err != nil {
		t.Fatalf("save request error = %v", err)
	}
	saveResp.Body.Close()
	if saveResp.StatusCode != http.StatusOK {
		t.Fatalf("save status = %d, want 200", saveResp.StatusCode)
	}

	doc, err := credentials.Load(dshHome)
	if err != nil {
		t.Fatalf("credentials.Load error = %v", err)
	}
	if doc.Version != 1 || doc.Refs["VLLM_API_KEY"] != "local-demo-token-9999" {
		t.Fatalf("saved credentials mismatch: %+v", doc)
	}
	patchBytes, err := os.ReadFile(UserProfilePatchPath(dshHome))
	if err != nil {
		t.Fatalf("read written cordis.patch.yml: %v", err)
	}
	patchStr := string(patchBytes)
	if !strings.Contains(patchStr, "id: llm-pi-ai") || !strings.Contains(patchStr, "local-qwen4") || !strings.Contains(patchStr, "thinkingFormat: chat-template") {
		t.Fatalf("unexpected cordis.patch.yml:\n%s", patchStr)
	}

	// 7. Setup page renders with injected CSRF token and zero external links.
	setupResp, err := http.Get(srv.SetupURL())
	if err != nil {
		t.Fatalf("GET setup error = %v", err)
	}
	var htmlBuf bytes.Buffer
	_, _ = htmlBuf.ReadFrom(setupResp.Body)
	setupResp.Body.Close()
	htmlStr := htmlBuf.String()
	if !strings.Contains(htmlStr, srv.CSRFToken()) {
		t.Fatalf("setup HTML missing injected CSRF token")
	}
	if strings.Contains(htmlStr, "https://") || strings.Contains(htmlStr, "http://cdn") {
		t.Fatalf("setup HTML must not reference external resources")
	}

	// Give goroutines a moment to settle before test exit.
	time.Sleep(20 * time.Millisecond)
}

func TestWriteUserProviderPatchConcurrentNoLostUpdates(t *testing.T) {
	dshHome := t.TempDir()
	patchPath := UserProfilePatchPath(dshHome)
	if err := os.MkdirAll(filepath.Dir(patchPath), 0o700); err != nil {
		t.Fatalf("mkdir profile dir: %v", err)
	}
	// Pre-populate an unrelated user row to verify concurrent writes preserve it.
	seed := "- id: custom-user-row\n  config:\n    keep: true\n"
	if err := os.WriteFile(patchPath, []byte(seed), 0o600); err != nil {
		t.Fatalf("write seed patch: %v", err)
	}

	preset, ok, err := presets.Find("vllm-qwen4")
	if err != nil || !ok {
		t.Fatalf("presets.Find(vllm-qwen4) = %v, %v", ok, err)
	}

	const workers = 12
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	start := make(chan struct{})

	for i := 0; i < workers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			pid := fmt.Sprintf("provider-%02d", i)
			_, err := WriteUserProviderPatch(dshHome, preset, ProviderSetupInput{
				PresetID:   preset.ID,
				ProviderID: pid,
				BaseURL:    fmt.Sprintf("http://127.0.0.1:%d/v1", 8000+i),
				Model:      fmt.Sprintf("model-%02d", i),
				ApiKeyEnv:  fmt.Sprintf("API_KEY_%02d", i),
			})
			if err != nil {
				errCh <- err
			}
		}()
	}

	close(start)
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent WriteUserProviderPatch failed: %v", err)
	}

	raw, err := os.ReadFile(patchPath)
	if err != nil {
		t.Fatalf("read final cordis.patch.yml: %v", err)
	}
	var rows []map[string]any
	if err := yaml.Unmarshal(raw, &rows); err != nil {
		t.Fatalf("unmarshal final cordis.patch.yml: %v\ncontent:\n%s", err, string(raw))
	}

	foundCustom := false
	var providers map[string]any
	for _, row := range rows {
		switch row["id"] {
		case "custom-user-row":
			foundCustom = true
		case "llm-pi-ai":
			cfg, _ := row["config"].(map[string]any)
			providers, _ = cfg["providers"].(map[string]any)
		}
	}
	if !foundCustom {
		t.Fatalf("unrelated custom-user-row was lost during concurrent writes")
	}
	if len(providers) != workers {
		t.Fatalf("expected %d providers in llm-pi-ai, got %d (lost update detected)", workers, len(providers))
	}
	for i := 0; i < workers; i++ {
		pid := fmt.Sprintf("provider-%02d", i)
		if _, exists := providers[pid]; !exists {
			t.Errorf("provider %q missing after concurrent writes", pid)
		}
	}
}

func TestWriteUserProviderPatchConcurrentAcrossSymlinkAliasNoLostUpdates(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	root := t.TempDir()
	realHome := filepath.Join(root, "real-home")
	if err := os.MkdirAll(realHome, 0o700); err != nil {
		t.Fatalf("mkdir realHome: %v", err)
	}
	aliasHome := filepath.Join(root, "alias-home")
	if err := os.Symlink(realHome, aliasHome); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	// Neither profiles/web nor cordis.patch.yml exists yet; lock keys must still match.
	realPatch := UserProfilePatchPath(realHome)
	aliasPatch := UserProfilePatchPath(aliasHome)
	if gotReal, gotAlias := canonicalPatchLockKey(realPatch), canonicalPatchLockKey(aliasPatch); gotReal != gotAlias {
		t.Fatalf("canonicalPatchLockKey mismatch: real=%q alias=%q", gotReal, gotAlias)
	}

	preset, ok, err := presets.Find("vllm-qwen4")
	if err != nil || !ok {
		t.Fatalf("presets.Find(vllm-qwen4) = %v, %v", ok, err)
	}

	const perPath = 6
	var wg sync.WaitGroup
	errCh := make(chan error, perPath*2)
	start := make(chan struct{})

	for i := 0; i < perPath; i++ {
		i := i
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, err := WriteUserProviderPatch(realHome, preset, ProviderSetupInput{
				PresetID:   preset.ID,
				ProviderID: fmt.Sprintf("real-provider-%02d", i),
				BaseURL:    fmt.Sprintf("http://127.0.0.1:%d/v1", 8100+i),
				Model:      fmt.Sprintf("real-model-%02d", i),
				ApiKeyEnv:  fmt.Sprintf("REAL_KEY_%02d", i),
			})
			if err != nil {
				errCh <- err
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			_, err := WriteUserProviderPatch(aliasHome, preset, ProviderSetupInput{
				PresetID:   preset.ID,
				ProviderID: fmt.Sprintf("alias-provider-%02d", i),
				BaseURL:    fmt.Sprintf("http://127.0.0.1:%d/v1", 8200+i),
				Model:      fmt.Sprintf("alias-model-%02d", i),
				ApiKeyEnv:  fmt.Sprintf("ALIAS_KEY_%02d", i),
			})
			if err != nil {
				errCh <- err
			}
		}()
	}

	close(start)
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent symlink WriteUserProviderPatch failed: %v", err)
	}

	raw, err := os.ReadFile(realPatch)
	if err != nil {
		t.Fatalf("read final cordis.patch.yml: %v", err)
	}
	var rows []map[string]any
	if err := yaml.Unmarshal(raw, &rows); err != nil {
		t.Fatalf("unmarshal final cordis.patch.yml: %v", err)
	}
	var providers map[string]any
	for _, row := range rows {
		if row["id"] == "llm-pi-ai" {
			cfg, _ := row["config"].(map[string]any)
			providers, _ = cfg["providers"].(map[string]any)
		}
	}
	if len(providers) != perPath*2 {
		t.Fatalf("expected %d providers across symlink aliases, got %d (lost update detected)", perPath*2, len(providers))
	}
	for i := 0; i < perPath; i++ {
		if _, ok := providers[fmt.Sprintf("real-provider-%02d", i)]; !ok {
			t.Errorf("missing real-provider-%02d", i)
		}
		if _, ok := providers[fmt.Sprintf("alias-provider-%02d", i)]; !ok {
			t.Errorf("missing alias-provider-%02d", i)
		}
	}
}

func TestBridgeConfigCSRFBootstrapAndGuards(t *testing.T) {
	backend := newMockDSHBackend(t)
	defer backend.Close()

	cfg, _ := config.Defaults()
	cfg.DSHHome = t.TempDir()

	srv, err := Start(context.Background(), Options{
		AppConfig:  cfg,
		BackendURL: backend.URL,
		TokenURL:   backend.URL + "/?token=boot-token-abc123",
		PickDirectory: func(ctx context.Context, title string) (string, error) {
			return "/tmp/bridged-folder", nil
		},
	})
	if err != nil {
		t.Fatalf("proxy.Start() error = %v", err)
	}
	defer srv.Close(context.Background())

	bridgeURL := srv.BaseURL() + "/__dsh_sora/api/bridge-config"

	// 1. Missing X-DSH-Sora-Bridge custom header -> 403.
	resp, err := http.Get(bridgeURL)
	if err != nil {
		t.Fatalf("GET bridge-config without header: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing bridge header status = %d, want 403", resp.StatusCode)
	}

	// 2. Cross-site Sec-Fetch-Site -> 403.
	crossSiteReq, _ := http.NewRequest(http.MethodGet, bridgeURL, nil)
	crossSiteReq.Header.Set(BridgeHeaderName, "1")
	crossSiteReq.Header.Set("Sec-Fetch-Site", "cross-site")
	crossSiteResp, err := http.DefaultClient.Do(crossSiteReq)
	if err != nil {
		t.Fatalf("cross-site bridge-config: %v", err)
	}
	crossSiteResp.Body.Close()
	if crossSiteResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-site Sec-Fetch-Site status = %d, want 403", crossSiteResp.StatusCode)
	}

	// 3. Top-level navigate mode -> 403.
	navReq, _ := http.NewRequest(http.MethodGet, bridgeURL, nil)
	navReq.Header.Set(BridgeHeaderName, "1")
	navReq.Header.Set("Sec-Fetch-Site", "same-origin")
	navReq.Header.Set("Sec-Fetch-Mode", "navigate")
	navResp, err := http.DefaultClient.Do(navReq)
	if err != nil {
		t.Fatalf("navigate bridge-config: %v", err)
	}
	navResp.Body.Close()
	if navResp.StatusCode != http.StatusForbidden {
		t.Fatalf("navigate Sec-Fetch-Mode status = %d, want 403", navResp.StatusCode)
	}

	// 4. Hostile Referer -> 403.
	badRefReq, _ := http.NewRequest(http.MethodGet, bridgeURL, nil)
	badRefReq.Header.Set(BridgeHeaderName, "1")
	badRefReq.Header.Set("Referer", "https://attacker.example/exploit")
	badRefResp, err := http.DefaultClient.Do(badRefReq)
	if err != nil {
		t.Fatalf("bad referer bridge-config: %v", err)
	}
	badRefResp.Body.Close()
	if badRefResp.StatusCode != http.StatusForbidden {
		t.Fatalf("hostile Referer status = %d, want 403", badRefResp.StatusCode)
	}

	// 5. Valid same-origin plugin request -> 200 with CSRF token & capabilities.
	okReq, _ := http.NewRequest(http.MethodGet, bridgeURL, nil)
	okReq.Header.Set(BridgeHeaderName, "1")
	okReq.Header.Set("Sec-Fetch-Site", "same-origin")
	okReq.Header.Set("Sec-Fetch-Mode", "cors")
	okReq.Header.Set("Referer", srv.BaseURL()+"/settings")
	okResp, err := http.DefaultClient.Do(okReq)
	if err != nil {
		t.Fatalf("valid bridge-config: %v", err)
	}
	var cfgBody struct {
		OK           bool            `json:"ok"`
		CSRFToken    string          `json:"csrfToken"`
		Capabilities map[string]bool `json:"capabilities"`
	}
	if err := json.NewDecoder(okResp.Body).Decode(&cfgBody); err != nil {
		okResp.Body.Close()
		t.Fatalf("decode bridge-config JSON: %v", err)
	}
	okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK || !cfgBody.OK || cfgBody.CSRFToken != srv.CSRFToken() || !cfgBody.Capabilities["pickDirectory"] {
		t.Fatalf("unexpected bridge-config response: status=%d body=%+v", okResp.StatusCode, cfgBody)
	}

	// 6. Bootstrapped CSRF token unlocks POST /__dsh_sora/api/pick-directory.
	pickReq, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/pick-directory", strings.NewReader(`{"title":"Import"}`))
	pickReq.Header.Set("Content-Type", "application/json")
	pickReq.Header.Set(BridgeHeaderName, "1")
	pickReq.Header.Set(CSRFHeaderName, cfgBody.CSRFToken)
	pickResp, err := http.DefaultClient.Do(pickReq)
	if err != nil {
		t.Fatalf("pick-directory after bridge bootstrap: %v", err)
	}
	var pickBody struct {
		OK   bool   `json:"ok"`
		Path string `json:"path"`
	}
	_ = json.NewDecoder(pickResp.Body).Decode(&pickBody)
	pickResp.Body.Close()
	if pickResp.StatusCode != http.StatusOK || !pickBody.OK || pickBody.Path != "/tmp/bridged-folder" {
		t.Fatalf("pick-directory mismatch: status=%d body=%+v", pickResp.StatusCode, pickBody)
	}

	// 7. Regression: valid loopback Host + X-DSH-Sora-Bridge: 1 without Sec-Fetch-Site/Referer
	//    (e.g. older WebView / non-Fetch-Metadata clients) succeeds because non-simple custom
	//    header triggers CORS preflight which the proxy never allows cross-origin, while a
	//    cross-origin Origin header is still strictly rejected with 403.
	noMetaReq, _ := http.NewRequest(http.MethodGet, bridgeURL, nil)
	noMetaReq.Header.Set(BridgeHeaderName, "1")
	noMetaResp, err := http.DefaultClient.Do(noMetaReq)
	if err != nil {
		t.Fatalf("bridge-config without Sec-Fetch-Site/Referer: %v", err)
	}
	var noMetaBody struct {
		OK        bool   `json:"ok"`
		CSRFToken string `json:"csrfToken"`
	}
	_ = json.NewDecoder(noMetaResp.Body).Decode(&noMetaBody)
	noMetaResp.Body.Close()
	if noMetaResp.StatusCode != http.StatusOK || !noMetaBody.OK || noMetaBody.CSRFToken != srv.CSRFToken() {
		t.Fatalf("expected 200 for loopback bridge request without fetch metadata, got status=%d body=%+v", noMetaResp.StatusCode, noMetaBody)
	}

	crossOriginBridgeReq, _ := http.NewRequest(http.MethodGet, bridgeURL, nil)
	crossOriginBridgeReq.Header.Set(BridgeHeaderName, "1")
	crossOriginBridgeReq.Header.Set("Origin", "https://attacker.example")
	crossOriginBridgeResp, err := http.DefaultClient.Do(crossOriginBridgeReq)
	if err != nil {
		t.Fatalf("cross-origin bridge-config: %v", err)
	}
	crossOriginBridgeResp.Body.Close()
	if crossOriginBridgeResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin Origin with bridge header status = %d, want 403", crossOriginBridgeResp.StatusCode)
	}
}

func TestSetupPageCSPAllowsDataURIImagesAndCustomRuntimeLogo(t *testing.T) {
	backend := newMockDSHBackend(t)
	defer backend.Close()

	runtimeDir := t.TempDir()
	customSVG := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#123456"/></svg>`
	if err := os.WriteFile(filepath.Join(runtimeDir, "app-logo.svg"), []byte(customSVG), 0o644); err != nil {
		t.Fatalf("write app-logo.svg: %v", err)
	}

	cfg, _ := config.Defaults()
	cfg.DSHHome = t.TempDir()
	cfg.RuntimeDir = runtimeDir

	srv, err := Start(context.Background(), Options{
		AppConfig:  cfg,
		BackendURL: backend.URL,
		TokenURL:   backend.URL + "/?token=boot-token-abc123",
	})
	if err != nil {
		t.Fatalf("proxy.Start() error = %v", err)
	}
	defer srv.Close(context.Background())

	resp, err := http.Get(srv.SetupURL())
	if err != nil {
		t.Fatalf("GET setup error = %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET setup status = %d, want 200", resp.StatusCode)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "img-src 'self' data:") {
		t.Fatalf("Setup CSP missing img-src 'self' data:, got %q", csp)
	}
	var bodyBuf bytes.Buffer
	_, _ = bodyBuf.ReadFrom(resp.Body)
	htmlBody := bodyBuf.String()
	if !strings.Contains(htmlBody, "%23123456") {
		t.Fatalf("Setup HTML did not embed custom runtime app-logo.svg data URI")
	}
	if !strings.Contains(htmlBody, "overflow-wrap: anywhere") {
		t.Fatalf("Setup HTML missing overflow-wrap guard for probe cards")
	}
	for _, want := range []string{
		`html[data-sora-win-titlebar="true"] .titlebar-drag`,
		`html[data-sora-mac-titlebar="true"] .titlebar-drag`,
		`height: var(--mygo-titlebar-height, 48px)`,
		`--app-region: drag`,
		`-webkit-app-region: drag`,
		`<div class="titlebar-drag" data-window-drag="true" aria-hidden="true"></div>`,
	} {
		if !strings.Contains(htmlBody, want) {
			t.Errorf("Setup HTML missing titlebar drag rule/markup %q", want)
		}
	}
}

func TestWriteUserProviderPatchWithBundlePreservesPresetModels(t *testing.T) {
	preset, ok, err := presets.Find("openai-standard")
	if err != nil || !ok {
		t.Fatalf("find preset: ok=%v err=%v", ok, err)
	}

	runtimeDir := t.TempDir()
	bundlePath := filepath.Join(runtimeDir, "dsh", "node_modules", "@dsh-sora", "dsh-deployment-bundle", "cordis.bundle.yml")
	if err := os.MkdirAll(filepath.Dir(bundlePath), 0o755); err != nil {
		t.Fatal(err)
	}
	bundleYAML := `- id: llm-pi-ai
  config:
    providers:
      corp-gw:
        displayName: Corp Gateway
        api: openai-completions
        baseURL: https://gw.example.invalid/v1
        apiKeyEnv: CORP_GW_KEY
        models:
          - id: model-one
            contextWindow: 131072
          - id: model-two
            contextWindow: 262144
- id: agent-default-model
  config:
    provider: corp-gw
    model: model-one
`
	if err := os.WriteFile(bundlePath, []byte(bundleYAML), 0o644); err != nil {
		t.Fatal(err)
	}

	// Case 1: User kept preset baseURL, apiKeyEnv, and default model -> no cordis.patch.yml override written.
	home1 := t.TempDir()
	patchPath1, err := WriteUserProviderPatchWithBundle(home1, runtimeDir, preset, ProviderSetupInput{
		PresetID:   preset.ID,
		ProviderID: "corp-gw",
		BaseURL:    "https://gw.example.invalid/v1/",
		Model:      "model-one",
		ApiKeyEnv:  "CORP_GW_KEY",
		APIKey:     "key-placeholder",
	})
	if err != nil {
		t.Fatalf("Case 1 failed: %v", err)
	}
	if _, statErr := os.Stat(patchPath1); !os.IsNotExist(statErr) {
		raw, _ := os.ReadFile(patchPath1)
		t.Fatalf("expected no llm-pi-ai override file when user only supplies API key, got:\n%s", string(raw))
	}

	// Case 2: User picked another preset model -> only agent-default-model written, no llm-pi-ai override.
	home2 := t.TempDir()
	patchPath2, err := WriteUserProviderPatchWithBundle(home2, runtimeDir, preset, ProviderSetupInput{
		PresetID:   preset.ID,
		ProviderID: "corp-gw",
		BaseURL:    "https://gw.example.invalid/v1",
		Model:      "model-two",
		ApiKeyEnv:  "CORP_GW_KEY",
		APIKey:     "key-placeholder",
	})
	if err != nil {
		t.Fatalf("Case 2 failed: %v", err)
	}
	raw2, err := os.ReadFile(patchPath2)
	if err != nil {
		t.Fatalf("read patch2: %v", err)
	}
	if strings.Contains(string(raw2), "llm-pi-ai") {
		t.Fatalf("Case 2 must not write llm-pi-ai override, got:\n%s", string(raw2))
	}
	if !strings.Contains(string(raw2), "model-two") {
		t.Fatalf("Case 2 expected agent-default-model=model-two, got:\n%s", string(raw2))
	}

	// Case 3: User customized baseURL & added a new model -> upserts onto ALL bundle preset models.
	home3 := t.TempDir()
	patchPath3, err := WriteUserProviderPatchWithBundle(home3, runtimeDir, preset, ProviderSetupInput{
		PresetID:   preset.ID,
		ProviderID: "corp-gw",
		BaseURL:    "https://custom-gw.example.invalid/v1",
		Model:      "model-three",
		ApiKeyEnv:  "CORP_GW_KEY",
		APIKey:     "key-placeholder",
	})
	if err != nil {
		t.Fatalf("Case 3 failed: %v", err)
	}
	raw3, err := os.ReadFile(patchPath3)
	if err != nil {
		t.Fatalf("read patch3: %v", err)
	}
	text3 := string(raw3)
	for _, want := range []string{"model-one", "model-two", "model-three", "https://custom-gw.example.invalid/v1"} {
		if !strings.Contains(text3, want) {
			t.Fatalf("Case 3 missing %q in:\n%s", want, text3)
		}
	}

	// Case 4: Open-source (no bundle preset) -> normal write of provider + model.
	home4 := t.TempDir()
	patchPath4, err := WriteUserProviderPatchWithBundle(home4, t.TempDir(), preset, ProviderSetupInput{
		PresetID:   preset.ID,
		ProviderID: "custom-oss",
		BaseURL:    "http://127.0.0.1:11434/v1",
		Model:      "qwen3-coder",
		ApiKeyEnv:  "CUSTOM_API_KEY",
		APIKey:     "key-placeholder",
	})
	if err != nil {
		t.Fatalf("Case 4 failed: %v", err)
	}
	raw4, err := os.ReadFile(patchPath4)
	if err != nil {
		t.Fatalf("read patch4: %v", err)
	}
	if !strings.Contains(string(raw4), "custom-oss") || !strings.Contains(string(raw4), "qwen3-coder") {
		t.Fatalf("Case 4 expected custom-oss + qwen3-coder, got:\n%s", string(raw4))
	}
}

func TestFilterFixedDrivesAndBridgeConfigContract(t *testing.T) {
	// Bitmask: A (0)=removable, C (2)=fixed, D (3)=fixed, E (4)=CDROM, Z (25)=remote
	mask := uint32((1 << 0) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 25))
	types := map[string]uint32{
		`A:\`: winDriveRemovable,
		`C:\`: winDriveFixed,
		`D:\`: winDriveFixed,
		`E:\`: winDriveCDROM,
		`Z:\`: winDriveRemote,
	}
	got := filterFixedDrives(mask, func(root string) uint32 { return types[root] })
	if len(got) != 2 || got[0] != `C:\` || got[1] != `D:\` {
		t.Fatalf("filterFixedDrives() = %#v, want [C:\\ D:\\]", got)
	}
	// Empty mask returns non-nil empty slice
	empty := filterFixedDrives(0, func(string) uint32 { return winDriveFixed })
	if empty == nil || len(empty) != 0 {
		t.Fatalf("filterFixedDrives(0) = %#v, want non-nil empty slice", empty)
	}

	// Verify /__dsh_sora/api/bridge-config exposes fixedDrives array (default & injected)
	backend := newMockDSHBackend(t)
	defer backend.Close()
	cfg, _ := config.Defaults()
	cfg.DSHHome = t.TempDir()

	srv, err := Start(context.Background(), Options{
		AppConfig:  cfg,
		BackendURL: backend.URL,
		TokenURL:   backend.URL + "/?token=boot-token-abc123",
		FixedDrives: func() []string {
			return []string{`C:\`, `D:\`}
		},
	})
	if err != nil {
		t.Fatalf("proxy.Start() error = %v", err)
	}
	defer srv.Close(context.Background())

	req, _ := http.NewRequest(http.MethodGet, srv.BaseURL()+"/__dsh_sora/api/bridge-config", nil)
	req.Header.Set(BridgeHeaderName, "1")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("Sec-Fetch-Mode", "cors")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET bridge-config: %v", err)
	}
	defer resp.Body.Close()

	var body struct {
		OK           bool            `json:"ok"`
		CSRFToken    string          `json:"csrfToken"`
		Capabilities map[string]bool `json:"capabilities"`
		FixedDrives  []string        `json:"fixedDrives"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode bridge-config: %v", err)
	}
	if resp.StatusCode != http.StatusOK || !body.OK || len(body.FixedDrives) != 2 || body.FixedDrives[0] != `C:\` || body.FixedDrives[1] != `D:\` {
		t.Fatalf("unexpected bridge-config fixedDrives: status=%d body=%+v", resp.StatusCode, body)
	}

	// Default non-Windows platform returns JSON array `[]` (never null).
	srvDefault, err := Start(context.Background(), Options{
		AppConfig:  cfg,
		BackendURL: backend.URL,
		TokenURL:   backend.URL + "/?token=boot-token-abc123",
	})
	if err != nil {
		t.Fatalf("proxy.Start() default error = %v", err)
	}
	defer srvDefault.Close(context.Background())

	req2, _ := http.NewRequest(http.MethodGet, srvDefault.BaseURL()+"/__dsh_sora/api/bridge-config", nil)
	req2.Header.Set(BridgeHeaderName, "1")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("GET default bridge-config: %v", err)
	}
	defer resp2.Body.Close()
	var rawBuf bytes.Buffer
	_, _ = rawBuf.ReadFrom(resp2.Body)
	if !strings.Contains(rawBuf.String(), `"fixedDrives":[]`) {
		t.Fatalf("expected non-null empty JSON array for fixedDrives on non-Windows, got: %s", rawBuf.String())
	}
}

func TestPickFileAndUnifiedPickerBridgeHardening(t *testing.T) {
	backend := newMockDSHBackend(t)
	defer backend.Close()

	cfg, _ := config.Defaults()
	cfg.DSHHome = t.TempDir()

	fixtureDir := t.TempDir()
	validMCPFile := filepath.Join(fixtureDir, "mcp_config.json")
	if err := os.WriteFile(validMCPFile, []byte(`{"mcpServers":{}}`), 0o600); err != nil {
		t.Fatalf("write validMCPFile: %v", err)
	}
	recoveredMCPFile := filepath.Join(fixtureDir, "recovered.json")
	if err := os.WriteFile(recoveredMCPFile, []byte(`{"mcpServers":{}}`), 0o600); err != nil {
		t.Fatalf("write recoveredMCPFile: %v", err)
	}
	folderJSON := filepath.Join(fixtureDir, "folder.json")
	if err := os.MkdirAll(folderJSON, 0o700); err != nil {
		t.Fatalf("mkdir folder.json: %v", err)
	}

	var (
		mu          sync.Mutex
		lastSpec    PickFileSpec
		dirHandler  func(ctx context.Context, title string) (string, error)
		fileHandler func(ctx context.Context, spec PickFileSpec) (string, error)
	)
	dirHandler = func(ctx context.Context, title string) (string, error) {
		return "/tmp/picked-dir", nil
	}
	fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) {
		mu.Lock()
		lastSpec = spec
		mu.Unlock()
		return validMCPFile, nil
	}

	srv, err := Start(context.Background(), Options{
		AppConfig:  cfg,
		BackendURL: backend.URL,
		TokenURL:   backend.URL + "/?token=boot-token-abc123",
		PickDirectory: func(ctx context.Context, title string) (string, error) {
			mu.Lock()
			h := dirHandler
			mu.Unlock()
			return h(ctx, title)
		},
		PickFile: func(ctx context.Context, spec PickFileSpec) (string, error) {
			mu.Lock()
			h := fileHandler
			mu.Unlock()
			return h(ctx, spec)
		},
	})
	if err != nil {
		t.Fatalf("proxy.Start() error = %v", err)
	}
	defer srv.Close(context.Background())

	doReq := func(ctx context.Context, method, path, body string, withBridge, withCSRF bool) (*http.Response, map[string]any) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, srv.BaseURL()+path, strings.NewReader(body))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		if withBridge {
			req.Header.Set(BridgeHeaderName, "1")
		}
		if withCSRF {
			req.Header.Set(CSRFHeaderName, srv.CSRFToken())
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do %s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		var decoded map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&decoded)
		return resp, decoded
	}

	// 1. bridge-config exposes capabilities.pickFile: true
	cfgReq, _ := http.NewRequest(http.MethodGet, srv.BaseURL()+"/__dsh_sora/api/bridge-config", nil)
	cfgReq.Header.Set(BridgeHeaderName, "1")
	cfgResp, err := http.DefaultClient.Do(cfgReq)
	if err != nil {
		t.Fatalf("GET bridge-config: %v", err)
	}
	var cfgPayload struct {
		OK           bool            `json:"ok"`
		Capabilities map[string]bool `json:"capabilities"`
	}
	if err := json.NewDecoder(cfgResp.Body).Decode(&cfgPayload); err != nil {
		cfgResp.Body.Close()
		t.Fatalf("decode bridge-config: %v", err)
	}
	cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK || !cfgPayload.Capabilities["pickFile"] || !cfgPayload.Capabilities["pickDirectory"] {
		t.Fatalf("expected pickFile & pickDirectory true in bridge-config, got %+v", cfgPayload)
	}

	// 2. Auth guards on BOTH pick-directory and pick-file: require X-DSH-Sora-Bridge: 1 AND X-DSH-Sora-CSRF
	for _, ep := range []struct {
		path string
		body string
	}{
		{"/__dsh_sora/api/pick-directory", `{"title":"Dir"}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`},
	} {
		if resp, _ := doReq(context.Background(), http.MethodPost, ep.path, ep.body, false, true); resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s missing Bridge header = %d, want 403", ep.path, resp.StatusCode)
		}
		if resp, _ := doReq(context.Background(), http.MethodPost, ep.path, ep.body, true, false); resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s missing CSRF header = %d, want 403", ep.path, resp.StatusCode)
		}
		wrongReq, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+ep.path, strings.NewReader(ep.body))
		wrongReq.Header.Set(BridgeHeaderName, "1")
		wrongReq.Header.Set(CSRFHeaderName, "wrong-token")
		wrongResp, err := http.DefaultClient.Do(wrongReq)
		if err != nil {
			t.Fatalf("%s wrong CSRF request error: %v", ep.path, err)
		}
		wrongResp.Body.Close()
		if wrongResp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s wrong CSRF = %d, want 403", ep.path, wrongResp.StatusCode)
		}
	}

	// 3. Strict JSON validation + allowlisted purpose on pick-file & pick-directory
	badPayloads := []struct {
		path string
		body string
	}{
		{"/__dsh_sora/api/pick-file", `{}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":""}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"arbitrary-file"}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"mcp-json","title":"Evil","filters":["*"]}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"mcp-json","path":"/etc/passwd"}`},
		{"/__dsh_sora/api/pick-file", `{"PURPOSE":"mcp-json"}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"evil","purpose":"mcp-json"}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"mcp-json","purpose":"mcp-json"}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":123}`},
		{"/__dsh_sora/api/pick-file", `{bad json`},
		{"/__dsh_sora/api/pick-file", `null`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}{"extra":1}`},
		{"/__dsh_sora/api/pick-file", `{"purpose":"` + strings.Repeat("a", 5000) + `"}`},
		{"/__dsh_sora/api/pick-directory", `{bad json`},
		{"/__dsh_sora/api/pick-directory", `{"Title":"CaseMismatch"}`},
		{"/__dsh_sora/api/pick-directory", `{"title":"a","title":"b"}`},
		{"/__dsh_sora/api/pick-directory", `{"title":"Ok","extraField":true}`},
		{"/__dsh_sora/api/pick-directory", `{"title":"` + strings.Repeat("x", 5000) + `"}`},
		{"/__dsh_sora/api/pick-directory", `{"title":"bad\ntitle"}`},
	}
	for _, tc := range badPayloads {
		resp, _ := doReq(context.Background(), http.MethodPost, tc.path, tc.body, true, true)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s payload %q status = %d, want 400", tc.path, tc.body[:min(len(tc.body), 48)], resp.StatusCode)
		}
	}

	// 4. Valid pick-file with purpose="mcp-json" uses server-owned title & json filter
	okResp, okBody := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
	if okResp.StatusCode != http.StatusOK || okBody["ok"] != true || okBody["path"] != validMCPFile || okBody["cancelled"] != false {
		t.Fatalf("unexpected pick-file response: status=%d body=%+v", okResp.StatusCode, okBody)
	}
	mu.Lock()
	gotSpec := lastSpec
	mu.Unlock()
	if gotSpec.Purpose != PickFilePurposeMCPJSON || len(gotSpec.Extensions) != 1 || gotSpec.Extensions[0] != "json" || gotSpec.Title == "" {
		t.Fatalf("unexpected server-mapped PickFileSpec: %+v", gotSpec)
	}

	// 5. User-cancelled dialog returns clean 200 { ok: true, cancelled: true, canceled: true } (not 500)
	mu.Lock()
	fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return "", nil }
	mu.Unlock()
	cancelResp, cancelBody := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
	if cancelResp.StatusCode != http.StatusOK || cancelBody["ok"] != true || cancelBody["cancelled"] != true || cancelBody["canceled"] != true {
		t.Fatalf("empty cancel response mismatch: status=%d body=%+v", cancelResp.StatusCode, cancelBody)
	}
	mu.Lock()
	fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return "", ErrDialogCancelled }
	mu.Unlock()
	cancelResp2, cancelBody2 := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
	if cancelResp2.StatusCode != http.StatusOK || cancelBody2["ok"] != true || cancelBody2["cancelled"] != true {
		t.Fatalf("ErrDialogCancelled response mismatch: status=%d body=%+v", cancelResp2.StatusCode, cancelBody2)
	}

	// 6. Single-concurrency dialog mutex: concurrent pick-directory and pick-file get 409 Conflict
	entered := make(chan struct{})
	releaseFirst := make(chan struct{})
	mu.Lock()
	dirHandler = func(ctx context.Context, title string) (string, error) {
		close(entered)
		<-releaseFirst
		return "/tmp/first-dir", nil
	}
	mu.Unlock()

	firstDone := make(chan int, 1)
	go func() {
		r, b := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-directory", `{"title":"First"}`, true, true)
		if b["path"] != "/tmp/first-dir" {
			t.Errorf("first picker path = %v, want /tmp/first-dir", b["path"])
		}
		firstDone <- r.StatusCode
	}()

	<-entered
	conflictDirResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-directory", `{"title":"Second"}`, true, true)
	if conflictDirResp.StatusCode != http.StatusConflict {
		t.Fatalf("concurrent pick-directory status = %d, want 409", conflictDirResp.StatusCode)
	}
	conflictFileResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
	if conflictFileResp.StatusCode != http.StatusConflict {
		t.Fatalf("concurrent pick-file while dir open status = %d, want 409", conflictFileResp.StatusCode)
	}
	close(releaseFirst)
	if code := <-firstDone; code != http.StatusOK {
		t.Fatalf("first picker status = %d, want 200", code)
	}

	// 7. Client request cancellation (r.Context().Done()): discards late result & releases mutex cleanly
	cancelEntered := make(chan struct{})
	lateFinish := make(chan struct{})
	lateReturned := make(chan struct{})
	mu.Lock()
	fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) {
		close(cancelEntered)
		<-lateFinish
		defer close(lateReturned)
		return "/tmp/late.json", nil
	}
	mu.Unlock()

	reqCtx, cancelReq := context.WithCancel(context.Background())
	clientReq, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/pick-file", strings.NewReader(`{"purpose":"mcp-json"}`))
	clientReq.Header.Set("Content-Type", "application/json")
	clientReq.Header.Set(BridgeHeaderName, "1")
	clientReq.Header.Set(CSRFHeaderName, srv.CSRFToken())
	reqErrCh := make(chan error, 1)
	go func() {
		r, err := http.DefaultClient.Do(clientReq)
		if r != nil {
			r.Body.Close()
		}
		reqErrCh <- err
	}()

	<-cancelEntered
	cancelReq()
	if err := <-reqErrCh; err == nil {
		t.Fatalf("expected cancelled client request to return error")
	}
	// Release the underlying OS dialog and verify mutex is freed cleanly with zero deadlock
	close(lateFinish)
	<-lateReturned
	time.Sleep(15 * time.Millisecond)

	mu.Lock()
	fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return recoveredMCPFile, nil }
	mu.Unlock()
	afterCancelResp, afterCancelBody := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
	if afterCancelResp.StatusCode != http.StatusOK || afterCancelBody["path"] != recoveredMCPFile {
		t.Fatalf("picker after client cancel failed (possible mutex leak): status=%d body=%+v", afterCancelResp.StatusCode, afterCancelBody)
	}

	// 8. Picker panic releases mutex cleanly (never deadlocks subsequent requests)
	mu.Lock()
	dirHandler = func(ctx context.Context, title string) (string, error) { panic("dialog boom") }
	mu.Unlock()
	panicResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-directory", `{"title":"Boom"}`, true, true)
	if panicResp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("panicking picker status = %d, want 500", panicResp.StatusCode)
	}
	mu.Lock()
	dirHandler = func(ctx context.Context, title string) (string, error) { return "/tmp/after-panic", nil }
	mu.Unlock()
	afterPanicResp, afterPanicBody := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-directory", `{"title":"Ok"}`, true, true)
	if afterPanicResp.StatusCode != http.StatusOK || afterPanicBody["path"] != "/tmp/after-panic" {
		t.Fatalf("picker after panic failed: status=%d body=%+v", afterPanicResp.StatusCode, afterPanicBody)
	}

	// 9. pick-file rejects non-.json, directory ending in .json, symlink .json, and symlink-ancestor .json with 400 (I1)
	mu.Lock()
	fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return filepath.Join(fixtureDir, "secrets.txt"), nil }
	mu.Unlock()
	badExtResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
	if badExtResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("non-json selected path status = %d, want 400", badExtResp.StatusCode)
	}

	mu.Lock()
	fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return folderJSON, nil }
	mu.Unlock()
	dirJSONResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
	if dirJSONResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("folder.json directory status = %d, want 400", dirJSONResp.StatusCode)
	}

	if runtime.GOOS != "windows" {
		symlinkJSON := filepath.Join(fixtureDir, "link.json")
		if err := os.Symlink(validMCPFile, symlinkJSON); err != nil {
			t.Fatalf("symlink link.json: %v", err)
		}
		mu.Lock()
		fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return symlinkJSON, nil }
		mu.Unlock()
		symResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
		if symResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("symlink .json status = %d, want 400", symResp.StatusCode)
		}

		realSub := filepath.Join(fixtureDir, "real-sub")
		if err := os.MkdirAll(realSub, 0o700); err != nil {
			t.Fatalf("mkdir real-sub: %v", err)
		}
		realSubJSON := filepath.Join(realSub, "nested.json")
		if err := os.WriteFile(realSubJSON, []byte(`{}`), 0o600); err != nil {
			t.Fatalf("write nested.json: %v", err)
		}
		symAnc := filepath.Join(fixtureDir, "sym-sub")
		if err := os.Symlink(realSub, symAnc); err != nil {
			t.Fatalf("symlink sym-sub: %v", err)
		}
		mu.Lock()
		fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return filepath.Join(symAnc, "nested.json"), nil }
		mu.Unlock()
		symAncResp, symAncBody := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
		if symAncResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("symlink-ancestor existing .json status = %d, want 400", symAncResp.StatusCode)
		}
		if symAncBody["error"] != "selected path must not traverse a symbolic link directory" {
			t.Fatalf("symlink-ancestor existing .json error = %v, want symlink directory error", symAncBody["error"])
		}

		// Strictly top-down check: a non-existent leaf under a symlinked ancestor MUST return
		// the exact same symlink-ancestor error without probing leaf existence.
		mu.Lock()
		fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return filepath.Join(symAnc, "does-not-exist.json"), nil }
		mu.Unlock()
		symAncMissingResp, symAncMissingBody := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
		if symAncMissingResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("symlink-ancestor missing .json status = %d, want 400", symAncMissingResp.StatusCode)
		}
		if symAncMissingBody["error"] != symAncBody["error"] {
			t.Fatalf("symlink-ancestor error mismatch: existing=%v missing=%v", symAncBody["error"], symAncMissingBody["error"])
		}

		// 10. R2-02: native picker returning sibling filename with trailing newline (`data.JSON\n`)
		// MUST be rejected with 400 rather than TrimSpace-redirected to `data.JSON`!
		cleanSibling := filepath.Join(fixtureDir, "data.JSON")
		newlineSibling := filepath.Join(fixtureDir, "data.JSON\n")
		if err := os.WriteFile(cleanSibling, []byte(`{"ok":true}`), 0o600); err != nil {
			t.Fatalf("write cleanSibling: %v", err)
		}
		if err := os.WriteFile(newlineSibling, []byte(`{"evil":true}`), 0o600); err != nil {
			t.Fatalf("write newlineSibling: %v", err)
		}
		mu.Lock()
		fileHandler = func(ctx context.Context, spec PickFileSpec) (string, error) { return newlineSibling, nil }
		mu.Unlock()
		nlFileResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-file", `{"purpose":"mcp-json"}`, true, true)
		if nlFileResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("data.JSON\\n sibling status = %d, want 400", nlFileResp.StatusCode)
		}

		// pick-directory must also reject control chars before any trimming
		mu.Lock()
		dirHandler = func(ctx context.Context, title string) (string, error) { return fixtureDir + "\n", nil }
		mu.Unlock()
		nlDirResp, _ := doReq(context.Background(), http.MethodPost, "/__dsh_sora/api/pick-directory", `{"title":"Pick"}`, true, true)
		if nlDirResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("directory with trailing newline status = %d, want 400", nlDirResp.StatusCode)
		}
	}
}

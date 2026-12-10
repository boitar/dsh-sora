package proxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/dsh-mygo/dsh-mygo/internal/config"
	"github.com/dsh-mygo/dsh-mygo/internal/credentials"
	"github.com/gorilla/websocket"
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
	noCSRFResp, err := http.Post(srv.BaseURL()+"/__dsh_mygo/api/pick-directory", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("pick-directory without CSRF error = %v", err)
	}
	noCSRFResp.Body.Close()
	if noCSRFResp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing CSRF status = %d, want 403", noCSRFResp.StatusCode)
	}

	pickReq, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_mygo/api/pick-directory", strings.NewReader(`{"title":"Select"}`))
	pickReq.Header.Set("Content-Type", "application/json")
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
	saveReq, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_mygo/api/save", bytes.NewReader(saveBytes))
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

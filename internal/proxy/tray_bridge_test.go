package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/boitar/dsh-sora/internal/config"
)

type fakeTrayBridge struct {
	mu     sync.Mutex
	policy string
	status TrayStatusPayload
}

func (f *fakeTrayBridge) GetSettings() TraySettingsSnapshot {
	f.mu.Lock()
	defer f.mu.Unlock()
	return TraySettingsSnapshot{
		Supported: true,
		Policy:    f.policy,
		Status:    f.status,
	}
}

func (f *fakeTrayBridge) SetPolicy(policy string) (TraySettingsSnapshot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.policy = policy
	return TraySettingsSnapshot{
		Supported: true,
		Policy:    f.policy,
		Status:    f.status,
	}, nil
}

func (f *fakeTrayBridge) UpdateStatus(status TrayStatusPayload) (TraySettingsSnapshot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.status = status
	return TraySettingsSnapshot{
		Supported: true,
		Policy:    f.policy,
		Status:    f.status,
	}, nil
}

func TestTrayBridgeEndpointsAndSecurityGuards(t *testing.T) {
	backend := newMockDSHBackend(t)
	defer backend.Close()

	cfg, _ := config.Defaults()
	cfg.DSHHome = t.TempDir()
	bridge := &fakeTrayBridge{policy: config.WindowClosePolicyAuto}

	srv, err := Start(context.Background(), Options{
		AppConfig:  cfg,
		BackendURL: backend.URL,
		TokenURL:   backend.URL + "/?token=boot-token-abc123",
		TrayBridge: bridge,
	})
	if err != nil {
		t.Fatalf("proxy.Start error = %v", err)
	}
	defer srv.Close(context.Background())

	client := &http.Client{}

	// 1. GET /__dsh_sora/api/tray-settings without custom bridge header -> 403
	resp, err := client.Get(srv.BaseURL() + TraySettingsPath)
	if err != nil {
		t.Fatalf("GET tray-settings error = %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("GET without bridge header = %d, want 403", resp.StatusCode)
	}

	// 2. GET with cross-site Sec-Fetch-Site -> 403
	reqCrossSite, _ := http.NewRequest(http.MethodGet, srv.BaseURL()+TraySettingsPath, nil)
	reqCrossSite.Header.Set(BridgeHeaderName, "1")
	reqCrossSite.Header.Set("Sec-Fetch-Site", "cross-site")
	resp, err = client.Do(reqCrossSite)
	if err != nil {
		t.Fatalf("GET cross-site error = %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("GET cross-site = %d, want 403", resp.StatusCode)
	}

	// 3. Valid GET -> 200 with supported=true, policy=auto
	reqGet, _ := http.NewRequest(http.MethodGet, srv.BaseURL()+TraySettingsPath, nil)
	reqGet.Header.Set(BridgeHeaderName, "1")
	reqGet.Header.Set("Sec-Fetch-Site", "same-origin")
	resp, err = client.Do(reqGet)
	if err != nil {
		t.Fatalf("valid GET tray-settings error = %v", err)
	}
	var getBody struct {
		OK        bool              `json:"ok"`
		Supported bool              `json:"supported"`
		Policy    string            `json:"policy"`
		Status    TrayStatusPayload `json:"status"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&getBody); err != nil {
		resp.Body.Close()
		t.Fatalf("decode GET tray-settings: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !getBody.Supported || getBody.Policy != "auto" {
		t.Fatalf("unexpected GET tray-settings: status=%d body=%+v", resp.StatusCode, getBody)
	}

	// 4. POST /__dsh_sora/api/tray-settings without Origin -> 403
	postReq := func(path, body, origin, csrf, ct, sfs string) *http.Response {
		req, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+path, strings.NewReader(body))
		req.Header.Set(BridgeHeaderName, "1")
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if csrf != "" {
			req.Header.Set(CSRFHeaderName, csrf)
		}
		if ct != "" {
			req.Header.Set("Content-Type", ct)
		}
		if sfs != "" {
			req.Header.Set("Sec-Fetch-Site", sfs)
		}
		r, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST %s error = %v", path, err)
		}
		return r
	}

	// Missing Origin -> 403
	r := postReq(TraySettingsPath, `{"policy":"always"}`, "", srv.CSRFToken(), "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusForbidden {
		t.Fatalf("POST without Origin = %d, want 403", r.StatusCode)
	}

	// Cross-origin Origin -> 403
	r = postReq(TraySettingsPath, `{"policy":"always"}`, "https://evil.example", srv.CSRFToken(), "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusForbidden {
		t.Fatalf("POST cross-origin = %d, want 403", r.StatusCode)
	}

	// Wrong CSRF -> 403
	r = postReq(TraySettingsPath, `{"policy":"always"}`, srv.BaseURL(), "wrong-csrf", "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusForbidden {
		t.Fatalf("POST wrong CSRF = %d, want 403", r.StatusCode)
	}

	// Wrong Content-Type -> 415
	r = postReq(TraySettingsPath, `{"policy":"always"}`, srv.BaseURL(), srv.CSRFToken(), "text/plain", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("POST text/plain = %d, want 415", r.StatusCode)
	}

	// Invalid policy value -> 400
	r = postReq(TraySettingsPath, `{"policy":"invalid"}`, srv.BaseURL(), srv.CSRFToken(), "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST invalid policy = %d, want 400", r.StatusCode)
	}

	// Extra unknown JSON field -> 400
	r = postReq(TraySettingsPath, `{"policy":"always","extra":"x"}`, srv.BaseURL(), srv.CSRFToken(), "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST extra field = %d, want 400", r.StatusCode)
	}

	// Valid POST /__dsh_sora/api/tray-settings -> 200
	r = postReq(TraySettingsPath, `{"policy":"always"}`, srv.BaseURL(), srv.CSRFToken(), "application/json; charset=utf-8", "same-origin")
	var setBody struct {
		OK     bool   `json:"ok"`
		Policy string `json:"policy"`
	}
	_ = json.NewDecoder(r.Body).Decode(&setBody)
	r.Body.Close()
	if r.StatusCode != http.StatusOK || !setBody.OK || setBody.Policy != "always" {
		t.Fatalf("valid POST tray-settings = %d body=%+v", r.StatusCode, setBody)
	}

	// 5. POST /__dsh_sora/api/tray-status validation + happy path
	// Oversized payload > 4 KiB -> 400
	oversized := `{"activeTasks":1,"summary":"` + strings.Repeat("x", maxTrayBodyBytes) + `"}`
	r = postReq(TrayStatusPath, oversized, srv.BaseURL(), srv.CSRFToken(), "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST oversized tray-status = %d, want 400", r.StatusCode)
	}

	// Negative count -> 400
	r = postReq(TrayStatusPath, `{"activeTasks":-1}`, srv.BaseURL(), srv.CSRFToken(), "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST negative activeTasks = %d, want 400", r.StatusCode)
	}

	// Control char in summary -> 400
	r = postReq(TrayStatusPath, `{"activeTasks":1,"summary":"bad\nline"}`, srv.BaseURL(), srv.CSRFToken(), "application/json", "same-origin")
	r.Body.Close()
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST control char summary = %d, want 400", r.StatusCode)
	}

	// Valid status update -> 200
	r = postReq(TrayStatusPath, `{"activeTasks":2,"pendingApprovals":1,"activeSchedules":0,"summary":"2 tasks running"}`, srv.BaseURL(), srv.CSRFToken(), "application/json", "same-origin")
	var statusBody struct {
		OK     bool              `json:"ok"`
		Status TrayStatusPayload `json:"status"`
	}
	_ = json.NewDecoder(r.Body).Decode(&statusBody)
	r.Body.Close()
	if r.StatusCode != http.StatusOK || !statusBody.OK || statusBody.Status.ActiveTasks != 2 || statusBody.Status.PendingApprovals != 1 {
		t.Fatalf("valid POST tray-status = %d body=%+v", r.StatusCode, statusBody)
	}

	// 6. Non-loopback RemoteAddr rejected even on direct handler call
	directReq := httptest.NewRequest(http.MethodGet, srv.BaseURL()+TraySettingsPath, bytes.NewReader(nil))
	directReq.RemoteAddr = "192.0.2.55:43210"
	directReq.Header.Set(BridgeHeaderName, "1")
	directReq.Header.Set("Sec-Fetch-Site", "same-origin")
	rec := httptest.NewRecorder()
	srv.serveHTTP(rec, directReq)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-loopback RemoteAddr = %d, want 403", rec.Code)
	}
}

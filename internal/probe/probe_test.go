package probe

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestProbeDetectsQwen4VLLMGotchas(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-probe-key" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"invalid key"}`))
			return
		}

		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}

		// Simulate vLLM + Qwen4: rejects developer role, max_completion_tokens, and medium effort; accepts chat_template_kwargs.
		if _, hasMCT := body["max_completion_tokens"]; hasMCT {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"max_completion_tokens unsupported"}`))
			return
		}
		if msgs, ok := body["messages"].([]any); ok {
			for _, m := range msgs {
				if mm, ok := m.(map[string]any); ok && mm["role"] == "developer" {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = w.Write([]byte(`{"error":"role developer unsupported"}`))
					return
				}
			}
		}
		if ctk, ok := body["chat_template_kwargs"].(map[string]any); ok {
			if ctk["reasoning_effort"] == "medium" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"reasoning_effort medium is not supported"}`))
				return
			}
		}

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer srv.Close()

	report, err := Run(context.Background(), Request{
		BaseURL: srv.URL + "/v1",
		Model:   "qwen4-35b",
		APIKey:  "test-probe-key",
	}, srv.Client())
	if err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	if !report.Reachable || !report.AuthOK {
		t.Fatalf("expected reachable & authOk, got %+v", report)
	}
	if report.DeveloperRole.Supported {
		t.Errorf("expected DeveloperRole.Supported = false")
	}
	if report.MaxCompletionTokens.Supported {
		t.Errorf("expected MaxCompletionTokens.Supported = false")
	}
	if !report.ChatTemplateKwargs.Supported {
		t.Errorf("expected ChatTemplateKwargs.Supported = true")
	}
	if report.MediumEffort.Supported {
		t.Errorf("expected MediumEffort.Supported = false")
	}
	if report.RecommendedPreset != "vllm-qwen4" {
		t.Errorf("RecommendedPreset = %q, want vllm-qwen4", report.RecommendedPreset)
	}
}

func TestProbeHandlesUnauthorizedCleanly(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
	}))
	defer srv.Close()

	report, err := Run(context.Background(), Request{
		BaseURL: srv.URL + "/v1",
		Model:   "gpt-4.1",
		APIKey:  "wrong-key",
	}, srv.Client())
	if err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	if !report.Reachable || report.AuthOK {
		t.Fatalf("expected reachable=true, authOk=false, got %+v", report)
	}
	if !report.DeveloperRole.Skipped {
		t.Errorf("expected subsequent probes to be skipped on 401")
	}
}

func TestProbeDoesNotFollowRedirectOrLeakAuthorization(t *testing.T) {
	var targetHits atomic.Int32
	var leakedAuth atomic.Value

	// Target on the same host (127.0.0.1) but a different port: Go's default
	// http.Client preserves Authorization across same-host different-port redirects.
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		if auth := r.Header.Get("Authorization"); auth != "" {
			leakedAuth.Store(auth)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"should-never-be-called"}`))
	}))
	defer targetSrv.Close()

	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+"/v1/chat/completions", http.StatusFound)
	}))
	defer redirectSrv.Close()

	// Test both nil client (default path) and caller-supplied client.
	for _, tc := range []struct {
		name   string
		client *http.Client
	}{
		{name: "default_nil_client", client: nil},
		{name: "caller_supplied_client", client: redirectSrv.Client()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			report, err := Run(context.Background(), Request{
				BaseURL: redirectSrv.URL + "/v1",
				Model:   "gpt-4.1",
				APIKey:  "secret-do-not-redirect",
			}, tc.client)
			if err != nil {
				t.Fatalf("Run() error = %v", err)
			}
			if targetHits.Load() != 0 {
				t.Fatalf("redirect target received %d request(s), leaked auth=%v", targetHits.Load(), leakedAuth.Load())
			}
			if !report.Reachable || report.AuthOK {
				t.Fatalf("expected reachable=true authOk=false on 302, got %+v", report)
			}
			if report.Connectivity.StatusCode != http.StatusFound {
				t.Errorf("Connectivity.StatusCode = %d, want 302", report.Connectivity.StatusCode)
			}
			if !report.DeveloperRole.Skipped {
				t.Errorf("expected subsequent probes to be skipped on redirect")
			}
			if !strings.Contains(strings.Join(report.Diagnostics, " "), "redirect") {
				t.Errorf("expected redirect diagnostic, got %v", report.Diagnostics)
			}
		})
	}
}

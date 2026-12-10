package probe

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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

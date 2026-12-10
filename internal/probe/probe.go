package probe

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Request configures a compatibility probe against an OpenAI-compatible gateway.
type Request struct {
	BaseURL  string        `json:"baseURL"`
	Model    string        `json:"model"`
	APIKey   string        `json:"apiKey"`
	PresetID string        `json:"presetId,omitempty"`
	Timeout  time.Duration `json:"-"`
}

// CheckResult records the outcome of one minimal probe call.
type CheckResult struct {
	Supported  bool   `json:"supported"`
	Skipped    bool   `json:"skipped,omitempty"`
	StatusCode int    `json:"statusCode,omitempty"`
	Detail     string `json:"detail"`
}

// Report summarizes real compatibility measurements and actionable suggestions.
type Report struct {
	Endpoint            string         `json:"endpoint"`
	Reachable           bool           `json:"reachable"`
	AuthOK              bool           `json:"authOk"`
	LatencyMs           int64          `json:"latencyMs"`
	Connectivity        CheckResult    `json:"connectivity"`
	DeveloperRole       CheckResult    `json:"developerRole"`
	MaxCompletionTokens CheckResult    `json:"maxCompletionTokens"`
	ChatTemplateKwargs  CheckResult    `json:"chatTemplateKwargs"`
	MediumEffort        CheckResult    `json:"mediumEffort"`
	RecommendedPreset   string         `json:"recommendedPreset,omitempty"`
	SuggestedCompat     map[string]any `json:"suggestedCompat,omitempty"`
	Diagnostics         []string       `json:"diagnostics"`
}

// NormalizeEndpoint turns a gateway BaseURL into its /chat/completions endpoint.
func NormalizeEndpoint(baseURL string) (string, error) {
	trimmed := strings.TrimSpace(baseURL)
	if trimmed == "" {
		return "", errors.New("baseURL is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid baseURL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("baseURL scheme must be http or https, got %q", u.Scheme)
	}
	if u.Host == "" {
		return "", errors.New("baseURL must include a host")
	}
	cleanPath := strings.TrimRight(u.Path, "/")
	if !strings.HasSuffix(cleanPath, "/chat/completions") {
		cleanPath += "/chat/completions"
	}
	u.Path = cleanPath
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}

// Run executes short /chat/completions probes to verify connectivity, auth,
// developer role, max_completion_tokens, chat_template_kwargs, and medium effort.
func Run(ctx context.Context, req Request, client *http.Client) (Report, error) {
	endpoint, err := NormalizeEndpoint(req.BaseURL)
	if err != nil {
		return Report{}, err
	}
	model := strings.TrimSpace(req.Model)
	if model == "" {
		return Report{}, errors.New("model is required")
	}
	timeout := req.Timeout
	if timeout <= 0 {
		timeout = 12 * time.Second
	}
	// Always copy the caller's client (preserving Transport, Jar, etc. without
	// mutating the caller's instance) and strictly disable HTTP redirects so
	// Authorization headers can never be forwarded to a different port or host.
	var probeClient http.Client
	if client != nil {
		probeClient = *client
	}
	if probeClient.Timeout == 0 {
		probeClient.Timeout = timeout
	}
	probeClient.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	client = &probeClient

	report := Report{
		Endpoint:        endpoint,
		SuggestedCompat: map[string]any{},
		Diagnostics:     []string{},
	}

	// 1. Minimal baseline connectivity & auth check
	start := time.Now()
	basePayload := map[string]any{
		"model":      model,
		"messages":   []map[string]string{{"role": "user", "content": "ping"}},
		"max_tokens": 1,
		"stream":     false,
	}
	status, body, location, callErr := doProbePost(ctx, client, endpoint, req.APIKey, basePayload)
	report.LatencyMs = time.Since(start).Milliseconds()

	if callErr != nil {
		report.Connectivity = CheckResult{
			Supported: false,
			Detail:    fmt.Sprintf("connection failed: %v", callErr),
		}
		report.Diagnostics = append(report.Diagnostics, "Unable to reach gateway endpoint. Check Base URL and local server status.")
		markSkipped(&report)
		return report, nil
	}

	report.Reachable = true
	if status >= 300 && status < 400 {
		detail := fmt.Sprintf("gateway returned HTTP %d redirect (not followed)", status)
		if location != "" {
			detail = fmt.Sprintf("gateway returned HTTP %d redirect to %q (not followed)", status, truncateSnippet(location))
		}
		report.Connectivity = CheckResult{
			Supported:  false,
			StatusCode: status,
			Detail:     detail,
		}
		report.Diagnostics = append(
			report.Diagnostics,
			"Gateway responded with an HTTP redirect; redirects are intentionally not followed to prevent Authorization header leakage. Please enter the final canonical Base URL directly.",
		)
		markSkipped(&report)
		return report, nil
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		report.Connectivity = CheckResult{
			Supported:  false,
			StatusCode: status,
			Detail:     fmt.Sprintf("authentication rejected (HTTP %d): %s", status, truncateSnippet(body)),
		}
		report.Diagnostics = append(report.Diagnostics, "Gateway is reachable but rejected the API key (HTTP 401/403).")
		markSkipped(&report)
		return report, nil
	}
	if status < 200 || status >= 300 {
		// Some strict OpenAI endpoints reject max_tokens and require max_completion_tokens.
		if isClientReject(status) && mentions(body, "max_tokens", "max_completion_tokens") {
			altPayload := map[string]any{
				"model":                 model,
				"messages":              []map[string]string{{"role": "user", "content": "ping"}},
				"max_completion_tokens": 1,
				"stream":                false,
			}
			altStatus, altBody, _, altErr := doProbePost(ctx, client, endpoint, req.APIKey, altPayload)
			if altErr == nil && altStatus >= 200 && altStatus < 300 {
				report.AuthOK = true
				report.Connectivity = CheckResult{Supported: true, StatusCode: altStatus, Detail: "connected (via max_completion_tokens)"}
				report.MaxCompletionTokens = CheckResult{Supported: true, StatusCode: altStatus, Detail: "accepted max_completion_tokens"}
				report.SuggestedCompat["maxTokensField"] = "max_completion_tokens"
			} else {
				report.Connectivity = CheckResult{
					Supported:  false,
					StatusCode: altStatus,
					Detail:     fmt.Sprintf("gateway returned HTTP %d: %s", altStatus, truncateSnippet(altBody)),
				}
				report.Diagnostics = append(report.Diagnostics, fmt.Sprintf("Baseline request failed (HTTP %d). Verify model ID %q.", status, model))
				markSkipped(&report)
				return report, nil
			}
		} else {
			report.Connectivity = CheckResult{
				Supported:  false,
				StatusCode: status,
				Detail:     fmt.Sprintf("gateway returned HTTP %d: %s", status, truncateSnippet(body)),
			}
			report.Diagnostics = append(report.Diagnostics, fmt.Sprintf("Baseline request failed (HTTP %d). Verify model ID %q and Base URL.", status, model))
			markSkipped(&report)
			return report, nil
		}
	} else {
		report.AuthOK = true
		report.Connectivity = CheckResult{
			Supported:  true,
			StatusCode: status,
			Detail:     fmt.Sprintf("HTTP %d OK (%dms)", status, report.LatencyMs),
		}
	}

	// 2. Developer role check
	devPayload := map[string]any{
		"model": model,
		"messages": []map[string]string{
			{"role": "developer", "content": "Reply with OK."},
			{"role": "user", "content": "ping"},
		},
		"max_tokens": 1,
		"stream":     false,
	}
	if report.SuggestedCompat["maxTokensField"] == "max_completion_tokens" {
		delete(devPayload, "max_tokens")
		devPayload["max_completion_tokens"] = 1
	}
	if s, b, _, err := doProbePost(ctx, client, endpoint, req.APIKey, devPayload); err != nil {
		report.DeveloperRole = CheckResult{Supported: false, Detail: fmt.Sprintf("probe error: %v", err)}
	} else if s >= 200 && s < 300 {
		report.DeveloperRole = CheckResult{Supported: true, StatusCode: s, Detail: "accepts developer role"}
		report.SuggestedCompat["supportsDeveloperRole"] = true
	} else {
		report.DeveloperRole = CheckResult{Supported: false, StatusCode: s, Detail: fmt.Sprintf("rejected developer role (HTTP %d): %s", s, truncateSnippet(b))}
		report.SuggestedCompat["supportsDeveloperRole"] = false
		report.Diagnostics = append(report.Diagnostics, "Gateway rejected role=\"developer\"; set compat.supportsDeveloperRole: false.")
	}

	// 3. max_completion_tokens check (if not already proved)
	if report.MaxCompletionTokens.Detail == "" {
		mctPayload := map[string]any{
			"model":                 model,
			"messages":              []map[string]string{{"role": "user", "content": "ping"}},
			"max_completion_tokens": 1,
			"stream":                false,
		}
		if s, b, _, err := doProbePost(ctx, client, endpoint, req.APIKey, mctPayload); err != nil {
			report.MaxCompletionTokens = CheckResult{Supported: false, Detail: fmt.Sprintf("probe error: %v", err)}
		} else if s >= 200 && s < 300 {
			report.MaxCompletionTokens = CheckResult{Supported: true, StatusCode: s, Detail: "accepts max_completion_tokens"}
			report.SuggestedCompat["maxTokensField"] = "max_completion_tokens"
		} else {
			report.MaxCompletionTokens = CheckResult{Supported: false, StatusCode: s, Detail: fmt.Sprintf("rejected max_completion_tokens (HTTP %d): %s", s, truncateSnippet(b))}
			report.SuggestedCompat["maxTokensField"] = "max_tokens"
			report.Diagnostics = append(report.Diagnostics, "Gateway rejected max_completion_tokens; set compat.maxTokensField: \"max_tokens\".")
		}
	}

	// 4. chat_template_kwargs check
	ctkPayload := map[string]any{
		"model":      model,
		"messages":   []map[string]string{{"role": "user", "content": "ping"}},
		"max_tokens": 1,
		"stream":     false,
		"chat_template_kwargs": map[string]any{
			"enable_thinking": false,
		},
	}
	if report.SuggestedCompat["maxTokensField"] == "max_completion_tokens" {
		delete(ctkPayload, "max_tokens")
		ctkPayload["max_completion_tokens"] = 1
	}
	if s, b, _, err := doProbePost(ctx, client, endpoint, req.APIKey, ctkPayload); err != nil {
		report.ChatTemplateKwargs = CheckResult{Supported: false, Detail: fmt.Sprintf("probe error: %v", err)}
	} else if s >= 200 && s < 300 {
		report.ChatTemplateKwargs = CheckResult{Supported: true, StatusCode: s, Detail: "accepts chat_template_kwargs"}
	} else {
		report.ChatTemplateKwargs = CheckResult{Supported: false, StatusCode: s, Detail: fmt.Sprintf("rejected chat_template_kwargs (HTTP %d): %s", s, truncateSnippet(b))}
		report.Diagnostics = append(report.Diagnostics, "Gateway rejected chat_template_kwargs; avoid chat-template thinkingFormat.")
	}

	// 5. reasoning_effort: "medium" check
	medPayload := map[string]any{
		"model":      model,
		"messages":   []map[string]string{{"role": "user", "content": "ping"}},
		"max_tokens": 1,
		"stream":     false,
	}
	if report.SuggestedCompat["maxTokensField"] == "max_completion_tokens" {
		delete(medPayload, "max_tokens")
		medPayload["max_completion_tokens"] = 1
	}
	if report.ChatTemplateKwargs.Supported {
		medPayload["chat_template_kwargs"] = map[string]any{
			"enable_thinking":  true,
			"reasoning_effort": "medium",
		}
	} else {
		medPayload["reasoning_effort"] = "medium"
	}
	if s, b, _, err := doProbePost(ctx, client, endpoint, req.APIKey, medPayload); err != nil {
		report.MediumEffort = CheckResult{Supported: false, Detail: fmt.Sprintf("probe error: %v", err)}
	} else if s >= 200 && s < 300 {
		report.MediumEffort = CheckResult{Supported: true, StatusCode: s, Detail: "accepts reasoning_effort=\"medium\""}
	} else {
		report.MediumEffort = CheckResult{Supported: false, StatusCode: s, Detail: fmt.Sprintf("rejected medium effort (HTTP %d): %s", s, truncateSnippet(b))}
		report.Diagnostics = append(report.Diagnostics, "Gateway rejected reasoning_effort=\"medium\"; omit \"medium\" from reasoningEfforts (e.g. vllm-qwen4 preset).")
	}

	// Derive preset recommendation
	report.RecommendedPreset = recommendPreset(req.PresetID, report)
	if len(report.Diagnostics) == 0 {
		report.Diagnostics = append(report.Diagnostics, "All compatibility checks passed cleanly.")
	}
	return report, nil
}

func recommendPreset(current string, r Report) string {
	if !r.Reachable || !r.AuthOK {
		return current
	}
	if r.ChatTemplateKwargs.Supported && !r.DeveloperRole.Supported {
		if !r.MediumEffort.Supported {
			return "vllm-qwen4"
		}
		return "local-qwen3"
	}
	if r.DeveloperRole.Supported && r.MaxCompletionTokens.Supported {
		return "openai-standard"
	}
	if !r.DeveloperRole.Supported && !r.MaxCompletionTokens.Supported && !r.ChatTemplateKwargs.Supported {
		if current == "ollama-thinking" || current == "deepseek-kimi" || current == "glm-zai" || current == "dashscope-qwen" {
			return current
		}
		return "oneapi-litellm"
	}
	if current != "" {
		return current
	}
	return "openai-standard"
}

func doProbePost(ctx context.Context, client *http.Client, endpoint, apiKey string, payload map[string]any) (int, string, string, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return 0, "", "", err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return 0, "", "", err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if strings.TrimSpace(apiKey) != "" {
		httpReq.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	}

	resp, err := client.Do(httpReq)
	if err != nil {
		return 0, "", "", err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return resp.StatusCode, string(raw), resp.Header.Get("Location"), nil
}

func markSkipped(r *Report) {
	skip := CheckResult{Skipped: true, Detail: "skipped because baseline connectivity/auth failed"}
	r.DeveloperRole = skip
	r.MaxCompletionTokens = skip
	r.ChatTemplateKwargs = skip
	r.MediumEffort = skip
}

func isClientReject(status int) bool {
	return status == http.StatusBadRequest || status == http.StatusUnprocessableEntity
}

func mentions(body string, terms ...string) bool {
	lower := strings.ToLower(body)
	for _, term := range terms {
		if strings.Contains(lower, strings.ToLower(term)) {
			return true
		}
	}
	return false
}

func truncateSnippet(s string) string {
	clean := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	if len(clean) > 180 {
		return clean[:180] + "..."
	}
	return clean
}

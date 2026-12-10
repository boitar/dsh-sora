package presets

import "testing"

func TestEmbeddedPresetsComplete(t *testing.T) {
	cat, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	expectedIDs := []string{
		"vllm-qwen4",
		"local-qwen3",
		"dashscope-qwen",
		"deepseek-kimi",
		"glm-zai",
		"ollama-thinking",
		"oneapi-litellm",
		"openai-standard",
	}
	if len(cat.Presets) != len(expectedIDs) {
		t.Fatalf("expected %d presets, got %d", len(expectedIDs), len(cat.Presets))
	}
	for i, want := range expectedIDs {
		got := cat.Presets[i]
		if got.ID != want {
			t.Errorf("preset[%d].ID = %q, want %q", i, got.ID, want)
		}
		if got.DefaultBaseURL == "" || got.DefaultModel == "" || got.API == "" {
			t.Errorf("preset %q missing required defaults", got.ID)
		}
	}

	qwen4, ok, err := Find("vllm-qwen4")
	if err != nil || !ok {
		t.Fatalf("Find(vllm-qwen4) = %v, %v", ok, err)
	}
	if _, hasMedium := qwen4.ReasoningEfforts["medium"]; hasMedium {
		t.Errorf("vllm-qwen4 must omit medium reasoning effort")
	}
	if qwen4.Compat["thinkingFormat"] != "chat-template" {
		t.Errorf("vllm-qwen4 thinkingFormat = %v, want chat-template", qwen4.Compat["thinkingFormat"])
	}

	ollama, ok, err := Find("ollama-thinking")
	if err != nil || !ok {
		t.Fatalf("Find(ollama-thinking) = %v, %v", ok, err)
	}
	if _, hasPatch := ollama.Compat["requestBodyPatch"]; !hasPatch {
		t.Errorf("ollama-thinking must configure requestBodyPatch")
	}
}

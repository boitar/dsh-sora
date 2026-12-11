package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDefaultsAndLayerPrecedence(t *testing.T) {
	def, err := Defaults()
	if err != nil {
		t.Fatalf("Defaults() error = %v", err)
	}
	if def.AppName != "DSH Sora" || def.AppID != "io.github.dsh-sora.app" {
		t.Fatalf("unexpected defaults: %+v", def)
	}

	tmp := t.TempDir()
	runtimeJSON := `{
  "appName": "Custom Runtime Name",
  "disableGpu": true,
  "port": 4123,
  "defaultPreset": "vllm-qwen4"
}`
	if err := os.WriteFile(filepath.Join(tmp, "dsh-sora.json"), []byte(runtimeJSON), 0o600); err != nil {
		t.Fatalf("write runtime json: %v", err)
	}

	cfg, err := Load([]string{"--dsh-home", tmp, "--port", "4567", "--open-setup", "--disable-gpu=false"})
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.AppName != "Custom Runtime Name" {
		t.Errorf("AppName = %q, want Custom Runtime Name", cfg.AppName)
	}
	if cfg.DefaultPreset != "vllm-qwen4" {
		t.Errorf("DefaultPreset = %q, want vllm-qwen4", cfg.DefaultPreset)
	}
	if cfg.Port != 4567 {
		t.Errorf("Port = %d, want 4567 (CLI must override runtime JSON)", cfg.Port)
	}
	if cfg.DisableGPU {
		t.Errorf("DisableGPU = true, want false (explicit CLI flag must override)")
	}
	if !cfg.OpenSetup {
		t.Errorf("OpenSetup = false, want true")
	}
}

func TestInvalidPortRejected(t *testing.T) {
	tmp := t.TempDir()
	if _, err := Load([]string{"--dsh-home", tmp, "--port", "70000"}); err == nil {
		t.Fatalf("expected error for out-of-range port")
	}
}

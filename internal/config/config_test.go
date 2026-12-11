package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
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

func TestShellConfigPrecedenceAtomicWriteAndSymlinkGuard(t *testing.T) {
	origUserConfigDir := userConfigDirFunc
	cfgBase := t.TempDir()
	userConfigDirFunc = func() (string, error) { return cfgBase, nil }
	t.Cleanup(func() { userConfigDirFunc = origUserConfigDir })

	t.Setenv("DSH_HOME", "")

	// 1. Default fallback when no CLI/env/shell.json
	cfg, err := Load(nil)
	if err != nil {
		t.Fatalf("Load(default) error = %v", err)
	}
	if cfg.DSHHomeSource != DSHHomeSourceDefault {
		t.Errorf("DSHHomeSource = %q, want %q", cfg.DSHHomeSource, DSHHomeSourceDefault)
	}
	if !cfg.CanChangeDSHHome {
		t.Errorf("CanChangeDSHHome = false, want true for default")
	}
	if cfg.DSHHome != cfg.DefaultDSHHome {
		t.Errorf("DSHHome %q != DefaultDSHHome %q", cfg.DSHHome, cfg.DefaultDSHHome)
	}

	// 2. shell.json takes precedence over default and stays changeable
	shellTarget := filepath.Join(t.TempDir(), "custom-dsh")
	if err := SaveShellConfig(cfg.AppID, ShellConfig{DSHHome: shellTarget}); err != nil {
		t.Fatalf("SaveShellConfig error = %v", err)
	}
	shellPath, err := ShellConfigPath(cfg.AppID)
	if err != nil {
		t.Fatalf("ShellConfigPath error = %v", err)
	}
	st, err := os.Stat(shellPath)
	if err != nil {
		t.Fatalf("stat shell.json: %v", err)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Errorf("shell.json mode = %o, want 0600", st.Mode().Perm())
	}

	cfgShell, err := Load(nil)
	if err != nil {
		t.Fatalf("Load(shell-config) error = %v", err)
	}
	if cfgShell.DSHHome != shellTarget || cfgShell.DSHHomeSource != DSHHomeSourceShellConfig || !cfgShell.CanChangeDSHHome {
		t.Errorf("unexpected shell-config load: home=%q source=%q canChange=%v", cfgShell.DSHHome, cfgShell.DSHHomeSource, cfgShell.CanChangeDSHHome)
	}

	// 3. DSH_HOME env overrides shell.json and disables UI change
	envTarget := filepath.Join(t.TempDir(), "env-dsh")
	t.Setenv("DSH_HOME", envTarget)
	cfgEnv, err := Load(nil)
	if err != nil {
		t.Fatalf("Load(env) error = %v", err)
	}
	if cfgEnv.DSHHome != envTarget || cfgEnv.DSHHomeSource != DSHHomeSourceEnv || cfgEnv.CanChangeDSHHome {
		t.Errorf("unexpected env load: home=%q source=%q canChange=%v", cfgEnv.DSHHome, cfgEnv.DSHHomeSource, cfgEnv.CanChangeDSHHome)
	}

	// 4. --dsh-home CLI overrides env and shell.json and disables UI change
	cliTarget := filepath.Join(t.TempDir(), "cli-dsh")
	cfgCLI, err := Load([]string{"--dsh-home", cliTarget})
	if err != nil {
		t.Fatalf("Load(cli) error = %v", err)
	}
	if cfgCLI.DSHHome != cliTarget || cfgCLI.DSHHomeSource != DSHHomeSourceCLI || cfgCLI.CanChangeDSHHome {
		t.Errorf("unexpected cli load: home=%q source=%q canChange=%v", cfgCLI.DSHHome, cfgCLI.DSHHomeSource, cfgCLI.CanChangeDSHHome)
	}

	// 5. SanitizeAppID prevents path traversal
	if got := SanitizeAppID("../evil/app"); strings.Contains(got, "/") || strings.Contains(got, "..") {
		t.Errorf("SanitizeAppID failed to sanitize: %q", got)
	}

	// 6. Symlink in config parent directory MUST be rejected
	if runtime.GOOS != "windows" {
		realTargetDir := t.TempDir()
		symlinkAppID := "symlink.test.app"
		symlinkDir := filepath.Join(cfgBase, symlinkAppID)
		if err := os.Symlink(realTargetDir, symlinkDir); err != nil {
			t.Fatalf("create symlink dir: %v", err)
		}
		if err := SaveShellConfig(symlinkAppID, ShellConfig{DSHHome: shellTarget}); err == nil {
			t.Errorf("expected SaveShellConfig to reject symlink parent directory")
		}
		if _, _, err := LoadShellConfig(symlinkAppID); err == nil {
			t.Errorf("expected LoadShellConfig to reject symlink parent directory")
		}
	}
}

package webview

import (
	"image/color"
	"strings"
	"testing"

	"github.com/dsh-mygo/dsh-mygo/internal/config"
)

func TestAppendBrowserArgPreservesExistingAndDeduplicates(t *testing.T) {
	if got := AppendBrowserArg("", DisableGPUArg); got != "--disable-gpu" {
		t.Errorf("empty existing => %q", got)
	}
	if got := AppendBrowserArg("--proxy-bypass-list=localhost", DisableGPUArg); got != "--proxy-bypass-list=localhost --disable-gpu" {
		t.Errorf("append existing => %q", got)
	}
	if got := AppendBrowserArg("--foo=1 --disable-gpu --bar=2", DisableGPUArg); got != "--foo=1 --disable-gpu --bar=2" {
		t.Errorf("dedup existing => %q", got)
	}
}

func TestPrepareEnvironmentRespectsExternalUDFAndAppendsDisableGPU(t *testing.T) {
	env := map[string]string{
		"LOCALAPPDATA":                      `C:\Users\Alice\AppData\Local`,
		EnvWebView2AdditionalBrowserArgs:    "--lang=zh-CN",
	}
	cfg, _ := config.Defaults()
	cfg.DisableGPU = false

	summary, err := prepareEnvironmentWithIO(cfg, EnvIO{
		GOOS:   "windows",
		Getenv: func(k string) string { return env[k] },
		Setenv: func(k, v string) error { env[k] = v; return nil },
		Probe: func() GPUProbeResult {
			return GPUProbeResult{IsRemoteSession: true, Reason: "RDP"}
		},
	})
	if err != nil {
		t.Fatalf("prepareEnvironmentWithIO error = %v", err)
	}
	if !strings.Contains(summary.UserDataFolder, "DSH MyGo") || !strings.Contains(summary.UserDataFolder, "WebView2") {
		t.Errorf("unexpected UserDataFolder: %q", summary.UserDataFolder)
	}
	if !summary.GPUDisabled || env[EnvWebView2AdditionalBrowserArgs] != "--lang=zh-CN --disable-gpu" {
		t.Errorf("expected --disable-gpu appended safely, got %q", env[EnvWebView2AdditionalBrowserArgs])
	}

	// External WEBVIEW2_USER_DATA_FOLDER must be preserved untouched.
	env[EnvWebView2UserDataFolder] = `D:\Custom\WebView2Data`
	summary2, err := prepareEnvironmentWithIO(cfg, EnvIO{
		GOOS:   "windows",
		Getenv: func(k string) string { return env[k] },
		Setenv: func(k, v string) error { env[k] = v; return nil },
		Probe:  func() GPUProbeResult { return GPUProbeResult{} },
	})
	if err != nil {
		t.Fatalf("second prepareEnvironmentWithIO error = %v", err)
	}
	if summary2.UserDataFolder != `D:\Custom\WebView2Data` {
		t.Errorf("external UDF overwritten: %q", summary2.UserDataFolder)
	}
	if summary2.GPUDisabled {
		t.Errorf("expected GPUDisabled=false when flag and probe are false")
	}
}

func TestIsDarkColor(t *testing.T) {
	if !isDarkColor(color.NRGBA{R: 15, G: 23, B: 42, A: 255}) {
		t.Errorf("expected slate-900 to be dark")
	}
	if isDarkColor(color.NRGBA{R: 248, G: 250, B: 252, A: 255}) {
		t.Errorf("expected slate-50 to be light")
	}
}

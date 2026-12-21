package webview

import (
	"image/color"
	"strings"
	"testing"

	"github.com/boitar/dsh-sora/internal/config"
	"github.com/egoist/mygo"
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
	if !strings.Contains(summary.UserDataFolder, "DSH Sora") || !strings.Contains(summary.UserDataFolder, "WebView2") {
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
	if got := themeSourceForColor(color.NRGBA{}, false); got != mygo.ThemeSystem {
		t.Errorf("ok=false themeSourceForColor = %q, want %q", got, mygo.ThemeSystem)
	}
	if got := themeSourceForColor(color.NRGBA{R: 15, G: 23, B: 42, A: 255}, true); got != mygo.ThemeDark {
		t.Errorf("dark themeSourceForColor = %q, want %q", got, mygo.ThemeDark)
	}
	if got := themeSourceForColor(color.NRGBA{R: 248, G: 250, B: 252, A: 255}, true); got != mygo.ThemeLight {
		t.Errorf("light themeSourceForColor = %q, want %q", got, mygo.ThemeLight)
	}
}

func TestBuildWindowOptionsCrossPlatform(t *testing.T) {
	cfg, err := config.Defaults()
	if err != nil {
		t.Fatalf("config.Defaults() error = %v", err)
	}
	cfg.WindowTitle = "Test Studio"
	cfg.WindowWidth = 1440
	cfg.WindowHeight = 900

	t.Run("windows", func(t *testing.T) {
		opts := buildWindowOptions(cfg, "windows")
		if opts.Title != "Test Studio" || opts.Width != 1440 || opts.Height != 900 {
			t.Fatalf("unexpected base window geometry/title: %+v", opts)
		}
		if opts.Page.BackgroundThrottling != mygo.ThrottlingOff {
			t.Fatalf("expected BackgroundThrottling=ThrottlingOff, got %v", opts.Page.BackgroundThrottling)
		}
		if opts.TitleBarStyle != mygo.TitleBarHidden {
			t.Fatalf("windows TitleBarStyle = %q, want %q", opts.TitleBarStyle, mygo.TitleBarHidden)
		}
		if opts.TitleBarHeight != 48 {
			t.Fatalf("windows TitleBarHeight = %d, want 48", opts.TitleBarHeight)
		}
		if opts.HideWindowButtons {
			t.Fatalf("windows HideWindowButtons = true, want false")
		}
		if opts.TrafficLightPosition != nil {
			t.Fatalf("windows TrafficLightPosition = %+v, want nil", opts.TrafficLightPosition)
		}
		script := opts.Page.PreloadScript
		for _, want := range []string{
			"d.dataset.soraWinTitlebar='true'",
			"DOMContentLoaded",
			"window.mygo.on('mygo:title-bar'",
			"insetRight===0&&height===0",
			"toggleAttribute('data-fullscreen'",
		} {
			if !strings.Contains(script, want) {
				t.Errorf("windows preload script missing %q:\n%s", want, script)
			}
		}
		for _, forbidden := range []string{"soraMacTitlebar", "dataset.platform", "data-platform"} {
			if strings.Contains(script, forbidden) {
				t.Errorf("windows preload script must not contain %q:\n%s", forbidden, script)
			}
		}
	})

	t.Run("darwin", func(t *testing.T) {
		opts := buildWindowOptions(cfg, "darwin")
		if opts.TitleBarStyle != mygo.TitleBarHidden {
			t.Fatalf("darwin TitleBarStyle = %q, want %q", opts.TitleBarStyle, mygo.TitleBarHidden)
		}
		if opts.TrafficLightPosition == nil || opts.TrafficLightPosition.X != 15 || opts.TrafficLightPosition.Y != 15 {
			t.Fatalf("darwin TrafficLightPosition = %+v, want &{X:15 Y:15}", opts.TrafficLightPosition)
		}
		if opts.TitleBarHeight != 0 {
			t.Fatalf("darwin TitleBarHeight = %d, want 0 (symmetric from TrafficLightPosition)", opts.TitleBarHeight)
		}
		if opts.HideWindowButtons {
			t.Fatalf("darwin HideWindowButtons = true, want false")
		}
		script := opts.Page.PreloadScript
		for _, want := range []string{
			"d.dataset.soraMacTitlebar='true'",
			"DOMContentLoaded",
			"window.mygo.on('mygo:title-bar'",
			"insetLeft===0&&height===0",
			"toggleAttribute('data-fullscreen'",
		} {
			if !strings.Contains(script, want) {
				t.Errorf("darwin preload script missing %q:\n%s", want, script)
			}
		}
		for _, forbidden := range []string{"soraWinTitlebar", "dataset.platform", "data-platform"} {
			if strings.Contains(script, forbidden) {
				t.Errorf("darwin preload script must not contain %q:\n%s", forbidden, script)
			}
		}
	})

	t.Run("other_os", func(t *testing.T) {
		opts := buildWindowOptions(cfg, "linux")
		if opts.TitleBarStyle != "" {
			t.Fatalf("linux TitleBarStyle = %q, want empty", opts.TitleBarStyle)
		}
		if opts.TrafficLightPosition != nil {
			t.Fatalf("linux TrafficLightPosition = %+v, want nil", opts.TrafficLightPosition)
		}
		if opts.TitleBarHeight != 0 {
			t.Fatalf("linux TitleBarHeight = %d, want 0", opts.TitleBarHeight)
		}
		if opts.Page.PreloadScript != "" {
			t.Fatalf("linux PreloadScript = %q, want empty", opts.Page.PreloadScript)
		}
	})

	if got := fullscreenSyncScript(true); !strings.Contains(got, "toggleAttribute('data-fullscreen',true)") {
		t.Errorf("fullscreenSyncScript(true) = %q", got)
	}
	if got := fullscreenSyncScript(false); !strings.Contains(got, "toggleAttribute('data-fullscreen',false)") {
		t.Errorf("fullscreenSyncScript(false) = %q", got)
	}
}

func TestSanitizeWindowTitle(t *testing.T) {
	cases := []struct {
		name  string
		raw   string
		brand string
		want  string
	}{
		{
			name:  "empty falls back to brand",
			raw:   "   \t\n ",
			brand: "Acme Studio",
			want:  "Acme Studio",
		},
		{
			name:  "blocks http url",
			raw:   "http://127.0.0.1:41234/?token=secret123",
			brand: "Acme Studio",
			want:  "Acme Studio",
		},
		{
			name:  "blocks https url",
			raw:   "https://example.invalid/chat",
			brand: "Acme Studio",
			want:  "Acme Studio",
		},
		{
			name:  "blocks localhost leak",
			raw:   "localhost:3080 — Chat",
			brand: "Acme Studio",
			want:  "Acme Studio",
		},
		{
			name:  "blocks token query leak",
			raw:   "Setup?TOKEN=abc123",
			brand: "Acme Studio",
			want:  "Acme Studio",
		},
		{
			name:  "replaces upstream brand case-insensitively",
			raw:   "Debug auth flow — deepseek harness",
			brand: "Acme Studio",
			want:  "Debug auth flow — Acme Studio",
		},
		{
			name:  "collapses duplicate brand with em-dash",
			raw:   "Acme Studio — DeepSeek Harness",
			brand: "Acme Studio",
			want:  "Acme Studio",
		},
		{
			name:  "collapses duplicate brand with hyphen",
			raw:   "Acme Studio - Acme Studio",
			brand: "Acme Studio",
			want:  "Acme Studio",
		},
		{
			name:  "strips control chars and preserves normal contextual title",
			raw:   "Fix\x00\x07 bug\nin\tparser — Acme Studio",
			brand: "Acme Studio",
			want:  "Fix bug in parser — Acme Studio",
		},
		{
			name:  "truncates titles longer than 120 runes",
			raw:   strings.Repeat("汉", 150),
			brand: "Acme Studio",
			want:  strings.Repeat("汉", 120),
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := SanitizeWindowTitle(tc.raw, tc.brand); got != tc.want {
				t.Fatalf("SanitizeWindowTitle(%q, %q) = %q, want %q", tc.raw, tc.brand, got, tc.want)
			}
		})
	}
}

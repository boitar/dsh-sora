package webview

import (
	"fmt"
	"image/color"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"unicode"

	"github.com/boitar/dsh-sora/internal/config"
	"github.com/egoist/mygo"
)

const (
	// EnvWebView2UserDataFolder pins WebView2 profile data to a non-roaming local folder.
	EnvWebView2UserDataFolder = "WEBVIEW2_USER_DATA_FOLDER"
	// EnvWebView2AdditionalBrowserArgs passes extra Chromium switches to WebView2.
	EnvWebView2AdditionalBrowserArgs = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
	// DisableGPUArg disables hardware GPU compositing in RDP / software-only sessions.
	DisableGPUArg = "--disable-gpu"

	// defaultWindowsTitleBarHeight aligns Windows hidden title bar controls with the 50px
	// session header so the 8px top resize strip never clips action buttons.
	defaultWindowsTitleBarHeight = 48
	// defaultMacTrafficLightX / Y symmetrically yield a compact ~44px macOS top strip.
	defaultMacTrafficLightX = 15
	defaultMacTrafficLightY = 15
)

// GPUProbeResult summarizes platform display/GPU environment checks.
type GPUProbeResult struct {
	IsRemoteSession      bool
	SoftwareRendererOnly bool
	Reason               string
}

// EnvSummary records environment variables configured prior to first window creation.
type EnvSummary struct {
	UserDataFolder string
	BrowserArgs    string
	GPUDisabled    bool
	GPUProbe       GPUProbeResult
}

// EnvIO abstracts environment variable lookup/mutation for deterministic unit tests.
type EnvIO struct {
	Getenv func(string) string
	Setenv func(string, string) error
	GOOS   string
	Probe  func() GPUProbeResult
}

// PrepareEnvironment configures WEBVIEW2_USER_DATA_FOLDER (non-roaming local
// directory, respecting any pre-set value) and conditionally appends
// `--disable-gpu` to WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS before any window is
// created.
func PrepareEnvironment(cfg config.AppConfig) (EnvSummary, error) {
	return prepareEnvironmentWithIO(cfg, EnvIO{
		Getenv: os.Getenv,
		Setenv: os.Setenv,
		GOOS:   runtime.GOOS,
		Probe:  detectGPUEnvironment,
	})
}

func prepareEnvironmentWithIO(cfg config.AppConfig, io EnvIO) (EnvSummary, error) {
	var summary EnvSummary
	if io.Getenv == nil {
		io.Getenv = os.Getenv
	}
	if io.Setenv == nil {
		io.Setenv = os.Setenv
	}
	if io.GOOS == "" {
		io.GOOS = runtime.GOOS
	}
	if io.Probe == nil {
		io.Probe = detectGPUEnvironment
	}

	// 1. Pin WEBVIEW2_USER_DATA_FOLDER to a non-roaming local path (respect external override).
	existingUDF := strings.TrimSpace(io.Getenv(EnvWebView2UserDataFolder))
	if existingUDF != "" {
		summary.UserDataFolder = existingUDF
	} else {
		udf := defaultWebView2UserDataFolder(cfg, io.Getenv, io.GOOS)
		if udf != "" {
			if err := io.Setenv(EnvWebView2UserDataFolder, udf); err != nil {
				return summary, fmt.Errorf("set %s: %w", EnvWebView2UserDataFolder, err)
			}
			summary.UserDataFolder = udf
		}
	}

	// 2. Check explicit --disable-gpu flag, RDP session, and DXGI software-only adapters.
	probeRes := io.Probe()
	summary.GPUProbe = probeRes
	shouldDisableGPU := cfg.DisableGPU || probeRes.IsRemoteSession || probeRes.SoftwareRendererOnly

	existingArgs := io.Getenv(EnvWebView2AdditionalBrowserArgs)
	if shouldDisableGPU {
		nextArgs := AppendBrowserArg(existingArgs, DisableGPUArg)
		if err := io.Setenv(EnvWebView2AdditionalBrowserArgs, nextArgs); err != nil {
			return summary, fmt.Errorf("set %s: %w", EnvWebView2AdditionalBrowserArgs, err)
		}
		summary.BrowserArgs = nextArgs
		summary.GPUDisabled = true
	} else {
		summary.BrowserArgs = existingArgs
	}

	return summary, nil
}

// AppendBrowserArg safely appends arg to a whitespace-separated Chromium CLI
// string without overwriting existing arguments or duplicating arg.
func AppendBrowserArg(existing, arg string) string {
	arg = strings.TrimSpace(arg)
	if arg == "" {
		return existing
	}
	fields := strings.Fields(existing)
	for _, f := range fields {
		if f == arg {
			return strings.TrimSpace(existing)
		}
	}
	if len(fields) == 0 {
		return arg
	}
	return strings.TrimSpace(existing) + " " + arg
}

func defaultWebView2UserDataFolder(cfg config.AppConfig, getenv func(string) string, goos string) string {
	appFolder := sanitizeFolderName(cfg.AppName)
	if appFolder == "" {
		appFolder = "DSH Sora"
	}
	if goos == "windows" {
		if localAppData := strings.TrimSpace(getenv("LOCALAPPDATA")); localAppData != "" {
			return filepath.Join(localAppData, appFolder, "WebView2")
		}
	}
	if cacheDir, err := os.UserCacheDir(); err == nil && cacheDir != "" {
		return filepath.Join(cacheDir, appFolder, "WebView2")
	}
	if cfg.DSHHome != "" {
		return filepath.Join(cfg.DSHHome, "webview2-data")
	}
	return ""
}

func sanitizeFolderName(name string) string {
	replacer := strings.NewReplacer(
		"/", "-",
		"\\", "-",
		":", "-",
		"*", "-",
		"?", "-",
		"\"", "",
		"<", "",
		">", "",
		"|", "-",
	)
	return strings.TrimSpace(replacer.Replace(name))
}

// RunOptions wires the desktop shell window to the proxy and shutdown lifecycle.
type RunOptions struct {
	Config    config.AppConfig
	StartURL  string
	OnCleanup func()
	// TrayController manages the system tray resident policy and runtime status.
	TrayController *TrayController
	// OnWindowReady receives a focus callback invoked when a second instance wakes this one.
	OnWindowReady func(focusFn func(), win *mygo.Window)
}

// buildTitleBarPreloadScript returns the AtDocumentStart script that marks the
// desktop shell titlebar attributes synchronously on the first frame and keeps
// `data-fullscreen` aligned with mygo's `mygo:title-bar` geometry events.
//
// IMPORTANT: Never assign `document.documentElement.dataset.platform` (or any
// `data-platform` attribute) here. Upstream `@deepseek-ai/dsh-client-shortcuts`
// treats any defined `dataset.platform` as an Electron desktop shell and throws
// `Error: Desktop keyboard bridge unavailable` during web boot when Electron's
// `window.dshDesktop.keyboard` preload bridge is absent.
func buildTitleBarPreloadScript(goos string) string {
	switch goos {
	case "windows":
		return `(function(){` +
			`function applyRoot(){` +
			`var d=document.documentElement;` +
			`if(!d)return null;` +
			`d.dataset.soraWinTitlebar='true';` +
			`return d;` +
			`}` +
			`if(!applyRoot()){document.addEventListener('DOMContentLoaded',applyRoot,{once:true});}` +
			`function syncTitleBar(tb){` +
			`if(!tb||typeof tb!=='object')return;` +
			`var d=applyRoot();` +
			`if(!d)return;` +
			`var insetRight=Number(tb.right!=null?tb.right:(tb.insetRight!=null?tb.insetRight:0));` +
			`var height=Number(tb.height!=null?tb.height:0);` +
			`d.toggleAttribute('data-fullscreen',insetRight===0&&height===0);` +
			`}` +
			`if(window.mygo&&typeof window.mygo.on==='function'){` +
			`window.mygo.on('mygo:title-bar',syncTitleBar);` +
			`}` +
			`})();`
	case "darwin":
		return `(function(){` +
			`function applyRoot(){` +
			`var d=document.documentElement;` +
			`if(!d)return null;` +
			`d.dataset.soraMacTitlebar='true';` +
			`return d;` +
			`}` +
			`if(!applyRoot()){document.addEventListener('DOMContentLoaded',applyRoot,{once:true});}` +
			`function syncTitleBar(tb){` +
			`if(!tb||typeof tb!=='object')return;` +
			`var d=applyRoot();` +
			`if(!d)return;` +
			`var insetLeft=Number(tb.left!=null?tb.left:(tb.insetLeft!=null?tb.insetLeft:0));` +
			`var height=Number(tb.height!=null?tb.height:0);` +
			`d.toggleAttribute('data-fullscreen',insetLeft===0&&height===0);` +
			`}` +
			`if(window.mygo&&typeof window.mygo.on==='function'){` +
			`window.mygo.on('mygo:title-bar',syncTitleBar);` +
			`}` +
			`})();`
	default:
		return ""
	}
}

// fullscreenSyncScript returns a minimal DOM script used by native fullscreen
// lifecycle hooks as a fallback alongside `mygo:title-bar` events.
func fullscreenSyncScript(entering bool) string {
	if entering {
		return "document.documentElement&&document.documentElement.toggleAttribute('data-fullscreen',true)"
	}
	return "document.documentElement&&document.documentElement.toggleAttribute('data-fullscreen',false)"
}

// buildWindowOptions constructs cross-platform mygo.WindowOptions so macOS and
// Windows both use mygo.TitleBarHidden while remaining unit-testable on any host OS.
func buildWindowOptions(cfg config.AppConfig, goos string) mygo.WindowOptions {
	opts := mygo.WindowOptions{
		Title:           cfg.WindowTitle,
		Width:           cfg.WindowWidth,
		Height:          cfg.WindowHeight,
		BackgroundColor: "light-dark(#f8fafc, #0f172a)",
		Page: mygo.PageOptions{
			BackgroundThrottling: mygo.ThrottlingOff,
		},
	}
	switch goos {
	case "windows":
		opts.TitleBarStyle = mygo.TitleBarHidden
		opts.TitleBarHeight = defaultWindowsTitleBarHeight
		opts.HideWindowButtons = false
		opts.Page.PreloadScript = buildTitleBarPreloadScript(goos)
	case "darwin":
		opts.TitleBarStyle = mygo.TitleBarHidden
		opts.TrafficLightPosition = &mygo.Point{
			X: defaultMacTrafficLightX,
			Y: defaultMacTrafficLightY,
		}
		opts.Page.PreloadScript = buildTitleBarPreloadScript(goos)
	}
	return opts
}

// themeSourceForColor resolves the mygo.ThemeSource matching a page theme-color.
func themeSourceForColor(c color.NRGBA, ok bool) mygo.ThemeSource {
	if !ok {
		return mygo.ThemeSystem
	}
	if isDarkColor(c) {
		return mygo.ThemeDark
	}
	return mygo.ThemeLight
}

// Run launches the egoist/mygo application loop, checks WebView availability
// with graceful fallback to the default browser, binds theme color sync, and
// executes cleanup on close/quit.
func Run(opts RunOptions) error {
	var (
		cleanupOnce sync.Once
		quitting    atomic.Bool
		trayMu      sync.Mutex
		tray        *mygo.Tray
	)
	destroyTray := func() {
		trayMu.Lock()
		activeTray := tray
		tray = nil
		trayMu.Unlock()
		if activeTray != nil {
			activeTray.Destroy()
		}
	}
	runCleanup := func() {
		cleanupOnce.Do(func() {
			quitting.Store(true)
			destroyTray()
			if opts.OnCleanup != nil {
				opts.OnCleanup()
			}
		})
	}

	trayCtrl := opts.TrayController
	if trayCtrl == nil {
		trayCtrl = NewTrayController(opts.Config.AppName, config.WindowClosePolicyAuto, nil)
	}

	mygo.App.SetName(opts.Config.AppName)
	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		runCleanup()
	})

	mygo.App.WhenReady(func() {
		mygo.Theme.SetSource(mygo.ThemeSystem)

		if !mygo.WebViewAvailable() {
			res, _ := mygo.Dialog.Message(mygo.MessageOptions{
				Type:    mygo.MessageWarning,
				Title:   opts.Config.AppName,
				Message: "未检测到系统 WebView 运行时（WebView2 / WKWebView）",
				Detail:  "将在系统默认浏览器中打开本地安全代理地址。关闭此提示或退出程序后本地服务将停止。",
				Buttons: []string{"在浏览器中打开", "退出"},
			})
			if res.Button == 0 {
				_ = mygo.Shell.OpenExternal(opts.StartURL)
				// Keep the app alive until the user confirms exit.
				_, _ = mygo.Dialog.Message(mygo.MessageOptions{
					Type:    mygo.MessageInfo,
					Title:   opts.Config.AppName,
					Message: opts.Config.AppName + " 正在浏览器中运行",
					Detail:  "地址: " + opts.StartURL + "\n\n点击确定后将安全停止本地 DSH 后台服务并退出。",
					Buttons: []string{"停止服务并退出"},
				})
			}
			runCleanup()
			mygo.App.Quit()
			return
		}

		win := mygo.NewWindow(buildWindowOptions(opts.Config, runtime.GOOS))

		showWindow := func() {
			if win.IsDestroyed() {
				return
			}
			if win.IsMinimized() {
				win.Restore()
			}
			win.Show()
			win.Focus()
		}

		quitCompletely := func() {
			quitting.Store(true)
			runCleanup()
			mygo.App.Quit()
		}

		// Re-show the hidden main window when the user clicks the Dock icon on macOS.
		mygo.App.OnActivate(func(hasVisibleWindows bool) {
			if !hasVisibleWindows && !quitting.Load() {
				showWindow()
			}
		})

		// Mount native system tray (macOS menu bar / Windows notification area).
		initialSnap := trayCtrl.Snapshot()
		if t, trayErr := mygo.NewTray(mygo.TrayOptions{
			ID:             opts.Config.AppID + ".tray",
			Icon:           TrayTemplateIconPNG(),
			IconIsTemplate: true,
			ToolTip:        FormatTrayToolTip(opts.Config.AppName, initialSnap.Status),
			Menu:           buildNativeTrayMenu(initialSnap.Status, showWindow, quitCompletely),
		}); trayErr != nil {
			log.Printf("warning: initialize system tray: %v", trayErr)
		} else {
			trayMu.Lock()
			tray = t
			trayMu.Unlock()
			trayCtrl.SetOnStateSync(func(snap TraySettingsSnapshot) {
				trayMu.Lock()
				activeTray := tray
				trayMu.Unlock()
				if activeTray == nil || quitting.Load() {
					return
				}
				activeTray.SetToolTip(FormatTrayToolTip(opts.Config.AppName, snap.Status))
				activeTray.SetMenu(buildNativeTrayMenu(snap.Status, showWindow, quitCompletely))
			})
		}

		brandTitle := strings.TrimSpace(opts.Config.WindowTitle)
		if brandTitle == "" {
			brandTitle = strings.TrimSpace(opts.Config.AppName)
		}
		if brandTitle == "" {
			brandTitle = "DSH Sora"
		}

		// Sanitize native window title updates on macOS & Windows: preserve dynamic
		// contextual `{session} — {Brand}` titles while blocking URL/token leaks
		// and residual upstream product names. `TitleChanged` runs synchronously on
		// the main thread and skips its own SetTitle once PreventDefault() is called.
		win.Page().OnPageTitleUpdated(func(e *mygo.TitleEvent) {
			e.PreventDefault()
			win.SetTitle(SanitizeWindowTitle(e.Title, brandTitle))
		})

		win.Page().OnThemeColorChanged(func(c color.NRGBA, ok bool) {
			src := themeSourceForColor(c, ok)
			mygo.Theme.SetSource(src)
			win.SetWindowButtonsTheme(src)
			if !ok {
				_ = win.SetBackgroundColor("light-dark(#f8fafc, #0f172a)")
				return
			}
			_ = win.SetBackgroundColor(fmt.Sprintf("#%02x%02x%02x", c.R, c.G, c.B))
		})

		// Fallback fullscreen sync alongside `mygo:title-bar` so `data-fullscreen`
		// never gets stuck when entering/leaving native fullscreen on macOS or Windows.
		syncFullscreen := func(entering bool) {
			if runtime.GOOS != "windows" && runtime.GOOS != "darwin" {
				return
			}
			script := fullscreenSyncScript(entering)
			go func() {
				if win.IsDestroyed() {
					return
				}
				_, _ = win.Page().Eval(script)
			}()
		}
		win.OnEnterFullScreen(func() {
			syncFullscreen(true)
		})
		win.OnLeaveFullScreen(func() {
			syncFullscreen(false)
		})

		win.OnClose(func(e *mygo.CloseEvent) {
			if !quitting.Load() && trayCtrl.ShouldHideOnClose() {
				trayMu.Lock()
				hasTray := tray != nil
				trayMu.Unlock()
				if hasTray {
					e.PreventDefault()
					win.Hide()
					return
				}
			}
			quitCompletely()
		})

		if opts.OnWindowReady != nil {
			opts.OnWindowReady(showWindow, win)
		}

		_ = win.Page().LoadURL(opts.StartURL)
	})

	err := mygo.App.Run()
	runCleanup()
	return err
}

// isDarkColor determines whether c has dark perceived luminance (ITU-R BT.709).
func isDarkColor(c color.NRGBA) bool {
	lum := 0.2126*float64(c.R) + 0.7152*float64(c.G) + 0.0722*float64(c.B)
	return lum < 128.0
}

const maxWindowTitleRunes = 120

var upstreamTitleBrandRe = regexp.MustCompile(`(?i)deepseek\s+harness`)

// SanitizeWindowTitle normalizes a page-reported `<title>` before applying it
// to the native macOS/Windows title bar:
//   - Strips control characters and collapses whitespace.
//   - Forces fallback to brandTitle when empty or when containing URL/loopback/
//     token substrings (`http://`, `https://`, `127.0.0.1`, `localhost`, `token=`)
//     so first-frame boot URLs never leak into Windows GetWindowText.
//   - Case-insensitively replaces residual `DeepSeek Harness` with brandTitle.
//   - Collapses duplicated `<brand> — <brand>` / `<brand> - <brand>` forms.
//   - Caps length at 120 runes.
func SanitizeWindowTitle(rawTitle, brandTitle string) string {
	brand := strings.TrimSpace(brandTitle)
	if brand == "" {
		brand = "DSH Sora"
	}

	cleaned := stripControlAndCollapseSpaces(rawTitle)
	if cleaned == "" {
		return brand
	}

	lower := strings.ToLower(cleaned)
	for _, forbidden := range []string{"http://", "https://", "127.0.0.1", "localhost", "token="} {
		if strings.Contains(lower, forbidden) {
			return brand
		}
	}

	replaced := upstreamTitleBrandRe.ReplaceAllString(cleaned, brand)
	replaced = collapseDuplicateBrandTitle(replaced, brand)
	replaced = strings.TrimSpace(replaced)
	if replaced == "" {
		return brand
	}

	runes := []rune(replaced)
	if len(runes) > maxWindowTitleRunes {
		replaced = strings.TrimSpace(string(runes[:maxWindowTitleRunes]))
		if replaced == "" {
			return brand
		}
	}
	return replaced
}

func stripControlAndCollapseSpaces(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	prevSpace := false
	for _, r := range s {
		if r == '\r' || r == '\n' || r == '\t' {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		if unicode.IsControl(r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

func collapseDuplicateBrandTitle(title, brand string) string {
	if brand == "" {
		return title
	}
	// Collapse repeated `<brand> — <brand>`, `<brand> – <brand>`, or `<brand> - <brand>`
	// anywhere in the title (e.g. when both page prefix and product suffix are brand).
	quoted := regexp.QuoteMeta(brand)
	dupRe := regexp.MustCompile(`(?i)` + quoted + `\s*[—–-]\s*` + quoted)
	cur := title
	for {
		next := dupRe.ReplaceAllString(cur, brand)
		if next == cur {
			break
		}
		cur = next
	}
	return cur
}

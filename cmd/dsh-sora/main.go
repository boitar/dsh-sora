package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/boitar/dsh-sora/internal/config"
	"github.com/boitar/dsh-sora/internal/credentials"
	"github.com/boitar/dsh-sora/internal/harness"
	"github.com/boitar/dsh-sora/internal/proxy"
	"github.com/boitar/dsh-sora/internal/redacthelper"
	"github.com/boitar/dsh-sora/internal/rootfs"
	"github.com/boitar/dsh-sora/internal/singleinstance"
	"github.com/boitar/dsh-sora/internal/turbo"
	"github.com/boitar/dsh-sora/internal/webview"
	"github.com/egoist/mygo"
)

// filterDSHHomeArgs strips any --dsh-home / -dsh-home CLI flags so a relaunched
// process reads the newly persisted shell.json bootstrap pointer cleanly.
func filterDSHHomeArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--dsh-home" || arg == "-dsh-home" {
			// Skip the following value token if present.
			if i+1 < len(args) {
				i++
			}
			continue
		}
		if strings.HasPrefix(arg, "--dsh-home=") || strings.HasPrefix(arg, "-dsh-home=") {
			continue
		}
		out = append(out, arg)
	}
	return out
}

type dshHomeTransitionDeps struct {
	AppID             string
	CurrentDSHHome    string
	RawArgs           []string
	ResolveExecutable func() (string, error)
	SnapshotConfig    func(appID string) (config.ShellConfigSnapshot, error)
	SaveConfig        func(appID string, sc config.ShellConfig) error
	RestoreConfig     func(appID string, snap config.ShellConfigSnapshot) error
	MigrateDir        func(sourceDir, targetDir string) (proxy.MigrationStats, error)
	StopBackend       func() error
	RecoverBackend    func(stage string, cause error) error
	BeforeRelaunch    func()
	AfterRelaunch     func()
	StartReplacement  func(exePath string, args []string) (int, error)
	QuitApp           func()
	Logf              func(format string, args ...any)
}

// executeDSHHomeTransition runs the transactional switch/migrate lifecycle:
//  1. Validate replacement executable & capture pre-change shell.json snapshot before any mutation.
//  2. Stop backend -> optional data migration -> persist new shell.json.
//  3. Start replacement process; if starting fails, strictly roll back shell.json to its
//     exact pre-change state (restoring bytes or removing if previously absent) and recover backend.
func executeDSHHomeTransition(req proxy.DSHHomeApplyRequest, deps dshHomeTransitionDeps) error {
	logf := deps.Logf
	if logf == nil {
		logf = log.Printf
	}

	resolveExe := deps.ResolveExecutable
	if resolveExe == nil {
		resolveExe = os.Executable
	}
	snapshotCfg := deps.SnapshotConfig
	if snapshotCfg == nil {
		snapshotCfg = config.SnapshotShellConfig
	}
	saveCfg := deps.SaveConfig
	if saveCfg == nil {
		saveCfg = config.SaveShellConfig
	}
	restoreCfg := deps.RestoreConfig
	if restoreCfg == nil {
		restoreCfg = config.RestoreShellConfig
	}
	migrateDir := deps.MigrateDir
	if migrateDir == nil {
		migrateDir = proxy.MigrateDSHHomeDir
	}
	startReplacement := deps.StartReplacement
	if startReplacement == nil {
		startReplacement = func(exePath string, args []string) (int, error) {
			cmd := exec.Command(exePath, args...)
			if err := cmd.Start(); err != nil {
				return 0, err
			}
			pid := 0
			if cmd.Process != nil {
				pid = cmd.Process.Pid
			}
			return pid, nil
		}
	}

	// Step 1: Resolve and verify executable BEFORE touching backend or shell.json.
	exePath, exeErr := resolveExe()
	if exeErr != nil {
		logf("error: resolve executable before DSH_HOME %s: %v (shell.json untouched)", req.Mode, exeErr)
		return fmt.Errorf("resolve executable for relaunch: %w", exeErr)
	}
	exePath = strings.TrimSpace(exePath)
	if exePath == "" {
		err := errors.New("resolved executable path is empty")
		logf("error: %v (shell.json untouched)", err)
		return err
	}
	if fi, statErr := os.Stat(exePath); statErr != nil || fi.IsDir() {
		if statErr == nil {
			statErr = fmt.Errorf("resolved executable path %s is a directory", exePath)
		}
		logf("error: invalid executable %s before DSH_HOME %s: %v (shell.json untouched)", exePath, req.Mode, statErr)
		return fmt.Errorf("validate executable %s: %w", exePath, statErr)
	}

	// Step 2: Capture exact pre-change shell.json snapshot before any mutation.
	oldSnap, snapErr := snapshotCfg(deps.AppID)
	if snapErr != nil {
		logf("error: snapshot shell.json before DSH_HOME %s: %v (shell.json untouched)", req.Mode, snapErr)
		return fmt.Errorf("snapshot shell.json: %w", snapErr)
	}

	logf("starting DSH_HOME %s: %s -> %s", req.Mode, deps.CurrentDSHHome, req.TargetDir)

	if deps.StopBackend != nil {
		if stopErr := deps.StopBackend(); stopErr != nil {
			cause := fmt.Errorf("stop backend before %s: %w", req.Mode, stopErr)
			if deps.RecoverBackend != nil {
				if err := deps.RecoverBackend("stop", cause); err != nil {
					return err
				}
			}
			return cause
		}
	}

	recoverOriginal := func(stage string, cause error) error {
		if deps.RecoverBackend != nil {
			return deps.RecoverBackend(stage, cause)
		}
		return cause
	}

	if req.Mode == proxy.DSHHomeModeMigrate {
		stats, migErr := migrateDir(deps.CurrentDSHHome, req.TargetDir)
		if migErr != nil {
			return recoverOriginal("migrate", migErr)
		}
		logf("migrated %d files (%d bytes) to %s (backup preserved at %s)", stats.CopiedFiles, stats.CopiedBytes, req.TargetDir, deps.CurrentDSHHome)
	}

	nextShellCfg := config.ShellConfig{
		SchemaVersion: config.ShellConfigSchemaVersion,
		DSHHome:       req.TargetDir,
	}
	if oldSnap.Existed && len(oldSnap.Raw) > 0 {
		var prevCfg config.ShellConfig
		if json.Unmarshal(oldSnap.Raw, &prevCfg) == nil && config.IsValidWindowClosePolicy(prevCfg.WindowClosePolicy) {
			nextShellCfg.WindowClosePolicy = strings.TrimSpace(prevCfg.WindowClosePolicy)
		}
	}
	if saveErr := saveCfg(deps.AppID, nextShellCfg); saveErr != nil {
		if rbErr := restoreCfg(deps.AppID, oldSnap); rbErr != nil {
			logf("error: rollback shell.json after save failure: %v", rbErr)
		}
		return recoverOriginal("save-shell-config", saveErr)
	}

	if deps.BeforeRelaunch != nil {
		deps.BeforeRelaunch()
	}

	relaunchArgs := filterDSHHomeArgs(deps.RawArgs)
	pid, startErr := startReplacement(exePath, relaunchArgs)
	if startErr != nil {
		logf("error: relaunch %s failed: %v (rolling back shell.json)", exePath, startErr)
		if rbErr := restoreCfg(deps.AppID, oldSnap); rbErr != nil {
			logf("error: failed to roll back shell.json after relaunch failure: %v", rbErr)
		}
		_ = recoverOriginal("relaunch", startErr)
		return fmt.Errorf("relaunch %s: %w", exePath, startErr)
	}

	logf("relaunched %s (pid=%d) for new DSH_HOME=%s", exePath, pid, req.TargetDir)
	if deps.AfterRelaunch != nil {
		deps.AfterRelaunch()
	}
	if deps.QuitApp != nil {
		deps.QuitApp()
	}
	return nil
}

func buildOpenFileDialogOptions(parent *mygo.Window, spec proxy.PickFileSpec) mygo.OpenDialogOptions {
	var filters []mygo.FileFilter
	if len(spec.Extensions) > 0 {
		filters = []mygo.FileFilter{{
			Name:       spec.FilterName,
			Extensions: append([]string(nil), spec.Extensions...),
		}}
	}
	return mygo.OpenDialogOptions{
		Parent:    parent,
		Title:     spec.Title,
		Directory: false,
		Filters:   filters,
	}
}

type webviewTrayBridgeAdapter struct {
	ctrl *webview.TrayController
}

func (a webviewTrayBridgeAdapter) GetSettings() proxy.TraySettingsSnapshot {
	snap := a.ctrl.Snapshot()
	return proxy.TraySettingsSnapshot{
		Supported: snap.Supported,
		Policy:    snap.Policy,
		Status: proxy.TrayStatusPayload{
			ActiveTasks:      snap.Status.ActiveTasks,
			PendingApprovals: snap.Status.PendingApprovals,
			ActiveSchedules:  snap.Status.ActiveSchedules,
			Summary:          snap.Status.Summary,
		},
	}
}

func (a webviewTrayBridgeAdapter) SetPolicy(policy string) (proxy.TraySettingsSnapshot, error) {
	snap, err := a.ctrl.SetPolicy(policy)
	if err != nil {
		return proxy.TraySettingsSnapshot{}, err
	}
	return proxy.TraySettingsSnapshot{
		Supported: snap.Supported,
		Policy:    snap.Policy,
		Status: proxy.TrayStatusPayload{
			ActiveTasks:      snap.Status.ActiveTasks,
			PendingApprovals: snap.Status.PendingApprovals,
			ActiveSchedules:  snap.Status.ActiveSchedules,
			Summary:          snap.Status.Summary,
		},
	}, nil
}

func (a webviewTrayBridgeAdapter) UpdateStatus(status proxy.TrayStatusPayload) (proxy.TraySettingsSnapshot, error) {
	snap, err := a.ctrl.UpdateStatus(webview.TrayStatus{
		ActiveTasks:      status.ActiveTasks,
		PendingApprovals: status.PendingApprovals,
		ActiveSchedules:  status.ActiveSchedules,
		Summary:          status.Summary,
	})
	if err != nil {
		return proxy.TraySettingsSnapshot{}, err
	}
	return proxy.TraySettingsSnapshot{
		Supported: snap.Supported,
		Policy:    snap.Policy,
		Status: proxy.TrayStatusPayload{
			ActiveTasks:      snap.Status.ActiveTasks,
			PendingApprovals: snap.Status.PendingApprovals,
			ActiveSchedules:  snap.Status.ActiveSchedules,
			Summary:          snap.Status.Summary,
		},
	}, nil
}

func main() {
	// Internal stdio rootfs helper mode: exit before touching single-instance locks,
	// Cocoa/WebView/tray initialization, or local proxy setup so there is zero Dock
	// icon on macOS, zero console flash on Windows, and immediate exit on stdin EOF.
	if len(os.Args) >= 2 && os.Args[1] == "--internal-rootfs-helper" {
		os.Exit(rootfs.RunHelper(os.Args[2:], os.Stdin, os.Stdout))
	}
	if len(os.Args) >= 2 && os.Args[1] == "--internal-turbo-helper" {
		os.Exit(turbo.RunHelper(os.Args[2:], os.Stdin, os.Stdout))
	}
	if len(os.Args) >= 2 && os.Args[1] == "--internal-redact-helper" {
		os.Exit(redacthelper.RunHelper(os.Args[2:], os.Stdin, os.Stdout))
	}
	if len(os.Args) >= 2 && os.Args[1] == turbo.ExecTrampolineFlag {
		os.Exit(turbo.RunExecTrampoline(os.Args[2:]))
	}

	log.SetPrefix("[dsh-sora] ")
	log.SetFlags(log.LstdFlags)

	cfg, err := config.Load(os.Args[1:])
	if err != nil {
		log.Fatalf("load configuration: %v", err)
	}

	// Prepare WebView2 user-data directory & GPU/RDP flags strictly before any window is created.
	envSummary, err := webview.PrepareEnvironment(cfg)
	if err != nil {
		log.Printf("warning: prepare webview environment: %v", err)
	} else if envSummary.GPUDisabled {
		log.Printf("WebView GPU disabled (%s)", envSummary.GPUProbe.Reason)
	}

	var (
		focusMu sync.RWMutex
		focusFn func()
		mainWin *mygo.Window
	)

	// Acquire cross-platform single-instance lock; secondary launch wakes primary and exits cleanly.
	guard, err := singleinstance.Acquire(cfg.AppID, cfg.DSHHome, func() {
		focusMu.RLock()
		fn := focusFn
		focusMu.RUnlock()
		if fn != nil {
			fn()
		}
	})
	if errors.Is(err, singleinstance.ErrAlreadyRunning) {
		log.Printf("%s is already running; focused existing window.", cfg.AppName)
		os.Exit(0)
	}
	if err != nil {
		log.Fatalf("acquire single-instance lock: %v", err)
	}

	// Inspect first-run credential state BEFORE launching DSH, since DSH writes
	// internal `records.client-connection/browser-session` entries on startup.
	hasCredsAtBoot, _, credErr := credentials.HasAnyCredential(cfg.DSHHome, cfg.DefaultApiKeyEnv)
	if credErr != nil {
		log.Printf("warning: inspect credentials: %v", credErr)
	}

	startBackend := func(ctx context.Context, dshHome string) (*harness.Process, error) {
		// Unconditionally enforce strict fail-closed Go turbo helper mode in production (R2-B04).
		extraEnv := []string{"DSH_SORA_REQUIRE_TURBO_HELPER=1"}
		if exePath, exeErr := os.Executable(); exeErr == nil {
			if strings.TrimSpace(exePath) != "" {
				extraEnv = append(extraEnv, "DSH_SORA_TURBO_HELPER="+exePath)
			}
		}
		return harness.Start(ctx, harness.Options{
			DSHHome:       dshHome,
			RuntimeDir:    cfg.RuntimeDir,
			NodeBin:       cfg.NodeBin,
			DSHEntry:      cfg.DSHEntry,
			PatchFile:     cfg.PatchFile,
			PreferredPort: cfg.Port,
			StartTimeout:  35 * time.Second,
			ExtraEnv:      extraEnv,
			LogLine: func(stream, line string) {
				log.Printf("[dsh:%s] %s", stream, line)
			},
		})
	}

	bootCtx, cancelBoot := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancelBoot()

	var (
		procMu   sync.Mutex
		proc     *harness.Process
		proxySrv *proxy.Server
	)

	proc, err = startBackend(bootCtx, cfg.DSHHome)
	if err != nil {
		_ = guard.Close()
		log.Fatalf("start DSH backend: %v", err)
	}

	launchInfo := proc.Info()
	if cfg.RuntimeDir == "" && launchInfo.Discovery.RuntimeDir != "" {
		cfg.RuntimeDir = launchInfo.Discovery.RuntimeDir
	}

	manageDSHHome := func(req proxy.DSHHomeApplyRequest) error {
		// Give the HTTP 202 Accepted response a brief moment to flush to the WebView.
		time.Sleep(150 * time.Millisecond)

		var proxyClosedBeforeRelaunch bool
		return executeDSHHomeTransition(req, dshHomeTransitionDeps{
			AppID:          cfg.AppID,
			CurrentDSHHome: cfg.DSHHome,
			RawArgs:        os.Args[1:],
			StopBackend: func() error {
				procMu.Lock()
				activeProc := proc
				procMu.Unlock()
				if activeProc != nil {
					return activeProc.Stop()
				}
				return nil
			},
			RecoverBackend: func(stage string, cause error) error {
				if stage == "stop" {
					procMu.Lock()
					active := proc
					procMu.Unlock()
					if active != nil {
						select {
						case <-active.ExitCh():
						default:
							return cause
						} // Never run two backends on one home.
					}
				}
				log.Printf("error: DSH_HOME %s failed at %s: %v (shell.json preserved/rolled back; restarting original backend)", req.Mode, stage, cause)
				recCtx, recCancel := context.WithTimeout(context.Background(), 45*time.Second)
				defer recCancel()
				restarted, restartErr := startBackend(recCtx, cfg.DSHHome)
				if restartErr != nil {
					log.Printf("error: failed to restart original DSH backend after %s failure: %v", stage, restartErr)
					return cause
				}
				procMu.Lock()
				proc = restarted
				procMu.Unlock()
				info := restarted.Info()
				if proxySrv != nil && !proxyClosedBeforeRelaunch {
					if updErr := proxySrv.UpdateBackend(recCtx, info.BaseURL, info.TokenURL); updErr != nil {
						log.Printf("error: failed to rebind proxy backend after recovery: %v", updErr)
					}
				}
				return cause
			},
			BeforeRelaunch: func() {
				// Only free a fixed user-specified proxy port before launching the replacement;
				// ephemeral proxy ports and current-DSH_HOME single-instance locks do not collide
				// with the new target DSH_HOME, allowing live recovery if relaunch fails.
				if cfg.ProxyPort != 0 && proxySrv != nil {
					proxyClosedBeforeRelaunch = true
					shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					_ = proxySrv.Close(shutdownCtx)
					cancel()
				}
			},
			AfterRelaunch: func() {
				if err := guard.Close(); err != nil {
					log.Printf("warning: close single-instance guard after relaunch: %v", err)
				}
				if proxySrv != nil && !proxyClosedBeforeRelaunch {
					shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					_ = proxySrv.Close(shutdownCtx)
					cancel()
				}
			},
			QuitApp: func() {
				mygo.App.Quit()
			},
		})
	}

	initialClosePolicy, closePolicyErr := config.LoadWindowClosePolicy(cfg.AppID)
	if closePolicyErr != nil {
		log.Printf("warning: load window close policy: %v (defaulting to auto)", closePolicyErr)
		initialClosePolicy = config.WindowClosePolicyAuto
	}
	trayCtrl := webview.NewTrayController(cfg.AppName, initialClosePolicy, func(policy string) error {
		return config.SaveWindowClosePolicy(cfg.AppID, policy)
	})

	proxySrv, err = proxy.Start(bootCtx, proxy.Options{
		AppConfig:     cfg,
		BackendURL:    launchInfo.BaseURL,
		TokenURL:      launchInfo.TokenURL,
		PreferredPort: cfg.ProxyPort,
		ManageDSHHome: manageDSHHome,
		TrayBridge:    webviewTrayBridgeAdapter{ctrl: trayCtrl},
		PickDirectory: func(ctx context.Context, title string) (string, error) {
			if title == "" {
				title = "选择目录"
			}
			focusMu.RLock()
			parent := mainWin
			focusMu.RUnlock()
			paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
				Parent:    parent,
				Title:     title,
				Directory: true,
			})
			if err != nil {
				return "", err
			}
			if len(paths) == 0 {
				return "", nil
			}
			return paths[0], nil
		},
		PickFile: func(ctx context.Context, spec proxy.PickFileSpec) (string, error) {
			focusMu.RLock()
			parent := mainWin
			focusMu.RUnlock()
			paths, err := mygo.Dialog.Open(buildOpenFileDialogOptions(parent, spec))
			if err != nil {
				return "", err
			}
			if len(paths) == 0 {
				return "", nil
			}
			return paths[0], nil
		},
	})
	if err != nil {
		_ = proc.Stop()
		_ = guard.Close()
		log.Fatalf("start local auth proxy: %v", err)
	}

	startURL := proxySrv.BaseURL() + "/"
	if cfg.OpenSetup || !hasCredsAtBoot {
		startURL = proxySrv.SetupURL()
	}

	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = proxySrv.Close(shutdownCtx)
			procMu.Lock()
			activeProc := proc
			procMu.Unlock()
			if activeProc != nil {
				_ = activeProc.Stop()
			}
			_ = guard.Close()
		})
	}
	defer cleanup()

	// Graceful cleanup on OS termination signals.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		cleanup()
		mygo.App.Quit()
	}()

	log.Printf("serving %s via loopback proxy at %s", cfg.AppName, startURL)
	if err := webview.Run(webview.RunOptions{
		Config:         cfg,
		StartURL:       startURL,
		OnCleanup:      cleanup,
		TrayController: trayCtrl,
		OnWindowReady: func(fn func(), win *mygo.Window) {
			focusMu.Lock()
			focusFn = fn
			mainWin = win
			focusMu.Unlock()
		},
	}); err != nil {
		cleanup()
		fmt.Fprintf(os.Stderr, "%s exited with error: %v\n", cfg.AppName, err)
		os.Exit(1)
	}
}

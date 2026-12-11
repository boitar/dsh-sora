package main

import (
	"context"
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
	"github.com/boitar/dsh-sora/internal/singleinstance"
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

func main() {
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
		return harness.Start(ctx, harness.Options{
			DSHHome:       dshHome,
			RuntimeDir:    cfg.RuntimeDir,
			NodeBin:       cfg.NodeBin,
			DSHEntry:      cfg.DSHEntry,
			PatchFile:     cfg.PatchFile,
			PreferredPort: cfg.Port,
			StartTimeout:  35 * time.Second,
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

		log.Printf("starting DSH_HOME %s: %s -> %s", req.Mode, cfg.DSHHome, req.TargetDir)

		procMu.Lock()
		activeProc := proc
		procMu.Unlock()
		if activeProc != nil {
			if stopErr := activeProc.Stop(); stopErr != nil {
				log.Printf("warning: stop DSH backend before %s: %v", req.Mode, stopErr)
			}
		}

		recoverBackend := func(stage string, cause error) error {
			log.Printf("error: DSH_HOME %s failed at %s: %v (preserving shell.json and restarting original backend)", req.Mode, stage, cause)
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
			if proxySrv != nil {
				if updErr := proxySrv.UpdateBackend(recCtx, info.BaseURL, info.TokenURL); updErr != nil {
					log.Printf("error: failed to rebind proxy backend after recovery: %v", updErr)
				}
			}
			return cause
		}

		if req.Mode == proxy.DSHHomeModeMigrate {
			stats, migErr := proxy.MigrateDSHHomeDir(cfg.DSHHome, req.TargetDir)
			if migErr != nil {
				return recoverBackend("migrate", migErr)
			}
			log.Printf("migrated %d files (%d bytes) to %s (backup preserved at %s)", stats.CopiedFiles, stats.CopiedBytes, req.TargetDir, cfg.DSHHome)
		}

		if saveErr := config.SaveShellConfig(cfg.AppID, config.ShellConfig{
			SchemaVersion: config.ShellConfigSchemaVersion,
			DSHHome:       req.TargetDir,
		}); saveErr != nil {
			return recoverBackend("save-shell-config", saveErr)
		}

		// Release single-instance lock & proxy before launching the replacement process.
		if err := guard.Close(); err != nil {
			log.Printf("warning: close single-instance guard before relaunch: %v", err)
		}
		if proxySrv != nil {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = proxySrv.Close(shutdownCtx)
			cancel()
		}

		exe, exeErr := os.Executable()
		if exeErr != nil {
			log.Printf("error: resolve executable for relaunch: %v", exeErr)
			mygo.App.Quit()
			return exeErr
		}
		relaunchArgs := filterDSHHomeArgs(os.Args[1:])
		cmd := exec.Command(exe, relaunchArgs...)
		if startErr := cmd.Start(); startErr != nil {
			log.Printf("error: relaunch %s failed: %v", exe, startErr)
		} else {
			log.Printf("relaunched %s (pid=%d) for new DSH_HOME=%s", exe, cmd.Process.Pid, req.TargetDir)
		}
		mygo.App.Quit()
		return nil
	}

	proxySrv, err = proxy.Start(bootCtx, proxy.Options{
		AppConfig:     cfg,
		BackendURL:    launchInfo.BaseURL,
		TokenURL:      launchInfo.TokenURL,
		PreferredPort: cfg.ProxyPort,
		ManageDSHHome: manageDSHHome,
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
		Config:    cfg,
		StartURL:  startURL,
		OnCleanup: cleanup,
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

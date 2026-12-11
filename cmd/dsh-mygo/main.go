package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/dsh-mygo/dsh-mygo/internal/config"
	"github.com/dsh-mygo/dsh-mygo/internal/credentials"
	"github.com/dsh-mygo/dsh-mygo/internal/harness"
	"github.com/dsh-mygo/dsh-mygo/internal/proxy"
	"github.com/dsh-mygo/dsh-mygo/internal/singleinstance"
	"github.com/dsh-mygo/dsh-mygo/internal/webview"
	"github.com/egoist/mygo"
)

func main() {
	log.SetPrefix("[dsh-mygo] ")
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

	bootCtx, cancelBoot := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancelBoot()

	proc, err := harness.Start(bootCtx, harness.Options{
		DSHHome:       cfg.DSHHome,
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
	if err != nil {
		_ = guard.Close()
		log.Fatalf("start DSH backend: %v", err)
	}

	launchInfo := proc.Info()
	if cfg.RuntimeDir == "" && launchInfo.Discovery.RuntimeDir != "" {
		cfg.RuntimeDir = launchInfo.Discovery.RuntimeDir
	}
	proxySrv, err := proxy.Start(bootCtx, proxy.Options{
		AppConfig:     cfg,
		BackendURL:    launchInfo.BaseURL,
		TokenURL:      launchInfo.TokenURL,
		PreferredPort: cfg.ProxyPort,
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
			_ = proc.Stop()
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

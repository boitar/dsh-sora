package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/boitar/dsh-sora/internal/config"
	"github.com/boitar/dsh-sora/internal/proxy"
)

func TestFilterDSHHomeArgs(t *testing.T) {
	in := []string{"--port", "4000", "--dsh-home", "/old/dsh", "--open-setup", "--dsh-home=/other", "-dsh-home", "/x", "-dsh-home=/y", "--disable-gpu"}
	got := filterDSHHomeArgs(in)
	want := []string{"--port", "4000", "--open-setup", "--disable-gpu"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("filterDSHHomeArgs() = %v, want %v", got, want)
	}
}

func setupIsolatedUserConfigEnv(t *testing.T) string {
	t.Helper()
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(fakeHome, ".config"))
	t.Setenv("AppData", filepath.Join(fakeHome, "AppData", "Roaming"))
	return fakeHome
}

func TestExecuteDSHHomeTransitionResolveExecutableFailureLeavesShellConfigUntouched(t *testing.T) {
	setupIsolatedUserConfigEnv(t)

	appID := "io.github.dsh-sora.test.exe-fail"
	origHome := filepath.Join(t.TempDir(), "orig-dsh")
	targetHome := filepath.Join(t.TempDir(), "new-dsh")
	if err := config.SaveShellConfig(appID, config.ShellConfig{DSHHome: origHome}); err != nil {
		t.Fatalf("seed shell.json: %v", err)
	}
	cfgPath, err := config.ShellConfigPath(appID)
	if err != nil {
		t.Fatalf("ShellConfigPath: %v", err)
	}
	beforeBytes, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read before shell.json: %v", err)
	}

	stopCalled := false
	quitCalled := false
	startCalled := false
	err = executeDSHHomeTransition(proxy.DSHHomeApplyRequest{
		TargetDir: targetHome,
		Mode:      proxy.DSHHomeModeSwitch,
	}, dshHomeTransitionDeps{
		AppID:          appID,
		CurrentDSHHome: origHome,
		ResolveExecutable: func() (string, error) {
			return "", errors.New("executable vanished")
		},
		StopBackend: func() error {
			stopCalled = true
			return nil
		},
		StartReplacement: func(string, []string) (int, error) {
			startCalled = true
			return 0, nil
		},
		QuitApp: func() {
			quitCalled = true
		},
		Logf: func(string, ...any) {},
	})
	if err == nil {
		t.Fatalf("expected error when ResolveExecutable fails")
	}
	if stopCalled || startCalled || quitCalled {
		t.Fatalf("expected stop=%v start=%v quit=%v all false", stopCalled, startCalled, quitCalled)
	}
	afterBytes, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read after shell.json: %v", err)
	}
	if !bytes.Equal(beforeBytes, afterBytes) {
		t.Fatalf("shell.json changed despite ResolveExecutable failure:\nbefore: %s\nafter:  %s", beforeBytes, afterBytes)
	}
}

func TestExecuteDSHHomeTransitionRelaunchFailureRollsBackExistingShellConfig(t *testing.T) {
	setupIsolatedUserConfigEnv(t)

	appID := "io.github.dsh-sora.test.rollback-existing"
	origHome := filepath.Join(t.TempDir(), "orig-dsh")
	targetHome := filepath.Join(t.TempDir(), "new-dsh")
	if err := config.SaveShellConfig(appID, config.ShellConfig{DSHHome: origHome}); err != nil {
		t.Fatalf("seed shell.json: %v", err)
	}
	cfgPath, err := config.ShellConfigPath(appID)
	if err != nil {
		t.Fatalf("ShellConfigPath: %v", err)
	}
	beforeBytes, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read before shell.json: %v", err)
	}

	fakeExe := filepath.Join(t.TempDir(), "dsh-sora-fake")
	if err := os.WriteFile(fakeExe, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatalf("write fakeExe: %v", err)
	}

	var recoveredStage string
	quitCalled := false
	savedTargetSeen := false

	err = executeDSHHomeTransition(proxy.DSHHomeApplyRequest{
		TargetDir: targetHome,
		Mode:      proxy.DSHHomeModeSwitch,
	}, dshHomeTransitionDeps{
		AppID:          appID,
		CurrentDSHHome: origHome,
		RawArgs:        []string{"--dsh-home", origHome, "--port", "4200"},
		ResolveExecutable: func() (string, error) {
			return fakeExe, nil
		},
		StartReplacement: func(exePath string, args []string) (int, error) {
			// Verify shell.json was written to targetHome right before StartReplacement
			cur, ok, loadErr := config.LoadShellConfig(appID)
			if loadErr == nil && ok && cur.DSHHome == targetHome {
				savedTargetSeen = true
			}
			return 0, errors.New("fork/exec permission denied")
		},
		RecoverBackend: func(stage string, cause error) error {
			recoveredStage = stage
			return cause
		},
		QuitApp: func() {
			quitCalled = true
		},
		Logf: func(string, ...any) {},
	})
	if err == nil {
		t.Fatalf("expected error when StartReplacement fails")
	}
	if !savedTargetSeen {
		t.Fatalf("expected new shell.json to be written prior to StartReplacement")
	}
	if recoveredStage != "relaunch" {
		t.Fatalf("recoveredStage = %q, want %q", recoveredStage, "relaunch")
	}
	if quitCalled {
		t.Fatalf("QuitApp must not be called when StartReplacement fails")
	}

	afterBytes, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read after shell.json: %v", err)
	}
	if !bytes.Equal(beforeBytes, afterBytes) {
		t.Fatalf("shell.json was not rolled back to exact original bytes:\nbefore: %s\nafter:  %s", beforeBytes, afterBytes)
	}
}

func TestExecuteDSHHomeTransitionRelaunchFailureRemovesPreviouslyAbsentShellConfig(t *testing.T) {
	setupIsolatedUserConfigEnv(t)

	appID := "io.github.dsh-sora.test.rollback-absent"
	origHome := filepath.Join(t.TempDir(), "orig-dsh")
	targetHome := filepath.Join(t.TempDir(), "new-dsh")
	cfgPath, err := config.ShellConfigPath(appID)
	if err != nil {
		t.Fatalf("ShellConfigPath: %v", err)
	}
	if _, err := os.Lstat(cfgPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected shell.json absent initially, err=%v", err)
	}

	fakeExe := filepath.Join(t.TempDir(), "dsh-sora-fake")
	if err := os.WriteFile(fakeExe, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatalf("write fakeExe: %v", err)
	}

	quitCalled := false
	err = executeDSHHomeTransition(proxy.DSHHomeApplyRequest{
		TargetDir: targetHome,
		Mode:      proxy.DSHHomeModeSwitch,
	}, dshHomeTransitionDeps{
		AppID:          appID,
		CurrentDSHHome: origHome,
		ResolveExecutable: func() (string, error) {
			return fakeExe, nil
		},
		StartReplacement: func(string, []string) (int, error) {
			return 0, errors.New("spawn failed")
		},
		QuitApp: func() {
			quitCalled = true
		},
		Logf: func(string, ...any) {},
	})
	if err == nil {
		t.Fatalf("expected error when StartReplacement fails")
	}
	if quitCalled {
		t.Fatalf("QuitApp must not be called when StartReplacement fails")
	}
	if _, statErr := os.Lstat(cfgPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected previously absent shell.json to be removed on rollback, statErr=%v", statErr)
	}
}

func TestExecuteDSHHomeTransitionSuccessPersistsAndQuits(t *testing.T) {
	setupIsolatedUserConfigEnv(t)

	appID := "io.github.dsh-sora.test.success"
	origHome := filepath.Join(t.TempDir(), "orig-dsh")
	targetHome := filepath.Join(t.TempDir(), "new-dsh")
	fakeExe := filepath.Join(t.TempDir(), "dsh-sora-fake")
	if err := os.WriteFile(fakeExe, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatalf("write fakeExe: %v", err)
	}

	var gotArgs []string
	afterCalled := false
	quitCalled := false

	err := executeDSHHomeTransition(proxy.DSHHomeApplyRequest{
		TargetDir: targetHome,
		Mode:      proxy.DSHHomeModeSwitch,
	}, dshHomeTransitionDeps{
		AppID:          appID,
		CurrentDSHHome: origHome,
		RawArgs:        []string{"--dsh-home", origHome, "--port", "4321"},
		ResolveExecutable: func() (string, error) {
			return fakeExe, nil
		},
		StartReplacement: func(exePath string, args []string) (int, error) {
			gotArgs = args
			return 4242, nil
		},
		AfterRelaunch: func() {
			afterCalled = true
		},
		QuitApp: func() {
			quitCalled = true
		},
		Logf: func(string, ...any) {},
	})
	if err != nil {
		t.Fatalf("executeDSHHomeTransition success path error = %v", err)
	}
	if !afterCalled || !quitCalled {
		t.Fatalf("expected afterCalled=%v quitCalled=%v both true", afterCalled, quitCalled)
	}
	if !reflect.DeepEqual(gotArgs, []string{"--port", "4321"}) {
		t.Fatalf("replacement args = %v, want [--port 4321]", gotArgs)
	}
	loaded, ok, err := config.LoadShellConfig(appID)
	if err != nil || !ok || loaded.DSHHome != targetHome {
		t.Fatalf("loaded shell.json = (%+v, %v, %v), want %q", loaded, ok, err, targetHome)
	}
}

func TestStopFailureBlocksMigration(t *testing.T) {
	setupIsolatedUserConfigEnv(t)
	id := "io.github.dsh-sora.stop"
	home := t.TempDir()
	if err := config.SaveShellConfig(id, config.ShellConfig{DSHHome: home}); err != nil {
		t.Fatal(err)
	}
	path, _ := config.ShellConfigPath(id)
	before, _ := os.ReadFile(path)
	failure := errors.New("stop timeout")
	recovered := false
	err := executeDSHHomeTransition(proxy.DSHHomeApplyRequest{Mode: proxy.DSHHomeModeMigrate, TargetDir: t.TempDir()}, dshHomeTransitionDeps{
		AppID: id, CurrentDSHHome: home, StopBackend: func() error { return failure },
		RecoverBackend: func(stage string, cause error) error { recovered = stage == "stop"; return nil },
		MigrateDir: func(string, string) (proxy.MigrationStats, error) {
			t.Fatal("migration attempted")
			return proxy.MigrationStats{}, nil
		},
		StartReplacement: func(string, []string) (int, error) { t.Fatal("relaunched"); return 0, nil },
	})
	after, _ := os.ReadFile(path)
	if !errors.Is(err, failure) || !recovered || len(before) == 0 || !bytes.Equal(before, after) {
		t.Fatal(err)
	}
}

func TestBuildOpenFileDialogOptionsMCPJSON(t *testing.T) {
	spec, ok := proxy.ResolvePickFileSpec(proxy.PickFilePurposeMCPJSON)
	if !ok {
		t.Fatalf("expected %q to resolve", proxy.PickFilePurposeMCPJSON)
	}
	opts := buildOpenFileDialogOptions(nil, spec)
	if opts.Directory {
		t.Fatalf("expected Directory=false for file picker")
	}
	if opts.Title != spec.Title || opts.Title == "" {
		t.Fatalf("unexpected dialog title: %q", opts.Title)
	}
	if len(opts.Filters) != 1 || !reflect.DeepEqual(opts.Filters[0].Extensions, []string{"json"}) {
		t.Fatalf("unexpected dialog filters: %+v", opts.Filters)
	}
}

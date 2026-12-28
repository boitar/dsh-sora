package config

import (
	"path/filepath"
	"testing"
)

func TestWindowClosePolicyPersistencePreservesDSHHome(t *testing.T) {
	origUserConfigDir := userConfigDirFunc
	cfgBase := t.TempDir()
	userConfigDirFunc = func() (string, error) { return cfgBase, nil }
	t.Cleanup(func() { userConfigDirFunc = origUserConfigDir })

	appID := "io.github.dsh-sora.test.tray-policy"

	// Default when shell.json is absent -> auto
	pol, err := LoadWindowClosePolicy(appID)
	if err != nil {
		t.Fatalf("LoadWindowClosePolicy(absent) error = %v", err)
	}
	if pol != WindowClosePolicyAuto {
		t.Fatalf("LoadWindowClosePolicy(absent) = %q, want %q", pol, WindowClosePolicyAuto)
	}

	// Seed DSHHome first, then save policy -> DSHHome must stay intact.
	customHome := filepath.Join(t.TempDir(), "my-dsh-home")
	if err := SaveShellConfig(appID, ShellConfig{DSHHome: customHome}); err != nil {
		t.Fatalf("SaveShellConfig error = %v", err)
	}

	for _, want := range []string{WindowClosePolicyAlways, WindowClosePolicyQuit, WindowClosePolicyAuto} {
		if err := SaveWindowClosePolicy(appID, want); err != nil {
			t.Fatalf("SaveWindowClosePolicy(%q) error = %v", want, err)
		}
		got, err := LoadWindowClosePolicy(appID)
		if err != nil {
			t.Fatalf("LoadWindowClosePolicy() error = %v", err)
		}
		if got != want {
			t.Fatalf("LoadWindowClosePolicy() = %q, want %q", got, want)
		}
		sc, ok, err := LoadShellConfig(appID)
		if err != nil || !ok {
			t.Fatalf("LoadShellConfig() = (%+v, %v, %v)", sc, ok, err)
		}
		if sc.DSHHome != customHome {
			t.Fatalf("DSHHome clobbered: got %q, want %q", sc.DSHHome, customHome)
		}
	}

	// Invalid policy values must be rejected without modifying shell.json.
	for _, bad := range []string{"", "hide", "minimize", "AUTO", "quit\n"} {
		if err := SaveWindowClosePolicy(appID, bad); err == nil {
			t.Fatalf("SaveWindowClosePolicy(%q) unexpectedly succeeded", bad)
		}
	}
}

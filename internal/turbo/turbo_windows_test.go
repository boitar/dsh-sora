//go:build windows

package turbo

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestIsPathWithinWindowsRoot(t *testing.T) {
	cases := []struct {
		root   string
		target string
		want   bool
	}{
		{`C:\Workspace`, `C:\Workspace`, true},
		{`C:\Workspace`, `c:\workspace\sub\dir`, true},
		{`C:\Workspace`, `C:\Workspace2\sub`, false},
		{`C:\Workspace\`, `C:\Workspace\pkg`, true},
		{`C:\Workspace`, `D:\Workspace\pkg`, false},
	}
	for _, tc := range cases {
		if got := isPathWithinWindowsRoot(tc.root, tc.target); got != tc.want {
			t.Fatalf("isPathWithinWindowsRoot(%q, %q) = %v, want %v", tc.root, tc.target, got, tc.want)
		}
	}
}

func TestOpenLockedWindowsDirBlocksRenameUntilClosed(t *testing.T) {
	ws := t.TempDir()
	sub := filepath.Join(ws, "locked-sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}

	hRoot, rootFinal, err := openLockedWindowsDir(ws)
	if err != nil {
		t.Fatalf("openLockedWindowsDir(root): %v", err)
	}
	defer windows.CloseHandle(hRoot)

	hSub, subFinal, err := openLockedWindowsDir(sub)
	if err != nil {
		t.Fatalf("openLockedWindowsDir(sub): %v", err)
	}
	if !isPathWithinWindowsRoot(rootFinal, subFinal) {
		_ = windows.CloseHandle(hSub)
		t.Fatalf("subFinal %q not within rootFinal %q", subFinal, rootFinal)
	}

	// While hSub is open without FILE_SHARE_DELETE, Windows kernel MUST block rename (B04).
	renamed := filepath.Join(ws, "renamed-sub")
	if err := os.Rename(sub, renamed); err == nil {
		_ = windows.CloseHandle(hSub)
		t.Fatalf("expected rename of locked directory to fail while handle is held without FILE_SHARE_DELETE")
	}

	if err := windows.CloseHandle(hSub); err != nil {
		t.Fatalf("close sub handle: %v", err)
	}
	if err := os.Rename(sub, renamed); err != nil {
		t.Fatalf("expected rename to succeed after releasing directory lock handle: %v", err)
	}
}

func TestWindowsJobObjectAtomicBindingExec(t *testing.T) {
	ws := t.TempDir()
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	whereExe := filepath.Join(sysRoot, "System32", "where.exe")
	if _, err := os.Stat(whereExe); err != nil {
		t.Skipf("where.exe not available at %s: %v", whereExe, err)
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	resp := srv.Handle(context.Background(), Request{
		ID:            "win-exec-1",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program:   whereExe,
			Args:      []string{"where.exe"},
			TimeoutMs: 5_000,
		}),
	})
	if !resp.OK {
		t.Fatalf("Windows atomic Job Object exec failed: %+v", resp.Error)
	}
	er := resp.Data.(*ExecResult)
	if er.ExitCode != 0 || !strings.Contains(strings.ToLower(er.Stdout), "where.exe") {
		t.Fatalf("unexpected Windows exec result: %+v", er)
	}
}

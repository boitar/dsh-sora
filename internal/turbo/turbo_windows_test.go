//go:build windows

package turbo

import (
	"context"
	"errors"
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

func TestOpenLockedWindowsDirBlocksRenameAndVerifiesIdentity(t *testing.T) {
	ws := t.TempDir()
	sub := filepath.Join(ws, "locked-sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}

	hRoot, rootFinal, rootFI, err := openLockedWindowsDir(ws)
	if err != nil {
		t.Fatalf("openLockedWindowsDir(root): %v", err)
	}
	defer windows.CloseHandle(hRoot)

	hSub, subFinal, subFI, err := openLockedWindowsDir(sub)
	if err != nil {
		t.Fatalf("openLockedWindowsDir(sub): %v", err)
	}
	if !isPathWithinWindowsRoot(rootFinal, subFinal) {
		_ = windows.CloseHandle(hSub)
		t.Fatalf("subFinal %q not within rootFinal %q", subFinal, rootFinal)
	}
	if sameWindowsFileIdentity(rootFI, subFI) {
		_ = windows.CloseHandle(hSub)
		t.Fatalf("distinct directories unexpectedly shared identical file index")
	}

	// While hSub is open with FILE_LIST_DIRECTORY and without FILE_SHARE_DELETE,
	// Windows kernel MUST block rename/delete (R2-B03).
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

func TestResolveWindowsExecutableAndEmptyEnvBlock(t *testing.T) {
	// R2-I04: Empty env MUST return double-NUL block []uint16{0, 0}, NEVER nil!
	emptyBlock := encodeWindowsEnvBlock(nil)
	if len(emptyBlock) != 2 || emptyBlock[0] != 0 || emptyBlock[1] != 0 {
		t.Fatalf("expected empty env block [0, 0], got %v", emptyBlock)
	}

	// R2-B03: Relative program resolves against dirFinal, NOT helper cwd;
	// bare command resolves ONLY from sanitized env PATH.
	dirFinal := t.TempDir()
	binDir := filepath.Join(dirFinal, "bin")
	pathDir := t.TempDir()
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	relExe := filepath.Join(binDir, "tool.exe")
	if err := os.WriteFile(relExe, []byte("MZ"), 0o600); err != nil {
		t.Fatal(err)
	}
	pathExe := filepath.Join(pathDir, "mycmd.exe")
	if err := os.WriteFile(pathExe, []byte("MZ"), 0o600); err != nil {
		t.Fatal(err)
	}

	gotRel, err := resolveWindowsExecutable("./bin/tool.exe", dirFinal, nil)
	if err != nil || !strings.EqualFold(gotRel, relExe) {
		t.Fatalf("expected relative executable resolved to %q, got %q (err=%v)", relExe, gotRel, err)
	}
	gotPath, err := resolveWindowsExecutable("mycmd", dirFinal, []string{"PATH=" + pathDir, "PATHEXT=.EXE"})
	if err != nil || !strings.EqualFold(gotPath, pathExe) {
		t.Fatalf("expected PATH executable resolved to %q, got %q (err=%v)", pathExe, gotPath, err)
	}
	if _, err := resolveWindowsExecutable("mycmd", dirFinal, nil); err == nil {
		t.Fatalf("expected bare command with empty sanitized PATH to fail closed")
	}

	// Blocking-02 & B01: Reject drive-relative `C:foo.exe`, root-relative `\foo.exe`,
	// device namespaces, and all/malformed UNC paths (`\\i\..\c$`, `\\..\..\a`, `\\server`, `\\server\share\a.exe`)!
	for _, badProg := range []string{
		`C:foo.exe`,
		`\foo.exe`,
		`\\i\..\c$`,
		`\\..\..\a`,
		`\\server`,
		`\\server\share\cmd.exe`,
		`\\?\C:\Windows\System32\cmd.exe`,
		`\\.\pipe\evil`,
	} {
		if _, err := resolveWindowsExecutable(badProg, dirFinal, []string{"PATH=" + pathDir}); err == nil {
			t.Fatalf("expected invalid/UNC path %q to be rejected fail-closed", badProg)
		} else {
			var pe *ProtoError
			if !errors.As(err, &pe) || pe.Code != CodeInvalidPath {
				t.Fatalf("expected INVALID_PATH for %q, got %v", badProg, err)
			}
		}
	}

	// Place a decoy executable in helper cwd and put "." and malformed UNC BEFORE pathDir in PATH:
	// resolveWindowsExecutable MUST skip "." & UNC entries and resolve ONLY the absolute pathDir entry!
	helperCwd := t.TempDir()
	origWd, err := os.Getwd()
	if err != nil {
		t.Fatalf("os.Getwd failed: %v", err)
	}
	if err := os.Chdir(helperCwd); err != nil {
		t.Fatalf("os.Chdir(%q) failed: %v", helperCwd, err)
	}
	defer func() {
		if chErr := os.Chdir(origWd); chErr != nil {
			t.Errorf("restore cwd %q failed: %v", origWd, chErr)
		}
	}()
	decoy := filepath.Join(helperCwd, "mycmd.exe")
	if err := os.WriteFile(decoy, []byte("DECOY"), 0o600); err != nil {
		t.Fatalf("write decoy executable failed: %v", err)
	}
	gotSafe, rerr := resolveWindowsExecutable(
		"mycmd",
		dirFinal,
		[]string{`PATH=.;\\i\..\c$;\\..\..\a;` + pathDir, `PATHEXT=.EXE;..\BAD;.CMD`},
	)
	if rerr != nil || !strings.EqualFold(gotSafe, pathExe) {
		t.Fatalf("relative/UNC PATH entries must be skipped: got %q (want %q, err=%v)", gotSafe, pathExe, rerr)
	}
	// Only "." and malformed UNC in PATH -> MUST fail closed (never resolve helper cwd decoy!)
	if gotDotOnly, dotErr := resolveWindowsExecutable("mycmd", dirFinal, []string{`PATH=.;\\i\..\c$`}); dotErr == nil {
		t.Fatalf("expected PATH with only '.'/UNC to fail closed, resolved %q", gotDotOnly)
	}

	// Verify PATHEXT validation drops unsafe segments containing separators/spaces/wildcards.
	exts := parseWindowsPathExts([]string{`PATHEXT=.EXE;bad;..\evil;.BAT;.C M D;.CMD`})
	if len(exts) != 3 || exts[0] != ".EXE" || exts[1] != ".BAT" || exts[2] != ".CMD" {
		t.Fatalf("unexpected sanitized PATHEXT: %v", exts)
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

	// Verify IsProcessInJob confirms atomic Job Object membership for the actual spawned child (Test #9).
	started, err := startPinnedExecProcess(
		context.Background(),
		ws,
		"",
		whereExe,
		[]string{"where.exe"},
		[]string{"SystemRoot=" + sysRoot, "PATH=" + filepath.Join(sysRoot, "System32")},
	)
	if err != nil {
		t.Fatalf("startPinnedExecProcess failed: %v", err)
	}
	defer func() {
		_ = started.stdoutR.Close()
		_ = started.stderrR.Close()
		started.close()
	}()
	if started.inspectJobMembership == nil {
		t.Fatalf("expected inspectJobMembership hook on Windows")
	}
	inJob, jerr := started.inspectJobMembership()
	if jerr != nil || !inJob {
		t.Fatalf("expected spawned child to be bound to Job Object (IsProcessInJob), got inJob=%v err=%v", inJob, jerr)
	}
	exitCode, werr := started.wait()
	if werr != nil || exitCode != 0 {
		t.Fatalf("direct startPinnedExecProcess wait failed: exit=%d err=%v", exitCode, werr)
	}
	if err := started.stdoutR.Close(); err != nil {
		t.Fatalf("close stdoutR: %v", err)
	}
	if err := started.stderrR.Close(); err != nil {
		t.Fatalf("close stderrR: %v", err)
	}
	started.close()
	// After close(), job membership handle must be cleared (no handle leak).
	if afterJob, _ := started.inspectJobMembership(); afterJob {
		t.Fatalf("expected job/process handles to be cleared after started.close()")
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

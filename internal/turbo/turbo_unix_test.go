//go:build !windows

package turbo

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func waitForFile(t *testing.T, path string, timeout time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(path)
		if err == nil && len(strings.TrimSpace(string(b))) > 0 {
			return strings.TrimSpace(string(b))
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for ready marker file %s", path)
	return ""
}

func TestWorkspaceRootTrailingWhitespacePreservedUnix(t *testing.T) {
	// Verify valid Unix directory names with trailing whitespace are preserved (B05).
	ws := filepath.Join(t.TempDir(), "ws-trailing-space ")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "hello.txt"), []byte("trailing space ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	resp := srv.Handle(context.Background(), Request{
		ID:            "ws-space",
		Op:            "read_slices",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ReadSlicesPayload{Requests: []ReadSliceSpec{{Path: "hello.txt"}}}),
	})
	if !resp.OK {
		t.Fatalf("read_slices on trailing-space workspaceRoot failed: %+v", resp.Error)
	}
	rs := resp.Data.(*ReadSlicesResult)
	if len(rs.Slices) != 1 || !rs.Slices[0].OK || !strings.Contains(rs.Slices[0].Content, "trailing space ok") {
		t.Fatalf("unexpected slice result: %+v", rs.Slices)
	}
}

func TestExecEnvScrubbingSubpathAndTrampolineCwdBinding(t *testing.T) {
	ws := t.TempDir()
	sub := filepath.Join(ws, "sub")
	outside := t.TempDir()
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(ws, "escape-sub")); err != nil {
		t.Fatal(err)
	}

	t.Setenv("DSH_TEST_INTERNAL", "must_not_leak")
	t.Setenv("dsh_lower_var", "must_not_leak")
	t.Setenv("MY_API_KEY", "must_not_leak")
	t.Setenv("DB_PASSWORD", "must_not_leak")
	t.Setenv("APP_SECRET", "must_not_leak")
	t.Setenv("AUTH_TOKEN", "must_not_leak")
	t.Setenv("TURBO_SAFE_KEEP", "kept_parent_val")

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})

	// 1. Symlink subpath escape rejected.
	bad := srv.Handle(context.Background(), Request{
		ID:            "e-bad",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ExecPayload{Program: "/usr/bin/env", Subpath: "escape-sub"}),
	})
	if bad.OK || bad.Error == nil || bad.Error.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED for symlink subpath, got %+v", bad)
	}

	// 2. Explicit sensitive env key rejected fail-closed (I01).
	badEnv := srv.Handle(context.Background(), Request{
		ID:            "e-bad-env",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program: "/usr/bin/env",
			Subpath: "sub",
			Env:     map[string]string{"DSH_INJECT": "nope"},
		}),
	})
	if badEnv.OK || badEnv.Error == nil || badEnv.Error.Code != CodeInvalidRequest {
		t.Fatalf("expected INVALID_REQUEST for explicit DSH_* env, got %+v", badEnv)
	}

	// 3. Direct execution via fd-pinned trampoline strips sensitive env and honors verified cwd (B04).
	resp := srv.Handle(context.Background(), Request{
		ID:            "e-ok",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program: "/usr/bin/env",
			Subpath: "sub",
			Env:     map[string]string{"EXPLICIT_SAFE": "explicit_val"},
		}),
	})
	if !resp.OK {
		t.Fatalf("exec failed: %+v", resp.Error)
	}
	er := resp.Data.(*ExecResult)
	if er.ExitCode != 0 {
		t.Fatalf("expected exit 0, got %d (stderr=%q)", er.ExitCode, er.Stderr)
	}
	for _, forbidden := range []string{
		"DSH_TEST_INTERNAL=",
		"dsh_lower_var=",
		"MY_API_KEY=",
		"DB_PASSWORD=",
		"APP_SECRET=",
		"AUTH_TOKEN=",
		"must_not_leak",
	} {
		if strings.Contains(er.Stdout, forbidden) {
			t.Fatalf("sensitive env leaked to child: %s", forbidden)
		}
	}
	if !strings.Contains(er.Stdout, "TURBO_SAFE_KEEP=kept_parent_val") {
		t.Fatalf("expected safe parent env preserved, got stdout:\n%s", er.Stdout)
	}
	if !strings.Contains(er.Stdout, "EXPLICIT_SAFE=explicit_val") {
		t.Fatalf("expected explicit env present, got stdout:\n%s", er.Stdout)
	}

	// 4. Verify physical working directory matches pinned subpath via trampoline unix.Fchdir (B04).
	pwdResp := srv.Handle(context.Background(), Request{
		ID:            "e-pwd",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program: "/bin/pwd",
			Args:    []string{"-P"},
			Subpath: "sub",
		}),
	})
	if !pwdResp.OK {
		t.Fatalf("pwd exec failed: %+v", pwdResp.Error)
	}
	realSub, err := filepath.EvalSymlinks(sub)
	if err != nil {
		t.Fatal(err)
	}
	gotPwd := strings.TrimSpace(pwdResp.Data.(*ExecResult).Stdout)
	if gotPwd != realSub {
		t.Fatalf("trampoline fchdir cwd mismatch: got %q, want %q", gotPwd, realSub)
	}

	// 5. Missing executable propagates launch error cleanly via CLOEXEC errFD pipe.
	notFound := srv.Handle(context.Background(), Request{
		ID:            "e-missing",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program: "definitely-nonexistent-turbo-binary-xyz",
		}),
	})
	if notFound.OK || notFound.Error == nil || notFound.Error.Code != CodeExecFailed {
		t.Fatalf("expected EXEC_FAILED for missing binary, got %+v", notFound)
	}
}

func TestExecTrampolineFdSurvivesPathSwapRace(t *testing.T) {
	// B04 proof: once pinned dirFile fd is opened, renaming the original directory
	// and replacing its path with a symlink to `outside` CANNOT redirect the
	// trampoline's unix.Fchdir(cwdFD) into `outside`!
	ws := t.TempDir()
	sub := filepath.Join(ws, "target")
	moved := filepath.Join(ws, "moved-target")
	outside := t.TempDir()
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "inside.marker"), []byte("INSIDE"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "outside.marker"), []byte("OUTSIDE"), 0o600); err != nil {
		t.Fatal(err)
	}

	pinned, err := openPinnedWorkspace(ws, "target")
	if err != nil {
		t.Fatalf("openPinnedWorkspace: %v", err)
	}
	dirFile, err := pinned.Open(".")
	_ = pinned.Close()
	if err != nil {
		t.Fatalf("pinned.Open(.): %v", err)
	}
	defer dirFile.Close()

	// Simulate an attacker swapping `ws/target` -> symlink to `outside` AFTER pin open!
	if err := os.Rename(sub, moved); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, sub); err != nil {
		t.Fatal(err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer errR.Close()
	outR, outW, err := os.Pipe()
	if err != nil {
		_ = errW.Close()
		t.Fatal(err)
	}
	defer outR.Close()

	proc, err := os.StartProcess(
		exe,
		[]string{exe, ExecTrampolineFlag, "--cwd-fd", "3", "--err-fd", "4", "--", "/bin/cat", "inside.marker"},
		&os.ProcAttr{
			Files: []*os.File{os.Stdin, outW, outW, dirFile, errW},
		},
	)
	_ = errW.Close()
	_ = outW.Close()
	if err != nil {
		t.Fatalf("start trampoline: %v", err)
	}
	outBytes, _ := io.ReadAll(outR)
	errBytes, _ := io.ReadAll(errR)
	st, err := proc.Wait()
	if err != nil {
		t.Fatalf("wait trampoline: %v", err)
	}
	if !st.Success() || strings.TrimSpace(string(outBytes)) != "INSIDE" {
		t.Fatalf("expected trampoline fchdir to read INSIDE despite path swap, status=%v out=%q err=%q", st, string(outBytes), string(errBytes))
	}

	// R2-I02: Verify trampoline rejects non-exact / reordered arguments fail-closed!
	badCases := [][]string{
		{"--cwd-fd=3", "--err-fd=4", "--", "/bin/true"},
		{"--err-fd", "4", "--cwd-fd", "3", "--", "/bin/true"},
		{"--cwd-fd", "5", "--err-fd", "4", "--", "/bin/true"},
		{"--cwd-fd", "3", "--err-fd", "4", "--extra", "--", "/bin/true"},
	}
	for _, badArgs := range badCases {
		if code := RunExecTrampoline(badArgs); code != 127 {
			t.Fatalf("expected RunExecTrampoline(%v) to return 127, got %d", badArgs, code)
		}
	}
}

func TestExecRespectsGlobalWorkerGate(t *testing.T) {
	// R2-B05: With MaxParallel=1, two concurrent exec jobs MUST serialize via workerGate!
	ws := t.TempDir()
	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 1})

	start := time.Now()
	done := make(chan Response, 2)
	for i := 0; i < 2; i++ {
		id := "gate-" + strconv.Itoa(i)
		go func(reqID string) {
			done <- srv.Handle(context.Background(), Request{
				ID:            reqID,
				Op:            "exec",
				WorkspaceRoot: ws,
				Payload: mustJSON(t, ExecPayload{
					Program:   "/bin/sleep",
					Args:      []string{"0.12"},
					TimeoutMs: 5000,
				}),
			})
		}(id)
	}
	r1 := <-done
	r2 := <-done
	elapsed := time.Since(start)
	if !r1.OK || !r2.OK {
		t.Fatalf("expected both serialized execs to succeed, got r1=%+v r2=%+v", r1, r2)
	}
	if elapsed < 200*time.Millisecond {
		t.Fatalf("expected MaxParallel=1 workerGate to serialize two 120ms execs (>=200ms), got %s", elapsed)
	}
}

func TestExecOrphanGrandchildPipeReaping(t *testing.T) {
	ws := t.TempDir()
	pidFile := filepath.Join(ws, "grandchild.pid")
	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})

	// Direct child forks a 30s grandchild holding BOTH stdout and stderr open,
	// writes its PID atomically BEFORE exiting, prints parent_done, and exits immediately.
	script := `sleep 30 &
gpid=$!
printf '%s\n' "$gpid" > "` + pidFile + `.tmp"
mv "` + pidFile + `.tmp" "` + pidFile + `"
echo "parent_done"
exit 0`

	start := time.Now()
	resp := srv.Handle(context.Background(), Request{
		ID:            "orphan-1",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program:   "/bin/sh",
			Args:      []string{"-c", script},
			TimeoutMs: 10_000,
			GraceMs:   180,
		}),
	})
	elapsed := time.Since(start)
	if !resp.OK {
		t.Fatalf("orphan exec failed: %+v", resp.Error)
	}
	er := resp.Data.(*ExecResult)
	if elapsed >= time.Second {
		t.Fatalf("orphan grandchild pipe caused hang! elapsed=%s (want < 1s)", elapsed)
	}
	if er.ExitCode != 0 {
		t.Fatalf("expected parent exitCode=0, got %d", er.ExitCode)
	}
	if !strings.Contains(er.Stdout, "parent_done") {
		t.Fatalf("expected parent_done in stdout, got %q", er.Stdout)
	}
	if !er.OrphanReaped {
		t.Fatalf("expected OrphanReaped=true when grandchild held pipes open")
	}

	// Deterministic PID assertion — never silently skip on read/parse failure (N02).
	rawPid, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("failed to read grandchild pidFile %s: %v", pidFile, err)
	}
	gpid, err := strconv.Atoi(strings.TrimSpace(string(rawPid)))
	if err != nil || gpid <= 0 {
		t.Fatalf("failed to parse valid grandchild pid from %q: %v", string(rawPid), err)
	}

	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(gpid, 0); err != nil {
			return // Confirmed dead
		}
		time.Sleep(15 * time.Millisecond)
	}
	_ = syscall.Kill(gpid, syscall.SIGKILL)
	t.Fatalf("grandchild pid %d survived orphan reaping!", gpid)
}

func TestServeLoopCancelDuplicateIDAndStdinEOFCleanup(t *testing.T) {
	ws := t.TempDir()
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	loopDone := make(chan error, 1)
	go func() {
		loopDone <- srv.ServeLoop(stdinR, stdoutW)
		_ = stdoutW.Close()
	}()

	responses := make(chan Response, 16)
	go func() {
		scanner := bufio.NewScanner(stdoutR)
		for scanner.Scan() {
			var r Response
			if err := json.Unmarshal(scanner.Bytes(), &r); err == nil {
				responses <- r
			}
		}
		close(responses)
	}()

	writeReq := func(req Request) {
		b, _ := json.Marshal(req)
		b = append(b, '\n')
		if _, err := stdinW.Write(b); err != nil {
			t.Fatalf("write request: %v", err)
		}
	}

	// 1. Start slow exec that writes a deterministic ready marker (PID) before sleeping (N02).
	ready1 := filepath.Join(ws, "ready-1.pid")
	writeReq(Request{
		ID:            "slow-1",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program:   "/bin/sh",
			Args:      []string{"-c", `printf '%s\n' "$$" > "` + ready1 + `"; exec sleep 30`},
			TimeoutMs: 30_000,
		}),
	})
	slowPidStr := waitForFile(t, ready1, 2*time.Second)
	slowPid, err := strconv.Atoi(slowPidStr)
	if err != nil || slowPid <= 0 {
		t.Fatalf("invalid ready-1 pid %q: %v", slowPidStr, err)
	}

	// 2. While slow-1 is in-flight, sending duplicate ID MUST return DUPLICATE_ID (I12).
	writeReq(Request{
		ID:            "slow-1",
		Op:            "ping",
		WorkspaceRoot: ws,
	})
	select {
	case dupResp := <-responses:
		if dupResp.ID != "slow-1" || dupResp.OK || dupResp.Error == nil || dupResp.Error.Code != CodeDuplicateID {
			t.Fatalf("expected DUPLICATE_ID for active slow-1, got %+v", dupResp)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for DUPLICATE_ID response")
	}

	// 3. Cancel via priority cancel lane and confirm process termination.
	cancelStart := time.Now()
	writeReq(Request{
		ID:      "cancel-1",
		Op:      "cancel",
		Payload: mustJSON(t, CancelPayload{TargetID: "slow-1"}),
	})

	gotCancelAck := false
	gotSlowDone := false
	deadline := time.After(2 * time.Second)
	for !(gotCancelAck && gotSlowDone) {
		select {
		case r, ok := <-responses:
			if !ok {
				t.Fatalf("stdout closed prematurely")
			}
			if r.ID == "cancel-1" {
				gotCancelAck = r.OK
			}
			if r.ID == "slow-1" {
				gotSlowDone = true
				if !r.OK {
					t.Fatalf("expected slow-1 to return cancelled ExecResult, got error: %+v", r.Error)
				}
			}
		case <-deadline:
			t.Fatalf("timed out waiting for cancel ack (%v) and slow-1 completion (%v)", gotCancelAck, gotSlowDone)
		}
	}
	if time.Since(cancelStart) > time.Second {
		t.Fatalf("cancel took too long: %s", time.Since(cancelStart))
	}
	if err := syscall.Kill(slowPid, 0); err == nil {
		_ = syscall.Kill(slowPid, syscall.SIGKILL)
		t.Fatalf("cancelled child pid %d survived cancel!", slowPid)
	}

	// 4. Start another slow exec with deterministic ready marker, then close stdin -> clean EOF teardown.
	ready2 := filepath.Join(ws, "ready-2.pid")
	writeReq(Request{
		ID:            "eof-1",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program:   "/bin/sh",
			Args:      []string{"-c", `printf '%s\n' "$$" > "` + ready2 + `"; exec sleep 30`},
			TimeoutMs: 30_000,
		}),
	})
	eofPidStr := waitForFile(t, ready2, 2*time.Second)
	eofPid, err := strconv.Atoi(eofPidStr)
	if err != nil || eofPid <= 0 {
		t.Fatalf("invalid ready-2 pid %q: %v", eofPidStr, err)
	}

	eofStart := time.Now()
	_ = stdinW.Close()

	select {
	case err := <-loopDone:
		if err != nil {
			t.Fatalf("ServeLoop returned error on stdin EOF: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("ServeLoop hung after stdin EOF")
	}
	if time.Since(eofStart) > time.Second {
		t.Fatalf("stdin EOF teardown took too long: %s", time.Since(eofStart))
	}
	if err := syscall.Kill(eofPid, 0); err == nil {
		_ = syscall.Kill(eofPid, syscall.SIGKILL)
		t.Fatalf("eof-1 child pid %d survived stdin EOF teardown!", eofPid)
	}
}

func TestReadRegularFileAndSearchRejectFIFO(t *testing.T) {
	// I05: Opening a named pipe (FIFO) with O_NONBLOCK + f.Stat() IsRegular()
	// MUST return immediately without blocking!
	ws := t.TempDir()
	fifoPath := filepath.Join(ws, "trap.fifo")
	if err := unix.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("mkfifo failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "safe.txt"), []byte("FIFO_NEIGHBOR_OK\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})

	start := time.Now()
	rSlice := srv.Handle(context.Background(), Request{
		ID:            "fifo-read",
		Op:            "read_slices",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ReadSlicesPayload{
			Requests: []ReadSliceSpec{{Path: "trap.fifo"}, {Path: "safe.txt"}},
		}),
	})
	if time.Since(start) > 500*time.Millisecond {
		t.Fatalf("read_slices blocked on FIFO! elapsed=%s", time.Since(start))
	}
	if !rSlice.OK {
		t.Fatalf("read_slices failed unexpectedly: %+v", rSlice.Error)
	}
	rs := rSlice.Data.(*ReadSlicesResult)
	if rs.Slices[0].OK {
		t.Fatalf("expected FIFO slice to fail, got %+v", rs.Slices[0])
	}
	if !rs.Slices[1].OK || !strings.Contains(rs.Slices[1].Content, "FIFO_NEIGHBOR_OK") {
		t.Fatalf("expected regular sibling file to succeed, got %+v", rs.Slices[1])
	}

	start2 := time.Now()
	rSearch := srv.Handle(context.Background(), Request{
		ID:            "fifo-search",
		Op:            "search",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, SearchPayload{Patterns: []string{"FIFO_NEIGHBOR_OK"}}),
	})
	if time.Since(start2) > 500*time.Millisecond {
		t.Fatalf("search blocked on FIFO! elapsed=%s", time.Since(start2))
	}
	if !rSearch.OK || len(rSearch.Data.(*SearchResult).Matches) != 1 {
		t.Fatalf("expected search to skip FIFO and match sibling, got %+v", rSearch)
	}

	// N02: Verify direct readRegularFileFromRoot returns immediately if a path
	// previously seen as a regular file is replaced with a FIFO right before open!
	swapTarget := filepath.Join(ws, "swap.txt")
	if err := os.WriteFile(swapTarget, []byte("initial\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	pinned, err := openPinnedWorkspace(ws, "")
	if err != nil {
		t.Fatalf("openPinnedWorkspace: %v", err)
	}
	defer pinned.Close()
	if _, err := pinned.Lstat("swap.txt"); err != nil {
		t.Fatalf("initial lstat failed: %v", err)
	}
	// Replace with FIFO AFTER Lstat!
	if err := os.Remove(swapTarget); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(swapTarget, 0o600); err != nil {
		t.Fatalf("mkfifo swap failed: %v", err)
	}
	swapStart := time.Now()
	_, _, _, _, swapErr := readRegularFilePinned(pinned, ws, "swap.txt", []string{"swap.txt"}, 1024, nil)
	if time.Since(swapStart) > 500*time.Millisecond {
		t.Fatalf("readRegularFilePinned blocked on post-Lstat FIFO swap! elapsed=%s", time.Since(swapStart))
	}
	if swapErr == nil {
		t.Fatalf("expected error reading post-Lstat FIFO swap, got nil")
	}
}

func TestExecPreservesTrailingSpaceProgramNameUnix(t *testing.T) {
	// R2-I02: Valid Unix executable name with trailing space must NOT be corrupted by TrimSpace.
	ws := t.TempDir()
	scriptPath := filepath.Join(ws, "run-ok ")
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\necho TRAILING_SPACE_PROG_OK\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	resp := srv.Handle(context.Background(), Request{
		ID:            "prog-space",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ExecPayload{
			Program:   "./run-ok ",
			TimeoutMs: 5000,
		}),
	})
	if !resp.OK {
		t.Fatalf("exec on trailing-space executable failed: %+v", resp.Error)
	}
	er := resp.Data.(*ExecResult)
	if er.ExitCode != 0 || !strings.Contains(er.Stdout, "TRAILING_SPACE_PROG_OK") {
		t.Fatalf("unexpected result for trailing-space executable: %+v", er)
	}
}

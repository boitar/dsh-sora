package turbo

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

func mustJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return b
}

func TestPingAndCacheConfig(t *testing.T) {
	srv := NewServer(ServerOptions{CacheMaxMB: 16, MaxParallel: 4})
	resp := srv.Handle(context.Background(), Request{ID: "p1", Op: "ping"})
	if !resp.OK {
		t.Fatalf("ping failed: %+v", resp.Error)
	}
	pr, ok := resp.Data.(PingResult)
	if !ok {
		t.Fatalf("unexpected ping data type %T", resp.Data)
	}
	if !pr.Pong || pr.Platform != runtime.GOOS || pr.NumCPU <= 0 {
		t.Fatalf("unexpected ping result: %+v", pr)
	}
	if pr.DefaultWorkers < MinWorkers || pr.DefaultWorkers > MaxWorkers {
		t.Fatalf("defaultWorkers out of bounds: %d", pr.DefaultWorkers)
	}
	if !pr.Cache.Enabled || pr.Cache.MaxBytes != 16*1024*1024 {
		t.Fatalf("unexpected cache config: %+v", pr.Cache)
	}

	// Disable cache dynamically via ping payload.
	resp2 := srv.Handle(context.Background(), Request{
		ID:      "p2",
		Op:      "ping",
		Payload: mustJSON(t, map[string]int{"cacheMaxMb": 0}),
	})
	if !resp2.OK {
		t.Fatalf("ping disable cache failed: %+v", resp2.Error)
	}
	pr2 := resp2.Data.(PingResult)
	if pr2.Cache.Enabled || pr2.Cache.MaxBytes != 0 {
		t.Fatalf("expected cache disabled, got %+v", pr2.Cache)
	}
}

func TestScanPinnedRootSymlinkAndTraversalRejection(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()

	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("OUTSIDE_SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "src", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "src", "main.go"), []byte("package main\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "src", "nested", "util.ts"), []byte("export const x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "node_modules", "pkg", "index.js"), []byte("module.exports = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Symlink file & symlink directory escaping workspaceRoot.
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(ws, "src", "leak-file.txt")); err != nil {
		t.Fatalf("create symlink file: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(ws, "src", "leak-dir")); err != nil {
		t.Fatalf("create symlink dir: %v", err)
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 16, MaxParallel: 4})

	// 1. Default scan: skips node_modules & symlinks, never follows into outside.
	resp := srv.Handle(context.Background(), Request{
		ID:            "s1",
		Op:            "scan",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ScanPayload{}),
	})
	if !resp.OK {
		t.Fatalf("scan failed: %+v", resp.Error)
	}
	sr := resp.Data.(*ScanResult)
	if sr.SkippedSymlinks < 2 {
		t.Fatalf("expected >= 2 skipped symlinks, got %d", sr.SkippedSymlinks)
	}
	if sr.SkippedIgnored < 1 {
		t.Fatalf("expected >= 1 skipped ignored dir, got %d", sr.SkippedIgnored)
	}
	for _, e := range sr.Entries {
		if strings.Contains(e.Path, "leak") || strings.Contains(e.Path, "secret") || strings.Contains(e.Path, "node_modules") {
			t.Fatalf("scan returned forbidden/ignored entry: %s", e.Path)
		}
	}
	if len(sr.Entries) != 2 {
		t.Fatalf("expected 2 entries, got %+v", sr.Entries)
	}

	// 2. Glob filter + includeIgnored.
	respGlob := srv.Handle(context.Background(), Request{
		ID:            "s2",
		Op:            "scan",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ScanPayload{Glob: "*.js", IncludeIgnored: true}),
	})
	if !respGlob.OK {
		t.Fatalf("scan with glob failed: %+v", respGlob.Error)
	}
	srGlob := respGlob.Data.(*ScanResult)
	if len(srGlob.Entries) != 1 || srGlob.Entries[0].Path != "node_modules/pkg/index.js" {
		t.Fatalf("unexpected glob scan entries: %+v", srGlob.Entries)
	}

	// 3. Traversal subpath rejected.
	respTrav := srv.Handle(context.Background(), Request{
		ID:            "s3",
		Op:            "scan",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ScanPayload{Subpath: "../outside"}),
	})
	if respTrav.OK || respTrav.Error == nil || respTrav.Error.Code != CodeInvalidPath {
		t.Fatalf("expected INVALID_PATH for traversal subpath, got %+v", respTrav)
	}

	// 4. Symlink workspaceRoot rejected.
	symRoot := filepath.Join(t.TempDir(), "ws-link")
	if err := os.Symlink(ws, symRoot); err != nil {
		t.Fatal(err)
	}
	respSym := srv.Handle(context.Background(), Request{
		ID:            "s4",
		Op:            "scan",
		WorkspaceRoot: symRoot,
	})
	if respSym.OK || respSym.Error == nil || respSym.Error.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED for symlink workspaceRoot, got %+v", respSym)
	}
}

func TestSearchMultiPatternAndLRUCacheInvalidation(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "ext.txt"), []byte("ALPHA_NEEDLE\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	targetFile := filepath.Join(ws, "alpha.ts")
	if err := os.WriteFile(targetFile, []byte("line1\nconst ALPHA_NEEDLE = 1\nconst BETA_42 = 2\nline4\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "binary.bin"), []byte("ALPHA_NEEDLE\x00binary_payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	// >2 MiB file skipped
	bigBuf := bytes.Repeat([]byte("A"), MaxFileInspectBytes+1024)
	if err := os.WriteFile(filepath.Join(ws, "huge.txt"), bigBuf, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "ext.txt"), filepath.Join(ws, "sym.txt")); err != nil {
		t.Fatal(err)
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 16, MaxParallel: 4})
	payload := SearchPayload{
		Patterns:      []string{"ALPHA_NEEDLE", `BETA_\d+`},
		CaseSensitive: true,
		ContextLines:  1,
	}

	// First search: cache miss
	r1 := srv.Handle(context.Background(), Request{ID: "q1", Op: "search", WorkspaceRoot: ws, Payload: mustJSON(t, payload)})
	if !r1.OK {
		t.Fatalf("search 1 failed: %+v", r1.Error)
	}
	s1 := r1.Data.(*SearchResult)
	if len(s1.Matches) != 2 {
		t.Fatalf("expected 2 matches, got %+v", s1.Matches)
	}
	if s1.SkippedBinary < 1 || s1.SkippedLarge < 1 || s1.SkippedSymlinks < 1 {
		t.Fatalf("expected binary/large/symlink skips, got %+v", s1)
	}
	if s1.CacheMisses == 0 || s1.CacheHits != 0 {
		t.Fatalf("expected initial cache miss, got hits=%d misses=%d", s1.CacheHits, s1.CacheMisses)
	}
	if len(s1.Matches[0].Before) != 1 || s1.Matches[0].Before[0] != "line1" {
		t.Fatalf("expected contextLines=1 before match, got %+v", s1.Matches[0])
	}

	// Second search: cache hit
	r2 := srv.Handle(context.Background(), Request{ID: "q2", Op: "search", WorkspaceRoot: ws, Payload: mustJSON(t, payload)})
	if !r2.OK {
		t.Fatalf("search 2 failed: %+v", r2.Error)
	}
	s2 := r2.Data.(*SearchResult)
	if s2.CacheHits == 0 {
		t.Fatalf("expected cache hit on repeated search, got hits=%d misses=%d", s2.CacheHits, s2.CacheMisses)
	}

	// Mutate file on disk (new content + bumped mtime) -> cache must invalidate immediately!
	newContent := []byte("line1\nconst GAMMA_99 = 3\nconst BETA_777 = 4\n")
	if err := os.WriteFile(targetFile, newContent, 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(targetFile, future, future)

	r3 := srv.Handle(context.Background(), Request{ID: "q3", Op: "search", WorkspaceRoot: ws, Payload: mustJSON(t, payload)})
	if !r3.OK {
		t.Fatalf("search 3 failed: %+v", r3.Error)
	}
	s3 := r3.Data.(*SearchResult)
	if len(s3.Matches) != 1 || !strings.Contains(s3.Matches[0].Text, "BETA_777") {
		t.Fatalf("expected invalidated cache to reflect updated file, got %+v", s3.Matches)
	}
}

func TestReadSlicesAndOutline(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "nope.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "nope.txt"), filepath.Join(ws, "link.txt")); err != nil {
		t.Fatal(err)
	}

	goSrc := "package demo\n\ntype Engine struct {\n\tWorkers int\n}\n\nfunc (e *Engine) Run() error {\n\treturn nil\n}\n"
	tsSrc := "export interface Options {\n  limit: number\n}\n\nexport async function runBatch(opts: Options) {\n  return opts.limit\n}\n"
	pySrc := "class Runner:\n    def execute(self):\n        return True\n\nasync def fetch_data():\n    return None\n"
	mdSrc := "# Title\n\n```bash\n# not a heading\n```\n\n## Architecture\nBody\n"

	for name, body := range map[string]string{
		"engine.go": goSrc,
		"batch.ts":  tsSrc,
		"runner.py": pySrc,
		"README.md": mdSrc,
	} {
		if err := os.WriteFile(filepath.Join(ws, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(ws, "raw.bin"), []byte{0x89, 0x50, 0x00, 0x01}, 0o600); err != nil {
		t.Fatal(err)
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 8, MaxParallel: 4})

	// read_slices
	rSlices := srv.Handle(context.Background(), Request{
		ID:            "rs1",
		Op:            "read_slices",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ReadSlicesPayload{
			Requests: []ReadSliceSpec{
				{Path: "engine.go", StartLine: 3, EndLine: 7},
				{Path: "raw.bin"},
				{Path: "link.txt"},
				{Path: "../outside/nope.txt"},
			},
		}),
	})
	if !rSlices.OK {
		t.Fatalf("read_slices failed: %+v", rSlices.Error)
	}
	rs := rSlices.Data.(*ReadSlicesResult)
	if len(rs.Slices) != 4 {
		t.Fatalf("expected 4 slice results, got %d", len(rs.Slices))
	}
	if !rs.Slices[0].OK || rs.Slices[0].StartLine != 3 || rs.Slices[0].EndLine != 7 || !strings.Contains(rs.Slices[0].Content, "3: type Engine struct") {
		t.Fatalf("unexpected slice[0]: %+v", rs.Slices[0])
	}
	if !rs.Slices[1].OK || !rs.Slices[1].Binary {
		t.Fatalf("expected slice[1] binary=true, got %+v", rs.Slices[1])
	}
	if rs.Slices[2].OK || rs.Slices[2].Code != CodeSymlinkRejected {
		t.Fatalf("expected slice[2] SYMLINK_REJECTED, got %+v", rs.Slices[2])
	}
	if rs.Slices[3].OK || rs.Slices[3].Code != CodeInvalidPath {
		t.Fatalf("expected slice[3] INVALID_PATH, got %+v", rs.Slices[3])
	}

	// outline across multiple languages + match filter
	rOut := srv.Handle(context.Background(), Request{
		ID:            "o1",
		Op:            "outline",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, OutlinePayload{}),
	})
	if !rOut.OK {
		t.Fatalf("outline failed: %+v", rOut.Error)
	}
	out := rOut.Data.(*OutlineResult)
	if len(out.Files) != 4 {
		t.Fatalf("expected 4 outline files, got %+v", out.Files)
	}
	for _, f := range out.Files {
		if f.Path == "README.md" {
			for _, sym := range f.Symbols {
				if strings.Contains(sym.Text, "not a heading") {
					t.Fatalf("code fence comment leaked into markdown outline: %+v", sym)
				}
			}
		}
	}

	rOutMatch := srv.Handle(context.Background(), Request{
		ID:            "o2",
		Op:            "outline",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, OutlinePayload{Match: "runBatch|Architecture"}),
	})
	if !rOutMatch.OK {
		t.Fatalf("outline match failed: %+v", rOutMatch.Error)
	}
	outMatch := rOutMatch.Data.(*OutlineResult)
	if len(outMatch.Files) != 2 {
		t.Fatalf("expected 2 filtered outline files, got %+v", outMatch.Files)
	}
}

func TestExecEnvScrubbingAndSubpathContainment(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX env print test")
	}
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

	// 1. Subpath escape rejected
	bad := srv.Handle(context.Background(), Request{
		ID:            "e-bad",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ExecPayload{Program: "/usr/bin/env", Subpath: "escape-sub"}),
	})
	if bad.OK || bad.Error == nil || bad.Error.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED for symlink subpath, got %+v", bad)
	}

	// 2. Direct execution strips sensitive env and honors explicit env + verified cwd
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
}

func TestExecOrphanGrandchildPipeReaping(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX grandchild orphan pipe test")
	}
	ws := t.TempDir()
	pidFile := filepath.Join(ws, "grandchild.pid")
	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})

	// Direct child forks a 30s grandchild holding BOTH stdout and stderr open,
	// writes its PID to pidFile, prints parent_done, and exits immediately.
	script := `sleep 30 &
echo $! > "` + pidFile + `"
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

	// Verify grandchild process was actually reaped (no lingering sleep 30).
	rawPid, err := os.ReadFile(pidFile)
	if err == nil {
		var gpid int
		if _, scanErr := strings.NewReader(strings.TrimSpace(string(rawPid))).Read([]byte{}); scanErr == nil {
			// Parse PID cleanly
			for _, ch := range strings.TrimSpace(string(rawPid)) {
				if ch >= '0' && ch <= '9' {
					gpid = gpid*10 + int(ch-'0')
				}
			}
		}
		if gpid > 0 {
			time.Sleep(50 * time.Millisecond)
			if err := syscall.Kill(gpid, 0); err == nil {
				_ = syscall.Kill(gpid, syscall.SIGKILL)
				t.Fatalf("grandchild pid %d survived orphan reaping!", gpid)
			}
		}
	}
}

func TestServeLoopCancelAndStdinEOFCleanup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX sleep cancel/EOF test")
	}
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

	// 1. Start slow exec and cancel it via `cancel` op.
	writeReq(Request{
		ID:            "slow-1",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ExecPayload{Program: "/bin/sleep", Args: []string{"30"}, TimeoutMs: 30_000}),
	})
	time.Sleep(80 * time.Millisecond)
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

	// 2. Start another slow exec, then close stdin -> ServeLoop must cancel and exit cleanly < 1s.
	writeReq(Request{
		ID:            "eof-1",
		Op:            "exec",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ExecPayload{Program: "/bin/sleep", Args: []string{"30"}, TimeoutMs: 30_000}),
	})
	time.Sleep(80 * time.Millisecond)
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
}

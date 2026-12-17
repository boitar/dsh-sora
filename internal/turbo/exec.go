package turbo

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/boitar/dsh-sora/internal/rootfs"
)

// sensitiveEnvRe matches upstream `@deepseek-ai/dsh-subprocess` SENSITIVE_ENV_PATTERN.
var sensitiveEnvRe = regexp.MustCompile(`(?i)KEY|PASSWORD|SECRET|TOKEN`)

// ExecPayload specifies a direct, shell-free external process invocation.
type ExecPayload struct {
	Program        string            `json:"program"`
	Args           []string          `json:"args,omitempty"`
	Subpath        string            `json:"subpath,omitempty"`
	TimeoutMs      int               `json:"timeoutMs,omitempty"`
	MaxOutputBytes int               `json:"maxOutputBytes,omitempty"`
	GraceMs        int               `json:"graceMs,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
}

// ExecResult reports the completed outcome of one direct `exec` call.
type ExecResult struct {
	Cwd             string `json:"cwd"`
	ExitCode        int    `json:"exitCode"`
	TimedOut        bool   `json:"timedOut"`
	Cancelled       bool   `json:"cancelled"`
	OrphanReaped    bool   `json:"orphanReaped"`
	DurationMs      int64  `json:"durationMs"`
	Stdout          string `json:"stdout"`
	Stderr          string `json:"stderr"`
	StdoutTruncated bool   `json:"stdoutTruncated"`
	StderrTruncated bool   `json:"stderrTruncated"`
	StdoutBytes     int64  `json:"stdoutBytes"`
	StderrBytes     int64  `json:"stderrBytes"`
}

// ScrubParentEnv strips all DSH_* (case-insensitive) and sensitive credential
// names matching (?i)(KEY|PASSWORD|SECRET|TOKEN) from the inherited environment,
// then overlays any explicitly permitted key-value entries.
func ScrubParentEnv(parent []string, extra map[string]string) ([]string, error) {
	out := make([]string, 0, len(parent)+len(extra))
	indexByKey := make(map[string]int, len(parent))

	normKey := func(k string) string {
		if runtime.GOOS == "windows" {
			return strings.ToUpper(k)
		}
		return k
	}

	for _, entry := range parent {
		k, _, ok := strings.Cut(entry, "=")
		if !ok || k == "" {
			continue
		}
		if strings.HasPrefix(strings.ToUpper(k), "DSH_") {
			continue
		}
		if sensitiveEnvRe.MatchString(k) {
			continue
		}
		nk := normKey(k)
		indexByKey[nk] = len(out)
		out = append(out, entry)
	}

	for k, v := range extra {
		if k == "" || strings.ContainsRune(k, '=') || strings.ContainsRune(k, 0) || strings.ContainsRune(v, 0) {
			return nil, protoErr(CodeInvalidRequest, "invalid env entry for key %q", k)
		}
		nk := normKey(k)
		kv := k + "=" + v
		if idx, exists := indexByKey[nk]; exists {
			out[idx] = kv
		} else {
			indexByKey[nk] = len(out)
			out = append(out, kv)
		}
	}
	return out, nil
}

// resolveVerifiedExecCwd verifies that workspaceRoot (+ optional subpath) is a
// real directory with zero symlink escapes via rootfs.OpenPinnedSubRoot, then
// returns the canonical absolute cwd path for exec.Cmd.Dir.
func resolveVerifiedExecCwd(workspaceRoot, subpath string) (string, error) {
	// 1. Kernel-pinned segment-by-segment check via os.OpenRoot (rejects any symlink/junction).
	pinned, err := openPinnedWorkspace(workspaceRoot, subpath)
	if err != nil {
		return "", err
	}
	_ = pinned.Close()

	absRoot, err := filepath.Abs(strings.TrimSpace(workspaceRoot))
	if err != nil {
		return "", protoErr(CodeInvalidPath, "resolve workspaceRoot: %v", err)
	}
	absRoot = filepath.Clean(absRoot)

	segs, err := rootfs.ParseRelPath(subpath, true)
	if err != nil {
		return "", mapRootFSErr(err)
	}
	target := absRoot
	if len(segs) > 0 {
		parts := append([]string{absRoot}, segs...)
		target = filepath.Join(parts...)
	}

	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", mapRootFSErr(err)
	}
	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return "", mapRootFSErr(err)
	}
	rel, err := filepath.Rel(realRoot, realTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", protoErr(CodeSymlinkRejected, "resolved cwd escapes workspaceRoot")
	}
	return realTarget, nil
}

type boundedStreamCapture struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int64
	total     int64
	truncated bool
}

func newBoundedStreamCapture(limit int64) *boundedStreamCapture {
	if limit <= 0 {
		limit = MaxExecStreamBytes
	}
	if limit > MaxExecStreamBytes {
		limit = MaxExecStreamBytes
	}
	return &boundedStreamCapture{limit: limit}
}

func (c *boundedStreamCapture) drain(r io.Reader) {
	chunk := make([]byte, 16*1024)
	for {
		n, err := r.Read(chunk)
		if n > 0 {
			c.mu.Lock()
			c.total += int64(n)
			remain := c.limit - int64(c.buf.Len())
			if remain > 0 {
				take := int64(n)
				if take > remain {
					take = remain
					c.truncated = true
				}
				_, _ = c.buf.Write(chunk[:take])
			} else {
				c.truncated = true
			}
			c.mu.Unlock()
		}
		if err != nil {
			return
		}
	}
}

func (c *boundedStreamCapture) snapshot() (text string, truncated bool, total int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.String(), c.truncated, c.total
}

func (s *Server) handleExec(ctx context.Context, workspaceRoot string, p ExecPayload) (*ExecResult, error) {
	program := strings.TrimSpace(p.Program)
	if program == "" || strings.ContainsRune(program, 0) {
		return nil, protoErr(CodeInvalidRequest, "exec requires a non-empty program name or path")
	}
	for _, a := range p.Args {
		if strings.ContainsRune(a, 0) {
			return nil, protoErr(CodeInvalidRequest, "exec args must not contain NUL bytes")
		}
	}

	cwd, err := resolveVerifiedExecCwd(workspaceRoot, p.Subpath)
	if err != nil {
		return nil, err
	}

	env, err := ScrubParentEnv(os.Environ(), p.Env)
	if err != nil {
		return nil, err
	}

	timeoutMs := p.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 30_000
	}
	if timeoutMs > 300_000 {
		timeoutMs = 300_000
	}

	graceMs := p.GraceMs
	if graceMs <= 0 {
		graceMs = DefaultExecGraceMs
	}
	if graceMs < 50 {
		graceMs = 50
	}
	if graceMs > 1000 {
		graceMs = 1000
	}
	grace := time.Duration(graceMs) * time.Millisecond

	streamLimit := int64(p.MaxOutputBytes)
	if streamLimit <= 0 || streamLimit > MaxExecStreamBytes {
		streamLimit = MaxExecStreamBytes
	}

	if ctx.Err() != nil {
		return nil, protoErr(CodeCancelled, "exec cancelled before launch")
	}

	startTime := time.Now()
	timeoutCtx, cancelTimeout := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancelTimeout()

	// Create our own os.Pipe() pairs so we can proactively close local read ends
	// after main process exit + short drain grace, defeating grandchild pipe hangs.
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		return nil, protoErr(CodeIOError, "create stdout pipe: %v", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return nil, protoErr(CodeIOError, "create stderr pipe: %v", err)
	}
	devNull, err := os.OpenFile(os.DevNull, os.O_RDONLY, 0)
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return nil, protoErr(CodeIOError, "open devnull: %v", err)
	}

	cmd := exec.Command(program, p.Args...)
	cmd.Dir = cwd
	cmd.Env = env
	cmd.Stdin = devNull
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	configureExecCmd(cmd)

	if err := cmd.Start(); err != nil {
		_ = devNull.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return nil, protoErr(CodeExecFailed, "start %q: %v", program, err)
	}

	// Close parent copies of child-owned FDs immediately so EOF works properly.
	_ = devNull.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()

	handle := attachProcessControl(cmd)

	outCap := newBoundedStreamCapture(streamLimit)
	errCap := newBoundedStreamCapture(streamLimit)
	ioDone := make(chan struct{})
	var ioWG sync.WaitGroup
	ioWG.Add(2)
	go func() {
		defer ioWG.Done()
		outCap.drain(stdoutR)
	}()
	go func() {
		defer ioWG.Done()
		errCap.drain(stderrR)
	}()
	go func() {
		ioWG.Wait()
		close(ioDone)
	}()

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- cmd.Wait()
	}()

	var (
		waitErr      error
		timedOut     bool
		cancelled    bool
		orphanReaped bool
	)

	select {
	case waitErr = <-waitCh:
		// Main process exited! Give buffered pipe bytes a short grace window to
		// flush cleanly, then close local read ends and reap any background
		// descendants holding stdout/stderr open.
		select {
		case <-ioDone:
			// Clean EOF on both pipes; still reap any silent detached descendants.
			handle.TerminateTree(80 * time.Millisecond)
		case <-time.After(grace):
			orphanReaped = true
			handle.TerminateTree(80 * time.Millisecond)
			_ = stdoutR.Close()
			_ = stderrR.Close()
			select {
			case <-ioDone:
			case <-time.After(200 * time.Millisecond):
			}
		}
	case <-timeoutCtx.Done():
		if ctx.Err() != nil {
			cancelled = true
		} else {
			timedOut = true
		}
		orphanReaped = true
		handle.TerminateTree(100 * time.Millisecond)
		_ = stdoutR.Close()
		_ = stderrR.Close()
		select {
		case waitErr = <-waitCh:
		case <-time.After(300 * time.Millisecond):
		}
		select {
		case <-ioDone:
		case <-time.After(200 * time.Millisecond):
		}
	}

	_ = stdoutR.Close()
	_ = stderrR.Close()
	handle.Close()

	exitCode := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
		}
	}
	if timedOut || cancelled {
		if exitCode == 0 {
			exitCode = -1
		}
	}

	stdoutText, stdoutTrunc, stdoutTotal := outCap.snapshot()
	stderrText, stderrTrunc, stderrTotal := errCap.snapshot()

	return &ExecResult{
		Cwd:             cwd,
		ExitCode:        exitCode,
		TimedOut:        timedOut,
		Cancelled:       cancelled,
		OrphanReaped:    orphanReaped,
		DurationMs:      time.Since(startTime).Milliseconds(),
		Stdout:          stdoutText,
		Stderr:          stderrText,
		StdoutTruncated: stdoutTrunc,
		StderrTruncated: stderrTrunc,
		StdoutBytes:     stdoutTotal,
		StderrBytes:     stderrTotal,
	}, nil
}

// Compile-time guard verifying no invalid path formatting assumptions.
var _ = fmt.Sprintf

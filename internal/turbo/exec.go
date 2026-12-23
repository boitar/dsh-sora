package turbo

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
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

func isForbiddenEnvKey(k string) bool {
	return strings.HasPrefix(strings.ToUpper(k), "DSH_") || sensitiveEnvRe.MatchString(k)
}

// ScrubParentEnv strips all DSH_* (case-insensitive) and sensitive credential
// names matching (?i)(KEY|PASSWORD|SECRET|TOKEN) from the inherited environment,
// rejects any forbidden, malformed, or case-colliding keys in extra (I01/R2-I04),
// merges safely, and re-validates the final environment slice.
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
		if isForbiddenEnvKey(k) {
			continue
		}
		nk := normKey(k)
		if idx, exists := indexByKey[nk]; exists {
			out[idx] = entry
		} else {
			indexByKey[nk] = len(out)
			out = append(out, entry)
		}
	}

	// Reject case-colliding keys in explicit extra env (e.g. "Foo" and "foo") across all platforms (R2-I04).
	seenExtraUpper := make(map[string]string, len(extra))
	extraKeys := make([]string, 0, len(extra))
	for k := range extra {
		extraKeys = append(extraKeys, k)
	}
	sort.Strings(extraKeys)

	for _, k := range extraKeys {
		v := extra[k]
		if k == "" || strings.ContainsRune(k, '=') || strings.ContainsRune(k, 0) || strings.ContainsRune(v, 0) {
			return nil, protoErr(CodeInvalidRequest, "invalid env entry for key %q", k)
		}
		if isForbiddenEnvKey(k) {
			return nil, protoErr(CodeInvalidRequest, "disallowed sensitive or DSH_* env key %q", k)
		}
		uk := strings.ToUpper(k)
		if prev, dup := seenExtraUpper[uk]; dup {
			return nil, protoErr(CodeInvalidRequest, "ambiguous case-colliding env keys %q and %q", prev, k)
		}
		seenExtraUpper[uk] = k

		nk := normKey(k)
		kv := k + "=" + v
		if idx, exists := indexByKey[nk]; exists {
			out[idx] = kv
		} else {
			indexByKey[nk] = len(out)
			out = append(out, kv)
		}
	}

	// Final invariant assertion across merged output (I01).
	for _, entry := range out {
		k, _, _ := strings.Cut(entry, "=")
		if isForbiddenEnvKey(k) {
			return nil, protoErr(CodeInvalidRequest, "disallowed env key %q survived scrub", k)
		}
	}

	if runtime.GOOS == "windows" {
		sort.Slice(out, func(i, j int) bool {
			ki, _, _ := strings.Cut(out[i], "=")
			kj, _, _ := strings.Cut(out[j], "=")
			return strings.ToUpper(ki) < strings.ToUpper(kj)
		})
	}
	return out, nil
}

// computeReportedCwd derives a syntactic display path from already-pinned
// workspaceRoot+subpath without performing secondary filesystem string lookups (R2-I02).
func computeReportedCwd(workspaceRoot, subpath string) string {
	absRoot, err := filepath.Abs(workspaceRoot)
	if err != nil {
		absRoot = workspaceRoot
	}
	absRoot = filepath.Clean(absRoot)
	segs, err := parseTurboRelPath(subpath, true)
	if err != nil || len(segs) == 0 {
		return absRoot
	}
	return filepath.Join(append([]string{absRoot}, segs...)...)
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
	raw := c.buf.Bytes()
	trunc := c.truncated
	if trunc && len(raw) > 0 {
		// Safely strip any incomplete trailing multi-byte UTF-8 rune left by the byte cap (R2-I13).
		raw = trimIncompleteTrailingUTF8(raw)
	}
	// Normalize any invalid UTF-8 bytes BEFORE returning so json.Marshal cannot
	// amplify 1-byte invalid bytes into 3-byte U+FFFD past c.limit (Blocking-05).
	valid := strings.ToValidUTF8(string(raw), "\uFFFD")
	if c.limit > 0 && int64(len(valid)) > c.limit {
		valid, _ = truncateUTF8Bytes(valid, int(c.limit))
		trunc = true
	}
	return valid, trunc, c.total
}

// startedExecProcess abstracts platform-specific race-free process launch,
// wait, and idempotent whole-tree termination.
type startedExecProcess struct {
	cwd                  string
	stdoutR              *os.File
	stderrR              *os.File
	wait                 func() (int, error)
	terminate            func(grace time.Duration)
	close                func()
	inspectJobMembership func() (bool, error)
}

func (s *Server) handleExec(ctx context.Context, workspaceRoot string, p ExecPayload) (*ExecResult, error) {
	// Do not strip spaces from valid program names/paths (R2-I02); only reject empty/all-whitespace or NUL.
	program := p.Program
	if strings.TrimSpace(program) == "" || strings.ContainsRune(program, 0) {
		return nil, protoErr(CodeInvalidRequest, "exec requires a non-empty program name or path")
	}
	for _, a := range p.Args {
		if strings.ContainsRune(a, 0) {
			return nil, protoErr(CodeInvalidRequest, "exec args must not contain NUL bytes")
		}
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

	// Hold global workerGate across full exec launch and run duration (R2-B05).
	if err := s.workers.Acquire(timeoutCtx); err != nil {
		if ctx.Err() != nil {
			return nil, protoErr(CodeCancelled, "exec cancelled while waiting for worker slot")
		}
		return nil, protoErr(CodeTimeout, "exec timed out while waiting for worker slot")
	}
	defer s.workers.Release()

	proc, err := startPinnedExecProcess(timeoutCtx, workspaceRoot, p.Subpath, program, p.Args, env)
	if err != nil {
		return nil, err
	}
	defer proc.close()

	outCap := newBoundedStreamCapture(streamLimit)
	errCap := newBoundedStreamCapture(streamLimit)
	ioDone := make(chan struct{})
	var ioWG sync.WaitGroup
	ioWG.Add(2)
	go func() {
		defer ioWG.Done()
		outCap.drain(proc.stdoutR)
	}()
	go func() {
		defer ioWG.Done()
		errCap.drain(proc.stderrR)
	}()
	go func() {
		ioWG.Wait()
		close(ioDone)
	}()

	type waitOutcome struct {
		exitCode int
		err      error
	}
	waitCh := make(chan waitOutcome, 1)
	go func() {
		code, werr := proc.wait()
		waitCh <- waitOutcome{exitCode: code, err: werr}
	}()

	var (
		outcome      waitOutcome
		timedOut     bool
		cancelled    bool
		orphanReaped bool
	)

	select {
	case outcome = <-waitCh:
		select {
		case <-ioDone:
			proc.terminate(80 * time.Millisecond)
		case <-time.After(grace):
			orphanReaped = true
			proc.terminate(80 * time.Millisecond)
			_ = proc.stdoutR.Close()
			_ = proc.stderrR.Close()
			select {
			case <-ioDone:
			case <-time.After(300 * time.Millisecond):
			}
		}
	case <-timeoutCtx.Done():
		if ctx.Err() != nil {
			cancelled = true
		} else {
			timedOut = true
		}
		orphanReaped = true
		proc.terminate(100 * time.Millisecond)
		_ = proc.stdoutR.Close()
		_ = proc.stderrR.Close()
		select {
		case outcome = <-waitCh:
		case <-time.After(500 * time.Millisecond):
			outcome.exitCode = -1
		}
		select {
		case <-ioDone:
		case <-time.After(300 * time.Millisecond):
		}
	}

	_ = proc.stdoutR.Close()
	_ = proc.stderrR.Close()

	exitCode := outcome.exitCode
	if timedOut || cancelled {
		if exitCode == 0 {
			exitCode = -1
		}
	} else if outcome.err != nil && exitCode == 0 {
		var pe *ProtoError
		if errors.As(outcome.err, &pe) {
			return nil, pe
		}
		exitCode = -1
	}

	stdoutText, stdoutTrunc, stdoutTotal := outCap.snapshot()
	stderrText, stderrTrunc, stderrTotal := errCap.snapshot()

	return &ExecResult{
		Cwd:             proc.cwd,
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

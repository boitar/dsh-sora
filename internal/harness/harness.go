package harness

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	runtimeassets "github.com/boitar/dsh-sora/runtime"
)

// Options controls how the local DSH web backend is located and started.
type Options struct {
	DSHHome         string
	RuntimeDir      string
	NodeBin         string
	DSHEntry        string
	PatchFile       string
	PreferredPort   int
	StartTimeout    time.Duration
	ShutdownTimeout time.Duration
	ExtraEnv        []string
	// ExtraArgs allows tests or advanced launchers to override default CLI args.
	ExtraArgs []string
	// LogLine is an optional callback receiving sanitized stdout/stderr lines.
	LogLine func(stream, line string)
}

// Discovery reports the resolved runtime asset locations.
type Discovery struct {
	RuntimeDir      string
	NodeBin         string
	DSHEntry        string
	PatchFile       string
	BundledSkillDir string
}

// LaunchInfo holds the parsed local backend endpoint and launch token.
type LaunchInfo struct {
	BaseURL      string // e.g. http://127.0.0.1:41234
	TokenURL     string // e.g. http://127.0.0.1:41234/?token=...
	Token        string
	Port         int
	PID          int
	Discovery    Discovery
	StartedAtUTC time.Time
}

// Process manages the lifecycle of a running DSH Node child process.
type Process struct {
	child           *startedChild
	info            LaunchInfo
	shutdownTimeout time.Duration

	mu         sync.Mutex
	stopped    bool
	exitCh     chan struct{}
	exitErr    error
	recentLogs []string
}

type startedChild struct {
	pid    int
	stdout io.ReadCloser
	stderr io.ReadCloser
	wait   func() error
	stop   func(grace time.Duration) error
}

var (
	tokenURLRe            = regexp.MustCompile(`https?://(?:127\.0\.0\.1|localhost|\[::1\]):\d+/[^\s"'<>]*[?&]token=[^\s&"'<>]+`)
	ansiStripRe           = regexp.MustCompile(`\x1b\[[0-9;]*[a-zA-Z]`)
	resolveExecutableFunc = os.Executable
)

// AllocateLoopbackPort reserves a free TCP port on 127.0.0.1.
// If preferred > 0, it tries preferred first and falls back to an OS-assigned port.
func AllocateLoopbackPort(preferred int) (int, error) {
	if preferred > 0 {
		if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", preferred)); err == nil {
			port := ln.Addr().(*net.TCPAddr).Port
			_ = ln.Close()
			return port, nil
		}
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, fmt.Errorf("allocate free 127.0.0.1 port: %w", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port, nil
}

// DiscoverRuntime locates the bundled Node 24 binary, DSH CLI entrypoint, and
// cordis.base-clean.yml patch file.
func DiscoverRuntime(opts Options) (Discovery, error) {
	var d Discovery

	candidates := candidateRuntimeDirs(opts.RuntimeDir)
	for _, dir := range candidates {
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			d.RuntimeDir = dir
			break
		}
	}

	// Resolve Node binary
	if strings.TrimSpace(opts.NodeBin) != "" {
		d.NodeBin = opts.NodeBin
	} else if d.RuntimeDir != "" {
		nodeName := "node"
		if runtime.GOOS == "windows" {
			nodeName = "node.exe"
		}
		for _, rel := range []string{
			filepath.Join("node", nodeName),
			filepath.Join("node", "bin", nodeName),
			filepath.Join("bin", nodeName),
			nodeName,
		} {
			p := filepath.Join(d.RuntimeDir, rel)
			if isRegularFile(p) {
				d.NodeBin = p
				break
			}
		}
	}
	if d.NodeBin == "" {
		if lookedUp, err := exec.LookPath("node"); err == nil {
			d.NodeBin = lookedUp
		}
	}
	if d.NodeBin == "" {
		return d, errors.New("harness: could not locate bundled Node 24 or system node binary")
	}

	// Resolve DSH entrypoint
	if strings.TrimSpace(opts.DSHEntry) != "" {
		d.DSHEntry = opts.DSHEntry
	} else if d.RuntimeDir != "" {
		for _, rel := range []string{
			filepath.Join("dsh", "bin", "dsh.mjs"),
			filepath.Join("dsh", "lib", "bin.js"),
			filepath.Join("dsh", "dist", "bin.js"),
			filepath.Join("dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
			filepath.Join("dsh", "node_modules", "@deepseek-ai", "dsh", "bin", "dsh.mjs"),
			filepath.Join("dsh", "node_modules", "@deepseek-ai", "dsh", "dist", "bin.js"),
			filepath.Join("dsh", "index.js"),
		} {
			p := filepath.Join(d.RuntimeDir, rel)
			if isRegularFile(p) {
				d.DSHEntry = p
				break
			}
		}
	}
	if d.DSHEntry == "" {
		return d, errors.New("harness: could not locate DSH runtime entrypoint (pass --runtime-dir or --dsh-entry)")
	}

	// Resolve cordis.base-clean.yml patch
	if strings.TrimSpace(opts.PatchFile) != "" {
		d.PatchFile = opts.PatchFile
	} else if d.RuntimeDir != "" {
		p := filepath.Join(d.RuntimeDir, "cordis.base-clean.yml")
		if isRegularFile(p) {
			d.PatchFile = p
		}
	}
	if d.PatchFile == "" && opts.DSHHome != "" && len(runtimeassets.BaseCleanPatchYAML) > 0 {
		materialized := filepath.Join(opts.DSHHome, ".dsh-sora-base-clean.yml")
		if err := os.MkdirAll(opts.DSHHome, 0o700); err == nil {
			if err := os.WriteFile(materialized, runtimeassets.BaseCleanPatchYAML, 0o600); err == nil {
				d.PatchFile = materialized
			}
		}
	}

	if d.RuntimeDir != "" {
		if skillsDir := resolveBundledSkillDir(d.RuntimeDir); skillsDir != "" {
			d.BundledSkillDir = skillsDir
		}
	}

	return d, nil
}

// Start spawns the local DSH web process, waits for the tokenized loopback URL
// in stdout/stderr, and verifies port readiness.
func Start(ctx context.Context, opts Options) (*Process, error) {
	if opts.StartTimeout <= 0 {
		opts.StartTimeout = 30 * time.Second
	}
	if opts.ShutdownTimeout <= 0 {
		opts.ShutdownTimeout = 3 * time.Second
	}

	disc, err := DiscoverRuntime(opts)
	if err != nil {
		return nil, err
	}

	if opts.DSHHome != "" {
		migOut, migErr := PrepareProfileAndMigrate(opts.DSHHome, disc.RuntimeDir)
		if migErr != nil {
			if opts.LogLine != nil {
				opts.LogLine("harness", fmt.Sprintf("warning: profile preflight/migration skipped: %v", migErr))
			}
		} else if opts.LogLine != nil && (migOut.BundleEnsured || (migOut.Applied && migOut.Action != "already_done" && migOut.Action != "no_user_patch")) {
			opts.LogLine("harness", fmt.Sprintf("profile preflight completed (bundleEnsured=%v, migration=%s, addedModels=%d)", migOut.BundleEnsured, migOut.Action, migOut.AddedModels))
		}
	}

	port, err := AllocateLoopbackPort(opts.PreferredPort)
	if err != nil {
		return nil, err
	}

	args := buildCommandArgs(disc, port, opts.ExtraArgs)
	child, err := startPlatformProcess(disc.NodeBin, args, buildChildEnv(opts, disc.RuntimeDir), "")
	if err != nil {
		return nil, fmt.Errorf("harness: start node process: %w", err)
	}

	p := &Process{
		child:           child,
		shutdownTimeout: opts.ShutdownTimeout,
		exitCh:          make(chan struct{}),
		info: LaunchInfo{
			Port:         port,
			PID:          child.pid,
			Discovery:    disc,
			StartedAtUTC: time.Now().UTC(),
		},
	}

	tokenCh := make(chan LaunchInfo, 1)
	var streamWG sync.WaitGroup
	streamWG.Add(2)
	go func() {
		defer streamWG.Done()
		defer child.stdout.Close()
		p.scanStream("stdout", child.stdout, tokenCh, opts.LogLine)
	}()
	go func() {
		defer streamWG.Done()
		defer child.stderr.Close()
		p.scanStream("stderr", child.stderr, tokenCh, opts.LogLine)
	}()

	go func() {
		streamWG.Wait()
		err := child.wait()
		p.mu.Lock()
		p.exitErr = err
		p.mu.Unlock()
		close(p.exitCh)
	}()

	waitCtx, cancel := context.WithTimeout(ctx, opts.StartTimeout)
	defer cancel()

	var launch LaunchInfo
	select {
	case launch = <-tokenCh:
		launch.PID = child.pid
		launch.Discovery = disc
		launch.StartedAtUTC = p.info.StartedAtUTC
		p.info = launch
	case <-p.exitCh:
		_ = p.Stop()
		return nil, fmt.Errorf("harness: DSH exited before emitting launch URL (%v)\nrecent logs:\n%s",
			p.ExitErr(), strings.Join(p.RecentLogs(), "\n"))
	case <-waitCtx.Done():
		_ = p.Stop()
		return nil, fmt.Errorf("harness: timed out waiting for DSH launch URL after %s\nrecent logs:\n%s",
			opts.StartTimeout, strings.Join(p.RecentLogs(), "\n"))
	}

	if err := waitForHTTPReady(waitCtx, launch.BaseURL, p.exitCh); err != nil {
		_ = p.Stop()
		return nil, fmt.Errorf("harness: readiness check failed for %s: %w", launch.BaseURL, err)
	}

	return p, nil
}

// Info returns the parsed startup metadata (BaseURL, TokenURL, Token, Port, PID).
func (p *Process) Info() LaunchInfo {
	return p.info
}

// ExitCh closes when the child process exits.
func (p *Process) ExitCh() <-chan struct{} {
	return p.exitCh
}

// ExitErr returns the process exit error once ExitCh has closed.
func (p *Process) ExitErr() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.exitErr
}

// RecentLogs returns the last sanitized stdout/stderr lines captured from DSH.
func (p *Process) RecentLogs() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]string, len(p.recentLogs))
	copy(out, p.recentLogs)
	return out
}

// Stop gracefully terminates the DSH child process tree (SIGTERM -> SIGKILL on
// Unix, Job Object termination on Windows). Safe to call multiple times.
func (p *Process) Stop() error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	alreadyStopping := p.stopped
	p.stopped = true
	p.mu.Unlock()

	var err error
	if !alreadyStopping && p.child != nil && p.child.stop != nil {
		err = p.child.stop(p.shutdownTimeout)
	}
	select {
	case <-p.exitCh:
	case <-time.After(p.shutdownTimeout + time.Second):
		p.mu.Lock()
		p.stopped = false
		p.mu.Unlock()
		return errors.Join(err, fmt.Errorf("timeout waiting for backend exit: %w", context.DeadlineExceeded))
	}
	return err
}

// ParseTokenURL extracts a loopback URL carrying `?token=...` from a log line.
func ParseTokenURL(line string) (LaunchInfo, bool) {
	cleaned := ansiStripRe.ReplaceAllString(line, "")
	raw := tokenURLRe.FindString(cleaned)
	if raw == "" {
		return LaunchInfo{}, false
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return LaunchInfo{}, false
	}
	token := parsed.Query().Get("token")
	if token == "" {
		return LaunchInfo{}, false
	}
	host := parsed.Hostname()
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return LaunchInfo{}, false
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port <= 0 {
		return LaunchInfo{}, false
	}
	base := fmt.Sprintf("%s://%s", parsed.Scheme, parsed.Host)
	return LaunchInfo{
		BaseURL:  base,
		TokenURL: raw,
		Token:    token,
		Port:     port,
	}, true
}

// SanitizeLogLine redacts any `?token=` query value before recording logs.
func SanitizeLogLine(line string) string {
	return tokenURLRe.ReplaceAllStringFunc(line, func(m string) string {
		if idx := strings.Index(m, "token="); idx >= 0 {
			return m[:idx+len("token=")] + "[REDACTED]"
		}
		return m
	})
}

func (p *Process) scanStream(name string, r io.Reader, tokenCh chan<- LaunchInfo, cb func(string, string)) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 16*1024), 512*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if info, ok := ParseTokenURL(line); ok {
			select {
			case tokenCh <- info:
			default:
			}
		}
		safe := SanitizeLogLine(line)
		p.appendLog("[" + name + "] " + safe)
		if cb != nil {
			cb(name, safe)
		}
	}
}

func (p *Process) appendLog(entry string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	const maxLines = 64
	p.recentLogs = append(p.recentLogs, entry)
	if len(p.recentLogs) > maxLines {
		p.recentLogs = p.recentLogs[len(p.recentLogs)-maxLines:]
	}
}

func buildCommandArgs(disc Discovery, port int, override []string) []string {
	if len(override) > 0 {
		out := make([]string, 0, len(override)+1)
		out = append(out, disc.DSHEntry)
		for _, a := range override {
			out = append(out, strings.ReplaceAll(a, "{PORT}", strconv.Itoa(port)))
		}
		return out
	}

	args := []string{disc.DSHEntry, "--profile", "web"}
	if disc.PatchFile != "" {
		args = append(args, "--patch", disc.PatchFile)
	}
	args = append(args, "--no-open", "--host", "127.0.0.1", "--port", strconv.Itoa(port))
	return args
}

func buildChildEnv(opts Options, runtimeDir string) []string {
	env := os.Environ()
	if opts.DSHHome != "" {
		env = setEnvVar(env, "DSH_HOME", opts.DSHHome)
		if !hasNonEmptyEnvVar(env, "MNEME_MEMORY_DIR") && !hasNonEmptyEnvVar(env, "DSH_MNEME_MEMORY_DIR") {
			env = setEnvVar(env, "MNEME_MEMORY_DIR", filepath.Join(opts.DSHHome, "memory"))
		}
	}
	env = setEnvVar(env, "DSH_TELEMETRY_DISABLED", "1")
	env = setEnvVar(env, "NO_COLOR", "1")
	// Always require the Go os.OpenRoot helper in production shell launches (fail-closed)
	// and point it at our own shell binary (--internal-rootfs-helper), ignoring ambient overrides.
	env = setEnvVar(env, "DSH_SORA_REQUIRE_ROOTFS_HELPER", "1")
	if exePath, err := resolveExecutableFunc(); err == nil {
		if trimmed := strings.TrimSpace(exePath); trimmed != "" {
			env = setEnvVar(env, "DSH_SORA_ROOTFS_HELPER", trimmed)
			env = setEnvVar(env, "DSH_SORA_REDACT_HELPER", trimmed)
		}
	}
	if skillsDir := resolveBundledSkillDir(runtimeDir); skillsDir != "" && !hasNonEmptyEnvVar(env, "DSH_BUNDLED_SKILL_DIR") {
		env = setEnvVar(env, "DSH_BUNDLED_SKILL_DIR", skillsDir)
	}
	for _, kv := range opts.ExtraEnv {
		if k, v, ok := strings.Cut(kv, "="); ok {
			env = setEnvVar(env, k, v)
		}
	}
	return env
}

func resolveBundledSkillDir(runtimeDir string) string {
	trimmed := strings.TrimSpace(runtimeDir)
	if trimmed == "" {
		return ""
	}
	skillsDir := filepath.Clean(filepath.Join(trimmed, "skills"))
	if !isDir(skillsDir) {
		return ""
	}
	return skillsDir
}

func hasNonEmptyEnvVar(env []string, key string) bool {
	prefix := key + "="
	for _, existing := range env {
		var matched bool
		if runtime.GOOS == "windows" {
			matched = len(existing) >= len(prefix) && strings.EqualFold(existing[:len(prefix)], prefix)
		} else {
			matched = strings.HasPrefix(existing, prefix)
		}
		if matched {
			return strings.TrimSpace(existing[len(prefix):]) != ""
		}
	}
	return false
}

func setEnvVar(env []string, key, value string) []string {
	prefix := key + "="
	for i, existing := range env {
		if runtime.GOOS == "windows" {
			if len(existing) >= len(prefix) && strings.EqualFold(existing[:len(prefix)], prefix) {
				env[i] = prefix + value
				return env
			}
		} else if strings.HasPrefix(existing, prefix) {
			env[i] = prefix + value
			return env
		}
	}
	return append(env, prefix+value)
}

func candidateRuntimeDirs(explicit string) []string {
	var dirs []string
	if strings.TrimSpace(explicit) != "" {
		dirs = append(dirs, explicit)
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		dirs = append(dirs,
			filepath.Join(exeDir, "runtime"),
			filepath.Join(exeDir, "..", "Resources", "runtime"),
		)
	}
	if wd, err := os.Getwd(); err == nil {
		dirs = append(dirs, filepath.Join(wd, "runtime"))
	}
	return dirs
}

func isRegularFile(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir()
}

func isDir(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.IsDir()
}

func waitForHTTPReady(ctx context.Context, baseURL string, exitCh <-chan struct{}) error {
	client := &http.Client{
		Timeout: 1 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	ticker := time.NewTicker(80 * time.Millisecond)
	defer ticker.Stop()

	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/", nil)
		if err == nil {
			resp, err := client.Do(req)
			if err == nil {
				_ = resp.Body.Close()
				// Any HTTP status (200/302/401) proves the loopback listener is serving.
				return nil
			}
		}
		select {
		case <-exitCh:
			return errors.New("child process exited before HTTP listener became ready")
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

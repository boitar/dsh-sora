package harness

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

func TestParseAndSanitizeTokenURL(t *testing.T) {
	line := "\x1b[32mdsh web: http://127.0.0.1:41234/?token=secret-launch-token-xyz\x1b[0m"
	info, ok := ParseTokenURL(line)
	if !ok {
		t.Fatalf("ParseTokenURL failed for %q", line)
	}
	if info.BaseURL != "http://127.0.0.1:41234" || info.Port != 41234 || info.Token != "secret-launch-token-xyz" {
		t.Fatalf("unexpected LaunchInfo: %+v", info)
	}

	sanitized := SanitizeLogLine(line)
	if strings.Contains(sanitized, "secret-launch-token-xyz") {
		t.Fatalf("SanitizeLogLine leaked token: %q", sanitized)
	}
	if !strings.Contains(sanitized, "token=[REDACTED]") {
		t.Fatalf("SanitizeLogLine missing redaction marker: %q", sanitized)
	}

	// Non-loopback host must be rejected.
	if _, ok := ParseTokenURL("dsh web: http://192.168.1.50:3080/?token=abc"); ok {
		t.Fatalf("ParseTokenURL must reject non-loopback host")
	}
}

func TestStartAndStopRealNodeMockHarness(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}

	tmp := t.TempDir()
	mockScript := filepath.Join(tmp, "mock-dsh.mjs")
	code := `
import http from 'node:http';
const port = Number(process.argv[2]);
const token = 'mock-launch-tok-987654';
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});
server.listen(port, '127.0.0.1', () => {
  console.log('dsh web: http://127.0.0.1:' + port + '/?token=' + token);
});
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
`
	if err := os.WriteFile(mockScript, []byte(code), 0o600); err != nil {
		t.Fatalf("write mock script: %v", err)
	}

	ctx := context.Background()
	proc, err := Start(ctx, Options{
		DSHHome:         tmp,
		NodeBin:         nodeBin,
		DSHEntry:        mockScript,
		ExtraArgs:       []string{"{PORT}"},
		StartTimeout:    10 * time.Second,
		ShutdownTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}

	info := proc.Info()
	if info.Token != "mock-launch-tok-987654" {
		t.Errorf("Token = %q, want mock-launch-tok-987654", info.Token)
	}
	if info.Port <= 0 || !strings.HasPrefix(info.BaseURL, "http://127.0.0.1:") {
		t.Errorf("unexpected BaseURL/Port: %+v", info)
	}
	for _, l := range proc.RecentLogs() {
		if strings.Contains(l, "mock-launch-tok-987654") {
			t.Errorf("RecentLogs leaked raw token: %q", l)
		}
	}

	if err := proc.Stop(); err != nil {
		t.Fatalf("Stop() error = %v", err)
	}
	select {
	case <-proc.ExitCh():
	case <-time.After(3 * time.Second):
		t.Fatalf("child process did not exit after Stop()")
	}
}

func TestEncodeWindowsEnvBlock(t *testing.T) {
	block := encodeWindowsEnvBlock([]string{
		"Z_VAR=1",
		"dsh_home=C:\\first",
		"DSH_HOME=C:\\Users\\Alice\\.dsh",
		"BAD_NO_EQ",
		"=EMPTY_KEY",
		"HAS_NUL=abc\x00def",
		"A_VAR=hello",
	})
	if len(block) < 2 || block[len(block)-1] != 0 || block[len(block)-2] != 0 {
		t.Fatalf("expected double-NUL terminated UTF-16 env block, got tail %v", block)
	}

	// Decode entries back from UTF-16 block.
	var decoded []string
	start := 0
	for i := 0; i < len(block)-1; i++ {
		if block[i] == 0 {
			if i > start {
				decoded = append(decoded, string(utf16.Decode(block[start:i])))
			}
			start = i + 1
		}
	}

	want := []string{
		"A_VAR=hello",
		"DSH_HOME=C:\\Users\\Alice\\.dsh",
		"Z_VAR=1",
	}
	if len(decoded) != len(want) {
		t.Fatalf("decoded env entries = %v, want %v", decoded, want)
	}
	for i := range want {
		if decoded[i] != want[i] {
			t.Errorf("decoded[%d] = %q, want %q", i, decoded[i], want[i])
		}
	}
}

func envValue(env []string, key string) (string, bool) {
	prefix := key + "="
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			return entry[len(prefix):], true
		}
	}
	return "", false
}

func TestBuildChildEnvBundledSkillDir(t *testing.T) {
	// Ensure outer host env doesn't interfere with subtests.
	if prev, existed := os.LookupEnv("DSH_BUNDLED_SKILL_DIR"); existed {
		t.Cleanup(func() { _ = os.Setenv("DSH_BUNDLED_SKILL_DIR", prev) })
		_ = os.Unsetenv("DSH_BUNDLED_SKILL_DIR")
	}

	t.Run("injects when runtime skills dir exists", func(t *testing.T) {
		rtDir := t.TempDir()
		skillsDir := filepath.Join(rtDir, "skills")
		if err := os.MkdirAll(skillsDir, 0o755); err != nil {
			t.Fatalf("mkdir skills: %v", err)
		}

		env := buildChildEnv(Options{RuntimeDir: rtDir}, rtDir)
		got, ok := envValue(env, "DSH_BUNDLED_SKILL_DIR")
		if !ok {
			t.Fatalf("expected DSH_BUNDLED_SKILL_DIR to be injected")
		}
		if got != filepath.Clean(skillsDir) {
			t.Fatalf("DSH_BUNDLED_SKILL_DIR = %q, want %q", got, filepath.Clean(skillsDir))
		}
	})

	t.Run("omits when runtime skills dir does not exist", func(t *testing.T) {
		rtDir := t.TempDir()
		env := buildChildEnv(Options{RuntimeDir: rtDir}, rtDir)
		if got, ok := envValue(env, "DSH_BUNDLED_SKILL_DIR"); ok && strings.TrimSpace(got) != "" {
			t.Fatalf("expected DSH_BUNDLED_SKILL_DIR not to be injected, got %q", got)
		}
	})

	t.Run("preserves external DSH_BUNDLED_SKILL_DIR env var", func(t *testing.T) {
		rtDir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(rtDir, "skills"), 0o755); err != nil {
			t.Fatalf("mkdir skills: %v", err)
		}
		custom := filepath.Join(t.TempDir(), "custom-skills")
		t.Setenv("DSH_BUNDLED_SKILL_DIR", custom)

		env := buildChildEnv(Options{RuntimeDir: rtDir}, rtDir)
		got, ok := envValue(env, "DSH_BUNDLED_SKILL_DIR")
		if !ok || got != custom {
			t.Fatalf("DSH_BUNDLED_SKILL_DIR = %q (ok=%v), want external %q", got, ok, custom)
		}
	})

	t.Run("allows ExtraEnv override", func(t *testing.T) {
		rtDir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(rtDir, "skills"), 0o755); err != nil {
			t.Fatalf("mkdir skills: %v", err)
		}
		override := filepath.Join(t.TempDir(), "extra-skills")
		env := buildChildEnv(Options{
			RuntimeDir: rtDir,
			ExtraEnv:   []string{"DSH_BUNDLED_SKILL_DIR=" + override},
		}, rtDir)
		got, ok := envValue(env, "DSH_BUNDLED_SKILL_DIR")
		if !ok || got != override {
			t.Fatalf("DSH_BUNDLED_SKILL_DIR = %q (ok=%v), want ExtraEnv %q", got, ok, override)
		}
	})

	t.Run("DiscoverRuntime populates BundledSkillDir only when present", func(t *testing.T) {
		rtDir := t.TempDir()
		nodePath := filepath.Join(rtDir, "node", "node")
		if err := os.MkdirAll(filepath.Dir(nodePath), 0o755); err != nil {
			t.Fatalf("mkdir node: %v", err)
		}
		if err := os.WriteFile(nodePath, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatalf("write node: %v", err)
		}
		entryPath := filepath.Join(rtDir, "dsh", "index.js")
		if err := os.MkdirAll(filepath.Dir(entryPath), 0o755); err != nil {
			t.Fatalf("mkdir dsh: %v", err)
		}
		if err := os.WriteFile(entryPath, []byte(""), 0o600); err != nil {
			t.Fatalf("write entry: %v", err)
		}

		disc, err := DiscoverRuntime(Options{RuntimeDir: rtDir, NodeBin: nodePath, DSHEntry: entryPath})
		if err != nil {
			t.Fatalf("DiscoverRuntime() error = %v", err)
		}
		if disc.BundledSkillDir != "" {
			t.Fatalf("expected empty BundledSkillDir before creating skills/, got %q", disc.BundledSkillDir)
		}

		skillsDir := filepath.Join(rtDir, "skills")
		if err := os.MkdirAll(skillsDir, 0o755); err != nil {
			t.Fatalf("mkdir skills: %v", err)
		}
		disc, err = DiscoverRuntime(Options{RuntimeDir: rtDir, NodeBin: nodePath, DSHEntry: entryPath})
		if err != nil {
			t.Fatalf("DiscoverRuntime() error = %v", err)
		}
		if disc.BundledSkillDir != filepath.Clean(skillsDir) {
			t.Fatalf("BundledSkillDir = %q, want %q", disc.BundledSkillDir, filepath.Clean(skillsDir))
		}
	})
}

func TestBuildChildEnvMnemeMemoryDir(t *testing.T) {
	t.Setenv("MNEME_MEMORY_DIR", "")
	t.Setenv("DSH_MNEME_MEMORY_DIR", "")
	customHome := filepath.Join(t.TempDir(), "custom-dsh")
	env := buildChildEnv(Options{DSHHome: customHome}, "")
	got, ok := envValue(env, "MNEME_MEMORY_DIR")
	want := filepath.Join(customHome, "memory")
	if !ok || got != want {
		t.Fatalf("MNEME_MEMORY_DIR = %q (ok=%v), want %q", got, ok, want)
	}

	// Respect explicit external MNEME_MEMORY_DIR override.
	explicit := filepath.Join(t.TempDir(), "explicit-mem")
	t.Setenv("MNEME_MEMORY_DIR", explicit)
	env2 := buildChildEnv(Options{DSHHome: customHome}, "")
	got2, ok2 := envValue(env2, "MNEME_MEMORY_DIR")
	if !ok2 || got2 != explicit {
		t.Fatalf("MNEME_MEMORY_DIR = %q (ok=%v), want explicit %q", got2, ok2, explicit)
	}
}

func TestBuildChildEnvRootFSHelper(t *testing.T) {
	// Even if ambient env tries to disable or spoof the helper, buildChildEnv must enforce
	// DSH_SORA_REQUIRE_ROOTFS_HELPER=1 and pin DSH_SORA_ROOTFS_HELPER to os.Executable().
	t.Setenv("DSH_SORA_REQUIRE_ROOTFS_HELPER", "0")
	t.Setenv("DSH_SORA_ROOTFS_HELPER", "/tmp/spoofed-helper")

	wantExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable(): %v", err)
	}

	env := buildChildEnv(Options{DSHHome: t.TempDir()}, "")
	reqVal, reqOK := envValue(env, "DSH_SORA_REQUIRE_ROOTFS_HELPER")
	if !reqOK || reqVal != "1" {
		t.Fatalf("DSH_SORA_REQUIRE_ROOTFS_HELPER = %q (ok=%v), want 1", reqVal, reqOK)
	}
	binVal, binOK := envValue(env, "DSH_SORA_ROOTFS_HELPER")
	if !binOK || binVal != wantExe {
		t.Fatalf("DSH_SORA_ROOTFS_HELPER = %q (ok=%v), want %q", binVal, binOK, wantExe)
	}
	redactVal, redactOK := envValue(env, "DSH_SORA_REDACT_HELPER")
	if !redactOK || redactVal != wantExe {
		t.Fatalf("DSH_SORA_REDACT_HELPER = %q (ok=%v), want %q", redactVal, redactOK, wantExe)
	}
}

func TestStopRequiresConfirmedExit(t *testing.T) {
	p := &Process{exitCh: make(chan struct{})}
	if err := p.Stop(); err == nil || !strings.Contains(err.Error(), "timeout") {
		t.Fatal(err)
	}
	close(p.exitCh)
	if err := p.Stop(); err != nil {
		t.Fatal(err)
	}
}

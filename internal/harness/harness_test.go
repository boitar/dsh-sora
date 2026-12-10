package harness

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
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

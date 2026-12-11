package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/boitar/dsh-sora/internal/config"
)

func TestInspectDSHHomeValidationCases(t *testing.T) {
	parent := t.TempDir()
	current := filepath.Join(parent, "current-dsh")
	if err := os.MkdirAll(filepath.Join(current, "profiles", "web"), 0o700); err != nil {
		t.Fatalf("mkdir current: %v", err)
	}
	if err := os.WriteFile(filepath.Join(current, ".credentials.yaml"), []byte("records: {}\n"), 0o600); err != nil {
		t.Fatalf("write creds: %v", err)
	}
	if err := os.WriteFile(filepath.Join(current, "profiles", "web", "cordis.patch.yml"), []byte("[]\n"), 0o600); err != nil {
		t.Fatalf("write patch: %v", err)
	}

	plentyDisk := func(string) (uint64, error) { return 10 * 1024 * 1024 * 1024, nil }

	// 1. Empty, relative, UNC paths rejected
	for _, tc := range []struct {
		name string
		raw  string
		code string
	}{
		{"empty", "", "empty_path"},
		{"relative", "relative/dsh", "not_absolute"},
		{"unc_backslash", `\\server\share\dsh`, "unc_or_device_path"},
		{"unc_slash", "//server/share/dsh", "unc_or_device_path"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			diag := InspectDSHHome(current, tc.raw, plentyDisk)
			if diag.CanSwitch || diag.CanMigrate || diag.BlockedCode != tc.code {
				t.Fatalf("got %+v, want blockedCode=%q", diag, tc.code)
			}
		})
	}

	// 2. Same directory rejected
	if diag := InspectDSHHome(current, current, plentyDisk); diag.CanSwitch || diag.BlockedCode != "same_directory" {
		t.Fatalf("same directory: got %+v", diag)
	}

	// 3. Target inside source rejected
	nestedChild := filepath.Join(current, "nested")
	if diag := InspectDSHHome(current, nestedChild, plentyDisk); diag.CanSwitch || diag.BlockedCode != "target_inside_source" {
		t.Fatalf("target inside source: got %+v", diag)
	}

	// 4. Source inside target (target is parent) rejected
	if diag := InspectDSHHome(current, parent, plentyDisk); diag.CanSwitch || diag.BlockedCode != "source_inside_target" {
		t.Fatalf("source inside target: got %+v", diag)
	}

	// 5. Symlink target or symlink parent rejected
	if runtime.GOOS != "windows" {
		realOutside := t.TempDir()
		symDir := filepath.Join(parent, "sym-link")
		if err := os.Symlink(realOutside, symDir); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		if diag := InspectDSHHome(current, symDir, plentyDisk); diag.CanSwitch || diag.BlockedCode != "symlink_rejected" {
			t.Fatalf("symlink target: got %+v", diag)
		}
		if diag := InspectDSHHome(current, filepath.Join(symDir, "sub"), plentyDisk); diag.CanSwitch || diag.BlockedCode != "symlink_rejected" {
			t.Fatalf("symlink parent: got %+v", diag)
		}
	}

	// 6. Non-empty existing target: switch allowed, migrate blocked
	nonEmptyTarget := filepath.Join(parent, "non-empty")
	if err := os.MkdirAll(nonEmptyTarget, 0o700); err != nil {
		t.Fatalf("mkdir non-empty: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nonEmptyTarget, "keep.txt"), []byte("keep"), 0o600); err != nil {
		t.Fatalf("write keep: %v", err)
	}
	diagNonEmpty := InspectDSHHome(current, nonEmptyTarget, plentyDisk)
	if !diagNonEmpty.CanSwitch || diagNonEmpty.CanMigrate || diagNonEmpty.MigrateBlockedCode != "target_not_empty" || diagNonEmpty.TargetEntryCount != 1 {
		t.Fatalf("non-empty target: got %+v", diagNonEmpty)
	}

	// 7. Insufficient disk space: switch allowed, migrate blocked
	cleanTarget := filepath.Join(parent, "fresh-target")
	tinyDisk := func(string) (uint64, error) { return 1024, nil }
	diagTiny := InspectDSHHome(current, cleanTarget, tinyDisk)
	if !diagTiny.CanSwitch || diagTiny.CanMigrate || diagTiny.MigrateBlockedCode != "insufficient_space" || diagTiny.HasEnoughSpace {
		t.Fatalf("insufficient disk space: got %+v", diagTiny)
	}

	// 8. Clean nonexistent target with plenty space: both switch & migrate allowed
	diagOK := InspectDSHHome(current, cleanTarget, plentyDisk)
	if !diagOK.CanSwitch || !diagOK.CanMigrate || !diagOK.Writable || !diagOK.HasEnoughSpace || diagOK.SourceFileCount != 2 {
		t.Fatalf("clean target: got %+v", diagOK)
	}
}

func TestMigrateDSHHomeDirCopiesVerifiesSkipsTransientAndPreservesBackup(t *testing.T) {
	parent := t.TempDir()
	src := filepath.Join(parent, "src-dsh")
	if err := os.MkdirAll(filepath.Join(src, "profiles", "web"), 0o700); err != nil {
		t.Fatalf("mkdir src: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(src, "memory"), 0o700); err != nil {
		t.Fatalf("mkdir memory: %v", err)
	}

	credsContent := []byte("records:\n  DEMO_KEY: secret\n")
	patchContent := []byte("- id: test\n")
	memContent := []byte("sqlite-bytes-1234567890")
	if err := os.WriteFile(filepath.Join(src, ".credentials.yaml"), credsContent, 0o644); err != nil {
		t.Fatalf("write creds: %v", err)
	}
	if err := os.WriteFile(filepath.Join(src, "profiles", "web", "cordis.patch.yml"), patchContent, 0o600); err != nil {
		t.Fatalf("write patch: %v", err)
	}
	if err := os.WriteFile(filepath.Join(src, "memory", "memory.db"), memContent, 0o600); err != nil {
		t.Fatalf("write memory.db: %v", err)
	}
	// Transient files that MUST be skipped
	if err := os.WriteFile(filepath.Join(src, ".singleinstance.lock"), []byte("lock"), 0o600); err != nil {
		t.Fatalf("write .singleinstance.lock: %v", err)
	}
	if err := os.WriteFile(filepath.Join(src, ".dsh-sora-abc.lock"), []byte("lock2"), 0o600); err != nil {
		t.Fatalf("write .lock: %v", err)
	}
	if err := os.WriteFile(filepath.Join(src, ".dsh-sora-abc.sock"), []byte("sock"), 0o600); err != nil {
		t.Fatalf("write .sock: %v", err)
	}
	if err := os.WriteFile(filepath.Join(src, ".dsh-sora-abc.wake.json"), []byte("{}"), 0o600); err != nil {
		t.Fatalf("write .wake.json: %v", err)
	}
	if runtime.GOOS != "windows" {
		outside := filepath.Join(t.TempDir(), "escape.txt")
		_ = os.WriteFile(outside, []byte("outside"), 0o600)
		if err := os.Symlink(outside, filepath.Join(src, "escape-link")); err != nil {
			t.Fatalf("write symlink: %v", err)
		}
	}

	// Migrate into an existing empty directory
	dstEmpty := filepath.Join(parent, "dst-empty")
	if err := os.MkdirAll(dstEmpty, 0o700); err != nil {
		t.Fatalf("mkdir dstEmpty: %v", err)
	}

	stats, err := MigrateDSHHomeDir(src, dstEmpty)
	if err != nil {
		t.Fatalf("MigrateDSHHomeDir(empty) error = %v", err)
	}
	wantBytes := uint64(len(credsContent) + len(patchContent) + len(memContent))
	if stats.CopiedFiles != 3 || stats.CopiedBytes != wantBytes {
		t.Fatalf("stats = %+v, want files=3 bytes=%d", stats, wantBytes)
	}

	// Verify copied files and tightened permissions
	gotCreds, err := os.ReadFile(filepath.Join(dstEmpty, ".credentials.yaml"))
	if err != nil || !bytes.Equal(gotCreds, credsContent) {
		t.Fatalf("copied credentials mismatch: err=%v content=%q", err, gotCreds)
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(filepath.Join(dstEmpty, ".credentials.yaml"))
		if st.Mode().Perm() != 0o600 {
			t.Errorf("migrated .credentials.yaml perm = %o, want 0600", st.Mode().Perm())
		}
	}
	// Transient files and symlinks MUST NOT be copied
	for _, skipped := range []string{".singleinstance.lock", ".dsh-sora-abc.lock", ".dsh-sora-abc.sock", ".dsh-sora-abc.wake.json", "escape-link"} {
		if _, err := os.Lstat(filepath.Join(dstEmpty, skipped)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("expected %s to be skipped, got err=%v", skipped, err)
		}
	}
	// Original source directory MUST remain intact as backup
	if _, err := os.Stat(filepath.Join(src, ".credentials.yaml")); err != nil {
		t.Fatalf("original source backup must remain untouched: %v", err)
	}

	// Migrating into non-empty target MUST fail and leave no staging temp dir behind
	if _, err := MigrateDSHHomeDir(src, dstEmpty); err == nil {
		t.Fatalf("expected error migrating into non-empty target")
	}
	parentEntries, _ := os.ReadDir(parent)
	for _, e := range parentEntries {
		if strings.Contains(e.Name(), ".dsh-migrating-") {
			t.Errorf("stale migration temp dir leaked: %s", e.Name())
		}
	}
}

func TestProxyDSHHomeRoutesSecurityAndConcurrency(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer backend.Close()

	parent := t.TempDir()
	current := filepath.Join(parent, "cur-dsh")
	if err := os.MkdirAll(current, 0o700); err != nil {
		t.Fatalf("mkdir current: %v", err)
	}
	if err := os.WriteFile(filepath.Join(current, ".credentials.yaml"), []byte("records: {}\n"), 0o600); err != nil {
		t.Fatalf("write creds: %v", err)
	}

	applyStarted := make(chan DSHHomeApplyRequest, 1)
	releaseApply := make(chan error, 1)
	var mu sync.Mutex
	var appliedReqs []DSHHomeApplyRequest

	srv, err := Start(context.Background(), Options{
		AppConfig: config.AppConfig{
			AppName:          "DSH Sora",
			AppID:            "io.github.dsh-sora.test",
			DSHHome:          current,
			DSHHomeSource:    config.DSHHomeSourceDefault,
			DefaultDSHHome:   current,
			CanChangeDSHHome: true,
		},
		BackendURL:    backend.URL,
		DiskFreeBytes: func(string) (uint64, error) { return 5 * 1024 * 1024 * 1024, nil },
		ManageDSHHome: func(req DSHHomeApplyRequest) error {
			mu.Lock()
			appliedReqs = append(appliedReqs, req)
			mu.Unlock()
			applyStarted <- req
			return <-releaseApply
		},
	})
	if err != nil {
		t.Fatalf("proxy.Start: %v", err)
	}
	defer srv.Close(context.Background())

	client := &http.Client{Timeout: 5 * time.Second}
	addBridgeHeaders := func(req *http.Request, includeCSRF bool) {
		req.Header.Set(BridgeHeaderName, "1")
		req.Header.Set("Origin", srv.BaseURL())
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Mode", "cors")
		if includeCSRF {
			req.Header.Set(CSRFHeaderName, srv.CSRFToken())
		}
	}

	// 1. bridge-config exposes dshHome metadata + manageDshHome capability
	reqCfg, _ := http.NewRequest(http.MethodGet, srv.BaseURL()+"/__dsh_sora/api/bridge-config", nil)
	addBridgeHeaders(reqCfg, false)
	respCfg, err := client.Do(reqCfg)
	if err != nil {
		t.Fatalf("GET bridge-config: %v", err)
	}
	defer respCfg.Body.Close()
	var cfgPayload struct {
		OK               bool            `json:"ok"`
		DSHHome          string          `json:"dshHome"`
		DSHHomeSource    string          `json:"dshHomeSource"`
		DefaultDSHHome   string          `json:"defaultDshHome"`
		CanChangeDSHHome bool            `json:"canChangeDshHome"`
		Capabilities     map[string]bool `json:"capabilities"`
	}
	if err := json.NewDecoder(respCfg.Body).Decode(&cfgPayload); err != nil {
		t.Fatalf("decode bridge-config: %v", err)
	}
	if !cfgPayload.OK || cfgPayload.DSHHome != current || cfgPayload.DSHHomeSource != config.DSHHomeSourceDefault || !cfgPayload.CanChangeDSHHome || !cfgPayload.Capabilities["manageDshHome"] {
		t.Fatalf("unexpected bridge-config payload: %+v", cfgPayload)
	}

	// 2. inspect & apply reject missing CSRF or missing Bridge header (403)
	target := filepath.Join(parent, "next-dsh")
	bodyBytes, _ := json.Marshal(map[string]string{"targetDir": target, "mode": "migrate"})

	reqNoCSRF, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/dsh-home/inspect", bytes.NewReader(bodyBytes))
	addBridgeHeaders(reqNoCSRF, false)
	if resp, err := client.Do(reqNoCSRF); err != nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("inspect without CSRF: err=%v status=%v", err, resp.StatusCode)
	}

	reqNoBridge, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/dsh-home/apply", bytes.NewReader(bodyBytes))
	reqNoBridge.Header.Set(CSRFHeaderName, srv.CSRFToken())
	if resp, err := client.Do(reqNoBridge); err != nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("apply without Bridge header: err=%v status=%v", err, resp.StatusCode)
	}

	// 3. valid inspect returns 200 OK with CanMigrate=true
	reqInsp, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/dsh-home/inspect", bytes.NewReader(bodyBytes))
	addBridgeHeaders(reqInsp, true)
	respInsp, err := client.Do(reqInsp)
	if err != nil {
		t.Fatalf("POST inspect: %v", err)
	}
	defer respInsp.Body.Close()
	var diag DSHHomeInspectResult
	if err := json.NewDecoder(respInsp.Body).Decode(&diag); err != nil {
		t.Fatalf("decode inspect: %v", err)
	}
	if respInsp.StatusCode != http.StatusOK || !diag.CanMigrate || !diag.CanSwitch {
		t.Fatalf("unexpected inspect response: status=%d diag=%+v", respInsp.StatusCode, diag)
	}

	// 4. valid apply returns 202 Accepted, blocks concurrent second apply with 409, and unlocks on error rollback
	reqApply1, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/dsh-home/apply", bytes.NewReader(bodyBytes))
	addBridgeHeaders(reqApply1, true)
	respApply1, err := client.Do(reqApply1)
	if err != nil {
		t.Fatalf("POST apply #1: %v", err)
	}
	_ = respApply1.Body.Close()
	if respApply1.StatusCode != http.StatusAccepted {
		t.Fatalf("apply #1 status = %d, want 202", respApply1.StatusCode)
	}

	select {
	case gotReq := <-applyStarted:
		if gotReq.TargetDir != target || gotReq.Mode != DSHHomeModeMigrate {
			t.Fatalf("unexpected apply request: %+v", gotReq)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for background ManageDSHHome invocation")
	}

	// Concurrent second apply MUST be rejected with 409 Conflict
	reqApply2, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/dsh-home/apply", bytes.NewReader(bodyBytes))
	addBridgeHeaders(reqApply2, true)
	respApply2, err := client.Do(reqApply2)
	if err != nil {
		t.Fatalf("POST apply #2: %v", err)
	}
	_ = respApply2.Body.Close()
	if respApply2.StatusCode != http.StatusConflict {
		t.Fatalf("concurrent apply #2 status = %d, want 409", respApply2.StatusCode)
	}

	// Simulate failure so lock releases and subsequent apply can proceed
	releaseApply <- errors.New("simulated copy error")
	time.Sleep(50 * time.Millisecond)

	reqApply3, _ := http.NewRequest(http.MethodPost, srv.BaseURL()+"/__dsh_sora/api/dsh-home/apply", bytes.NewReader(bodyBytes))
	addBridgeHeaders(reqApply3, true)
	respApply3, err := client.Do(reqApply3)
	if err != nil {
		t.Fatalf("POST apply #3 after failure rollback: %v", err)
	}
	_ = respApply3.Body.Close()
	if respApply3.StatusCode != http.StatusAccepted {
		t.Fatalf("apply #3 status = %d, want 202 after lock release", respApply3.StatusCode)
	}
	<-applyStarted
	releaseApply <- nil

	// 5. Locked CanChangeDSHHome=false rejects apply with 409 Conflict
	srvLocked, err := Start(context.Background(), Options{
		AppConfig: config.AppConfig{
			AppName:          "DSH Sora",
			AppID:            "io.github.dsh-sora.test",
			DSHHome:          current,
			DSHHomeSource:    config.DSHHomeSourceEnv,
			CanChangeDSHHome: false,
		},
		BackendURL:    backend.URL,
		ManageDSHHome: func(DSHHomeApplyRequest) error { return nil },
	})
	if err != nil {
		t.Fatalf("proxy.Start locked: %v", err)
	}
	defer srvLocked.Close(context.Background())

	reqLocked, _ := http.NewRequest(http.MethodPost, srvLocked.BaseURL()+"/__dsh_sora/api/dsh-home/apply", bytes.NewReader(bodyBytes))
	reqLocked.Header.Set(BridgeHeaderName, "1")
	reqLocked.Header.Set("Origin", srvLocked.BaseURL())
	reqLocked.Header.Set("Sec-Fetch-Site", "same-origin")
	reqLocked.Header.Set("Sec-Fetch-Mode", "cors")
	reqLocked.Header.Set(CSRFHeaderName, srvLocked.CSRFToken())
	respLocked, err := client.Do(reqLocked)
	if err != nil {
		t.Fatalf("POST locked apply: %v", err)
	}
	_ = respLocked.Body.Close()
	if respLocked.StatusCode != http.StatusConflict {
		t.Fatalf("locked apply status = %d, want 409", respLocked.StatusCode)
	}
}

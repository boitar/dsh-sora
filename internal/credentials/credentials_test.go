package credentials

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestSetRefCreatesVersion1NestedSchemaAndMode0600(t *testing.T) {
	tmp := t.TempDir()
	secret := "test-token-value-12345"

	doc, err := SetRef(tmp, "MY_GATEWAY_KEY", secret)
	if err != nil {
		t.Fatalf("SetRef() error = %v", err)
	}
	if doc.Version != 1 || doc.Refs["MY_GATEWAY_KEY"] != secret {
		t.Fatalf("unexpected doc: %+v", doc)
	}

	raw, err := os.ReadFile(Path(tmp))
	if err != nil {
		t.Fatalf("read file: %v", err)
	}
	text := string(raw)
	if !strings.Contains(text, "version: 1") || !strings.Contains(text, "refs:") || !strings.Contains(text, "MY_GATEWAY_KEY:") {
		t.Fatalf("unexpected YAML output:\n%s", text)
	}

	if runtime.GOOS != "windows" {
		info, err := os.Stat(Path(tmp))
		if err != nil {
			t.Fatalf("stat: %v", err)
		}
		if got := info.Mode().Perm(); got != 0o600 {
			t.Fatalf("file permissions = %o, want 0600", got)
		}
	}

	// Reload and verify round-trip + HasAnyCredential
	has, loaded, err := HasAnyCredential(tmp)
	if err != nil {
		t.Fatalf("HasAnyCredential() error = %v", err)
	}
	if !has || loaded.Refs["MY_GATEWAY_KEY"] != secret {
		t.Fatalf("expected credential to be detected on reload")
	}
}

func TestLegacyFlatLayoutDetectedAndPreservedOnUpgrade(t *testing.T) {
	tmp := t.TempDir()
	legacy := "EXISTING_KEY: alpha-secret\nSECOND_KEY: beta-secret\n"
	if err := os.WriteFile(filepath.Join(tmp, Filename), []byte(legacy), 0o600); err != nil {
		t.Fatalf("write legacy file: %v", err)
	}

	doc, err := Load(tmp)
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if !doc.LegacyFlatDetected || doc.LegacyWarning == "" {
		t.Fatalf("expected LegacyFlatDetected with warning, got %+v", doc)
	}
	if doc.Refs["EXISTING_KEY"] != "alpha-secret" || doc.Refs["SECOND_KEY"] != "beta-secret" {
		t.Fatalf("legacy refs not preserved: %+v", doc.Refs)
	}

	// Adding a new key must upgrade to version: 1 without losing legacy keys.
	upgraded, err := SetRef(tmp, "THIRD_KEY", "gamma-secret")
	if err != nil {
		t.Fatalf("SetRef() on legacy doc error = %v", err)
	}
	if upgraded.LegacyFlatDetected {
		t.Fatalf("upgraded document should clear LegacyFlatDetected")
	}
	reloaded, err := Load(tmp)
	if err != nil {
		t.Fatalf("reload error = %v", err)
	}
	if reloaded.LegacyFlatDetected {
		t.Fatalf("reloaded upgraded document should be version 1")
	}
	for k, want := range map[string]string{
		"EXISTING_KEY": "alpha-secret",
		"SECOND_KEY":   "beta-secret",
		"THIRD_KEY":    "gamma-secret",
	} {
		if reloaded.Refs[k] != want {
			t.Errorf("reloaded.Refs[%q] = %q, want %q", k, reloaded.Refs[k], want)
		}
	}
}

func TestPreservesRecordsAndRejectsInvalidRef(t *testing.T) {
	tmp := t.TempDir()
	initial := "version: 1\nrefs:\n  KEY_A: val-a\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n"
	if err := os.WriteFile(Path(tmp), []byte(initial), 0o600); err != nil {
		t.Fatalf("write initial: %v", err)
	}

	if _, err := SetRef(tmp, "bad-key-name", "val"); err == nil {
		t.Fatalf("expected error for non-POSIX ref name")
	}

	if _, err := SetRef(tmp, "KEY_B", "val-b"); err != nil {
		t.Fatalf("SetRef(KEY_B) error = %v", err)
	}
	reloaded, err := Load(tmp)
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if reloaded.Refs["KEY_A"] != "val-a" || reloaded.Refs["KEY_B"] != "val-b" {
		t.Fatalf("refs mismatch: %+v", reloaded.Refs)
	}
	if _, ok := reloaded.Records["client-connection/browser-session"]; !ok {
		t.Fatalf("records entry was lost on save: %+v", reloaded.Records)
	}
}

func TestSetRefConcurrentNoLostUpdates(t *testing.T) {
	homeA := t.TempDir()
	homeB := t.TempDir()

	const workers = 16
	var wg sync.WaitGroup
	errCh := make(chan error, workers*2)
	start := make(chan struct{})

	for i := 0; i < workers; i++ {
		i := i
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			ref := fmt.Sprintf("CONCURRENT_KEY_%02d", i)
			val := fmt.Sprintf("value-%02d", i)
			if _, err := SetRef(homeA, ref, val); err != nil {
				errCh <- fmt.Errorf("homeA %s: %w", ref, err)
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			ref := fmt.Sprintf("OTHER_HOME_KEY_%02d", i)
			val := fmt.Sprintf("other-%02d", i)
			if _, err := SetRef(homeB, ref, val); err != nil {
				errCh <- fmt.Errorf("homeB %s: %w", ref, err)
			}
		}()
	}

	close(start)
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent SetRef failed: %v", err)
	}

	docA, err := Load(homeA)
	if err != nil {
		t.Fatalf("Load(homeA) error = %v", err)
	}
	if len(docA.Refs) != workers {
		t.Fatalf("homeA has %d refs, want %d (lost update detected)", len(docA.Refs), workers)
	}
	for i := 0; i < workers; i++ {
		ref := fmt.Sprintf("CONCURRENT_KEY_%02d", i)
		want := fmt.Sprintf("value-%02d", i)
		if docA.Refs[ref] != want {
			t.Errorf("homeA.Refs[%q] = %q, want %q", ref, docA.Refs[ref], want)
		}
	}

	docB, err := Load(homeB)
	if err != nil {
		t.Fatalf("Load(homeB) error = %v", err)
	}
	if len(docB.Refs) != workers {
		t.Fatalf("homeB has %d refs, want %d (lost update detected)", len(docB.Refs), workers)
	}
}

func TestSetRefConcurrentAcrossSymlinkAliasNoLostUpdates(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	root := t.TempDir()
	realHome := filepath.Join(root, "real-home")
	if err := os.MkdirAll(realHome, 0o700); err != nil {
		t.Fatalf("mkdir realHome: %v", err)
	}
	aliasHome := filepath.Join(root, "alias-home")
	if err := os.Symlink(realHome, aliasHome); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	// Target file does not exist initially; verify lock keys still match.
	if gotReal, gotAlias := canonicalLockKey(Path(realHome)), canonicalLockKey(Path(aliasHome)); gotReal != gotAlias {
		t.Fatalf("canonicalLockKey mismatch: real=%q alias=%q", gotReal, gotAlias)
	}

	const perPath = 8
	var wg sync.WaitGroup
	errCh := make(chan error, perPath*2)
	start := make(chan struct{})

	for i := 0; i < perPath; i++ {
		i := i
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			ref := fmt.Sprintf("REAL_KEY_%02d", i)
			if _, err := SetRef(realHome, ref, fmt.Sprintf("r-%02d", i)); err != nil {
				errCh <- err
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			ref := fmt.Sprintf("ALIAS_KEY_%02d", i)
			if _, err := SetRef(aliasHome, ref, fmt.Sprintf("a-%02d", i)); err != nil {
				errCh <- err
			}
		}()
	}

	close(start)
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent symlink SetRef failed: %v", err)
	}

	doc, err := Load(realHome)
	if err != nil {
		t.Fatalf("Load(realHome) error = %v", err)
	}
	if len(doc.Refs) != perPath*2 {
		t.Fatalf("expected %d refs across symlink aliases, got %d (lost update detected)", perPath*2, len(doc.Refs))
	}
	for i := 0; i < perPath; i++ {
		if doc.Refs[fmt.Sprintf("REAL_KEY_%02d", i)] != fmt.Sprintf("r-%02d", i) {
			t.Errorf("missing REAL_KEY_%02d", i)
		}
		if doc.Refs[fmt.Sprintf("ALIAS_KEY_%02d", i)] != fmt.Sprintf("a-%02d", i) {
			t.Errorf("missing ALIAS_KEY_%02d", i)
		}
	}
}

func TestHasAnyCredentialIgnoresSystemBrowserSessionRecord(t *testing.T) {
	tmp := t.TempDir()
	// DSH writes records.client-connection/browser-session on first boot even when
	// no model API key has been configured yet.
	raw := "version: 1\nrefs: {}\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n"
	if err := os.WriteFile(Path(tmp), []byte(raw), 0o600); err != nil {
		t.Fatalf("write credentials: %v", err)
	}

	has, doc, err := HasAnyCredential(tmp, "NON_EXISTENT_MODEL_API_KEY_TEST")
	if err != nil {
		t.Fatalf("HasAnyCredential() error = %v", err)
	}
	if has {
		t.Fatalf("expected HasAnyCredential=false when only client-connection/* system record exists, got true (doc=%+v)", doc)
	}

	// Non-system model record or ref must still count as configured.
	rawWithProvider := raw + "  custom-provider/oauth:\n    kind: token\n"
	if err := os.WriteFile(Path(tmp), []byte(rawWithProvider), 0o600); err != nil {
		t.Fatalf("write provider record: %v", err)
	}
	has, _, err = HasAnyCredential(tmp, "NON_EXISTENT_MODEL_API_KEY_TEST")
	if err != nil {
		t.Fatalf("HasAnyCredential() error = %v", err)
	}
	if !has {
		t.Fatalf("expected HasAnyCredential=true when a non-system record exists")
	}
}

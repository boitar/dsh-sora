package harness

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

func writeBundleFixture(t *testing.T, runtimeDir, bundleYAML string) {
	t.Helper()
	p := DeploymentBundlePatchPath(runtimeDir)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir bundle dir: %v", err)
	}
	if err := os.WriteFile(p, []byte(bundleYAML), 0o644); err != nil {
		t.Fatalf("write bundle yaml: %v", err)
	}
}

const sampleBundleYAML = `- id: llm-pi-ai
  config:
    providers:
      corp-gateway:
        displayName: Corp Gateway
        api: openai-completions
        baseURL: https://api.example.invalid/v1
        apiKeyEnv: CORP_API_KEY
        models:
          - id: model-a
            contextWindow: 131072
            maxTokens: 16384
          - id: model-b
            contextWindow: 262144
            maxTokens: 32768
          - id: model-c
            contextWindow: 131072
            maxTokens: 8192
- id: agent-default-model
  config:
    provider: corp-gateway
    model: model-a
`

func TestEnsureProfileDeploymentBundle(t *testing.T) {
	dshHome := t.TempDir()

	// 1. No profile package.json yet -> no-op.
	changed, err := EnsureProfileDeploymentBundle(dshHome)
	if err != nil {
		t.Fatalf("unexpected error on missing package.json: %v", err)
	}
	if changed {
		t.Fatalf("expected changed=false when profile package.json does not exist")
	}

	// 2. Legacy v0.2.0 package.json -> appends @dsh-sora/dsh-deployment-bundle after upstream bundles.
	pkgPath := filepath.Join(dshHome, "profiles", "web", "package.json")
	if err := os.MkdirAll(filepath.Dir(pkgPath), 0o700); err != nil {
		t.Fatal(err)
	}
	legacyPkg := `{
  "name": "dsh-profile-web",
  "private": true,
  "dependencies": { "custom-pkg": "1.0.0" },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
    }
  }
}
`
	if err := os.WriteFile(pkgPath, []byte(legacyPkg), 0o600); err != nil {
		t.Fatal(err)
	}

	changed, err = EnsureProfileDeploymentBundle(dshHome)
	if err != nil {
		t.Fatalf("EnsureProfileDeploymentBundle failed: %v", err)
	}
	if !changed {
		t.Fatalf("expected changed=true for legacy manifest")
	}

	raw, err := os.ReadFile(pkgPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	bundles := parsed["dsh"].(map[string]any)["profile"].(map[string]any)["bundles"].([]any)
	if len(bundles) != 3 || bundles[2] != DeploymentBundleName {
		t.Fatalf("unexpected bundles after upgrade: %#v", bundles)
	}
	// Preserve unrelated fields.
	deps := parsed["dependencies"].(map[string]any)
	if deps["custom-pkg"] != "1.0.0" {
		t.Fatalf("expected unrelated dependencies preserved, got %#v", deps)
	}

	// 3. Second call is idempotent.
	changed, err = EnsureProfileDeploymentBundle(dshHome)
	if err != nil {
		t.Fatalf("second call failed: %v", err)
	}
	if changed {
		t.Fatalf("expected idempotent changed=false on second call")
	}
}

func TestEnsureProfileDeploymentBundleRejectsSymlink(t *testing.T) {
	tmp := t.TempDir()
	outside := filepath.Join(tmp, "outside.json")
	if err := os.WriteFile(outside, []byte(`{"dsh":{"profile":{"bundles":[]}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	dshHome := filepath.Join(tmp, "dsh-home")
	webDir := filepath.Join(dshHome, "profiles", "web")
	if err := os.MkdirAll(webDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(webDir, "package.json")); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}

	if _, err := EnsureProfileDeploymentBundle(dshHome); err == nil {
		t.Fatalf("expected symlink package.json to be rejected")
	}
}

func TestMigrateLegacyProviderPatchRemovesSetupStub(t *testing.T) {
	dshHome := t.TempDir()
	runtimeDir := t.TempDir()
	writeBundleFixture(t, runtimeDir, sampleBundleYAML)

	patchPath := filepath.Join(dshHome, "profiles", "web", "cordis.patch.yml")
	if err := os.MkdirAll(filepath.Dir(patchPath), 0o700); err != nil {
		t.Fatal(err)
	}
	stubPatch := `# Managed by DSH Sora first-run setup
- id: llm-pi-ai
  config:
    providers:
      corp-gateway:
        displayName: Corp Gateway
        api: openai-completions
        baseURL: https://api.example.invalid/v1/
        apiKeyEnv: CORP_API_KEY
        models:
          - id: model-a
- id: agent-default-model
  config:
    provider: corp-gateway
    model: model-a
`
	if err := os.WriteFile(patchPath, []byte(stubPatch), 0o600); err != nil {
		t.Fatal(err)
	}

	out, err := PrepareProfileAndMigrate(dshHome, runtimeDir)
	if err != nil {
		t.Fatalf("migration failed: %v", err)
	}
	if !out.Applied || out.Action != "removed_stub" {
		t.Fatalf("expected removed_stub, got %+v", out)
	}

	afterBytes, err := os.ReadFile(patchPath)
	if err != nil {
		t.Fatal(err)
	}
	backups, _ := filepath.Glob(patchPath + ".backup-*")
	if len(backups) != 1 {
		t.Fatal(backups)
	}
	if data, err := os.ReadFile(backups[0]); err != nil || string(data) != stubPatch {
		t.Fatal("missing original snapshot")
	}
	afterText := string(afterBytes)
	if strings.Contains(afterText, "llm-pi-ai") {
		t.Fatalf("expected redundant llm-pi-ai stub removed, got:\n%s", afterText)
	}
	if !strings.Contains(afterText, "agent-default-model") {
		t.Fatalf("expected agent-default-model preserved, got:\n%s", afterText)
	}

	// Marker prevents re-running even if user later manually deletes a model in cordis.patch.yml.
	userDeletedPatch := `- id: llm-pi-ai
  config:
    providers:
      corp-gateway:
        baseURL: https://api.example.invalid/v1
        apiKeyEnv: CORP_API_KEY
        models:
          - id: model-a
`
	if err := os.WriteFile(patchPath, []byte(userDeletedPatch), 0o600); err != nil {
		t.Fatal(err)
	}
	out2, err := MigrateLegacyProviderPatch(dshHome, runtimeDir)
	if err != nil {
		t.Fatalf("second migration failed: %v", err)
	}
	if out2.Applied || out2.Action != "already_done" {
		t.Fatalf("expected already_done, got %+v", out2)
	}
	stillUserBytes, _ := os.ReadFile(patchPath)
	if strings.Contains(string(stillUserBytes), "model-b") {
		t.Fatalf("migration must NOT resurrect models deleted by user after marker is recorded")
	}
}

func TestMigrateLegacyProviderPatchUpsertsMissingModelsForCustomizedUser(t *testing.T) {
	dshHome := t.TempDir()
	runtimeDir := t.TempDir()
	writeBundleFixture(t, runtimeDir, sampleBundleYAML)

	patchPath := filepath.Join(dshHome, "profiles", "web", "cordis.patch.yml")
	if err := os.MkdirAll(filepath.Dir(patchPath), 0o700); err != nil {
		t.Fatal(err)
	}
	customPatch := `- id: llm-pi-ai
  config:
    providers:
      corp-gateway:
        displayName: My Custom Corp
        api: openai-completions
        baseURL: https://custom.example.invalid/v1
        apiKeyEnv: CORP_API_KEY
        models:
          - id: model-a
            maxTokens: 9999
          - id: user-extra-model
            maxTokens: 4096
      other-provider:
        api: openai-completions
        baseURL: http://127.0.0.1:11434/v1
        models:
          - id: local-llama
`
	if err := os.WriteFile(patchPath, []byte(customPatch), 0o600); err != nil {
		t.Fatal(err)
	}

	out, err := MigrateLegacyProviderPatch(dshHome, runtimeDir)
	if err != nil {
		t.Fatalf("migration failed: %v", err)
	}
	if !out.Applied || out.Action != "upserted_models" || out.AddedModels != 2 {
		t.Fatalf("expected upserted_models with 2 added, got %+v", out)
	}

	raw, err := os.ReadFile(patchPath)
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	if err := yaml.Unmarshal(raw, &rows); err != nil {
		t.Fatal(err)
	}
	providers := rows[0]["config"].(map[string]any)["providers"].(map[string]any)
	if _, ok := providers["other-provider"]; !ok {
		t.Fatalf("expected other-provider preserved")
	}
	corp := providers["corp-gateway"].(map[string]any)
	if corp["baseURL"] != "https://custom.example.invalid/v1" {
		t.Fatalf("expected custom baseURL preserved, got %v", corp["baseURL"])
	}
	models := corp["models"].([]any)
	if len(models) != 4 {
		t.Fatalf("expected 4 models (model-a, user-extra-model, model-b, model-c), got %d: %#v", len(models), models)
	}
	// User-customized maxTokens on model-a MUST NOT be overwritten.
	m0 := models[0].(map[string]any)
	if m0["id"] != "model-a" || m0["maxTokens"] != 9999 {
		t.Fatalf("expected user-customized model-a preserved, got %#v", m0)
	}
}

func TestMigrateLegacyProviderPatchFailSafeOnCorruptYAMLAndSymlink(t *testing.T) {
	dshHome := t.TempDir()
	runtimeDir := t.TempDir()
	writeBundleFixture(t, runtimeDir, sampleBundleYAML)

	patchPath := filepath.Join(dshHome, "profiles", "web", "cordis.patch.yml")
	if err := os.MkdirAll(filepath.Dir(patchPath), 0o700); err != nil {
		t.Fatal(err)
	}
	corrupt := ":::not-valid-yaml:\n  - [\n"
	if err := os.WriteFile(patchPath, []byte(corrupt), 0o600); err != nil {
		t.Fatal(err)
	}

	out, err := MigrateLegacyProviderPatch(dshHome, runtimeDir)
	if err != nil {
		t.Fatalf("expected fail-safe skip without error on corrupt YAML, got %v", err)
	}
	if out.Action != "skipped_invalid_yaml" {
		t.Fatalf("expected skipped_invalid_yaml, got %+v", out)
	}
	got, _ := os.ReadFile(patchPath)
	if string(got) != corrupt {
		t.Fatalf("corrupt user file must remain untouched")
	}

	// Symlink guard
	tmp2 := t.TempDir()
	outside := filepath.Join(tmp2, "target.yml")
	if err := os.WriteFile(outside, []byte("[]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	home2 := filepath.Join(tmp2, "home")
	webDir := filepath.Join(home2, "profiles", "web")
	if err := os.MkdirAll(webDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(webDir, "cordis.patch.yml")); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}
	if _, err := MigrateLegacyProviderPatch(home2, runtimeDir); err == nil {
		t.Fatalf("expected symlink cordis.patch.yml to be rejected")
	}
}

func TestPreserveCustomizedSetupRow(t *testing.T) {
	for _, extra := range []string{"            contextWindow: 32768", "            maxTokens: 128", "            defaultReasoning: medium", "        compat: {custom: true}", "        reasoning: high", "            custom: true"} {
		t.Run(strings.TrimSpace(extra), func(t *testing.T) {
			home, rt := t.TempDir(), t.TempDir()
			writeBundleFixture(t, rt, sampleBundleYAML)
			path := filepath.Join(home, "profiles", "web", "cordis.patch.yml")
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			content := strings.Split(sampleBundleYAML, "            contextWindow")[0]
			if strings.HasPrefix(extra, "            ") {
				content += extra + "\n"
			} else {
				content = strings.Replace(content, "        models:", extra+"\n        models:", 1)
			}
			if err := os.WriteFile(path, []byte(content), 0600); err != nil {
				t.Fatal(err)
			}
			out, err := PrepareProfileAndMigrate(home, rt)
			data, _ := os.ReadFile(path)
			if err != nil || out.Action == "removed_stub" || !strings.Contains(string(data), strings.TrimSpace(extra)) {
				t.Fatalf("%v %+v %s", err, out, data)
			}
		})
	}
}

func TestMigrationBackupRotationKeepsLatestFiveAndProtectsUnrelatedFiles(t *testing.T) {
	tmp := t.TempDir()
	dshHome := filepath.Join(tmp, "dsh-home")
	webDir := filepath.Join(dshHome, "profiles", "web")
	if err := os.MkdirAll(webDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Unrelated user files and an outside symlink target that must NEVER be touched
	unrelatedPath := filepath.Join(webDir, "notes.txt")
	if err := os.WriteFile(unrelatedPath, []byte("keep-me"), 0o600); err != nil {
		t.Fatal(err)
	}
	otherBackupPath := filepath.Join(webDir, "cordis.patch.yml.backup-1000")
	if err := os.WriteFile(otherBackupPath, []byte("other-target-backup"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(tmp, "outside-secret.txt")
	if err := os.WriteFile(outsideFile, []byte("outside-intact"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkBackup := filepath.Join(webDir, "package.json.backup-1")
	symlinkCreated := os.Symlink(outsideFile, symlinkBackup) == nil

	pkgPath := filepath.Join(webDir, "package.json")
	for i := 1; i <= 8; i++ {
		legacyPkg := fmt.Sprintf(`{"name":"web-%d","dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}}}`, i)
		if err := os.WriteFile(pkgPath, []byte(legacyPkg), 0o600); err != nil {
			t.Fatal(err)
		}
		changed, err := EnsureProfileDeploymentBundle(dshHome)
		if err != nil {
			t.Fatalf("iteration %d EnsureProfileDeploymentBundle error = %v", i, err)
		}
		if !changed {
			t.Fatalf("iteration %d expected changed=true", i)
		}
		// Backdate earlier backups into the past so each subsequent iteration is strictly newer
		backups, _ := filepath.Glob(pkgPath + ".backup-*")
		baseTime := time.Now().Add(time.Duration(i-20) * time.Second)
		for _, b := range backups {
			info, lerr := os.Lstat(b)
			if lerr == nil && info.Mode().IsRegular() {
				if raw, rerr := os.ReadFile(b); rerr == nil && string(raw) == legacyPkg {
					_ = os.Chtimes(b, baseTime, baseTime)
				}
			}
		}
	}

	// Collect remaining regular package.json.backup-* snapshots
	matches, err := filepath.Glob(pkgPath + ".backup-*")
	if err != nil {
		t.Fatal(err)
	}
	var retainedContents []string
	for _, m := range matches {
		info, lerr := os.Lstat(m)
		if lerr != nil {
			t.Fatal(lerr)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
			t.Fatalf("backup %s perm = %o, want 0600", m, info.Mode().Perm())
		}
		raw, rerr := os.ReadFile(m)
		if rerr != nil {
			t.Fatal(rerr)
		}
		retainedContents = append(retainedContents, string(raw))
	}
	if len(retainedContents) != maxMigrationBackups {
		t.Fatalf("retained regular backups = %d, want %d", len(retainedContents), maxMigrationBackups)
	}
	sort.Strings(retainedContents)
	for i, expectedIdx := range []int{4, 5, 6, 7, 8} {
		want := fmt.Sprintf(`{"name":"web-%d","dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}}}`, expectedIdx)
		if retainedContents[i] != want {
			t.Fatalf("retained[%d] = %q, want %q", i, retainedContents[i], want)
		}
	}

	// Verify unrelated files, other target's backup, and symlink target remain 100% intact
	if got, err := os.ReadFile(unrelatedPath); err != nil || string(got) != "keep-me" {
		t.Fatalf("unrelated file altered: %v %q", err, got)
	}
	if got, err := os.ReadFile(otherBackupPath); err != nil || string(got) != "other-target-backup" {
		t.Fatalf("other target backup altered: %v %q", err, got)
	}
	if symlinkCreated {
		if _, err := os.Lstat(symlinkBackup); err != nil {
			t.Fatalf("symlink entry should not have been removed: %v", err)
		}
		if got, err := os.ReadFile(outsideFile); err != nil || string(got) != "outside-intact" {
			t.Fatalf("outside symlink target altered: %v %q", err, got)
		}
	}
}

func TestMigrationBackupRotationPreservesManualNamedBackups(t *testing.T) {
	tmp := t.TempDir()
	dshHome := filepath.Join(tmp, "dsh-home")
	webDir := filepath.Join(dshHome, "profiles", "web")
	if err := os.MkdirAll(webDir, 0o700); err != nil {
		t.Fatal(err)
	}

	pkgPath := filepath.Join(webDir, "package.json")
	manualHand := pkgPath + ".backup-hand"
	manualNamed := pkgPath + ".backup-manual"
	if err := os.WriteFile(manualHand, []byte("hand-crafted"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manualNamed, []byte("manual-snapshot"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Make manual backups older than generated backups to prove rotation ignores them
	// strictly by suffix format rather than timestamp recency.
	ancient := time.Now().Add(-24 * time.Hour)
	_ = os.Chtimes(manualHand, ancient, ancient)
	_ = os.Chtimes(manualNamed, ancient, ancient)

	// Pre-seed 8 machine-generated timestamp backups and trigger writeBackupAndRotate
	for i := 1; i <= 8; i++ {
		tsName := fmt.Sprintf("%s.backup-%d", pkgPath, int64(1735000000000000000+i))
		if err := os.WriteFile(tsName, []byte(fmt.Sprintf("gen-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := time.Now().Add(time.Duration(i-30) * time.Second)
		_ = os.Chtimes(tsName, mt, mt)
	}

	if err := writeBackupAndRotate(dshHome, pkgPath, []byte("gen-9-latest")); err != nil {
		t.Fatalf("writeBackupAndRotate failed: %v", err)
	}

	if got, err := os.ReadFile(manualHand); err != nil || string(got) != "hand-crafted" {
		t.Fatalf("manual .backup-hand must be preserved intact: err=%v got=%q", err, got)
	}
	if got, err := os.ReadFile(manualNamed); err != nil || string(got) != "manual-snapshot" {
		t.Fatalf("manual .backup-manual must be preserved intact: err=%v got=%q", err, got)
	}

	matches, err := filepath.Glob(pkgPath + ".backup-*")
	if err != nil {
		t.Fatal(err)
	}
	generatedCount := 0
	for _, m := range matches {
		suffix := strings.TrimPrefix(m, pkgPath+".backup-")
		if isGeneratedMigrationBackupSuffix(suffix) {
			generatedCount++
		}
	}
	if generatedCount != maxMigrationBackups {
		t.Fatalf("expected exactly %d generated timestamp backups retained, got %d (%v)", maxMigrationBackups, generatedCount, matches)
	}
}

func TestMigrationBackupRotationStrictTimestampValidationR2I1(t *testing.T) {
	// Direct unit coverage for isGeneratedMigrationBackupSuffix
	validSuffixes := []string{
		"1577836800000000000", // 2020-01-01T00:00:00Z
		"1735000000000000000", // 2024
		"4102444800000000000", // 2100-01-01T00:00:00Z
		"20260415-083045",
		"20260415-083045.123456",
		"20260415-083045-1",
	}
	for _, s := range validSuffixes {
		if !isGeneratedMigrationBackupSuffix(s) {
			t.Fatalf("expected %q to match generated backup suffix", s)
		}
	}

	invalidSuffixes := []string{
		"hand",
		"manual",
		"0000000000",
		"20269999-999999",
		"99999999999999999999",
		"0000000000000000000",  // 19 digits, below 2020
		"1577836799999999999",  // 1 ns before 2020-01-01
		"4102444800000000001",  // 1 ns after 2100-01-01
		"9000000000000000000",  // 19 digits, way past 2100
		"20260229-120000",      // invalid non-leap calendar date
		"19991231-235959",      // year < 2020
		"21010101-000000",      // year > 2100
		"20260415-250000",      // invalid hour 25
	}
	for _, s := range invalidSuffixes {
		if isGeneratedMigrationBackupSuffix(s) {
			t.Fatalf("expected invalid/manual suffix %q NOT to match generated backup suffix", s)
		}
	}

	// End-to-end 7-round rotation preserving all 4 manual backup files
	tmp := t.TempDir()
	dshHome := filepath.Join(tmp, "dsh-home")
	webDir := filepath.Join(dshHome, "profiles", "web")
	if err := os.MkdirAll(webDir, 0o700); err != nil {
		t.Fatal(err)
	}

	pkgPath := filepath.Join(webDir, "package.json")
	manualFiles := map[string]string{
		pkgPath + ".backup-hand":                 "keep-hand",
		pkgPath + ".backup-0000000000":           "keep-zeros",
		pkgPath + ".backup-20269999-999999":      "keep-invalid-date",
		pkgPath + ".backup-99999999999999999999": "keep-20-nines",
	}
	ancient := time.Now().Add(-48 * time.Hour)
	for p, body := range manualFiles {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(p, ancient, ancient)
	}

	for round := 1; round <= 7; round++ {
		if err := writeBackupAndRotate(dshHome, pkgPath, []byte(fmt.Sprintf("rot-%d", round))); err != nil {
			t.Fatalf("writeBackupAndRotate round %d failed: %v", round, err)
		}
	}

	for p, want := range manualFiles {
		got, err := os.ReadFile(p)
		if err != nil || string(got) != want {
			t.Fatalf("manual backup %s must be preserved intact: err=%v got=%q want=%q", filepath.Base(p), err, got, want)
		}
	}

	matches, err := filepath.Glob(pkgPath + ".backup-*")
	if err != nil {
		t.Fatal(err)
	}
	generatedCount := 0
	for _, m := range matches {
		suffix := strings.TrimPrefix(m, pkgPath+".backup-")
		if isGeneratedMigrationBackupSuffix(suffix) {
			generatedCount++
		}
	}
	if generatedCount != maxMigrationBackups {
		t.Fatalf("expected exactly %d generated backups after 7 rotations, got %d (%v)", maxMigrationBackups, generatedCount, matches)
	}
}

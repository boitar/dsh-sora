package harness

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/boitar/dsh-sora/runtime/presets"
	"gopkg.in/yaml.v3"
)

const (
	// DeploymentBundleName is the native DSH profile bundle carrying editable
	// defaults and preinstalled plugins below the user patch layer.
	DeploymentBundleName = "@dsh-sora/dsh-deployment-bundle"
	// MigrationsStateFilename records one-time profile upgrades under $DSH_HOME.
	MigrationsStateFilename = ".dsh-sora-migrations.json"
	// MigrationKeyDeploymentBundleModelsV1 marks the v0.2.0 -> two-layer bundle
	// provider patch migration as completed.
	MigrationKeyDeploymentBundleModelsV1 = "deployment_bundle_models_v1"
	// maxMigrationBackups bounds retained per-file `.backup-*` snapshots.
	maxMigrationBackups = 5
)

// MigrationOutcome describes what MigrateLegacyProviderPatch performed.
type MigrationOutcome struct {
	Applied       bool
	Action        string
	AddedModels   int
	BundleEnsured bool
}

// BundleProviderPreset captures a preconfigured `llm-pi-ai` provider declared
// in `@dsh-sora/dsh-deployment-bundle/cordis.bundle.yml`.
type BundleProviderPreset struct {
	ProviderID  string
	DisplayName string
	API         string
	BaseURL     string
	ApiKeyEnv   string
	ApiKey      string
	Reasoning   string
	RawMap      map[string]any
	ModelIDs    []string
	ModelNodes  []*yaml.Node
	ProviderKey string
}

// DeploymentBundleDefaults summarizes editable `llm-pi-ai` and
// `agent-default-model` presets shipped inside `@dsh-sora/dsh-deployment-bundle`.
type DeploymentBundleDefaults struct {
	Providers       map[string]BundleProviderPreset
	DefaultProvider string
	DefaultModel    string
}

type migrationRecord struct {
	AppliedAt string `json:"appliedAt"`
	Action    string `json:"action"`
}

type migrationsFile struct {
	SchemaVersion int                        `json:"schemaVersion"`
	Migrations    map[string]migrationRecord `json:"migrations"`
}

// DeploymentBundlePatchPath returns
// `<runtimeDir>/dsh/node_modules/@dsh-sora/dsh-deployment-bundle/cordis.bundle.yml`.
func DeploymentBundlePatchPath(runtimeDir string) string {
	if strings.TrimSpace(runtimeDir) == "" {
		return ""
	}
	return filepath.Join(
		runtimeDir,
		"dsh",
		"node_modules",
		"@dsh-sora",
		"dsh-deployment-bundle",
		"cordis.bundle.yml",
	)
}

// PrepareProfileAndMigrate runs the startup preflight before launching DSH:
//  1. Idempotently ensures existing `$DSH_HOME/profiles/web/package.json` lists
//     `@dsh-sora/dsh-deployment-bundle` after upstream default bundles.
//  2. Executes the one-time v0.2.0 legacy `cordis.patch.yml` provider migration
//     guarded by `$DSH_HOME/.dsh-sora-migrations.json`.
func PrepareProfileAndMigrate(dshHome, runtimeDir string) (MigrationOutcome, error) {
	var out MigrationOutcome
	if strings.TrimSpace(dshHome) == "" {
		return out, nil
	}

	ensured, err := EnsureProfileDeploymentBundle(dshHome)
	if err != nil {
		return out, err
	}
	out.BundleEnsured = ensured

	migOut, err := MigrateLegacyProviderPatch(dshHome, runtimeDir)
	migOut.BundleEnsured = ensured
	return migOut, err
}

// EnsureProfileDeploymentBundle idempotently ensures that an existing
// `$DSH_HOME/profiles/web/package.json` includes `@dsh-sora/dsh-deployment-bundle`
// in `dsh.profile.bundles` (ordered after upstream default bundles).
// Returns (false, nil) when the profile has not been initialized yet or already
// includes the bundle.
func EnsureProfileDeploymentBundle(dshHome string) (bool, error) {
	if strings.TrimSpace(dshHome) == "" {
		return false, nil
	}
	pkgPath := filepath.Join(dshHome, "profiles", "web", "package.json")
	if err := verifyNoSymlinksFromBase(dshHome, pkgPath); err != nil {
		return false, fmt.Errorf("profile package.json symlink guard: %w", err)
	}

	raw, err := os.ReadFile(pkgPath)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, fmt.Errorf("read %s: %w", pkgPath, err)
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return false, nil
	}

	var manifest map[string]any
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return false, fmt.Errorf("parse %s: %w", pkgPath, err)
	}
	if manifest == nil {
		return false, nil
	}

	dshObj, ok := manifest["dsh"].(map[string]any)
	if !ok || dshObj == nil {
		dshObj = map[string]any{}
		manifest["dsh"] = dshObj
	}
	profileObj, ok := dshObj["profile"].(map[string]any)
	if !ok || profileObj == nil {
		profileObj = map[string]any{}
		dshObj["profile"] = profileObj
	}

	var bundles []string
	if rawBundles, exists := profileObj["bundles"]; exists && rawBundles != nil {
		slice, ok := rawBundles.([]any)
		if !ok {
			return false, fmt.Errorf("invalid dsh.profile.bundles in %s: expected array", pkgPath)
		}
		for _, item := range slice {
			s, ok := item.(string)
			if !ok {
				return false, fmt.Errorf("invalid non-string entry in dsh.profile.bundles in %s", pkgPath)
			}
			if s == DeploymentBundleName {
				return false, nil
			}
			bundles = append(bundles, s)
		}
	} else {
		bundles = []string{"@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"}
	}

	bundles = append(bundles, DeploymentBundleName)
	profileObj["bundles"] = bundles

	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return false, fmt.Errorf("encode %s: %w", pkgPath, err)
	}
	encoded = append(encoded, '\n')
	if err := writeBackupAndRotate(dshHome, pkgPath, raw); err != nil {
		return false, fmt.Errorf("backup before migration: %w", err)
	}
	if err := atomicWriteFileSecure(dshHome, pkgPath, encoded, 0o600); err != nil {
		return false, err
	}
	return true, nil
}

// LoadDeploymentBundleDefaults parses `llm-pi-ai` providers and
// `agent-default-model` from `<runtimeDir>/dsh/node_modules/@dsh-sora/dsh-deployment-bundle/cordis.bundle.yml`.
func LoadDeploymentBundleDefaults(runtimeDir string) (*DeploymentBundleDefaults, error) {
	bundlePath := DeploymentBundlePatchPath(runtimeDir)
	if bundlePath == "" {
		return nil, nil
	}
	if err := verifyNoSymlinksFromBase(runtimeDir, bundlePath); err != nil {
		return nil, fmt.Errorf("deployment bundle symlink guard: %w", err)
	}
	raw, err := os.ReadFile(bundlePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read deployment bundle %s: %w", bundlePath, err)
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return &DeploymentBundleDefaults{Providers: map[string]BundleProviderPreset{}}, nil
	}

	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse deployment bundle %s: %w", bundlePath, err)
	}
	seq := documentSequenceNode(&doc)
	if seq == nil {
		return &DeploymentBundleDefaults{Providers: map[string]BundleProviderPreset{}}, nil
	}

	res := &DeploymentBundleDefaults{
		Providers: map[string]BundleProviderPreset{},
	}

	for _, item := range seq.Content {
		if item.Kind != yaml.MappingNode {
			continue
		}
		rowID := mappingStringValue(item, "id")
		cfgNode := mappingValueNode(item, "config")
		if cfgNode == nil || cfgNode.Kind != yaml.MappingNode {
			continue
		}
		switch rowID {
		case "llm-pi-ai":
			providersNode := mappingValueNode(cfgNode, "providers")
			if providersNode == nil || providersNode.Kind != yaml.MappingNode {
				continue
			}
			for i := 0; i+1 < len(providersNode.Content); i += 2 {
				pid := strings.TrimSpace(providersNode.Content[i].Value)
				pNode := providersNode.Content[i+1]
				if pid == "" || pNode.Kind != yaml.MappingNode {
					continue
				}
				preset := parseBundleProviderNode(pid, pNode)
				res.Providers[pid] = preset
			}
		case "agent-default-model":
			if p := strings.TrimSpace(mappingStringValue(cfgNode, "provider")); p != "" {
				res.DefaultProvider = p
			}
			if m := strings.TrimSpace(mappingStringValue(cfgNode, "model")); m != "" {
				res.DefaultModel = m
			}
		}
	}

	return res, nil
}

// MigrateLegacyProviderPatch executes a one-time, fail-safe upgrade of
// `$DSH_HOME/profiles/web/cordis.patch.yml` using `yaml.v3` `yaml.Node` so
// v0.2.0 users inherit newly deployed models without clobbering user edits
// and without ever resurrecting models a user later deletes in the UI.
func MigrateLegacyProviderPatch(dshHome, runtimeDir string) (MigrationOutcome, error) {
	if strings.TrimSpace(dshHome) == "" {
		return MigrationOutcome{Action: "no_dsh_home"}, nil
	}
	migPath := filepath.Join(dshHome, MigrationsStateFilename)
	if err := verifyNoSymlinksFromBase(dshHome, migPath); err != nil {
		return MigrationOutcome{}, fmt.Errorf("migrations state symlink guard: %w", err)
	}

	migState, err := readMigrationsFile(migPath)
	if err != nil {
		// Fail-safe: do not overwrite a corrupted migrations file.
		return MigrationOutcome{Action: "skipped_invalid_migrations_file"}, nil
	}
	if _, done := migState.Migrations[MigrationKeyDeploymentBundleModelsV1]; done {
		return MigrationOutcome{Action: "already_done"}, nil
	}

	bundleDefaults, err := LoadDeploymentBundleDefaults(runtimeDir)
	if err != nil {
		return MigrationOutcome{}, err
	}
	if bundleDefaults == nil || len(bundleDefaults.Providers) == 0 {
		return MigrationOutcome{Action: "no_bundle_providers"}, nil
	}

	patchPath := filepath.Join(dshHome, "profiles", "web", "cordis.patch.yml")
	if err := verifyNoSymlinksFromBase(dshHome, patchPath); err != nil {
		return MigrationOutcome{}, fmt.Errorf("user cordis.patch.yml symlink guard: %w", err)
	}

	raw, err := os.ReadFile(patchPath)
	if err != nil {
		if os.IsNotExist(err) {
			if err := recordMigrationDone(dshHome, migPath, migState, "no_user_patch"); err != nil {
				return MigrationOutcome{}, err
			}
			return MigrationOutcome{Applied: true, Action: "no_user_patch"}, nil
		}
		return MigrationOutcome{}, fmt.Errorf("read %s: %w", patchPath, err)
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		if err := recordMigrationDone(dshHome, migPath, migState, "no_user_patch"); err != nil {
			return MigrationOutcome{}, err
		}
		return MigrationOutcome{Applied: true, Action: "no_user_patch"}, nil
	}

	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		// Fail-safe: skip malformed YAML without touching the user's file.
		return MigrationOutcome{Action: "skipped_invalid_yaml"}, nil
	}
	seq := documentSequenceNode(&doc)
	if seq == nil {
		return MigrationOutcome{Action: "skipped_invalid_yaml"}, nil
	}

	var llmIndices []int
	for i, item := range seq.Content {
		if item.Kind == yaml.MappingNode && mappingStringValue(item, "id") == "llm-pi-ai" {
			llmIndices = append(llmIndices, i)
		}
	}

	if len(llmIndices) == 0 {
		if err := recordMigrationDone(dshHome, migPath, migState, "no_llm_pi_ai_row"); err != nil {
			return MigrationOutcome{}, err
		}
		return MigrationOutcome{Applied: true, Action: "no_llm_pi_ai_row"}, nil
	}

	action := "no_changes"
	modified := false
	addedModels := 0

	if len(llmIndices) == 1 && isLegacySetupStubRow(seq.Content[llmIndices[0]], bundleDefaults.Providers) {
		idx := llmIndices[0]
		seq.Content = append(seq.Content[:idx], seq.Content[idx+1:]...)
		modified = true
		action = "removed_stub"
	} else {
		for _, idx := range llmIndices {
			cfgNode := mappingValueNode(seq.Content[idx], "config")
			if cfgNode == nil || cfgNode.Kind != yaml.MappingNode {
				continue
			}
			providersNode := mappingValueNode(cfgNode, "providers")
			if providersNode == nil || providersNode.Kind != yaml.MappingNode {
				continue
			}
			for i := 0; i+1 < len(providersNode.Content); i += 2 {
				pid := strings.TrimSpace(providersNode.Content[i].Value)
				userProv := providersNode.Content[i+1]
				bundleProv, ok := bundleDefaults.Providers[pid]
				if !ok || userProv.Kind != yaml.MappingNode || len(bundleProv.ModelNodes) == 0 {
					continue
				}
				modelsNode := mappingValueNode(userProv, "models")
				if modelsNode == nil || modelsNode.Kind != yaml.SequenceNode {
					continue
				}
				existingIDs := map[string]struct{}{}
				for _, mNode := range modelsNode.Content {
					if mNode.Kind == yaml.MappingNode {
						if mid := strings.TrimSpace(mappingStringValue(mNode, "id")); mid != "" {
							existingIDs[mid] = struct{}{}
						}
					}
				}
				for j, mid := range bundleProv.ModelIDs {
					if _, exists := existingIDs[mid]; exists {
						continue
					}
					modelsNode.Content = append(modelsNode.Content, cloneYAMLNode(bundleProv.ModelNodes[j]))
					existingIDs[mid] = struct{}{}
					addedModels++
					modified = true
				}
			}
		}
		if modified {
			action = "upserted_models"
		}
	}

	if modified {
		encoded, err := encodeYAMLDocument(&doc, seq)
		if err != nil {
			return MigrationOutcome{}, fmt.Errorf("encode migrated %s: %w", patchPath, err)
		}
		if err := writeBackupAndRotate(dshHome, patchPath, raw); err != nil {
			return MigrationOutcome{}, fmt.Errorf("backup before migration: %w", err)
		}
		if err := atomicWriteFileSecure(dshHome, patchPath, encoded, 0o600); err != nil {
			return MigrationOutcome{}, err
		}
	}

	if err := recordMigrationDone(dshHome, migPath, migState, action); err != nil {
		return MigrationOutcome{}, err
	}
	return MigrationOutcome{
		Applied:     true,
		Action:      action,
		AddedModels: addedModels,
	}, nil
}

// Do not remove YAML anchors, merge keys or custom tags even if decoding
// resolves them to the same values as the generated setup row.
func plainSetupTree(n *yaml.Node) bool {
	if n.Anchor != "" || n.Kind == yaml.AliasNode || n.Style&yaml.TaggedStyle != 0 || n.ShortTag() == "!!merge" {
		return false
	}
	for _, child := range n.Content {
		if !plainSetupTree(child) {
			return false
		}
	}
	return true
}

// isLegacySetupStubRow returns true iff the `llm-pi-ai` row matches the exact
// single-model stub written by v0.2.0 first-run setup for a bundle-preset provider.
func isLegacySetupStubRow(row *yaml.Node, bundleProviders map[string]BundleProviderPreset) bool {
	if row == nil || row.Kind != yaml.MappingNode || !plainSetupTree(row) {
		return false
	}
	// Row must only have keys `id` and `config`.
	for i := 0; i+1 < len(row.Content); i += 2 {
		k := row.Content[i].Value
		if k != "id" && k != "config" {
			return false
		}
	}
	cfgNode := mappingValueNode(row, "config")
	if cfgNode == nil || cfgNode.Kind != yaml.MappingNode {
		return false
	}
	// `config` must only have key `providers`.
	for i := 0; i+1 < len(cfgNode.Content); i += 2 {
		if cfgNode.Content[i].Value != "providers" {
			return false
		}
	}
	providersNode := mappingValueNode(cfgNode, "providers")
	if providersNode == nil || providersNode.Kind != yaml.MappingNode || len(providersNode.Content) != 2 {
		return false
	}
	pid := strings.TrimSpace(providersNode.Content[0].Value)
	userProv := providersNode.Content[1]
	bundleProv, ok := bundleProviders[pid]
	if !ok || userProv.Kind != yaml.MappingNode {
		return false
	}

	// Reconstruct the old setup writer's entire row. Bundle model metadata
	// was never emitted by that writer, even when the model ID matched.
	models := mappingValueNode(userProv, "models")
	if models == nil || models.Kind != yaml.SequenceNode || len(models.Content) != 1 {
		return false
	}
	mid := mappingStringValue(models.Content[0], "id")
	model := map[string]any{"id": mid}
	base := mappingStringValue(userProv, "baseURL")
	if base != bundleProv.BaseURL && base != strings.TrimSuffix(bundleProv.BaseURL, "/")+"/" {
		return false
	}
	provider := map[string]any{"api": bundleProv.API, "displayName": bundleProv.DisplayName, "baseURL": base, "apiKeyEnv": bundleProv.ApiKeyEnv, "models": []any{model}}
	reasoning := bundleProv.Reasoning
	if preset, found, err := presets.Find(pid); err != nil {
		return false
	} else if found {
		if preset.API != bundleProv.API {
			return false
		}
		reasoning = preset.DefaultReasoning
		if len(preset.Compat) > 0 {
			provider["compat"] = preset.Compat
		}
		if len(preset.ReasoningEfforts) > 0 {
			efforts := map[string]any{}
			for level, value := range preset.ReasoningEfforts {
				if value == nil {
					efforts[level] = nil
				} else {
					efforts[level] = *value
				}
			}
			model["reasoningEfforts"] = efforts
		}
	}
	if reasoning != "" {
		provider["reasoning"] = reasoning
	}
	expected := map[string]any{"id": "llm-pi-ai", "config": map[string]any{"providers": map[string]any{pid: provider}}}
	var got map[string]any
	if row.Decode(&got) != nil || !reflect.DeepEqual(got, expected) {
		return false
	}
	for _, id := range bundleProv.ModelIDs {
		if id == mid {
			return true
		}
	}
	return false
}

func parseBundleProviderNode(pid string, pNode *yaml.Node) BundleProviderPreset {
	preset := BundleProviderPreset{
		ProviderID:  pid,
		DisplayName: strings.TrimSpace(mappingStringValue(pNode, "displayName")),
		API:         strings.TrimSpace(mappingStringValue(pNode, "api")),
		BaseURL:     firstNonEmpty(mappingStringValue(pNode, "baseURL"), mappingStringValue(pNode, "baseUrl")),
		ApiKeyEnv:   strings.TrimSpace(mappingStringValue(pNode, "apiKeyEnv")),
		ApiKey:      strings.TrimSpace(mappingStringValue(pNode, "apiKey")),
		Reasoning:   strings.TrimSpace(mappingStringValue(pNode, "reasoning")),
	}
	var rawMap map[string]any
	if err := pNode.Decode(&rawMap); err == nil {
		preset.RawMap = rawMap
	}
	modelsNode := mappingValueNode(pNode, "models")
	if modelsNode != nil && modelsNode.Kind == yaml.SequenceNode {
		for _, mNode := range modelsNode.Content {
			if mNode.Kind != yaml.MappingNode {
				continue
			}
			mid := strings.TrimSpace(mappingStringValue(mNode, "id"))
			if mid == "" {
				continue
			}
			preset.ModelIDs = append(preset.ModelIDs, mid)
			preset.ModelNodes = append(preset.ModelNodes, cloneYAMLNode(mNode))
		}
	}
	return preset
}

func documentSequenceNode(doc *yaml.Node) *yaml.Node {
	if doc == nil {
		return nil
	}
	if doc.Kind == yaml.DocumentNode {
		if len(doc.Content) == 0 {
			return nil
		}
		if doc.Content[0].Kind == yaml.SequenceNode {
			return doc.Content[0]
		}
		return nil
	}
	if doc.Kind == yaml.SequenceNode {
		return doc
	}
	return nil
}

func mappingValueNode(m *yaml.Node, key string) *yaml.Node {
	if m == nil || m.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return m.Content[i+1]
		}
	}
	return nil
}

func mappingStringValue(m *yaml.Node, key string) string {
	v := mappingValueNode(m, key)
	if v == nil || v.Kind != yaml.ScalarNode {
		return ""
	}
	return v.Value
}

func cloneYAMLNode(src *yaml.Node) *yaml.Node {
	if src == nil {
		return nil
	}
	cp := *src
	if len(src.Content) > 0 {
		cp.Content = make([]*yaml.Node, len(src.Content))
		for i, child := range src.Content {
			cp.Content[i] = cloneYAMLNode(child)
		}
	}
	return &cp
}

func encodeYAMLDocument(doc *yaml.Node, seq *yaml.Node) ([]byte, error) {
	if seq != nil && len(seq.Content) == 0 {
		return []byte("[]\n"), nil
	}
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(doc); err != nil {
		_ = enc.Close()
		return nil, err
	}
	if err := enc.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func normalizeEndpointURL(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

func firstNonEmpty(a, b string) string {
	if s := strings.TrimSpace(a); s != "" {
		return s
	}
	return strings.TrimSpace(b)
}

func readMigrationsFile(path string) (migrationsFile, error) {
	empty := migrationsFile{
		SchemaVersion: 1,
		Migrations:    map[string]migrationRecord{},
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return empty, nil
		}
		return empty, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return empty, nil
	}
	var mf migrationsFile
	if err := json.Unmarshal(raw, &mf); err != nil {
		return empty, err
	}
	if mf.SchemaVersion == 0 {
		mf.SchemaVersion = 1
	}
	if mf.Migrations == nil {
		mf.Migrations = map[string]migrationRecord{}
	}
	return mf, nil
}

func recordMigrationDone(dshHome, migPath string, mf migrationsFile, action string) error {
	if mf.Migrations == nil {
		mf.Migrations = map[string]migrationRecord{}
	}
	mf.SchemaVersion = 1
	mf.Migrations[MigrationKeyDeploymentBundleModelsV1] = migrationRecord{
		AppliedAt: time.Now().UTC().Format(time.RFC3339),
		Action:    action,
	}
	encoded, err := json.MarshalIndent(mf, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal migrations state: %w", err)
	}
	encoded = append(encoded, '\n')
	return atomicWriteFileSecure(dshHome, migPath, encoded, 0o600)
}

// verifyNoSymlinksFromBase rejects any symlink at baseDir or along every
// existing path segment down to targetPath (inclusive).
func verifyNoSymlinksFromBase(baseDir, targetPath string) error {
	cleanBase := filepath.Clean(baseDir)
	cleanTarget := filepath.Clean(targetPath)

	rel, err := filepath.Rel(cleanBase, cleanTarget)
	if err != nil {
		return fmt.Errorf("resolve relative path %s from %s: %w", cleanTarget, cleanBase, err)
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return fmt.Errorf("path %s escapes base %s", cleanTarget, cleanBase)
	}

	if st, err := os.Lstat(cleanBase); err == nil {
		if st.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing symlink directory %s", cleanBase)
		}
	} else if !os.IsNotExist(err) {
		return err
	}

	if rel == "." {
		return nil
	}

	cur := cleanBase
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		st, err := os.Lstat(cur)
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing symlink path %s", cur)
		}
	}
	return nil
}

func atomicWriteFileSecure(baseDir, targetPath string, data []byte, mode os.FileMode) error {
	if err := verifyNoSymlinksFromBase(baseDir, targetPath); err != nil {
		return err
	}
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create dir %s: %w", dir, err)
	}
	if err := verifyNoSymlinksFromBase(baseDir, targetPath); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".dsh-sora-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(mode); err != nil {
			_ = tmp.Close()
			return fmt.Errorf("chmod temp file: %w", err)
		}
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := verifyNoSymlinksFromBase(baseDir, targetPath); err != nil {
		return err
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return fmt.Errorf("rename temp file to %s: %w", targetPath, err)
	}
	cleanup = false
	return nil
}

func isAllASCIIDigits(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

const (
	// Valid UTC nanosecond range [2020-01-01T00:00:00Z, 2100-01-01T00:00:00Z] for
	// machine-generated UnixNano migration backup suffixes.
	minMigrationBackupUnixNano int64 = 1577836800000000000
	maxMigrationBackupUnixNano int64 = 4102444800000000000
	minMigrationBackupYear     int   = 2020
	maxMigrationBackupYear     int   = 2100
)

// isGeneratedMigrationBackupSuffix matches ONLY machine-generated timestamp suffixes
// emitted by writeBackupAndRotate:
//   - Strict 19-digit UnixNano integer within [2020-01-01T00:00:00Z, 2100-01-01T00:00:00Z]
//   - Valid calendar YYYYMMDD-HHMMSS (optionally followed by .digits or -digits) in years [2020, 2100]
//
// User-named manual backups such as `.backup-hand`, `.backup-0000000000`,
// `.backup-20269999-999999`, or `.backup-99999999999999999999` never match and are preserved.
func isGeneratedMigrationBackupSuffix(suffix string) bool {
	if len(suffix) == 19 && isAllASCIIDigits(suffix) {
		ns, err := strconv.ParseInt(suffix, 10, 64)
		return err == nil && ns >= minMigrationBackupUnixNano && ns <= maxMigrationBackupUnixNano
	}
	// Legacy timestamp format: YYYYMMDD-HHMMSS (optionally followed by .digits or -digits)
	if len(suffix) >= 15 && suffix[8] == '-' && isAllASCIIDigits(suffix[:8]) && isAllASCIIDigits(suffix[9:15]) {
		t, err := time.Parse("20060102-150405", suffix[:15])
		if err != nil || t.Year() < minMigrationBackupYear || t.Year() > maxMigrationBackupYear {
			return false
		}
		if len(suffix) == 15 {
			return true
		}
		sep := suffix[15]
		rest := suffix[16:]
		if (sep == '.' || sep == '-') && len(rest) >= 1 && len(rest) <= 12 && isAllASCIIDigits(rest) {
			return true
		}
	}
	return false
}

func writeBackupAndRotate(baseDir, targetPath string, raw []byte) error {
	if err := verifyNoSymlinksFromBase(baseDir, targetPath); err != nil {
		return err
	}
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create backup dir %s: %w", dir, err)
	}
	if err := verifyNoSymlinksFromBase(baseDir, dir); err != nil {
		return err
	}
	// Pin the target directory ONCE with os.OpenRoot and reuse this kernel-pinned
	// handle for both writing the new backup and pruning older generated backups (I8).
	root, err := os.OpenRoot(dir)
	if err != nil {
		return fmt.Errorf("open backup dir %s: %w", dir, err)
	}
	defer root.Close()

	targetBase := filepath.Base(targetPath)
	ts := time.Now().UnixNano()
	backupName := targetBase + ".backup-" + strconv.FormatInt(ts, 10)
	for i := 0; i < 64; i++ {
		if _, err := root.Lstat(backupName); os.IsNotExist(err) {
			break
		}
		ts++
		backupName = targetBase + ".backup-" + strconv.FormatInt(ts, 10)
	}

	tmpName := fmt.Sprintf(".%s.tmp-%d-%d", backupName, os.Getpid(), time.Now().UnixNano())
	tmpFile, err := root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("create backup temp file %s: %w", tmpName, err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpName)
		}
	}()
	if _, err := tmpFile.Write(raw); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write backup temp file %s: %w", tmpName, err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("sync backup temp file %s: %w", tmpName, err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close backup temp file %s: %w", tmpName, err)
	}
	if err := root.Rename(tmpName, backupName); err != nil {
		return fmt.Errorf("rename backup temp file to %s: %w", backupName, err)
	}
	cleanup = false

	return pruneMigrationBackupsInRoot(root, targetBase, maxMigrationBackups)
}

// pruneMigrationBackups retains at most `keep` newest regular machine-generated
// `.backup-<timestamp>` snapshots for targetPath inside a symlink-verified os.Root
// directory handle, never touching manual backups, unrelated files, directories, or symlinks.
func pruneMigrationBackups(baseDir, targetPath string, keep int) error {
	dir := filepath.Dir(targetPath)
	if err := verifyNoSymlinksFromBase(baseDir, dir); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("open backup dir %s: %w", dir, err)
	}
	defer root.Close()

	return pruneMigrationBackupsInRoot(root, filepath.Base(targetPath), keep)
}

func pruneMigrationBackupsInRoot(root *os.Root, targetBase string, keep int) error {
	if keep < 0 {
		keep = 0
	}
	dirFile, err := root.Open(".")
	if err != nil {
		return fmt.Errorf("open backup dir handle: %w", err)
	}
	entries, readErr := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if readErr != nil {
		return fmt.Errorf("list backup dir: %w", readErr)
	}

	prefix := targetBase + ".backup-"
	type backupCandidate struct {
		name      string
		modTime   time.Time
		parsedTS  int64
		hasParsed bool
	}
	var backups []backupCandidate
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, prefix) || len(name) == len(prefix) {
			continue
		}
		suffix := name[len(prefix):]
		if !isGeneratedMigrationBackupSuffix(suffix) {
			continue
		}
		info, lerr := root.Lstat(name)
		if lerr != nil {
			if os.IsNotExist(lerr) {
				continue
			}
			return lerr
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			continue
		}
		parsed, perr := strconv.ParseInt(suffix, 10, 64)
		backups = append(backups, backupCandidate{
			name:      name,
			modTime:   info.ModTime(),
			parsedTS:  parsed,
			hasParsed: perr == nil,
		})
	}

	if len(backups) <= keep {
		return nil
	}

	sort.Slice(backups, func(i, j int) bool {
		if !backups[i].modTime.Equal(backups[j].modTime) {
			return backups[i].modTime.After(backups[j].modTime)
		}
		if backups[i].hasParsed != backups[j].hasParsed {
			return backups[i].hasParsed
		}
		if backups[i].hasParsed && backups[i].parsedTS != backups[j].parsedTS {
			return backups[i].parsedTS > backups[j].parsedTS
		}
		return backups[i].name > backups[j].name
	})

	for _, stale := range backups[keep:] {
		if err := root.Remove(stale.name); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("prune stale backup %s: %w", stale.name, err)
		}
	}
	return nil
}

// ErrSymlinkRejected is exposed for tests checking symlink guard errors.
var ErrSymlinkRejected = errors.New("refusing symlink")

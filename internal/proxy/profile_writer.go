package proxy

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/dsh-mygo/dsh-mygo/internal/harness"
	"github.com/dsh-mygo/dsh-mygo/runtime/presets"
	"gopkg.in/yaml.v3"
)

var (
	patchLocksMu sync.Mutex
	patchLocks   = map[string]*sync.Mutex{}
)

func lockForPatchPath(patchPath string) *sync.Mutex {
	key := canonicalPatchLockKey(patchPath)

	patchLocksMu.Lock()
	defer patchLocksMu.Unlock()
	mu, ok := patchLocks[key]
	if !ok {
		mu = &sync.Mutex{}
		patchLocks[key] = mu
	}
	return mu
}

// canonicalPatchLockKey resolves symlinks on the nearest existing ancestor and
// re-attaches non-existent trailing path components so symlink aliases share a lock.
func canonicalPatchLockKey(path string) string {
	abs := path
	if resolvedAbs, err := filepath.Abs(path); err == nil {
		abs = resolvedAbs
	}
	abs = filepath.Clean(abs)

	var tail []string
	cur := abs
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, resolved)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			abs = filepath.Clean(filepath.Join(parts...))
			break
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}

	if runtime.GOOS == "windows" {
		abs = strings.ToLower(abs)
	}
	return abs
}

// ProviderSetupInput captures user-confirmed gateway settings from the setup page.
type ProviderSetupInput struct {
	PresetID    string `json:"presetId"`
	ProviderID  string `json:"providerId"`
	DisplayName string `json:"displayName"`
	BaseURL     string `json:"baseURL"`
	Model       string `json:"model"`
	ApiKeyEnv   string `json:"apiKeyEnv"`
	APIKey      string `json:"apiKey"`
	Reasoning   string `json:"reasoning,omitempty"`
}

// UserProfilePatchPath returns `$DSH_HOME/profiles/web/cordis.patch.yml`.
func UserProfilePatchPath(dshHome string) string {
	return filepath.Join(dshHome, "profiles", "web", "cordis.patch.yml")
}

// WriteUserProviderPatch atomically updates `$DSH_HOME/profiles/web/cordis.patch.yml`
// without runtime bundle context (open-source default behavior).
func WriteUserProviderPatch(dshHome string, preset presets.GatewayPreset, in ProviderSetupInput) (string, error) {
	return WriteUserProviderPatchWithBundle(dshHome, "", preset, in)
}

// WriteUserProviderPatchWithBundle updates `$DSH_HOME/profiles/web/cordis.patch.yml`
// while respecting preinstalled providers in `@dsh-mygo/dsh-deployment-bundle`:
//   - If `providerID` is preset in the deployment bundle and the user kept the
//     preset `baseURL` & `apiKeyEnv` (only supplying the API key), skip writing a
//     single-model `llm-pi-ai` override so all bundle-preset models remain visible.
//     Only write `agent-default-model` if the user chose a different preset model.
//   - If `providerID` is preset in the bundle and the user customized `baseURL`,
//     `apiKeyEnv`, or specified a custom `model`, upsert onto the merged list of
//     bundle-preset + existing user models rather than overwriting with a 1-item list.
//   - If no deployment bundle preset exists for `providerID`, preserve standard
//     open-source behavior (while still upserting any existing user models).
func WriteUserProviderPatchWithBundle(
	dshHome string,
	runtimeDir string,
	preset presets.GatewayPreset,
	in ProviderSetupInput,
) (string, error) {
	patchPath := UserProfilePatchPath(dshHome)

	mu := lockForPatchPath(patchPath)
	mu.Lock()
	defer mu.Unlock()

	var rows []map[string]any
	if raw, err := os.ReadFile(patchPath); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		if err := yaml.Unmarshal(raw, &rows); err != nil {
			return "", fmt.Errorf("parse existing %s: %w", patchPath, err)
		}
	} else if err != nil && !os.IsNotExist(err) {
		return "", fmt.Errorf("read %s: %w", patchPath, err)
	}

	providerID := strings.TrimSpace(in.ProviderID)
	if providerID == "" {
		providerID = preset.ID
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		displayName = preset.Name
	}
	reasoning := strings.TrimSpace(in.Reasoning)
	if reasoning == "" {
		reasoning = preset.DefaultReasoning
	}
	modelID := strings.TrimSpace(in.Model)
	baseURL := strings.TrimSpace(in.BaseURL)
	apiKeyEnv := strings.TrimSpace(in.ApiKeyEnv)

	var bundleDefaults *harness.DeploymentBundleDefaults
	if strings.TrimSpace(runtimeDir) != "" {
		if loaded, err := harness.LoadDeploymentBundleDefaults(runtimeDir); err == nil {
			bundleDefaults = loaded
		}
	}

	bundleProv, inBundle := lookupBundleProvider(bundleDefaults, providerID)
	if inBundle {
		sameBaseURL := normalizeURLForCompare(baseURL) == normalizeURLForCompare(bundleProv.BaseURL)
		sameApiKeyEnv := bundleProv.ApiKeyEnv == "" || apiKeyEnv == bundleProv.ApiKeyEnv
		modelInBundle := modelID == "" || sliceContains(bundleProv.ModelIDs, modelID)

		if sameBaseURL && sameApiKeyEnv && modelInBundle {
			// User only provided credentials (and optionally picked another preset model).
			// Never emit a single-model `llm-pi-ai` override that hides bundle models.
			if modelID == "" || (bundleDefaults.DefaultProvider == providerID && bundleDefaults.DefaultModel == modelID) {
				return patchPath, nil
			}
			rows = upsertRowConfig(rows, "agent-default-model", map[string]any{
				"provider": providerID,
				"model":    modelID,
			})
			return writePatchedRows(patchPath, rows)
		}
	}

	modelEntry := map[string]any{
		"id": modelID,
	}
	if len(preset.ReasoningEfforts) > 0 {
		efforts := make(map[string]any, len(preset.ReasoningEfforts))
		for lvl, wire := range preset.ReasoningEfforts {
			if wire == nil {
				efforts[lvl] = nil
			} else {
				efforts[lvl] = *wire
			}
		}
		modelEntry["reasoningEfforts"] = efforts
	}

	// Build merged models list: bundle preset models (if any) -> existing user models -> submitted model.
	existingProfile := findLlmPiAiProvider(rows, providerID)
	var mergedModels []map[string]any
	if inBundle && bundleProv.RawMap != nil {
		mergedModels = appendModelMapsByID(mergedModels, extractModelMaps(bundleProv.RawMap["models"]))
	}
	if existingProfile != nil {
		mergedModels = appendModelMapsByID(mergedModels, extractModelMaps(existingProfile["models"]))
	}
	if modelID != "" {
		mergedModels = upsertModelEntry(mergedModels, modelEntry)
	}

	providerProfile := map[string]any{}
	if inBundle && bundleProv.RawMap != nil {
		for k, v := range deepCopyMap(bundleProv.RawMap) {
			providerProfile[k] = v
		}
	}
	if existingProfile != nil {
		for k, v := range deepCopyMap(existingProfile) {
			providerProfile[k] = v
		}
	}
	providerProfile["displayName"] = displayName
	if providerProfile["api"] == nil || strings.TrimSpace(fmt.Sprint(providerProfile["api"])) == "" || !inBundle {
		providerProfile["api"] = preset.API
	}
	providerProfile["baseURL"] = baseURL
	providerProfile["apiKeyEnv"] = apiKeyEnv
	providerProfile["models"] = mergedModels
	if reasoning != "" {
		providerProfile["reasoning"] = reasoning
	}
	if len(preset.Compat) > 0 {
		if _, hasCompat := providerProfile["compat"]; !hasCompat || !inBundle {
			providerProfile["compat"] = preset.Compat
		}
	}

	rows = upsertLlmPiAiProvider(rows, providerID, providerProfile)
	rows = upsertRowConfig(rows, "agent-default-model", map[string]any{
		"provider": providerID,
		"model":    modelID,
	})

	return writePatchedRows(patchPath, rows)
}

func writePatchedRows(patchPath string, rows []map[string]any) (string, error) {
	encoded, err := yaml.Marshal(rows)
	if err != nil {
		return "", fmt.Errorf("marshal cordis.patch.yml: %w", err)
	}
	header := "# Managed by DSH MyGo first-run setup (safe to edit; hot-reloaded by DSH).\n"
	content := append([]byte(header), encoded...)

	if err := os.MkdirAll(filepath.Dir(patchPath), 0o700); err != nil {
		return "", fmt.Errorf("create profile dir: %w", err)
	}
	if err := atomicWriteFile(patchPath, content, 0o600); err != nil {
		return "", err
	}
	return patchPath, nil
}

func lookupBundleProvider(defaults *harness.DeploymentBundleDefaults, providerID string) (harness.BundleProviderPreset, bool) {
	if defaults == nil || len(defaults.Providers) == 0 {
		return harness.BundleProviderPreset{}, false
	}
	p, ok := defaults.Providers[providerID]
	return p, ok
}

func normalizeURLForCompare(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

func sliceContains(items []string, target string) bool {
	for _, it := range items {
		if it == target {
			return true
		}
	}
	return false
}

func findLlmPiAiProvider(rows []map[string]any, providerID string) map[string]any {
	for _, row := range rows {
		if id, _ := row["id"].(string); id != "llm-pi-ai" {
			continue
		}
		cfg, _ := row["config"].(map[string]any)
		if cfg == nil {
			continue
		}
		providers, _ := cfg["providers"].(map[string]any)
		if providers == nil {
			continue
		}
		if p, ok := providers[providerID].(map[string]any); ok {
			return p
		}
	}
	return nil
}

func extractModelMaps(raw any) []map[string]any {
	var out []map[string]any
	switch typed := raw.(type) {
	case []map[string]any:
		for _, m := range typed {
			if m != nil {
				out = append(out, deepCopyMap(m))
			}
		}
	case []any:
		for _, item := range typed {
			if m, ok := item.(map[string]any); ok && m != nil {
				out = append(out, deepCopyMap(m))
			}
		}
	}
	return out
}

func appendModelMapsByID(base, incoming []map[string]any) []map[string]any {
	seen := make(map[string]int, len(base))
	for i, m := range base {
		if id, _ := m["id"].(string); strings.TrimSpace(id) != "" {
			seen[strings.TrimSpace(id)] = i
		}
	}
	for _, m := range incoming {
		id, _ := m["id"].(string)
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if idx, exists := seen[id]; exists {
			base[idx] = deepCopyMap(m)
		} else {
			seen[id] = len(base)
			base = append(base, deepCopyMap(m))
		}
	}
	return base
}

func upsertModelEntry(base []map[string]any, entry map[string]any) []map[string]any {
	id, _ := entry["id"].(string)
	id = strings.TrimSpace(id)
	if id == "" {
		return base
	}
	for _, existing := range base {
		if existingID, _ := existing["id"].(string); strings.TrimSpace(existingID) == id {
			// Preserve existing richer model metadata (e.g. contextWindow/compat from bundle or user).
			return base
		}
	}
	return append(base, deepCopyMap(entry))
}

func deepCopyMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	raw, err := yaml.Marshal(in)
	if err != nil {
		cp := make(map[string]any, len(in))
		for k, v := range in {
			cp[k] = v
		}
		return cp
	}
	var out map[string]any
	if err := yaml.Unmarshal(raw, &out); err != nil {
		cp := make(map[string]any, len(in))
		for k, v := range in {
			cp[k] = v
		}
		return cp
	}
	return out
}

func upsertLlmPiAiProvider(rows []map[string]any, providerID string, profile map[string]any) []map[string]any {
	for _, row := range rows {
		if id, _ := row["id"].(string); id == "llm-pi-ai" {
			cfg, ok := row["config"].(map[string]any)
			if !ok || cfg == nil {
				cfg = map[string]any{}
				row["config"] = cfg
			}
			providersMap, ok := cfg["providers"].(map[string]any)
			if !ok || providersMap == nil {
				providersMap = map[string]any{}
				cfg["providers"] = providersMap
			}
			providersMap[providerID] = profile
			return rows
		}
	}
	return append(rows, map[string]any{
		"id": "llm-pi-ai",
		"config": map[string]any{
			"providers": map[string]any{
				providerID: profile,
			},
		},
	})
}

func upsertRowConfig(rows []map[string]any, rowID string, cfg map[string]any) []map[string]any {
	for _, row := range rows {
		if id, _ := row["id"].(string); id == rowID {
			row["config"] = cfg
			return rows
		}
	}
	return append(rows, map[string]any{
		"id":     rowID,
		"config": cfg,
	})
}

func atomicWriteFile(targetPath string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(targetPath)
	tmp, err := os.CreateTemp(dir, ".cordis-patch-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp patch file: %w", err)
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
			return fmt.Errorf("chmod temp patch file: %w", err)
		}
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp patch file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp patch file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp patch file: %w", err)
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return fmt.Errorf("rename temp patch file: %w", err)
	}
	cleanup = false
	return nil
}

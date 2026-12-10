package proxy

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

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
// with the selected gateway preset's `llm-pi-ai` provider profile and sets
// `agent-default-model`, preserving all unrelated rows and existing providers.
func WriteUserProviderPatch(dshHome string, preset presets.GatewayPreset, in ProviderSetupInput) (string, error) {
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

	modelEntry := map[string]any{
		"id": strings.TrimSpace(in.Model),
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

	providerProfile := map[string]any{
		"displayName": displayName,
		"api":         preset.API,
		"baseURL":     strings.TrimSpace(in.BaseURL),
		"apiKeyEnv":   strings.TrimSpace(in.ApiKeyEnv),
		"models":      []map[string]any{modelEntry},
	}
	if reasoning != "" {
		providerProfile["reasoning"] = reasoning
	}
	if len(preset.Compat) > 0 {
		providerProfile["compat"] = preset.Compat
	}

	rows = upsertLlmPiAiProvider(rows, providerID, providerProfile)
	rows = upsertRowConfig(rows, "agent-default-model", map[string]any{
		"provider": providerID,
		"model":    strings.TrimSpace(in.Model),
	})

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

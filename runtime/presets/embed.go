package presets

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"sync"
)

//go:embed gateways.json
var rawGatewaysJSON []byte

// Catalog holds the embedded gateway compatibility presets.
type Catalog struct {
	SchemaVersion int             `json:"schemaVersion"`
	Presets       []GatewayPreset `json:"presets"`
}

// GatewayPreset describes one OpenAI-compatible gateway compatibility profile.
type GatewayPreset struct {
	ID               string             `json:"id"`
	Name             string             `json:"name"`
	Description      string             `json:"description"`
	API              string             `json:"api"`
	DefaultBaseURL   string             `json:"defaultBaseURL"`
	DefaultModel     string             `json:"defaultModel"`
	DefaultApiKeyEnv string             `json:"defaultApiKeyEnv"`
	DefaultReasoning string             `json:"defaultReasoning,omitempty"`
	ReasoningEfforts map[string]*string `json:"reasoningEfforts,omitempty"`
	Compat           map[string]any     `json:"compat,omitempty"`
}

var (
	loadOnce sync.Once
	cached   Catalog
	loadErr  error
)

// Load returns the embedded gateway presets catalog.
func Load() (Catalog, error) {
	loadOnce.Do(func() {
		loadErr = json.Unmarshal(rawGatewaysJSON, &cached)
	})
	if loadErr != nil {
		return Catalog{}, fmt.Errorf("parse embedded gateways.json: %w", loadErr)
	}
	return cached, nil
}

// Find returns a gateway preset by its ID.
func Find(id string) (GatewayPreset, bool, error) {
	cat, err := Load()
	if err != nil {
		return GatewayPreset{}, false, err
	}
	for _, p := range cat.Presets {
		if p.ID == id {
			return p, true, nil
		}
	}
	return GatewayPreset{}, false, nil
}

// RawJSON returns a copy of the embedded gateways.json payload.
func RawJSON() []byte {
	out := make([]byte, len(rawGatewaysJSON))
	copy(out, rawGatewaysJSON)
	return out
}

package config

import (
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

//go:embed defaults/app.json
var embeddedDefaultsJSON []byte

// AppConfig holds the merged build-time, runtime-file, and CLI configuration.
type AppConfig struct {
	SchemaVersion      int    `json:"schemaVersion"`
	AppName            string `json:"appName"`
	AppID              string `json:"appId"`
	WindowTitle        string `json:"windowTitle"`
	WindowWidth        int    `json:"windowWidth"`
	WindowHeight       int    `json:"windowHeight"`
	DefaultPreset      string `json:"defaultPreset"`
	DefaultProvider    string `json:"defaultProvider"`
	DefaultDisplayName string `json:"defaultDisplayName"`
	DefaultBaseURL     string `json:"defaultBaseURL"`
	DefaultModel       string `json:"defaultModel"`
	DefaultApiKeyEnv   string `json:"defaultApiKeyEnv"`
	DefaultReasoning   string `json:"defaultReasoning"`
	DisableGPU         bool   `json:"disableGpu"`

	// Runtime / CLI resolved settings (not required in embedded defaults).
	DSHHome    string `json:"dshHome,omitempty"`
	RuntimeDir string `json:"runtimeDir,omitempty"`
	NodeBin    string `json:"nodeBin,omitempty"`
	DSHEntry   string `json:"dshEntry,omitempty"`
	PatchFile  string `json:"patchFile,omitempty"`
	Port       int    `json:"port,omitempty"`
	ProxyPort  int    `json:"proxyPort,omitempty"`
	OpenSetup  bool   `json:"openSetup,omitempty"`
}

// Defaults returns a copy of the build-time embedded configuration.
func Defaults() (AppConfig, error) {
	var cfg AppConfig
	if err := json.Unmarshal(embeddedDefaultsJSON, &cfg); err != nil {
		return AppConfig{}, fmt.Errorf("parse embedded defaults/app.json: %w", err)
	}
	if cfg.AppName == "" {
		cfg.AppName = "DSH MyGo"
	}
	if cfg.AppID == "" {
		cfg.AppID = "io.github.dsh-mygo.app"
	}
	if cfg.WindowTitle == "" {
		cfg.WindowTitle = cfg.AppName
	}
	if cfg.WindowWidth <= 0 {
		cfg.WindowWidth = 1280
	}
	if cfg.WindowHeight <= 0 {
		cfg.WindowHeight = 820
	}
	return cfg, nil
}

// ResolveDSHHome determines the active $DSH_HOME directory.
func ResolveDSHHome(explicit string) (string, error) {
	if strings.TrimSpace(explicit) != "" {
		return filepath.Abs(strings.TrimSpace(explicit))
	}
	if env := strings.TrimSpace(os.Getenv("DSH_HOME")); env != "" {
		return filepath.Abs(env)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve user home directory: %w", err)
	}
	return filepath.Join(home, ".dsh"), nil
}

// Load merges embedded defaults -> $DSH_HOME/dsh-mygo.json -> CLI flags.
func Load(args []string) (AppConfig, error) {
	cfg, err := Defaults()
	if err != nil {
		return AppConfig{}, err
	}

	fs := flag.NewFlagSet("dsh-mygo", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	var (
		flagDisableGPU = fs.Bool("disable-gpu", false, "disable GPU acceleration in WebView2")
		flagDSHHome    = fs.String("dsh-home", "", "override DSH_HOME directory")
		flagRuntimeDir = fs.String("runtime-dir", "", "override embedded runtime directory")
		flagNodeBin    = fs.String("node-bin", "", "override Node.js binary path")
		flagDSHEntry   = fs.String("dsh-entry", "", "override DSH CLI entrypoint script")
		flagPatchFile  = fs.String("patch", "", "override cordis base-clean patch file")
		flagPort       = fs.Int("port", 0, "preferred port for local DSH web server (0 = auto)")
		flagProxyPort  = fs.Int("proxy-port", 0, "preferred port for local auth proxy (0 = auto)")
		flagOpenSetup  = fs.Bool("open-setup", false, "always open first-run setup page on launch")
	)
	if err := fs.Parse(args); err != nil {
		return AppConfig{}, err
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		visited[f.Name] = true
	})

	dshHome, err := ResolveDSHHome(*flagDSHHome)
	if err != nil {
		return AppConfig{}, err
	}
	cfg.DSHHome = dshHome

	// Layer 2: optional runtime JSON file at $DSH_HOME/dsh-mygo.json
	runtimeCfgPath := filepath.Join(dshHome, "dsh-mygo.json")
	if raw, err := os.ReadFile(runtimeCfgPath); err == nil {
		var fileCfg AppConfig
		if err := json.Unmarshal(raw, &fileCfg); err != nil {
			return AppConfig{}, fmt.Errorf("parse %s: %w", runtimeCfgPath, err)
		}
		mergeNonZero(&cfg, fileCfg)
	} else if !errors.Is(err, os.ErrNotExist) {
		return AppConfig{}, fmt.Errorf("read %s: %w", runtimeCfgPath, err)
	}

	// Re-apply DSHHome in case runtime JSON didn't set it or CLI explicitly overrode it.
	if visited["dsh-home"] || cfg.DSHHome == "" {
		cfg.DSHHome = dshHome
	}

	// Layer 3: explicit CLI flags always win.
	if visited["disable-gpu"] {
		cfg.DisableGPU = *flagDisableGPU
	}
	if visited["runtime-dir"] {
		cfg.RuntimeDir = strings.TrimSpace(*flagRuntimeDir)
	}
	if visited["node-bin"] {
		cfg.NodeBin = strings.TrimSpace(*flagNodeBin)
	}
	if visited["dsh-entry"] {
		cfg.DSHEntry = strings.TrimSpace(*flagDSHEntry)
	}
	if visited["patch"] {
		cfg.PatchFile = strings.TrimSpace(*flagPatchFile)
	}
	if visited["port"] {
		if *flagPort < 0 || *flagPort > 65535 {
			return AppConfig{}, fmt.Errorf("invalid --port %d: must be 0..65535", *flagPort)
		}
		cfg.Port = *flagPort
	}
	if visited["proxy-port"] {
		if *flagProxyPort < 0 || *flagProxyPort > 65535 {
			return AppConfig{}, fmt.Errorf("invalid --proxy-port %d: must be 0..65535", *flagProxyPort)
		}
		cfg.ProxyPort = *flagProxyPort
	}
	if visited["open-setup"] {
		cfg.OpenSetup = *flagOpenSetup
	}

	return cfg, nil
}

func mergeNonZero(dst *AppConfig, src AppConfig) {
	if src.AppName != "" {
		dst.AppName = src.AppName
	}
	if src.AppID != "" {
		dst.AppID = src.AppID
	}
	if src.WindowTitle != "" {
		dst.WindowTitle = src.WindowTitle
	}
	if src.WindowWidth > 0 {
		dst.WindowWidth = src.WindowWidth
	}
	if src.WindowHeight > 0 {
		dst.WindowHeight = src.WindowHeight
	}
	if src.DefaultPreset != "" {
		dst.DefaultPreset = src.DefaultPreset
	}
	if src.DefaultProvider != "" {
		dst.DefaultProvider = src.DefaultProvider
	}
	if src.DefaultDisplayName != "" {
		dst.DefaultDisplayName = src.DefaultDisplayName
	}
	if src.DefaultBaseURL != "" {
		dst.DefaultBaseURL = src.DefaultBaseURL
	}
	if src.DefaultModel != "" {
		dst.DefaultModel = src.DefaultModel
	}
	if src.DefaultApiKeyEnv != "" {
		dst.DefaultApiKeyEnv = src.DefaultApiKeyEnv
	}
	if src.DefaultReasoning != "" {
		dst.DefaultReasoning = src.DefaultReasoning
	}
	if src.DisableGPU {
		dst.DisableGPU = true
	}
	if src.RuntimeDir != "" {
		dst.RuntimeDir = src.RuntimeDir
	}
	if src.NodeBin != "" {
		dst.NodeBin = src.NodeBin
	}
	if src.DSHEntry != "" {
		dst.DSHEntry = src.DSHEntry
	}
	if src.PatchFile != "" {
		dst.PatchFile = src.PatchFile
	}
	if src.Port > 0 {
		dst.Port = src.Port
	}
	if src.ProxyPort > 0 {
		dst.ProxyPort = src.ProxyPort
	}
	if src.OpenSetup {
		dst.OpenSetup = true
	}
}

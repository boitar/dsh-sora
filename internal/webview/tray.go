package webview

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/boitar/dsh-sora/internal/config"
	"github.com/egoist/mygo"
)

const (
	// MaxTrayStatusCount bounds task/approval/schedule counters reported by the UI.
	MaxTrayStatusCount = 10000
	// MaxTraySummaryRunes caps the optional status summary string to prevent sensitive blobs.
	MaxTraySummaryRunes = 160
)

// TrayStatus represents the non-sensitive runtime activity counts shown in the
// system tray menu and evaluated by the `auto` close policy.
type TrayStatus struct {
	ActiveTasks      int    `json:"activeTasks"`
	PendingApprovals int    `json:"pendingApprovals"`
	ActiveSchedules  int    `json:"activeSchedules"`
	Summary          string `json:"summary"`
}

// TraySettingsSnapshot is the wire shape returned by GET/POST /__dsh_sora/api/tray-settings.
type TraySettingsSnapshot struct {
	Supported bool       `json:"supported"`
	Policy    string     `json:"policy"`
	Status    TrayStatus `json:"status"`
}

// TrayController coordinates the window-close policy state machine, status
// updates, and native mygo.Tray menu refresh safely across goroutines.
type TrayController struct {
	mu           sync.RWMutex
	appName      string
	supported    bool
	policy       string
	status       TrayStatus
	savePolicyFn func(policy string) error
	onStateSync  func(snap TraySettingsSnapshot)
}

// NewTrayController constructs a TrayController initialized with initialPolicy
// (defaulting to config.WindowClosePolicyAuto if empty or invalid).
func NewTrayController(appName, initialPolicy string, savePolicyFn func(policy string) error) *TrayController {
	name := strings.TrimSpace(appName)
	if name == "" {
		name = "DSH Sora"
	}
	policy := config.WindowClosePolicyAuto
	if norm, ok := config.NormalizeWindowClosePolicy(initialPolicy); ok {
		policy = norm
	}
	return &TrayController{
		appName:      name,
		supported:    true,
		policy:       policy,
		savePolicyFn: savePolicyFn,
	}
}

// SetOnStateSync installs an optional observer invoked whenever policy or status changes
// (e.g., to rebuild the native mygo tray menu and tooltip).
func (c *TrayController) SetOnStateSync(fn func(snap TraySettingsSnapshot)) {
	c.mu.Lock()
	c.onStateSync = fn
	c.mu.Unlock()
}

// Snapshot returns a thread-safe copy of the current tray settings and status.
func (c *TrayController) Snapshot() TraySettingsSnapshot {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return TraySettingsSnapshot{
		Supported: c.supported,
		Policy:    c.policy,
		Status:    c.status,
	}
}

// Policy returns the active window close policy (`auto` | `always` | `quit`).
func (c *TrayController) Policy() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.policy
}

// SetPolicy validates policy against the 3-value allowlist, persists it via
// savePolicyFn (if configured), updates in-memory state, and notifies observers.
func (c *TrayController) SetPolicy(policy string) (TraySettingsSnapshot, error) {
	if !config.IsValidWindowClosePolicy(policy) {
		return TraySettingsSnapshot{}, fmt.Errorf("invalid policy %q: must be auto, always, or quit", policy)
	}

	c.mu.Lock()
	saveFn := c.savePolicyFn
	c.mu.Unlock()

	if saveFn != nil {
		if err := saveFn(policy); err != nil {
			return TraySettingsSnapshot{}, err
		}
	}

	c.mu.Lock()
	c.policy = policy
	snap := TraySettingsSnapshot{
		Supported: c.supported,
		Policy:    c.policy,
		Status:    c.status,
	}
	cb := c.onStateSync
	c.mu.Unlock()

	if cb != nil {
		cb(snap)
	}
	return snap, nil
}

// ValidateAndNormalizeTrayStatus validates bounds and sanitizes summary text.
func ValidateAndNormalizeTrayStatus(in TrayStatus) (TrayStatus, error) {
	if in.ActiveTasks < 0 || in.ActiveTasks > MaxTrayStatusCount {
		return TrayStatus{}, fmt.Errorf("activeTasks out of range [0..%d]", MaxTrayStatusCount)
	}
	if in.PendingApprovals < 0 || in.PendingApprovals > MaxTrayStatusCount {
		return TrayStatus{}, fmt.Errorf("pendingApprovals out of range [0..%d]", MaxTrayStatusCount)
	}
	if in.ActiveSchedules < 0 || in.ActiveSchedules > MaxTrayStatusCount {
		return TrayStatus{}, fmt.Errorf("activeSchedules out of range [0..%d]", MaxTrayStatusCount)
	}
	if utf8.RuneCountInString(in.Summary) > MaxTraySummaryRunes {
		return TrayStatus{}, fmt.Errorf("summary exceeds maximum length of %d characters", MaxTraySummaryRunes)
	}
	for _, r := range in.Summary {
		if unicode.IsControl(r) {
			return TrayStatus{}, errors.New("summary must not contain control characters")
		}
	}
	return TrayStatus{
		ActiveTasks:      in.ActiveTasks,
		PendingApprovals: in.PendingApprovals,
		ActiveSchedules:  in.ActiveSchedules,
		Summary:          strings.TrimSpace(in.Summary),
	}, nil
}

// UpdateStatus validates and stores the latest background activity counters and
// triggers tray menu/tooltip synchronization.
func (c *TrayController) UpdateStatus(in TrayStatus) (TraySettingsSnapshot, error) {
	clean, err := ValidateAndNormalizeTrayStatus(in)
	if err != nil {
		return TraySettingsSnapshot{}, err
	}

	c.mu.Lock()
	c.status = clean
	snap := TraySettingsSnapshot{
		Supported: c.supported,
		Policy:    c.policy,
		Status:    c.status,
	}
	cb := c.onStateSync
	c.mu.Unlock()

	if cb != nil {
		cb(snap)
	}
	return snap, nil
}

// HasBackgroundActivity reports whether any background task, pending approval,
// or active schedule is currently active.
func (s TrayStatus) HasBackgroundActivity() bool {
	return s.ActiveTasks > 0 || s.PendingApprovals > 0 || s.ActiveSchedules > 0
}

// ShouldHideOnClose evaluates the close-window policy state machine:
//   - `always`: always hide to tray
//   - `quit`:   always quit cleanly
//   - `auto`:   hide to tray when background activity exists; quit cleanly when idle
func (c *TrayController) ShouldHideOnClose() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return shouldHideOnClose(c.policy, c.status)
}

func shouldHideOnClose(policy string, status TrayStatus) bool {
	switch policy {
	case config.WindowClosePolicyAlways:
		return true
	case config.WindowClosePolicyQuit:
		return false
	default: // auto
		return status.HasBackgroundActivity()
	}
}

// FormatStatusMenuLabel formats the read-only status menu row in clear Chinese.
func FormatStatusMenuLabel(status TrayStatus) string {
	if !status.HasBackgroundActivity() {
		if status.Summary != "" {
			return "状态：" + status.Summary
		}
		return "后台空闲 · 当前无活跃任务"
	}
	parts := make([]string, 0, 3)
	if status.ActiveTasks > 0 {
		parts = append(parts, fmt.Sprintf("%d 项任务运行中", status.ActiveTasks))
	}
	if status.PendingApprovals > 0 {
		parts = append(parts, fmt.Sprintf("%d 项待审批", status.PendingApprovals))
	}
	if status.ActiveSchedules > 0 {
		parts = append(parts, fmt.Sprintf("%d 项定时任务", status.ActiveSchedules))
	}
	return "后台活跃：" + strings.Join(parts, " · ")
}

// FormatTrayToolTip builds the hover tooltip text for the system tray icon.
func FormatTrayToolTip(appName string, status TrayStatus) string {
	name := strings.TrimSpace(appName)
	if name == "" {
		name = "DSH Sora"
	}
	return name + " — " + FormatStatusMenuLabel(status)
}

// buildNativeTrayMenu constructs a fresh mygo.Menu snapshot for the system tray.
func buildNativeTrayMenu(status TrayStatus, onShow func(), onQuit func()) *mygo.Menu {
	return mygo.NewMenu([]*mygo.MenuItem{
		{
			ID:    "tray-show",
			Label: "显示主窗口",
			Click: func(_ *mygo.MenuItem, _ *mygo.Window) {
				if onShow != nil {
					onShow()
				}
			},
		},
		{Type: mygo.MenuItemSeparator},
		{
			ID:       "tray-status",
			Label:    FormatStatusMenuLabel(status),
			Disabled: true,
		},
		{Type: mygo.MenuItemSeparator},
		{
			ID:    "tray-quit",
			Label: "彻底退出",
			Click: func(_ *mygo.MenuItem, _ *mygo.Window) {
				if onQuit != nil {
					onQuit()
				}
			},
		},
	})
}

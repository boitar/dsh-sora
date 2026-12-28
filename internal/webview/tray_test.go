package webview

import (
	"bytes"
	"errors"
	"image/png"
	"strings"
	"testing"

	"github.com/boitar/dsh-sora/internal/config"
)

func TestTrayControllerPolicyStateMachine(t *testing.T) {
	var saved []string
	ctrl := NewTrayController("DSH Sora", "", func(policy string) error {
		saved = append(saved, policy)
		return nil
	})

	// Default policy is auto, idle status -> should NOT hide on close.
	if ctrl.Policy() != config.WindowClosePolicyAuto {
		t.Fatalf("initial policy = %q, want auto", ctrl.Policy())
	}
	if ctrl.ShouldHideOnClose() {
		t.Fatalf("auto + idle should quit (ShouldHideOnClose=false)")
	}

	// Auto + activeTasks > 0 -> hide to tray.
	if _, err := ctrl.UpdateStatus(TrayStatus{ActiveTasks: 2}); err != nil {
		t.Fatalf("UpdateStatus(activeTasks=2) error = %v", err)
	}
	if !ctrl.ShouldHideOnClose() {
		t.Fatalf("auto + activeTasks=2 should hide to tray")
	}

	// Auto + pendingApprovals > 0 -> hide to tray.
	if _, err := ctrl.UpdateStatus(TrayStatus{PendingApprovals: 1}); err != nil {
		t.Fatalf("UpdateStatus(pendingApprovals=1) error = %v", err)
	}
	if !ctrl.ShouldHideOnClose() {
		t.Fatalf("auto + pendingApprovals=1 should hide to tray")
	}

	// Auto + activeSchedules > 0 -> hide to tray.
	if _, err := ctrl.UpdateStatus(TrayStatus{ActiveSchedules: 3}); err != nil {
		t.Fatalf("UpdateStatus(activeSchedules=3) error = %v", err)
	}
	if !ctrl.ShouldHideOnClose() {
		t.Fatalf("auto + activeSchedules=3 should hide to tray")
	}

	// Switch to quit while background tasks are active -> must NOT hide.
	if _, err := ctrl.SetPolicy(config.WindowClosePolicyQuit); err != nil {
		t.Fatalf("SetPolicy(quit) error = %v", err)
	}
	if ctrl.ShouldHideOnClose() {
		t.Fatalf("quit policy must never hide on close")
	}

	// Switch to always while idle -> MUST hide.
	if _, err := ctrl.UpdateStatus(TrayStatus{}); err != nil {
		t.Fatalf("UpdateStatus(idle) error = %v", err)
	}
	if _, err := ctrl.SetPolicy(config.WindowClosePolicyAlways); err != nil {
		t.Fatalf("SetPolicy(always) error = %v", err)
	}
	if !ctrl.ShouldHideOnClose() {
		t.Fatalf("always policy must hide even when idle")
	}

	if len(saved) != 2 || saved[0] != config.WindowClosePolicyQuit || saved[1] != config.WindowClosePolicyAlways {
		t.Fatalf("unexpected persisted policy sequence: %v", saved)
	}

	// Invalid policy must be rejected and not change active policy.
	if _, err := ctrl.SetPolicy("invalid"); err == nil {
		t.Fatalf("expected invalid policy error")
	}
	if ctrl.Policy() != config.WindowClosePolicyAlways {
		t.Fatalf("policy mutated after invalid SetPolicy: %q", ctrl.Policy())
	}

	// Save failure must leave in-memory policy unchanged.
	failing := NewTrayController("DSH Sora", config.WindowClosePolicyAuto, func(string) error {
		return errors.New("disk full")
	})
	if _, err := failing.SetPolicy(config.WindowClosePolicyQuit); err == nil {
		t.Fatalf("expected save error")
	}
	if failing.Policy() != config.WindowClosePolicyAuto {
		t.Fatalf("policy changed despite save failure: %q", failing.Policy())
	}
}

func TestTrayStatusValidationAndLabels(t *testing.T) {
	if _, err := ValidateAndNormalizeTrayStatus(TrayStatus{ActiveTasks: -1}); err == nil {
		t.Fatalf("expected negative activeTasks to fail")
	}
	if _, err := ValidateAndNormalizeTrayStatus(TrayStatus{PendingApprovals: MaxTrayStatusCount + 1}); err == nil {
		t.Fatalf("expected excessive pendingApprovals to fail")
	}
	if _, err := ValidateAndNormalizeTrayStatus(TrayStatus{Summary: strings.Repeat("a", MaxTraySummaryRunes+1)}); err == nil {
		t.Fatalf("expected oversized summary to fail")
	}
	if _, err := ValidateAndNormalizeTrayStatus(TrayStatus{Summary: "line1\nline2"}); err == nil {
		t.Fatalf("expected control char summary to fail")
	}

	idleLabel := FormatStatusMenuLabel(TrayStatus{})
	if !strings.Contains(idleLabel, "空闲") {
		t.Fatalf("expected Chinese idle label, got %q", idleLabel)
	}

	busyLabel := FormatStatusMenuLabel(TrayStatus{ActiveTasks: 2, PendingApprovals: 1, ActiveSchedules: 1})
	for _, want := range []string{"2 项任务运行中", "1 项待审批", "1 项定时任务"} {
		if !strings.Contains(busyLabel, want) {
			t.Fatalf("busyLabel %q missing %q", busyLabel, want)
		}
	}

	tip := FormatTrayToolTip("DSH Sora", TrayStatus{ActiveTasks: 1})
	if !strings.HasPrefix(tip, "DSH Sora — ") {
		t.Fatalf("unexpected tooltip: %q", tip)
	}
}

func TestTrayTemplateIconPNGValid32x32(t *testing.T) {
	raw := TrayTemplateIconPNG()
	if len(raw) < 64 {
		t.Fatalf("TrayTemplateIconPNG too small: %d bytes", len(raw))
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("png.Decode(TrayTemplateIconPNG) error = %v", err)
	}
	b := img.Bounds()
	if b.Dx() != 32 || b.Dy() != 32 {
		t.Fatalf("TrayTemplateIconPNG bounds = %dx%d, want 32x32", b.Dx(), b.Dy())
	}
	nonTransparent := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			_, _, _, a := img.At(x, y).RGBA()
			if a > 0 {
				nonTransparent++
			}
		}
	}
	if nonTransparent < 100 || nonTransparent > 900 {
		t.Fatalf("unexpected non-transparent pixel count: %d", nonTransparent)
	}
}

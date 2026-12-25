package redact

import (
	"os"
	"testing"
)

// Isolate HOME/USERPROFILE so tests never touch the user's real home directory.
func TestMain(m *testing.M) {
	tmp, err := os.MkdirTemp("", "redact-test-home-*")
	if err == nil {
		_ = os.Setenv("HOME", tmp)
		_ = os.Setenv("USERPROFILE", tmp)
		_ = os.Setenv("XDG_CONFIG_HOME", tmp)
	}
	code := m.Run()
	if tmp != "" {
		_ = os.RemoveAll(tmp)
	}
	os.Exit(code)
}

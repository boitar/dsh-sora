package singleinstance

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// ErrAlreadyRunning is returned by Acquire when another instance holds the lock
// and has been notified to come to the foreground.
var ErrAlreadyRunning = errors.New("another instance is already running")

// Guard holds the active single-instance lock and wakeup listener.
type Guard struct {
	closeFn func() error
}

// Close releases the single-instance lock and stops the wakeup listener.
func (g *Guard) Close() error {
	if g == nil || g.closeFn == nil {
		return nil
	}
	return g.closeFn()
}

// Acquire claims the single-instance lock scoped to appID and lockDir.
// If another instance already holds the lock, Acquire sends a wake signal to
// the existing instance and returns ErrAlreadyRunning.
// When onWake is non-nil, it is invoked on a goroutine whenever a secondary
// launch asks this primary instance to focus/restore its window.
func Acquire(appID, lockDir string, onWake func()) (*Guard, error) {
	if lockDir == "" {
		return nil, fmt.Errorf("singleinstance: lockDir must not be empty")
	}
	absDir, err := filepath.Abs(lockDir)
	if err != nil {
		return nil, fmt.Errorf("singleinstance: resolve lockDir: %w", err)
	}
	if err := os.MkdirAll(absDir, 0700); err != nil {
		return nil, err
	}
	absDir, err = filepath.EvalSymlinks(absDir)
	if err != nil {
		return nil, fmt.Errorf("resolve physical lock directory: %w", err)
	}
	key := instanceKey(appID, absDir)
	return acquirePlatform(key, absDir, onWake)
}

func instanceKey(appID, absDir string) string {
	if runtime.GOOS == "windows" {
		absDir = strings.ToLower(filepath.Clean(absDir))
		if strings.HasPrefix(absDir, "\\\\?\\unc\\") {
			absDir = "\\\\" + absDir[8:]
		} else {
			absDir = strings.TrimPrefix(absDir, "\\\\?\\")
		}
	}
	sum := sha256.Sum256([]byte(appID + "\x00" + absDir))
	return hex.EncodeToString(sum[:8])
}

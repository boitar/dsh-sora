package singleinstance

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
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
	rawAbsDir, err := filepath.Abs(lockDir)
	if err != nil {
		return nil, fmt.Errorf("singleinstance: resolve lockDir: %w", err)
	}
	if err := os.MkdirAll(rawAbsDir, 0700); err != nil {
		return nil, err
	}
	physDir, err := filepath.EvalSymlinks(rawAbsDir)
	if err != nil {
		return nil, fmt.Errorf("resolve physical lock directory: %w", err)
	}
	key := instanceKey(appID, physDir)
	legacyKeys := legacyWindowsInstanceKeys(appID, rawAbsDir, physDir, key)
	return acquirePlatform(key, physDir, legacyKeys, onWake)
}

func rawInstanceKey(appID, dir string) string {
	sum := sha256.Sum256([]byte(appID + "\x00" + dir))
	return hex.EncodeToString(sum[:8])
}

func normalizeWindowsKeyPath(absDir string) string {
	norm := strings.ToLower(filepath.Clean(absDir))
	if strings.HasPrefix(norm, "\\\\?\\unc\\") {
		norm = "\\\\" + norm[8:]
	} else {
		norm = strings.TrimPrefix(norm, "\\\\?\\")
	}
	return norm
}

func instanceKey(appID, absDir string) string {
	if runtime.GOOS == "windows" {
		absDir = normalizeWindowsKeyPath(absDir)
	}
	return rawInstanceKey(appID, absDir)
}

// legacyWindowsInstanceKeys returns the deduplicated, deterministically sorted
// set of Windows Local\ Mutex keys covering both the canonical normalized key
// and legacy v0.2.2 case-sensitive filepath.Abs keys for upgrade transition
// interoperability.
func legacyWindowsInstanceKeys(appID, rawAbsDir, physDir, canonicalKey string) []string {
	seen := make(map[string]struct{}, 3)
	add := func(k string) {
		if k == "" {
			return
		}
		seen[k] = struct{}{}
	}
	add(canonicalKey)
	if cleanedRaw := filepath.Clean(rawAbsDir); cleanedRaw != "" {
		add(rawInstanceKey(appID, cleanedRaw))
	}
	if cleanedPhys := filepath.Clean(physDir); cleanedPhys != "" {
		add(rawInstanceKey(appID, cleanedPhys))
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func windowsLegacyMutexName(key string) string {
	return `Local\DSHSora_` + key
}

func orderedWakeKeys(preferred string, others []string) []string {
	out := make([]string, 0, len(others)+1)
	seen := make(map[string]struct{}, len(others)+1)
	if preferred != "" {
		seen[preferred] = struct{}{}
		out = append(out, preferred)
	}
	for _, k := range others {
		if k == "" {
			continue
		}
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, k)
	}
	return out
}

type windowsLockHooks[F any, M any] struct {
	acquireFileLock func() (F, error)
	closeFileLock   func(F) error
	acquireMutex    func(key string) (M, error)
	closeMutex      func(M) error
	notifyWake      func(keys []string)
}

// acquireWindowsOrderedLocks acquires the primary invariant file lock first and
// then each legacy Local\ Mutex in fixed lexicographical key order (preventing
// lock-order inversion). On failure, all previously acquired handles are
// released in strict reverse order.
func acquireWindowsOrderedLocks[F any, M any](
	canonicalKey string,
	legacyKeys []string,
	hooks windowsLockHooks[F, M],
) (F, []M, error) {
	var zeroF F
	fileLock, err := hooks.acquireFileLock()
	if err != nil {
		if errors.Is(err, ErrAlreadyRunning) && hooks.notifyWake != nil {
			hooks.notifyWake(orderedWakeKeys(canonicalKey, legacyKeys))
		}
		return zeroF, nil, err
	}

	mutexes := make([]M, 0, len(legacyKeys))
	for _, k := range legacyKeys {
		h, merr := hooks.acquireMutex(k)
		if merr != nil {
			for i := len(mutexes) - 1; i >= 0; i-- {
				_ = hooks.closeMutex(mutexes[i])
			}
			_ = hooks.closeFileLock(fileLock)
			if errors.Is(merr, ErrAlreadyRunning) && hooks.notifyWake != nil {
				hooks.notifyWake(orderedWakeKeys(k, legacyKeys))
			}
			return zeroF, nil, merr
		}
		mutexes = append(mutexes, h)
	}

	return fileLock, mutexes, nil
}

// releaseWindowsOrderedLocks releases legacy mutexes in reverse acquisition
// order before closing the primary file lock.
func releaseWindowsOrderedLocks[F any, M any](
	fileLock F,
	mutexes []M,
	closeFileLock func(F) error,
	closeMutex func(M) error,
) error {
	var errs []error
	for i := len(mutexes) - 1; i >= 0; i-- {
		if err := closeMutex(mutexes[i]); err != nil {
			errs = append(errs, err)
		}
	}
	if err := closeFileLock(fileLock); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

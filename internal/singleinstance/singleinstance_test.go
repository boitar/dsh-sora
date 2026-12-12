package singleinstance

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSingleInstanceLockAndWakeSignal(t *testing.T) {
	dir := t.TempDir()
	woke := make(chan struct{}, 1)
	var wakeCount atomic.Int32

	primary, err := Acquire("io.github.dsh-sora.test", dir, func() {
		wakeCount.Add(1)
		select {
		case woke <- struct{}{}:
		default:
		}
	})
	if err != nil {
		t.Fatalf("Acquire primary error = %v", err)
	}
	defer primary.Close()

	// Secondary launch must fail with ErrAlreadyRunning and trigger primary's wake callback.
	second, err := Acquire("io.github.dsh-sora.test", dir, nil)
	if !errors.Is(err, ErrAlreadyRunning) {
		if second != nil {
			_ = second.Close()
		}
		t.Fatalf("second Acquire error = %v, want ErrAlreadyRunning", err)
	}

	select {
	case <-woke:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for wake signal on primary instance")
	}
	if wakeCount.Load() != 1 {
		t.Errorf("wakeCount = %d, want 1", wakeCount.Load())
	}

	// After closing primary, a new instance must be able to acquire cleanly.
	if err := primary.Close(); err != nil {
		t.Fatalf("primary.Close() error = %v", err)
	}

	third, err := Acquire("io.github.dsh-sora.test", dir, nil)
	if err != nil {
		t.Fatalf("Acquire after close error = %v", err)
	}
	// Closing twice must be idempotent.
	if err := third.Close(); err != nil {
		t.Fatalf("first third.Close() error = %v", err)
	}
	if err := third.Close(); err != nil {
		t.Fatalf("second third.Close() error = %v", err)
	}
}

func TestSingleInstanceConcurrentContendersAndStableLockInode(t *testing.T) {
	dir := t.TempDir()
	const appID = "io.github.dsh-sora.race"

	// Acquire and release once to capture lock file inode on Unix.
	first, err := Acquire(appID, dir, nil)
	if err != nil {
		t.Fatalf("initial Acquire error = %v", err)
	}
	var lockFilePath string
	var initialStat os.FileInfo
	if runtime.GOOS != "windows" {
		absDir, _ := filepath.Abs(dir)
		absDir, _ = filepath.EvalSymlinks(absDir)
		lockFilePath = filepath.Join(dir, ".dsh-sora-"+instanceKey(appID, absDir)+".lock")
		initialStat, err = os.Stat(lockFilePath)
		if err != nil {
			t.Fatalf("stat lock file: %v", err)
		}
	}
	if err := first.Close(); err != nil {
		t.Fatalf("first.Close() error = %v", err)
	}
	if runtime.GOOS != "windows" {
		afterCloseStat, err := os.Stat(lockFilePath)
		if err != nil {
			t.Fatalf("lock file must NOT be unlinked on Close: %v", err)
		}
		if !os.SameFile(initialStat, afterCloseStat) {
			t.Fatalf("lock file inode changed across Close")
		}
	}

	// Hammer Acquire concurrently across rounds: at most one contender may hold the lock at a time.
	for round := 0; round < 5; round++ {
		const workers = 12
		var (
			wg        sync.WaitGroup
			winners   atomic.Int32
			winnerMu  sync.Mutex
			winnerG   *Guard
			otherErrs atomic.Int32
		)
		start := make(chan struct{})
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				g, err := Acquire(appID, dir, nil)
				if err == nil {
					winners.Add(1)
					winnerMu.Lock()
					if winnerG == nil {
						winnerG = g
					} else {
						_ = g.Close()
					}
					winnerMu.Unlock()
					return
				}
				if !errors.Is(err, ErrAlreadyRunning) {
					otherErrs.Add(1)
				}
			}()
		}
		close(start)
		wg.Wait()

		if otherErrs.Load() != 0 {
			t.Fatalf("round %d: unexpected non-ErrAlreadyRunning errors: %d", round, otherErrs.Load())
		}
		if got := winners.Load(); got != 1 {
			t.Fatalf("round %d: expected exactly 1 lock holder, got %d", round, got)
		}
		if err := winnerG.Close(); err != nil {
			t.Fatalf("round %d: winner.Close() error = %v", round, err)
		}
		// Idempotent double-close.
		_ = winnerG.Close()
	}

	if runtime.GOOS != "windows" {
		finalStat, err := os.Stat(lockFilePath)
		if err != nil || !os.SameFile(initialStat, finalStat) {
			t.Fatalf("lock file inode did not remain stable across concurrent rounds")
		}
	}
}

func TestPhysicalDirectoryAliases(t *testing.T) {
	dir := t.TempDir()
	alias := filepath.Join(t.TempDir(), "alias")
	if runtime.GOOS == "darwin" {
		var err error
		dir, err = os.MkdirTemp("/tmp", "instance-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(dir)
		alias = "/private" + dir
	} else if err := os.Symlink(dir, alias); err != nil {
		t.Skip(err)
	}
	g, err := Acquire("alias", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	if other, err := Acquire("alternate", dir, nil); !errors.Is(err, ErrAlreadyRunning) {
		other.Close()
		t.Fatal(err)
	}
	if other, err := Acquire("alias", alias, nil); !errors.Is(err, ErrAlreadyRunning) {
		other.Close()
		t.Fatal(err)
	}
}

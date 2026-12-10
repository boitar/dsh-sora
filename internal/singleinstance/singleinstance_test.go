package singleinstance

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestSingleInstanceLockAndWakeSignal(t *testing.T) {
	dir := t.TempDir()
	woke := make(chan struct{}, 1)
	var wakeCount atomic.Int32

	primary, err := Acquire("io.github.dsh-mygo.test", dir, func() {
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
	second, err := Acquire("io.github.dsh-mygo.test", dir, nil)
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

	third, err := Acquire("io.github.dsh-mygo.test", dir, nil)
	if err != nil {
		t.Fatalf("Acquire after close error = %v", err)
	}
	_ = third.Close()
}

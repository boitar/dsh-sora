//go:build !windows

package harness

import (
	"errors"
	"os/exec"
	"syscall"
	"time"
)

type platformProcessState struct {
	pgid int
}

func configurePlatformCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func attachPlatformProcess(cmd *exec.Cmd) (*platformProcessState, error) {
	if cmd == nil || cmd.Process == nil {
		return nil, errors.New("process not started")
	}
	return &platformProcessState{pgid: cmd.Process.Pid}, nil
}

func terminatePlatformProcess(cmd *exec.Cmd, state *platformProcessState, grace time.Duration) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pgid := cmd.Process.Pid
	if state != nil && state.pgid > 0 {
		pgid = state.pgid
	}

	// Send SIGTERM to the entire child process group.
	if err := syscall.Kill(-pgid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}

	if grace <= 0 {
		grace = 3 * time.Second
	}
	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		// Signal 0 checks whether any process remains in the group.
		if err := syscall.Kill(-pgid, 0); errors.Is(err, syscall.ESRCH) {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}

	// Fallback: SIGKILL the entire process group to prevent any zombie Node process.
	if err := syscall.Kill(-pgid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}

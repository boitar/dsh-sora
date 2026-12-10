//go:build !windows

package harness

import (
	"errors"
	"fmt"
	"os/exec"
	"syscall"
	"time"
)

func startPlatformProcess(bin string, args []string, env []string, dir string) (*startedChild, error) {
	cmd := exec.Command(bin, args...)
	cmd.Env = env
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		return nil, err
	}

	pgid := cmd.Process.Pid
	return &startedChild{
		pid:    pgid,
		stdout: stdout,
		stderr: stderr,
		wait:   cmd.Wait,
		stop: func(grace time.Duration) error {
			return terminateUnixProcessGroup(cmd, pgid, grace)
		},
	}, nil
}

func terminateUnixProcessGroup(cmd *exec.Cmd, pgid int, grace time.Duration) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	if pgid <= 0 {
		pgid = cmd.Process.Pid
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

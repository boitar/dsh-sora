//go:build !windows

package turbo

import (
	"errors"
	"os/exec"
	"syscall"
	"time"
)

type processControl struct {
	cmd  *exec.Cmd
	pgid int
}

func configureExecCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func attachProcessControl(cmd *exec.Cmd) *processControl {
	pgid := 0
	if cmd != nil && cmd.Process != nil {
		pgid = cmd.Process.Pid
	}
	return &processControl{cmd: cmd, pgid: pgid}
}

func (pc *processControl) TerminateTree(grace time.Duration) {
	if pc == nil || pc.pgid <= 0 {
		return
	}
	// Send SIGTERM to the entire process group first.
	if err := syscall.Kill(-pc.pgid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		if pc.cmd != nil && pc.cmd.Process != nil {
			_ = pc.cmd.Process.Signal(syscall.SIGTERM)
		}
	}

	if grace <= 0 {
		grace = 80 * time.Millisecond
	}
	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(-pc.pgid, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Hard kill the entire process group so no grandchild holds pipes or CPU.
	_ = syscall.Kill(-pc.pgid, syscall.SIGKILL)
}

func (pc *processControl) Close() {
	// Nothing to close on Unix.
}

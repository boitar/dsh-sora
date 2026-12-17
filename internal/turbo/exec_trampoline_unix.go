//go:build !windows

package turbo

import (
	"fmt"
	"os"
	"os/exec"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	trampolineCwdFD = 3
	trampolineErrFD = 4
)

// RunExecTrampoline is invoked via `dsh-sora --internal-turbo-exec-trampoline`.
// It enforces a strict fixed argument contract (`--cwd-fd 3 --err-fd 4 -- <program> [args...]`),
// verifies fd 3 is a directory and fd 4 is a pipe, checks F_SETFD FD_CLOEXEC errors,
// performs unix.Fchdir(3), closes fd 3, resolves the target executable, and replaces
// the process image via unix.Exec (B04, R2-I02).
func RunExecTrampoline(args []string) int {
	// Strict fixed argument layout: [--cwd-fd, 3, --err-fd, 4, --, program, ...args]
	if len(args) < 6 ||
		args[0] != "--cwd-fd" ||
		args[1] != "3" ||
		args[2] != "--err-fd" ||
		args[3] != "4" ||
		args[4] != "--" {
		fmt.Fprintln(os.Stderr, "invalid trampoline arguments")
		return 127
	}

	// Verify fd 4 is a writable FIFO/pipe before using it for structured error reporting (R2-I02).
	var errStat unix.Stat_t
	errFDValid := unix.Fstat(trampolineErrFD, &errStat) == nil && (errStat.Mode&unix.S_IFMT) == unix.S_IFIFO
	if errFDValid {
		fl, flErr := unix.FcntlInt(uintptr(trampolineErrFD), unix.F_GETFL, 0)
		accMode := fl & unix.O_ACCMODE
		if flErr != nil || (accMode != unix.O_WRONLY && accMode != unix.O_RDWR) {
			errFDValid = false
		}
	}

	reportErr := func(msg string) int {
		if errFDValid {
			_, _ = unix.Write(trampolineErrFD, []byte(msg+"\n"))
			_ = unix.Close(trampolineErrFD)
		} else {
			fmt.Fprintln(os.Stderr, msg)
		}
		_ = unix.Close(trampolineCwdFD)
		return 127
	}

	if !errFDValid {
		return reportErr("invalid --err-fd: descriptor 4 is not a pipe")
	}

	// Set FD_CLOEXEC on status pipe fd 4 and explicitly verify fcntl succeeded (R2-I02).
	if _, err := unix.FcntlInt(uintptr(trampolineErrFD), unix.F_SETFD, unix.FD_CLOEXEC); err != nil {
		return reportErr(fmt.Sprintf("fcntl FD_CLOEXEC on err-fd: %v", err))
	}

	// Verify fd 3 is a real directory descriptor before fchdir (R2-I02).
	var cwdStat unix.Stat_t
	if err := unix.Fstat(trampolineCwdFD, &cwdStat); err != nil {
		return reportErr(fmt.Sprintf("fstat pinned cwd-fd: %v", err))
	}
	if (cwdStat.Mode & unix.S_IFMT) != unix.S_IFDIR {
		return reportErr("invalid --cwd-fd: descriptor 3 is not a directory")
	}

	if err := unix.Fchdir(trampolineCwdFD); err != nil {
		return reportErr(fmt.Sprintf("fchdir pinned cwd fd: %v", err))
	}
	if err := unix.Close(trampolineCwdFD); err != nil {
		return reportErr(fmt.Sprintf("close pinned cwd fd: %v", err))
	}

	program := args[5]
	progArgs := args[6:]
	if strings.TrimSpace(program) == "" || strings.ContainsRune(program, 0) {
		return reportErr("invalid empty target program")
	}

	resolved := program
	if !strings.Contains(program, "/") {
		lp, err := exec.LookPath(program)
		if err != nil {
			return reportErr(fmt.Sprintf("lookpath %q: %v", program, err))
		}
		resolved = lp
	}

	argv := make([]string, 0, len(progArgs)+1)
	argv = append(argv, program)
	argv = append(argv, progArgs...)

	if err := unix.Exec(resolved, argv, os.Environ()); err != nil {
		return reportErr(fmt.Sprintf("execve %q: %v", resolved, err))
	}
	return 0
}

//go:build !windows

package turbo

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// RunExecTrampoline is invoked via `dsh-sora --internal-turbo-exec-trampoline`.
// It binds the process working directory directly to the kernel-pinned directory
// descriptor via unix.Fchdir, closes that descriptor, marks errFD close-on-exec,
// resolves the target executable, and replaces the process image via unix.Exec.
func RunExecTrampoline(args []string) int {
	cwdFD := -1
	errFD := -1
	sepIdx := -1

	for i, a := range args {
		if a == "--" {
			sepIdx = i
			break
		}
		if v, ok := strings.CutPrefix(a, "--cwd-fd="); ok {
			if n, err := strconv.Atoi(v); err == nil {
				cwdFD = n
			}
		} else if v, ok := strings.CutPrefix(a, "--err-fd="); ok {
			if n, err := strconv.Atoi(v); err == nil {
				errFD = n
			}
		}
	}

	reportErr := func(msg string) int {
		if errFD >= 0 {
			_, _ = unix.Write(errFD, []byte(msg+"\n"))
			_ = unix.Close(errFD)
		} else {
			fmt.Fprintln(os.Stderr, msg)
		}
		if cwdFD >= 0 {
			_ = unix.Close(cwdFD)
		}
		return 127
	}

	if errFD >= 0 {
		unix.CloseOnExec(errFD)
	}
	if cwdFD < 3 {
		return reportErr("missing or invalid --cwd-fd")
	}
	if sepIdx < 0 || sepIdx+1 >= len(args) {
		return reportErr("missing target program after --")
	}

	if err := unix.Fchdir(cwdFD); err != nil {
		return reportErr(fmt.Sprintf("fchdir pinned cwd fd: %v", err))
	}
	_ = unix.Close(cwdFD)
	cwdFD = -1

	program := args[sepIdx+1]
	progArgs := args[sepIdx+2:]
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

//go:build !windows

package turbo

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

// ExecTrampolineFlag is the internal flag used by the Unix fd-pinned exec trampoline.
const ExecTrampolineFlag = "--internal-turbo-exec-trampoline"

// startPinnedExecProcess opens workspaceRoot+subpath as a kernel-pinned *os.Root,
// holds its directory fd open across exec, and launches our minimal Unix trampoline
// which performs unix.Fchdir(dirFD), closes dirFD, and replaces itself in-place via
// unix.Exec(target) — eliminating 100% of string-path cwd directory-swap TOCTOU (B04, R2-I02).
func startPinnedExecProcess(
	ctx context.Context,
	workspaceRoot string,
	subpath string,
	program string,
	args []string,
	env []string,
) (*startedExecProcess, error) {
	pinned, err := openPinnedWorkspace(workspaceRoot, subpath)
	if err != nil {
		return nil, err
	}
	defer pinned.Close()

	dirFile, err := pinned.Open(".")
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	defer dirFile.Close()

	dirStat, err := dirFile.Stat()
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	rootStat, err := pinned.Stat(".")
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	if !dirStat.IsDir() || !os.SameFile(dirStat, rootStat) {
		return nil, protoErr(CodeTOCTOUDetected, "exec cwd directory identity changed before launch")
	}

	reportedCwd := computeReportedCwd(workspaceRoot, subpath)

	selfExe, err := os.Executable()
	if err != nil || strings.TrimSpace(selfExe) == "" {
		return nil, protoErr(CodeExecFailed, "resolve turbo exec trampoline executable: %v", err)
	}

	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		return nil, protoErr(CodeIOError, "create stdout pipe: %v", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return nil, protoErr(CodeIOError, "create stderr pipe: %v", err)
	}
	// Close-on-exec status pipe (FD 4 in child): if unix.Exec succeeds, the kernel
	// closes FD 4 and parent reads 0 bytes; if fchdir/LookPath/Exec fails, the
	// trampoline writes the exact error message before exiting.
	errR, errW, err := os.Pipe()
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return nil, protoErr(CodeIOError, "create trampoline status pipe: %v", err)
	}
	devNull, err := os.OpenFile(os.DevNull, os.O_RDONLY, 0)
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		_ = errR.Close()
		_ = errW.Close()
		return nil, protoErr(CodeIOError, "open devnull: %v", err)
	}

	// Fixed strict trampoline argv contract (R2-I02).
	trampArgs := make([]string, 0, len(args)+7)
	trampArgs = append(trampArgs, ExecTrampolineFlag, "--cwd-fd", "3", "--err-fd", "4", "--", program)
	trampArgs = append(trampArgs, args...)

	cmd := exec.Command(selfExe, trampArgs...)
	cmd.Env = env
	cmd.Stdin = devNull
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	cmd.ExtraFiles = []*os.File{dirFile, errW}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}

	if err := cmd.Start(); err != nil {
		_ = devNull.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		_ = errR.Close()
		_ = errW.Close()
		return nil, protoErr(CodeExecFailed, "start trampoline for %q: %v", program, err)
	}

	// Close parent copies of child-owned handles immediately.
	_ = devNull.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()
	_ = errW.Close()

	pgid := cmd.Process.Pid
	var termOnce sync.Once
	terminate := func(grace time.Duration) {
		termOnce.Do(func() {
			terminateUnixProcessGroup(cmd, pgid, grace)
		})
	}

	// Read trampoline handshake under ctx cancellation/timeout control (R2-I02).
	type handshakeOutcome struct {
		data []byte
		err  error
	}
	handshakeCh := make(chan handshakeOutcome, 1)
	go func() {
		b, rerr := io.ReadAll(io.LimitReader(errR, 4096))
		handshakeCh <- handshakeOutcome{data: b, err: rerr}
	}()

	var trampOutcome handshakeOutcome
	select {
	case trampOutcome = <-handshakeCh:
		_ = errR.Close()
	case <-ctx.Done():
		terminate(50 * time.Millisecond)
		_ = errR.Close()
		_ = stdoutR.Close()
		_ = stderrR.Close()
		<-handshakeCh
		_ = cmd.Wait()
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, protoErr(CodeTimeout, "exec %q timed out during trampoline startup", program)
		}
		return nil, protoErr(CodeCancelled, "exec %q cancelled during trampoline startup", program)
	}

	if trampOutcome.err != nil {
		terminate(50 * time.Millisecond)
		_ = cmd.Wait()
		_ = stdoutR.Close()
		_ = stderrR.Close()
		return nil, protoErr(CodeExecFailed, "read trampoline handshake for %q: %v", program, trampOutcome.err)
	}

	if len(trampOutcome.data) > 0 {
		terminate(50 * time.Millisecond)
		_ = cmd.Wait()
		_ = stdoutR.Close()
		_ = stderrR.Close()
		return nil, protoErr(CodeExecFailed, "exec %q: %s", program, strings.TrimSpace(string(trampOutcome.data)))
	}

	return &startedExecProcess{
		cwd:     reportedCwd,
		stdoutR: stdoutR,
		stderrR: stderrR,
		wait: func() (int, error) {
			werr := cmd.Wait()
			if werr == nil {
				return 0, nil
			}
			var exitErr *exec.ExitError
			if errors.As(werr, &exitErr) {
				return exitErr.ExitCode(), nil
			}
			return -1, werr
		},
		terminate: terminate,
		close: func() {
			terminate(50 * time.Millisecond)
		},
	}, nil
}

func terminateUnixProcessGroup(cmd *exec.Cmd, pgid int, grace time.Duration) {
	if pgid <= 0 {
		return
	}
	if err := syscall.Kill(-pgid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		if cmd != nil && cmd.Process != nil {
			_ = cmd.Process.Signal(syscall.SIGTERM)
		}
	}

	if grace <= 0 {
		grace = 80 * time.Millisecond
	}
	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(-pgid, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}

	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	// Briefly confirm process group teardown before returning (I04).
	killDeadline := time.Now().Add(150 * time.Millisecond)
	for time.Now().Before(killDeadline) {
		if err := syscall.Kill(-pgid, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

var _ = fmt.Sprintf

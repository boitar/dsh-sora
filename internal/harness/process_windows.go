//go:build windows

package harness

import (
	"errors"
	"fmt"
	"os"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// createProcMu serializes inheritable-handle creation + CreateProcessW calls
// so concurrent spawns never accidentally inherit another spawn's pipe handles.
var createProcMu sync.Mutex

// startPlatformProcess spawns the Windows child process in CREATE_SUSPENDED
// state, assigns it to a JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE Job Object BEFORE
// any instruction executes, and only then calls ResumeThread.
// This completely eliminates the race window where a child could spawn
// grandchildren outside the Job Object.
func startPlatformProcess(bin string, args []string, env []string, dir string) (*startedChild, error) {
	// 1. Create the kill-on-close Job Object first so failure leaves no process behind.
	job, err := createKillOnCloseJob()
	if err != nil {
		return nil, err
	}
	closeJobOnErr := true
	defer func() {
		if closeJobOnErr && job != 0 {
			_ = windows.CloseHandle(job)
		}
	}()

	// 2. Encode UTF-16 parameters before taking the handle-inheritance lock.
	appNamePtr, err := windows.UTF16PtrFromString(bin)
	if err != nil {
		return nil, fmt.Errorf("encode executable path: %w", err)
	}
	argv := make([]string, 0, len(args)+1)
	argv = append(argv, bin)
	argv = append(argv, args...)
	cmdLinePtr, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(argv))
	if err != nil {
		return nil, fmt.Errorf("encode command line: %w", err)
	}

	var envPtr *uint16
	if envBlock := encodeWindowsEnvBlock(env); len(envBlock) > 0 {
		envPtr = &envBlock[0]
	}

	var dirPtr *uint16
	if dir != "" {
		dirPtr, err = windows.UTF16PtrFromString(dir)
		if err != nil {
			return nil, fmt.Errorf("encode working directory: %w", err)
		}
	}

	// 3. Create pipes and NUL stdin, mark ONLY child ends inheritable, and spawn suspended.
	createProcMu.Lock()

	nulIn, err := os.OpenFile(os.DevNull, os.O_RDONLY, 0)
	if err != nil {
		createProcMu.Unlock()
		return nil, fmt.Errorf("open NUL for stdin: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = nulIn.Close()
		createProcMu.Unlock()
		return nil, fmt.Errorf("create stdout pipe: %w", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = nulIn.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		createProcMu.Unlock()
		return nil, fmt.Errorf("create stderr pipe: %w", err)
	}

	// Parent read ends must NOT be inherited; child write/stdin ends MUST be inherited.
	if err := setInheritable(stdoutR, false); err != nil {
		closeFiles(nulIn, stdoutR, stdoutW, stderrR, stderrW)
		createProcMu.Unlock()
		return nil, fmt.Errorf("clear stdoutR inherit flag: %w", err)
	}
	if err := setInheritable(stderrR, false); err != nil {
		closeFiles(nulIn, stdoutR, stdoutW, stderrR, stderrW)
		createProcMu.Unlock()
		return nil, fmt.Errorf("clear stderrR inherit flag: %w", err)
	}
	if err := setInheritable(nulIn, true); err != nil {
		closeFiles(nulIn, stdoutR, stdoutW, stderrR, stderrW)
		createProcMu.Unlock()
		return nil, fmt.Errorf("set stdin inherit flag: %w", err)
	}
	if err := setInheritable(stdoutW, true); err != nil {
		closeFiles(nulIn, stdoutR, stdoutW, stderrR, stderrW)
		createProcMu.Unlock()
		return nil, fmt.Errorf("set stdoutW inherit flag: %w", err)
	}
	if err := setInheritable(stderrW, true); err != nil {
		closeFiles(nulIn, stdoutR, stdoutW, stderrR, stderrW)
		createProcMu.Unlock()
		return nil, fmt.Errorf("set stderrW inherit flag: %w", err)
	}

	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESTDHANDLES | windows.STARTF_USESHOWWINDOW
	si.ShowWindow = windows.SW_HIDE
	si.StdInput = windows.Handle(nulIn.Fd())
	si.StdOutput = windows.Handle(stdoutW.Fd())
	si.StdErr = windows.Handle(stderrW.Fd())

	var pi windows.ProcessInformation
	creationFlags := uint32(
		windows.CREATE_SUSPENDED |
			windows.CREATE_NO_WINDOW |
			windows.CREATE_NEW_PROCESS_GROUP |
			windows.CREATE_UNICODE_ENVIRONMENT,
	)

	createErr := windows.CreateProcess(
		appNamePtr,
		cmdLinePtr,
		nil,
		nil,
		true, // inheritHandles: child receives NUL stdin + stdoutW + stderrW
		creationFlags,
		envPtr,
		dirPtr,
		&si,
		&pi,
	)

	// Immediately close parent copies of child-side handles so EOF propagates cleanly.
	closeFiles(nulIn, stdoutW, stderrW)
	createProcMu.Unlock()

	if createErr != nil {
		closeFiles(stdoutR, stderrR)
		return nil, fmt.Errorf("CreateProcessW: %w", createErr)
	}

	// 4. Child is suspended (0 instructions executed). Bind to Job BEFORE resuming!
	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		// Kill the suspended process immediately to leave zero orphaned processes.
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Thread)
		_ = windows.CloseHandle(pi.Process)
		closeFiles(stdoutR, stderrR)
		return nil, fmt.Errorf("AssignProcessToJobObject: %w", err)
	}

	// 5. Resume the main thread now that the process is guaranteed inside the Job.
	prevSuspendCount, resumeErr := windows.ResumeThread(pi.Thread)
	_ = windows.CloseHandle(pi.Thread)
	if resumeErr != nil || prevSuspendCount == ^uint32(0) {
		_ = windows.TerminateJobObject(job, 1)
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Process)
		closeFiles(stdoutR, stderrR)
		if resumeErr != nil {
			return nil, fmt.Errorf("ResumeThread: %w", resumeErr)
		}
		return nil, errors.New("ResumeThread failed with invalid suspend count")
	}

	closeJobOnErr = false
	state := &winProcessState{
		job:     job,
		process: pi.Process,
	}

	return &startedChild{
		pid:    int(pi.ProcessId),
		stdout: stdoutR,
		stderr: stderrR,
		wait:   state.wait,
		stop:   state.stop,
	}, nil
}

type winProcessState struct {
	mu      sync.Mutex
	job     windows.Handle
	process windows.Handle
	waited  bool
	waitErr error
}

func (s *winProcessState) wait() error {
	s.mu.Lock()
	if s.waited {
		err := s.waitErr
		s.mu.Unlock()
		return err
	}
	proc := s.process
	s.mu.Unlock()

	if proc == 0 {
		return nil
	}

	var retErr error
	event, err := windows.WaitForSingleObject(proc, windows.INFINITE)
	if err != nil {
		retErr = fmt.Errorf("WaitForSingleObject: %w", err)
	} else if event != windows.WAIT_OBJECT_0 {
		retErr = fmt.Errorf("WaitForSingleObject returned unexpected status %d", event)
	} else {
		var exitCode uint32
		if err := windows.GetExitCodeProcess(proc, &exitCode); err != nil {
			retErr = fmt.Errorf("GetExitCodeProcess: %w", err)
		} else if exitCode != 0 {
			retErr = fmt.Errorf("process exited with status %d", exitCode)
		}
	}

	s.mu.Lock()
	if s.process != 0 {
		_ = windows.CloseHandle(s.process)
		s.process = 0
	}
	s.waited = true
	s.waitErr = retErr
	s.mu.Unlock()

	return retErr
}

func (s *winProcessState) stop(_ time.Duration) error {
	s.mu.Lock()
	job := s.job
	s.job = 0
	proc := s.process
	s.mu.Unlock()

	var firstErr error
	if job != 0 {
		if err := windows.TerminateJobObject(job, 0); err != nil && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			firstErr = err
		}
		if err := windows.CloseHandle(job); err != nil && firstErr == nil {
			firstErr = err
		}
		return firstErr
	}
	if proc != 0 {
		if err := windows.TerminateProcess(proc, 1); err != nil && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return err
		}
	}
	return nil
}

func createKillOnCloseJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, fmt.Errorf("CreateJobObject: %w", err)
	}

	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
		},
	}
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0, fmt.Errorf("SetInformationJobObject: %w", err)
	}
	return job, nil
}

func setInheritable(f *os.File, inherit bool) error {
	var flags uint32
	if inherit {
		flags = windows.HANDLE_FLAG_INHERIT
	}
	return windows.SetHandleInformation(windows.Handle(f.Fd()), windows.HANDLE_FLAG_INHERIT, flags)
}

func closeFiles(files ...*os.File) {
	for _, f := range files {
		if f != nil {
			_ = f.Close()
		}
	}
}

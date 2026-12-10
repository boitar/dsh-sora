//go:build windows

package harness

import (
	"errors"
	"fmt"
	"os/exec"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type platformProcessState struct {
	mu  sync.Mutex
	job windows.Handle
}

func configurePlatformCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP,
	}
}

// attachPlatformProcess creates a Windows Job Object configured with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and assigns the child Node process to it,
// guaranteeing zero orphaned node.exe processes even on crash or RDP logoff.
func attachPlatformProcess(cmd *exec.Cmd) (*platformProcessState, error) {
	if cmd == nil || cmd.Process == nil {
		return nil, errors.New("process not started")
	}

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("CreateJobObject: %w", err)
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
		return nil, fmt.Errorf("SetInformationJobObject: %w", err)
	}

	procHandle, err := windows.OpenProcess(
		windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE,
		false,
		uint32(cmd.Process.Pid),
	)
	if err != nil {
		_ = windows.CloseHandle(job)
		return nil, fmt.Errorf("OpenProcess(%d): %w", cmd.Process.Pid, err)
	}
	defer windows.CloseHandle(procHandle)

	if err := windows.AssignProcessToJobObject(job, procHandle); err != nil {
		_ = windows.CloseHandle(job)
		return nil, fmt.Errorf("AssignProcessToJobObject: %w", err)
	}

	return &platformProcessState{job: job}, nil
}

func terminatePlatformProcess(cmd *exec.Cmd, state *platformProcessState, _ time.Duration) error {
	var firstErr error
	if state != nil {
		state.mu.Lock()
		job := state.job
		state.job = 0
		state.mu.Unlock()
		if job != 0 {
			if err := windows.TerminateJobObject(job, 0); err != nil {
				firstErr = err
			}
			if err := windows.CloseHandle(job); err != nil && firstErr == nil {
				firstErr = err
			}
			return firstErr
		}
	}
	if cmd != nil && cmd.Process != nil {
		if err := cmd.Process.Kill(); err != nil && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return err
		}
	}
	return nil
}

//go:build windows

package turbo

import (
	"os/exec"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type processControl struct {
	mu  sync.Mutex
	cmd *exec.Cmd
	job windows.Handle
}

// configureExecCmd starts Windows processes hidden in a new process group
// using standard flags only (never suspended-thread creation).
func configureExecCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP,
	}
}

// attachProcessControl binds an already-started Windows child process to a
// KILL_ON_JOB_CLOSE Job Object so the entire process tree is cleanly reaped.
func attachProcessControl(cmd *exec.Cmd) *processControl {
	pc := &processControl{cmd: cmd}
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return pc
	}
	job, err := createKillOnCloseJob()
	if err != nil {
		return pc
	}
	procHandle, err := windows.OpenProcess(
		windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE,
		false,
		uint32(cmd.Process.Pid),
	)
	if err != nil {
		_ = windows.CloseHandle(job)
		return pc
	}
	defer windows.CloseHandle(procHandle)

	if err := windows.AssignProcessToJobObject(job, procHandle); err != nil {
		_ = windows.CloseHandle(job)
		return pc
	}
	pc.job = job
	return pc
}

func (pc *processControl) TerminateTree(_ time.Duration) {
	if pc == nil {
		return
	}
	pc.mu.Lock()
	job := pc.job
	pc.job = 0
	cmd := pc.cmd
	pc.mu.Unlock()

	if job != 0 {
		_ = windows.TerminateJobObject(job, 1)
		_ = windows.CloseHandle(job)
		return
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func (pc *processControl) Close() {
	if pc == nil {
		return
	}
	pc.mu.Lock()
	job := pc.job
	pc.job = 0
	pc.mu.Unlock()
	if job != 0 {
		_ = windows.CloseHandle(job)
	}
}

func createKillOnCloseJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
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
		return 0, err
	}
	return job, nil
}

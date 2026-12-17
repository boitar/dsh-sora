//go:build windows

package turbo

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ExecTrampolineFlag is unused on Windows (cwd is locked with non-FILE_SHARE_DELETE handles).
const ExecTrampolineFlag = "--internal-turbo-exec-trampoline"

// procThreadAttributeJobList is Win32 PROC_THREAD_ATTRIBUTE_JOB_LIST (0x0002000d),
// attaching the new process atomically to a Job Object inside CreateProcessW
// without ever needing suspended process creation (I02).
const procThreadAttributeJobList uintptr = 0x0002000d

// winSpawnMu serializes inheritable handle setup + CreateProcessW calls.
var winSpawnMu sync.Mutex

// openLockedWindowsDir opens an existing non-reparse directory handle WITHOUT
// FILE_SHARE_DELETE so the Windows kernel prevents renaming or deleting the
// directory while the handle remains open, and verifies its normalized final path.
func openLockedWindowsDir(absPath string) (windows.Handle, string, error) {
	p16, err := windows.UTF16PtrFromString(absPath)
	if err != nil {
		return 0, "", protoErr(CodeInvalidPath, "encode Windows directory path: %v", err)
	}
	h, err := windows.CreateFile(
		p16,
		windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, // deliberately omit FILE_SHARE_DELETE (B04)
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return 0, "", mapRootFSErr(err)
	}

	var fi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &fi); err != nil {
		_ = windows.CloseHandle(h)
		return 0, "", mapRootFSErr(err)
	}
	if fi.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(h)
		return 0, "", protoErr(CodeSymlinkRejected, "refusing Windows reparse point / junction directory")
	}
	if fi.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		_ = windows.CloseHandle(h)
		return 0, "", protoErr(CodeInvalidPath, "target path is not a directory")
	}

	finalPath, err := getFinalPathByHandle(h)
	if err != nil {
		_ = windows.CloseHandle(h)
		return 0, "", mapRootFSErr(err)
	}
	return h, finalPath, nil
}

// fileNameNormalized is Win32 FILE_NAME_NORMALIZED | VOLUME_NAME_DOS (0x0).
const fileNameNormalized uint32 = 0

func getFinalPathByHandle(h windows.Handle) (string, error) {
	buf := make([]uint16, 512)
	for {
		n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), fileNameNormalized)
		if err != nil {
			return "", err
		}
		if int(n) < len(buf) {
			raw := windows.UTF16ToString(buf[:n])
			return strings.TrimPrefix(raw, `\\?\`), nil
		}
		buf = make([]uint16, n+1)
	}
}

func isPathWithinWindowsRoot(rootFinal, targetFinal string) bool {
	r := filepath.Clean(rootFinal)
	t := filepath.Clean(targetFinal)
	if strings.EqualFold(r, t) {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(r, sep) {
		r += sep
	}
	return len(t) > len(r) && strings.EqualFold(t[:len(r)], r)
}

// startPinnedExecProcess verifies workspaceRoot+subpath via os.OpenRoot, locks
// the verified directory handles without FILE_SHARE_DELETE across CreateProcessW
// (B04), and binds the child atomically to a KILL_ON_JOB_CLOSE Job Object via
// STARTUPINFOEX + PROC_THREAD_ATTRIBUTE_JOB_LIST (I02, fail-closed on failure).
func startPinnedExecProcess(
	workspaceRoot string,
	subpath string,
	program string,
	args []string,
	env []string,
) (*startedExecProcess, error) {
	// 1. Kernel-pinned segment-by-segment check via os.OpenRoot.
	pinned, err := openPinnedWorkspace(workspaceRoot, subpath)
	if err != nil {
		return nil, err
	}
	defer pinned.Close()

	absRoot, err := filepath.Abs(workspaceRoot)
	if err != nil {
		return nil, protoErr(CodeInvalidPath, "resolve workspaceRoot: %v", err)
	}
	absRoot = filepath.Clean(absRoot)
	segs, err := parseTurboRelPath(subpath, true)
	if err != nil {
		return nil, err
	}
	absTarget := absRoot
	if len(segs) > 0 {
		absTarget = filepath.Join(append([]string{absRoot}, segs...)...)
	}

	// 2. Lock both root and target directories without FILE_SHARE_DELETE and
	// verify their normalized final paths stay inside workspaceRoot (B04).
	rootHandle, rootFinal, err := openLockedWindowsDir(absRoot)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(rootHandle)

	dirHandle, dirFinal, err := openLockedWindowsDir(absTarget)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(dirHandle)

	if !isPathWithinWindowsRoot(rootFinal, dirFinal) {
		return nil, protoErr(CodeSymlinkRejected, "resolved Windows cwd escapes workspaceRoot")
	}

	// 3. Resolve executable path cleanly (shell: false, never cmd/pwsh).
	resolvedExe := program
	if !strings.ContainsAny(program, `\/:`) {
		lp, lerr := exec.LookPath(program)
		if lerr != nil {
			return nil, protoErr(CodeExecFailed, "lookpath %q: %v", program, lerr)
		}
		resolvedExe = lp
	}

	appNamePtr, err := windows.UTF16PtrFromString(resolvedExe)
	if err != nil {
		return nil, protoErr(CodeExecFailed, "encode executable path: %v", err)
	}
	argv := make([]string, 0, len(args)+1)
	argv = append(argv, resolvedExe)
	argv = append(argv, args...)
	cmdLinePtr, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(argv))
	if err != nil {
		return nil, protoErr(CodeExecFailed, "encode command line: %v", err)
	}
	dirPtr, err := windows.UTF16PtrFromString(dirFinal)
	if err != nil {
		return nil, protoErr(CodeInvalidPath, "encode cwd: %v", err)
	}
	var envPtr *uint16
	if envBlock := encodeWindowsEnvBlock(env); len(envBlock) > 0 {
		envPtr = &envBlock[0]
	}

	// 4. Create fail-closed KILL_ON_JOB_CLOSE Job Object (I02: fail loud on error).
	job, err := createKillOnCloseJob()
	if err != nil {
		return nil, protoErr(CodeExecFailed, "create Windows Job Object: %v", err)
	}
	closeJobOnErr := true
	defer func() {
		if closeJobOnErr && job != 0 {
			_ = windows.CloseHandle(job)
		}
	}()

	// 5. Prepare stdio pipes and STARTUPINFOEX with atomic JOB_LIST + HANDLE_LIST.
	winSpawnMu.Lock()

	nulIn, err := os.OpenFile(os.DevNull, os.O_RDONLY, 0)
	if err != nil {
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "open NUL stdin: %v", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = nulIn.Close()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "create stdout pipe: %v", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = nulIn.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "create stderr pipe: %v", err)
	}

	cleanupPipes := func() {
		_ = nulIn.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
	}

	if err := setWinHandleInheritable(stdoutR, false); err != nil {
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "clear stdoutR inherit flag: %v", err)
	}
	if err := setWinHandleInheritable(stderrR, false); err != nil {
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "clear stderrR inherit flag: %v", err)
	}
	if err := setWinHandleInheritable(nulIn, true); err != nil {
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "set nulIn inherit flag: %v", err)
	}
	if err := setWinHandleInheritable(stdoutW, true); err != nil {
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "set stdoutW inherit flag: %v", err)
	}
	if err := setWinHandleInheritable(stderrW, true); err != nil {
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeIOError, "set stderrW inherit flag: %v", err)
	}

	attrList, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeExecFailed, "allocate ProcThreadAttributeList: %v", err)
	}

	inheritList := [3]windows.Handle{
		windows.Handle(nulIn.Fd()),
		windows.Handle(stdoutW.Fd()),
		windows.Handle(stderrW.Fd()),
	}
	if err := attrList.Update(
		windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
		unsafe.Pointer(&inheritList[0]),
		uintptr(len(inheritList))*unsafe.Sizeof(inheritList[0]),
	); err != nil {
		attrList.Delete()
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeExecFailed, "set PROC_THREAD_ATTRIBUTE_HANDLE_LIST: %v", err)
	}

	jobList := [1]windows.Handle{job}
	if err := attrList.Update(
		procThreadAttributeJobList,
		unsafe.Pointer(&jobList[0]),
		unsafe.Sizeof(jobList[0]),
	); err != nil {
		attrList.Delete()
		cleanupPipes()
		winSpawnMu.Unlock()
		return nil, protoErr(CodeExecFailed, "set PROC_THREAD_ATTRIBUTE_JOB_LIST: %v", err)
	}

	var siEx windows.StartupInfoEx
	siEx.StartupInfo.Cb = uint32(unsafe.Sizeof(siEx))
	siEx.StartupInfo.Flags = windows.STARTF_USESTDHANDLES | windows.STARTF_USESHOWWINDOW
	siEx.StartupInfo.ShowWindow = windows.SW_HIDE
	siEx.StartupInfo.StdInput = inheritList[0]
	siEx.StartupInfo.StdOutput = inheritList[1]
	siEx.StartupInfo.StdErr = inheritList[2]
	siEx.ProcThreadAttributeList = attrList.List()

	// Standard creation flags with EXTENDED_STARTUPINFO_PRESENT (atomic job binding at launch).
	creationFlags := uint32(
		windows.EXTENDED_STARTUPINFO_PRESENT |
			windows.CREATE_NO_WINDOW |
			windows.CREATE_NEW_PROCESS_GROUP |
			windows.CREATE_UNICODE_ENVIRONMENT,
	)

	var pi windows.ProcessInformation
	createErr := windows.CreateProcess(
		appNamePtr,
		cmdLinePtr,
		nil,
		nil,
		true,
		creationFlags,
		envPtr,
		dirPtr,
		&siEx.StartupInfo,
		&pi,
	)

	attrList.Delete()
	_ = nulIn.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()
	winSpawnMu.Unlock()

	if createErr != nil {
		_ = stdoutR.Close()
		_ = stderrR.Close()
		return nil, protoErr(CodeExecFailed, "CreateProcessW %q: %v", program, createErr)
	}
	_ = windows.CloseHandle(pi.Thread)
	closeJobOnErr = false

	state := &winExecState{
		job:     job,
		process: pi.Process,
	}

	return &startedExecProcess{
		cwd:       dirFinal,
		stdoutR:   stdoutR,
		stderrR:   stderrR,
		wait:      state.wait,
		terminate: state.terminate,
		close:     state.close,
	}, nil
}

type winExecState struct {
	mu       sync.Mutex
	termOnce sync.Once
	job      windows.Handle
	process  windows.Handle
	waited   bool
	exitCode int
	waitErr  error
}

func (s *winExecState) wait() (int, error) {
	s.mu.Lock()
	if s.waited {
		code, err := s.exitCode, s.waitErr
		s.mu.Unlock()
		return code, err
	}
	proc := s.process
	s.mu.Unlock()

	if proc == 0 {
		return 0, nil
	}

	exitCode := -1
	var retErr error
	ev, err := windows.WaitForSingleObject(proc, windows.INFINITE)
	if err != nil {
		retErr = fmt.Errorf("WaitForSingleObject: %w", err)
	} else if ev != windows.WAIT_OBJECT_0 {
		retErr = fmt.Errorf("WaitForSingleObject unexpected status %d", ev)
	} else {
		var code uint32
		if err := windows.GetExitCodeProcess(proc, &code); err != nil {
			retErr = fmt.Errorf("GetExitCodeProcess: %w", err)
		} else {
			exitCode = int(code)
		}
	}

	s.mu.Lock()
	if s.process != 0 {
		_ = windows.CloseHandle(s.process)
		s.process = 0
	}
	s.waited = true
	s.exitCode = exitCode
	s.waitErr = retErr
	s.mu.Unlock()
	return exitCode, retErr
}

func (s *winExecState) terminate(_ time.Duration) {
	s.termOnce.Do(func() {
		s.mu.Lock()
		job := s.job
		s.job = 0
		proc := s.process
		s.mu.Unlock()

		if job != 0 {
			_ = windows.TerminateJobObject(job, 1)
			_ = windows.CloseHandle(job)
			return
		}
		if proc != 0 {
			if err := windows.TerminateProcess(proc, 1); err != nil && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
				_ = err
			}
		}
	})
}

func (s *winExecState) close() {
	s.terminate(0)
	s.mu.Lock()
	if s.job != 0 {
		_ = windows.CloseHandle(s.job)
		s.job = 0
	}
	if s.process != 0 {
		_ = windows.CloseHandle(s.process)
		s.process = 0
	}
	s.mu.Unlock()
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

func setWinHandleInheritable(f *os.File, inherit bool) error {
	var flags uint32
	if inherit {
		flags = windows.HANDLE_FLAG_INHERIT
	}
	return windows.SetHandleInformation(windows.Handle(f.Fd()), windows.HANDLE_FLAG_INHERIT, flags)
}

func encodeWindowsEnvBlock(env []string) []uint16 {
	if len(env) == 0 {
		return nil
	}
	var out []uint16
	for _, entry := range env {
		if entry == "" || strings.ContainsRune(entry, 0) {
			continue
		}
		u16, err := windows.UTF16FromString(entry)
		if err != nil {
			continue
		}
		out = append(out, u16...)
	}
	out = append(out, 0)
	return out
}

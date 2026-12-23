//go:build windows

package turbo

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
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

// fileNameNormalized is Win32 FILE_NAME_NORMALIZED | VOLUME_NAME_DOS (0x0).
const fileNameNormalized uint32 = 0

// winSpawnMu serializes inheritable handle setup + CreateProcessW calls.
var winSpawnMu sync.Mutex

func sameWindowsFileIdentity(a, b windows.ByHandleFileInformation) bool {
	return a.VolumeSerialNumber == b.VolumeSerialNumber &&
		a.FileIndexHigh == b.FileIndexHigh &&
		a.FileIndexLow == b.FileIndexLow
}

func getFileIdentityByOSFile(f *os.File) (windows.ByHandleFileInformation, error) {
	var fi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &fi); err != nil {
		return fi, err
	}
	return fi, nil
}

// openLockedWindowsDir opens an existing non-reparse directory handle with
// FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE and WITHOUT
// FILE_SHARE_DELETE so the Windows kernel enforces rename/delete blocking while
// the handle remains open, returning both normalized final path and file identity (R2-B03).
func openLockedWindowsDir(absPath string) (windows.Handle, string, windows.ByHandleFileInformation, error) {
	var fi windows.ByHandleFileInformation
	p16, err := windows.UTF16PtrFromString(absPath)
	if err != nil {
		return 0, "", fi, protoErr(CodeInvalidPath, "encode Windows directory path: %v", err)
	}
	h, err := windows.CreateFile(
		p16,
		windows.FILE_LIST_DIRECTORY|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, // deliberately omit FILE_SHARE_DELETE (B04/R2-B03)
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return 0, "", fi, mapRootFSErr(err)
	}

	if err := windows.GetFileInformationByHandle(h, &fi); err != nil {
		_ = windows.CloseHandle(h)
		return 0, "", fi, mapRootFSErr(err)
	}
	if fi.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(h)
		return 0, "", fi, protoErr(CodeSymlinkRejected, "refusing Windows reparse point / junction directory")
	}
	if fi.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		_ = windows.CloseHandle(h)
		return 0, "", fi, protoErr(CodeInvalidPath, "target path is not a directory")
	}

	finalPath, err := getFinalPathByHandle(h)
	if err != nil {
		_ = windows.CloseHandle(h)
		return 0, "", fi, mapRootFSErr(err)
	}
	return h, finalPath, fi, nil
}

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

func isExistingRegularWindowsFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

// isWindowsDriveRelativePath reports paths like `C:foo.exe` or `C:` that are
// relative to a per-drive current directory and therefore ambiguous across processes.
func isWindowsDriveRelativePath(p string) bool {
	return len(p) >= 2 && isASCIIAlpha(p[0]) && p[1] == ':' && (len(p) == 2 || (p[2] != '\\' && p[2] != '/'))
}

// isStrictWindowsAbsPath reports whether p (after FromSlash) is an unambiguous
// local Windows drive-letter absolute path (`X:\...`), explicitly rejecting:
// - Device namespaces (`\\?\`, `\\.\`)
// - UNC / network paths (`\\server\share`, malformed `\\i\..\c$`, `\\..\..\a`, `\\server`)
// - Drive-relative (`C:foo.exe`), root-relative (`\foo.exe`), and relative paths
// - Embedded NUL or ADS colons after index 1 (B01, Blocking-02).
func isStrictWindowsAbsPath(p string) bool {
	if len(p) < 3 {
		return false
	}
	if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `//`) {
		return false
	}
	if !isASCIIAlpha(p[0]) || p[1] != ':' || p[2] != '\\' {
		return false
	}
	// Disallow NUL bytes or alternate-data-stream colons after the drive specifier.
	if strings.ContainsRune(p, 0) || strings.ContainsRune(p[2:], ':') {
		return false
	}
	return true
}

// isSafeWindowsPathExt validates a single PATHEXT entry: must start with '.',
// have length 2..16, and contain only ASCII alphanumeric / '_' / '-' characters
// (no path separators, colons, spaces, or wildcards).
func isSafeWindowsPathExt(e string) bool {
	if len(e) < 2 || len(e) > 16 || e[0] != '.' {
		return false
	}
	for i := 1; i < len(e); i++ {
		c := e[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func parseWindowsPathExts(env []string) []string {
	raw := ""
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok && strings.EqualFold(k, "PATHEXT") {
			raw = v
		}
	}
	if strings.TrimSpace(raw) == "" {
		raw = ".COM;.EXE;.BAT;.CMD"
	}
	var exts []string
	seen := make(map[string]struct{})
	for _, part := range strings.Split(raw, ";") {
		e := strings.TrimSpace(part)
		if !isSafeWindowsPathExt(e) {
			continue
		}
		upper := strings.ToUpper(e)
		if _, dup := seen[upper]; dup {
			continue
		}
		seen[upper] = struct{}{}
		exts = append(exts, e)
	}
	if len(exts) == 0 {
		return []string{".COM", ".EXE", ".BAT", ".CMD"}
	}
	return exts
}

func findExecutableCandidate(base string, exts []string) (string, bool) {
	if isExistingRegularWindowsFile(base) {
		return base, true
	}
	if filepath.Ext(base) == "" {
		for _, ext := range exts {
			cand := base + ext
			if isExistingRegularWindowsFile(cand) {
				return cand, true
			}
		}
	}
	return "", false
}

// resolveWindowsExecutable deterministically resolves program to an absolute
// drive-qualified path before CreateProcessW (R2-B03, Blocking-02, B01):
// - Rejects device namespaces (`\\?\`, `\\.\`), all UNC paths (including malformed
//   `\\i\..\c$`, `\\..\..\a`, `\\server`), drive-relative (`C:foo.exe`), and root-relative (`\foo.exe`).
// - Re-validates `isStrictWindowsAbsPath(cleaned) && filepath.IsAbs(cleaned)` AFTER `filepath.Clean`.
// - Relative paths with separators (e.g. "./bin/foo.exe") resolve against verified `dirFinal`,
//   NOT the helper's own current directory.
// - Bare command names search ONLY unambiguous drive-letter absolute directories in sanitized
//   `env` PATH (skipping `.`, `..`, empty, relative, drive-relative, and UNC entries; NEVER calling filepath.Abs).
func resolveWindowsExecutable(program, dirFinal string, env []string) (string, error) {
	exts := parseWindowsPathExts(env)
	normalized := filepath.FromSlash(program)

	// Explicitly reject device namespaces (`\\?\`, `\\.\`) and all UNC paths (B01).
	if strings.HasPrefix(normalized, `\\`) {
		return "", protoErr(CodeInvalidPath, "UNC or device-namespace executable path %q is disallowed on Windows", program)
	}

	// Explicitly reject ambiguous Windows drive-relative paths (`C:foo.exe`, `C:`) (Blocking-02).
	if isWindowsDriveRelativePath(normalized) {
		return "", protoErr(CodeInvalidPath, "drive-relative executable path %q is disallowed on Windows", program)
	}

	// Reject root-relative paths like `\foo.exe` that depend on process current drive.
	if strings.HasPrefix(normalized, `\`) {
		return "", protoErr(CodeInvalidPath, "drive-root-relative executable path %q is disallowed on Windows", program)
	}

	// Unambiguous drive-letter absolute path (`X:\...`) with mandatory post-Clean re-validation (B01).
	if isStrictWindowsAbsPath(normalized) {
		cleaned := filepath.Clean(normalized)
		if !isStrictWindowsAbsPath(cleaned) || !filepath.IsAbs(cleaned) {
			return "", protoErr(CodeInvalidPath, "normalized executable path %q is not a strict absolute Windows path", program)
		}
		if found, ok := findExecutableCandidate(cleaned, exts); ok {
			return found, nil
		}
		return "", protoErr(CodeExecFailed, "executable not found: %q", program)
	}

	// Relative path containing separator -> anchor strictly to verified child cwd `dirFinal` (R2-B03).
	if strings.ContainsAny(program, `\/`) {
		if strings.ContainsRune(program, ':') {
			return "", protoErr(CodeInvalidPath, "invalid colon in relative executable path %q", program)
		}
		joined := filepath.Clean(filepath.Join(dirFinal, normalized))
		if !isStrictWindowsAbsPath(joined) || !filepath.IsAbs(joined) {
			return "", protoErr(CodeInvalidPath, "resolved executable path %q escaped strict drive-absolute form", program)
		}
		if found, ok := findExecutableCandidate(joined, exts); ok {
			return found, nil
		}
		return "", protoErr(CodeExecFailed, "relative executable %q not found under %q", program, dirFinal)
	}

	// Reject bare names containing ':' (e.g., ADS or malformed drive syntax).
	if strings.ContainsRune(program, ':') {
		return "", protoErr(CodeInvalidPath, "invalid executable name %q", program)
	}

	// Bare command name -> search ONLY strictly drive-absolute directories in sanitized PATH (Blocking-02, B01).
	pathVal := ""
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok && strings.EqualFold(k, "PATH") {
			pathVal = v
		}
	}
	if strings.TrimSpace(pathVal) == "" {
		return "", protoErr(CodeExecFailed, "lookpath %q: sanitized PATH is empty", program)
	}
	for _, rawDir := range filepath.SplitList(pathVal) {
		dir := strings.TrimSpace(rawDir)
		dir = strings.Trim(dir, `"`)
		if dir == "" || dir == "." || dir == ".." {
			continue
		}
		dir = filepath.FromSlash(dir)
		if isWindowsDriveRelativePath(dir) || !isStrictWindowsAbsPath(dir) || !filepath.IsAbs(dir) {
			// Skip relative / drive-relative / root-relative / UNC PATH entries (never fall back to helper cwd!).
			continue
		}
		cleanedDir := filepath.Clean(dir)
		if !isStrictWindowsAbsPath(cleanedDir) || !filepath.IsAbs(cleanedDir) {
			continue
		}
		candBase := filepath.Clean(filepath.Join(cleanedDir, normalized))
		if !isStrictWindowsAbsPath(candBase) || !filepath.IsAbs(candBase) {
			continue
		}
		if found, ok := findExecutableCandidate(candBase, exts); ok {
			return found, nil
		}
	}
	return "", protoErr(CodeExecFailed, "executable %q not found in sanitized absolute PATH", program)
}

// startPinnedExecProcess verifies workspaceRoot+subpath via os.OpenRoot, locks
// the ENTIRE ancestor chain from root through target without FILE_SHARE_DELETE
// while proving exact BY_HANDLE_FILE_INFORMATION identity equality against the
// pinned os.Root descriptors (R2-B03), and binds the child atomically to a
// KILL_ON_JOB_CLOSE Job Object via STARTUPINFOEX + PROC_THREAD_ATTRIBUTE_JOB_LIST
// (I02, without suspended process creation, fail-closed on failure).
func startPinnedExecProcess(
	ctx context.Context,
	workspaceRoot string,
	subpath string,
	program string,
	args []string,
	env []string,
) (*startedExecProcess, error) {
	if ctx.Err() != nil {
		return nil, protoErr(CodeCancelled, "exec cancelled before Windows launch")
	}

	// 1. Kernel-pinned root & target verification via os.OpenRoot + file identity capture.
	pinnedRoot, err := openPinnedWorkspace(workspaceRoot, "")
	if err != nil {
		return nil, err
	}
	defer pinnedRoot.Close()
	pinnedRootFile, err := pinnedRoot.Open(".")
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	rootPinnedFI, err := getFileIdentityByOSFile(pinnedRootFile)
	_ = pinnedRootFile.Close()
	if err != nil {
		return nil, mapRootFSErr(err)
	}

	pinnedTarget, err := openPinnedWorkspace(workspaceRoot, subpath)
	if err != nil {
		return nil, err
	}
	defer pinnedTarget.Close()
	pinnedTargetFile, err := pinnedTarget.Open(".")
	if err != nil {
		return nil, mapRootFSErr(err)
	}
	targetPinnedFI, err := getFileIdentityByOSFile(pinnedTargetFile)
	_ = pinnedTargetFile.Close()
	if err != nil {
		return nil, mapRootFSErr(err)
	}

	absRoot, err := filepath.Abs(workspaceRoot)
	if err != nil {
		return nil, protoErr(CodeInvalidPath, "resolve workspaceRoot: %v", err)
	}
	absRoot = filepath.Clean(absRoot)
	segs, err := parseTurboRelPath(subpath, true)
	if err != nil {
		return nil, err
	}

	// 2. Lock every directory along root -> ... -> target WITHOUT FILE_SHARE_DELETE
	// and verify exact volume + file index identity against os.OpenRoot handles (R2-B03).
	var lockedHandles []windows.Handle
	closeLocked := func() {
		for i := len(lockedHandles) - 1; i >= 0; i-- {
			_ = windows.CloseHandle(lockedHandles[i])
		}
		lockedHandles = nil
	}
	defer closeLocked()

	rootHandle, rootFinal, rootLockedFI, err := openLockedWindowsDir(absRoot)
	if err != nil {
		return nil, err
	}
	lockedHandles = append(lockedHandles, rootHandle)
	if !sameWindowsFileIdentity(rootLockedFI, rootPinnedFI) {
		return nil, protoErr(CodeTOCTOUDetected, "Windows workspaceRoot identity changed before launch")
	}

	curPath := absRoot
	dirFinal := rootFinal
	targetLockedFI := rootLockedFI
	for _, seg := range segs {
		curPath = filepath.Join(curPath, seg)
		h, stepFinal, stepFI, serr := openLockedWindowsDir(curPath)
		if serr != nil {
			return nil, serr
		}
		lockedHandles = append(lockedHandles, h)
		if !isPathWithinWindowsRoot(rootFinal, stepFinal) {
			return nil, protoErr(CodeSymlinkRejected, "resolved Windows cwd ancestor escapes workspaceRoot")
		}
		dirFinal = stepFinal
		targetLockedFI = stepFI
	}
	if !sameWindowsFileIdentity(targetLockedFI, targetPinnedFI) {
		return nil, protoErr(CodeTOCTOUDetected, "Windows exec target directory identity changed before launch")
	}
	if !isPathWithinWindowsRoot(rootFinal, dirFinal) {
		return nil, protoErr(CodeSymlinkRejected, "resolved Windows cwd escapes workspaceRoot")
	}

	// 3. Deterministically resolve executable to an absolute path (R2-B03).
	resolvedExe, err := resolveWindowsExecutable(program, dirFinal, env)
	if err != nil {
		return nil, err
	}

	appNameUTF16, err := windows.UTF16FromString(resolvedExe)
	if err != nil {
		return nil, protoErr(CodeExecFailed, "encode executable path: %v", err)
	}
	argv := make([]string, 0, len(args)+1)
	argv = append(argv, resolvedExe)
	argv = append(argv, args...)
	cmdLineUTF16, err := windows.UTF16FromString(windows.ComposeCommandLine(argv))
	if err != nil {
		return nil, protoErr(CodeExecFailed, "encode command line: %v", err)
	}
	dirUTF16, err := windows.UTF16FromString(dirFinal)
	if err != nil {
		return nil, protoErr(CodeInvalidPath, "encode cwd: %v", err)
	}
	// Always pass a valid double-NUL UTF-16 block (never nil!) so empty env never inherits parent secrets (R2-I04).
	envBlock := encodeWindowsEnvBlock(env)
	envPtr := &envBlock[0]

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

	// Standard creation flags with EXTENDED_STARTUPINFO_PRESENT (atomic job binding at launch, non-suspended).
	creationFlags := uint32(
		windows.EXTENDED_STARTUPINFO_PRESENT |
			windows.CREATE_NO_WINDOW |
			windows.CREATE_NEW_PROCESS_GROUP |
			windows.CREATE_UNICODE_ENVIRONMENT,
	)

	var pi windows.ProcessInformation
	createErr := windows.CreateProcess(
		&appNameUTF16[0],
		&cmdLineUTF16[0],
		nil,
		nil,
		true,
		creationFlags,
		envPtr,
		&dirUTF16[0],
		&siEx.StartupInfo,
		&pi,
	)

	// Explicitly keep all syscall backing buffers and attribute structures alive across CreateProcess (R2-I03).
	runtime.KeepAlive(appNameUTF16)
	runtime.KeepAlive(cmdLineUTF16)
	runtime.KeepAlive(dirUTF16)
	runtime.KeepAlive(envBlock)
	runtime.KeepAlive(&inheritList)
	runtime.KeepAlive(&jobList)
	runtime.KeepAlive(&siEx)
	runtime.KeepAlive(attrList)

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

	// Duplicate a dedicated handle exclusively for wait() so terminate()/close()
	// can NEVER close a HANDLE while WaitForSingleObject is waiting on it (R2-I03).
	var waitHandle windows.Handle
	currProc := windows.CurrentProcess()
	dupErr := windows.DuplicateHandle(
		currProc,
		pi.Process,
		currProc,
		&waitHandle,
		windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION,
		false,
		0,
	)
	if dupErr != nil {
		_ = windows.TerminateJobObject(job, 1)
		_ = windows.CloseHandle(pi.Process)
		_ = stdoutR.Close()
		_ = stderrR.Close()
		return nil, protoErr(CodeExecFailed, "DuplicateHandle for process wait: %v", dupErr)
	}

	closeJobOnErr = false

	state := &winExecState{
		job:        job,
		process:    pi.Process,
		waitHandle: waitHandle,
	}

	return &startedExecProcess{
		cwd:                  dirFinal,
		stdoutR:              stdoutR,
		stderrR:              stderrR,
		wait:                 state.wait,
		terminate:            state.terminate,
		close:                state.close,
		inspectJobMembership: state.isInJob,
	}, nil
}

type winExecState struct {
	mu         sync.Mutex
	termOnce   sync.Once
	waitOnce   sync.Once
	job        windows.Handle
	process    windows.Handle
	waitHandle windows.Handle
	exitCode   int
	waitErr    error
}

var procIsProcessInJob = windows.NewLazySystemDLL("kernel32.dll").NewProc("IsProcessInJob")

func (s *winExecState) isInJob() (bool, error) {
	s.mu.Lock()
	proc := s.process
	job := s.job
	s.mu.Unlock()
	if proc == 0 || job == 0 {
		return false, nil
	}
	var result int32
	r1, _, callErr := procIsProcessInJob.Call(uintptr(proc), uintptr(job), uintptr(unsafe.Pointer(&result)))
	if r1 == 0 {
		return false, callErr
	}
	return result != 0, nil
}

// wait owns waitHandle exclusively and closes it upon completion (R2-I03).
func (s *winExecState) wait() (int, error) {
	s.waitOnce.Do(func() {
		wh := s.waitHandle
		if wh == 0 {
			return
		}
		defer func() {
			_ = windows.CloseHandle(wh)
		}()

		exitCode := -1
		var retErr error
		ev, err := windows.WaitForSingleObject(wh, windows.INFINITE)
		if err != nil {
			retErr = fmt.Errorf("WaitForSingleObject: %w", err)
		} else if ev != windows.WAIT_OBJECT_0 {
			retErr = fmt.Errorf("WaitForSingleObject unexpected status %d", ev)
		} else {
			var code uint32
			if err := windows.GetExitCodeProcess(wh, &code); err != nil {
				retErr = fmt.Errorf("GetExitCodeProcess: %w", err)
			} else {
				exitCode = int(code)
			}
		}

		s.mu.Lock()
		s.exitCode = exitCode
		s.waitErr = retErr
		s.mu.Unlock()
	})

	s.mu.Lock()
	defer s.mu.Unlock()
	return s.exitCode, s.waitErr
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

// encodeWindowsEnvBlock produces a sorted, double-NUL terminated UTF-16
// Windows environment block. When env is empty, returns []uint16{0, 0} so
// CreateProcessW receives an explicit empty block instead of nil (R2-I04).
func encodeWindowsEnvBlock(env []string) []uint16 {
	filtered := make([]string, 0, len(env))
	for _, entry := range env {
		if entry == "" || strings.ContainsRune(entry, 0) {
			continue
		}
		filtered = append(filtered, entry)
	}
	if len(filtered) == 0 {
		return []uint16{0, 0}
	}
	sort.Slice(filtered, func(i, j int) bool {
		ki, _, _ := strings.Cut(filtered[i], "=")
		kj, _, _ := strings.Cut(filtered[j], "=")
		return strings.ToUpper(ki) < strings.ToUpper(kj)
	})
	var out []uint16
	for _, entry := range filtered {
		u16, err := windows.UTF16FromString(entry)
		if err != nil {
			continue
		}
		out = append(out, u16...)
	}
	if len(out) == 0 {
		return []uint16{0, 0}
	}
	out = append(out, 0)
	return out
}

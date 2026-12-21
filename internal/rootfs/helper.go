package rootfs

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
)

const (
	// MaxFrameBytes is the maximum single JSON-lines request size (48 MiB),
	// comfortably above base64-encoded 16 MiB blobs while bounding memory.
	MaxFrameBytes = 48 * 1024 * 1024
	// DefaultMaxReadBytes is the default read ceiling if a caller omits maxBytes.
	DefaultMaxReadBytes = 16 * 1024 * 1024
	// HardMaxPayloadBytes caps decoded binary payloads for read and write_atomic.
	HardMaxPayloadBytes = 32 * 1024 * 1024
)

// Request is a single JSON-lines command received over stdin.
type Request struct {
	ID              string  `json:"id,omitempty"`
	Op              string  `json:"op"`
	RelPath         string  `json:"relPath,omitempty"`
	RelDir          string  `json:"relDir,omitempty"`
	RelName         string  `json:"relName,omitempty"`
	DataBase64      string  `json:"dataBase64,omitempty"`
	MaxBytes        int64   `json:"maxBytes,omitempty"`
	Mode            uint32  `json:"mode,omitempty"`
	CreateDirs      bool    `json:"createDirs,omitempty"`
	CreateIfAbsent  bool    `json:"createIfAbsent,omitempty"`
	ExpectedVersion string  `json:"expectedVersion,omitempty"`
	ExpectedDirDev  *uint64 `json:"expectedDirDev,omitempty"`
	ExpectedDirIno  *uint64 `json:"expectedDirIno,omitempty"`
}

// DirEntryInfo describes a single entry returned by list_dir.
type DirEntryInfo struct {
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	IsSymlink bool   `json:"isSymlink"`
	IsRegular bool   `json:"isRegular"`
}

// Response is a single JSON-lines reply written to stdout.
type Response struct {
	ID         string         `json:"id,omitempty"`
	OK         bool           `json:"ok"`
	Code       string         `json:"code,omitempty"`
	Error      string         `json:"error,omitempty"`
	Pong       bool           `json:"pong,omitempty"`
	Exists     bool           `json:"exists,omitempty"`
	IsRegular  bool           `json:"isRegular,omitempty"`
	IsDir      bool           `json:"isDir,omitempty"`
	IsSymlink  bool           `json:"isSymlink,omitempty"`
	Size       int64          `json:"size,omitempty"`
	Mode       uint32         `json:"mode,omitempty"`
	Version    string         `json:"version,omitempty"`
	Operation  string         `json:"operation,omitempty"`
	DirDev     uint64         `json:"dirDev,omitempty"`
	DirIno     uint64         `json:"dirIno,omitempty"`
	DataBase64 string         `json:"dataBase64,omitempty"`
	Removed    bool           `json:"removed,omitempty"`
	Entries    []DirEntryInfo `json:"entries,omitempty"`
}

// Server executes minimal relative-path primitives pinned to a single *os.Root.
type Server struct {
	rootDir    string
	subdir     string
	pinnedRoot *os.Root
}

// NewServer creates a rootfs helper Server targeting rootDir + optional subdir.
// If the target directory already exists without symlinks, it is pinned immediately.
// If any existing ancestor is a symlink, NewServer fails immediately with SYMLINK_REJECTED.
func NewServer(rootDir, subdir string) (*Server, error) {
	if _, err := ParseRelPath(subdir, true); err != nil {
		return nil, err
	}
	s := &Server{
		rootDir: rootDir,
		subdir:  subdir,
	}
	// Attempt an eager read-only pin so existing directories are locked to their
	// kernel descriptor immediately and pre-existing symlink ancestors fail fast.
	r, err := OpenPinnedSubRoot(rootDir, subdir, false)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	} else {
		s.pinnedRoot = r
	}
	return s, nil
}

// Close releases any pinned *os.Root handle.
func (s *Server) Close() error {
	if s.pinnedRoot != nil {
		err := s.pinnedRoot.Close()
		s.pinnedRoot = nil
		return err
	}
	return nil
}

// ensurePinned returns the already-pinned *os.Root, or opens (and optionally
// creates) it once and caches the pinned descriptor for all future operations.
func (s *Server) ensurePinned(create bool) (*os.Root, error) {
	if s.pinnedRoot != nil {
		return s.pinnedRoot, nil
	}
	r, err := OpenPinnedSubRoot(s.rootDir, s.subdir, create)
	if err != nil {
		return nil, err
	}
	s.pinnedRoot = r
	return r, nil
}

// Handle dispatches a single Request and returns a structured Response.
func (s *Server) Handle(req Request) Response {
	switch req.Op {
	case "ping":
		return Response{ID: req.ID, OK: true, Pong: true}
	case "stat_root":
		return s.handleStatRoot(req)
	case "stat":
		return s.handleStat(req)
	case "read":
		return s.handleRead(req)
	case "write_atomic":
		return s.handleWriteAtomic(req)
	case "remove":
		return s.handleRemove(req)
	case "list_dir":
		return s.handleListDir(req)
	default:
		return errorResponse(req.ID, opErr(CodeInvalidRequest, "unsupported op %q", req.Op))
	}
}

func verifyPinnedRootIdentity(base *os.Root, req Request) (uint64, uint64, error) {
	st, err := base.Stat(".")
	if err != nil {
		return 0, 0, opErr(CodeIOError, "stat pinned root: %v", err)
	}
	if !st.IsDir() {
		return 0, 0, opErr(CodeTOCTOUDetected, "pinned root is no longer a directory")
	}
	dev, ino, hasID := fileIdentity(st)
	if hasID {
		if req.ExpectedDirDev != nil && dev != *req.ExpectedDirDev {
			return 0, 0, opErr(CodeTOCTOUDetected, "pinned root device mismatch (got %d, want %d)", dev, *req.ExpectedDirDev)
		}
		if req.ExpectedDirIno != nil && ino != *req.ExpectedDirIno {
			return 0, 0, opErr(CodeTOCTOUDetected, "pinned root inode mismatch (got %d, want %d)", ino, *req.ExpectedDirIno)
		}
	}
	return dev, ino, nil
}

func (s *Server) handleStatRoot(req Request) Response {
	base, err := s.ensurePinned(false)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	dev, ino, err := verifyPinnedRootIdentity(base, req)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	return Response{
		ID:     req.ID,
		OK:     true,
		Exists: true,
		IsDir:  true,
		DirDev: dev,
		DirIno: ino,
	}
}

func errorResponse(id string, err error) Response {
	var oe *OpError
	if errors.As(err, &oe) {
		return Response{
			ID:    id,
			OK:    false,
			Code:  oe.Code,
			Error: oe.Error(),
		}
	}
	if isSymlinkError(err) {
		return Response{
			ID:    id,
			OK:    false,
			Code:  CodeSymlinkRejected,
			Error: err.Error(),
		}
	}
	return Response{
		ID:    id,
		OK:    false,
		Code:  CodeIOError,
		Error: err.Error(),
	}
}

func (s *Server) handleStat(req Request) Response {
	segs, err := ParseRelPath(req.RelPath, false)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	parentSegs := segs[:len(segs)-1]
	baseName := segs[len(segs)-1]

	base, err := s.ensurePinned(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false}
		}
		return errorResponse(req.ID, err)
	}
	if _, _, err := verifyPinnedRootIdentity(base, req); err != nil {
		return errorResponse(req.ID, err)
	}

	subRoot, owned, err := openDescendantDir(base, parentSegs, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false}
		}
		return errorResponse(req.ID, err)
	}
	if owned {
		defer subRoot.Close()
	}

	lst, err := subRoot.Lstat(baseName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false}
		}
		return errorResponse(req.ID, err)
	}
	return Response{
		ID:        req.ID,
		OK:        true,
		Exists:    true,
		IsSymlink: lst.Mode()&os.ModeSymlink != 0,
		IsDir:     lst.IsDir(),
		IsRegular: lst.Mode().IsRegular(),
		Size:      lst.Size(),
		Mode:      uint32(lst.Mode().Perm()),
		Version:   fileVersion(lst),
	}
}

func (s *Server) handleRead(req Request) Response {
	segs, err := ParseRelPath(req.RelPath, false)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	parentSegs := segs[:len(segs)-1]
	baseName := segs[len(segs)-1]

	maxBytes := req.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxReadBytes
	}
	if maxBytes > HardMaxPayloadBytes {
		maxBytes = HardMaxPayloadBytes
	}

	base, err := s.ensurePinned(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false}
		}
		return errorResponse(req.ID, err)
	}
	if _, _, err := verifyPinnedRootIdentity(base, req); err != nil {
		return errorResponse(req.ID, err)
	}

	subRoot, owned, err := openDescendantDir(base, parentSegs, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false}
		}
		return errorResponse(req.ID, err)
	}
	if owned {
		defer subRoot.Close()
	}

	lst, err := subRoot.Lstat(baseName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false}
		}
		return errorResponse(req.ID, err)
	}
	if lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
		return errorResponse(req.ID, opErr(CodeSymlinkRejected, "refusing symlink or non-regular file %q", req.RelPath))
	}
	if lst.Size() > maxBytes {
		return errorResponse(req.ID, opErr(CodeFileTooLarge, "file %q exceeds %d byte ceiling", req.RelPath, maxBytes))
	}

	f, err := subRoot.OpenFile(baseName, os.O_RDONLY|openNoFollowFlag(), 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false}
		}
		return errorResponse(req.ID, err)
	}
	defer f.Close()

	fst, err := f.Stat()
	if err != nil {
		return errorResponse(req.ID, err)
	}
	if !fst.Mode().IsRegular() {
		return errorResponse(req.ID, opErr(CodeSymlinkRejected, "refusing non-regular file %q", req.RelPath))
	}
	if !os.SameFile(lst, fst) {
		return errorResponse(req.ID, opErr(CodeTOCTOUDetected, "file identity changed during open for %q", req.RelPath))
	}
	if fst.Size() > maxBytes {
		return errorResponse(req.ID, opErr(CodeFileTooLarge, "file %q exceeds %d byte ceiling", req.RelPath, maxBytes))
	}

	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return errorResponse(req.ID, err)
	}
	if int64(len(data)) > maxBytes {
		return errorResponse(req.ID, opErr(CodeFileTooLarge, "file %q exceeds %d byte ceiling", req.RelPath, maxBytes))
	}

	return Response{
		ID:         req.ID,
		OK:         true,
		Exists:     true,
		IsRegular:  true,
		Size:       int64(len(data)),
		Mode:       uint32(fst.Mode().Perm()),
		Version:    fileVersion(fst),
		DataBase64: base64.StdEncoding.EncodeToString(data),
	}
}

func (s *Server) handleWriteAtomic(req Request) Response {
	dirSegs, err := ParseRelPath(req.RelDir, true)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	if err := ValidateSegment(req.RelName); err != nil {
		return errorResponse(req.ID, err)
	}

	data, err := base64.StdEncoding.DecodeString(req.DataBase64)
	if err != nil {
		return errorResponse(req.ID, opErr(CodeInvalidRequest, "invalid base64 payload: %v", err))
	}
	if int64(len(data)) > HardMaxPayloadBytes {
		return errorResponse(req.ID, opErr(CodeFileTooLarge, "payload exceeds %d byte ceiling", HardMaxPayloadBytes))
	}

	perm := os.FileMode(0o600)
	if req.Mode != 0 {
		perm = os.FileMode(req.Mode) & 0o666
		if perm == 0 {
			perm = 0o600
		}
	}

	base, err := s.ensurePinned(req.CreateDirs)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	if _, _, err := verifyPinnedRootIdentity(base, req); err != nil {
		return errorResponse(req.ID, err)
	}

	subRoot, owned, err := openDescendantDir(base, dirSegs, req.CreateDirs)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	if owned {
		defer subRoot.Close()
	}

	opKind := "create"
	if existing, err := subRoot.Lstat(req.RelName); err == nil {
		if existing.Mode()&os.ModeSymlink != 0 || !existing.Mode().IsRegular() {
			return errorResponse(req.ID, opErr(CodeSymlinkRejected, "refusing to overwrite symlink or non-regular file %q", req.RelName))
		}
		if req.CreateIfAbsent {
			return errorResponse(req.ID, opErr(CodeAlreadyExists, "target %q already exists (createIfAbsent)", req.RelName))
		}
		if req.ExpectedVersion != "" && fileVersion(existing) != req.ExpectedVersion {
			return errorResponse(req.ID, opErr(CodeStaleVersion, "target %q version changed before write", req.RelName))
		}
		opKind = "update"
	} else if errors.Is(err, os.ErrNotExist) {
		if req.ExpectedVersion != "" {
			return errorResponse(req.ID, opErr(CodeStaleVersion, "target %q no longer exists for versioned write", req.RelName))
		}
	} else {
		return errorResponse(req.ID, err)
	}

	randBytes := make([]byte, 8)
	if _, err := rand.Read(randBytes); err != nil {
		return errorResponse(req.ID, opErr(CodeIOError, "generate temp filename suffix: %v", err))
	}
	tmpName := fmt.Sprintf(".tmp.%d.%s", os.Getpid(), hex.EncodeToString(randBytes))

	tmpFile, err := subRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = subRoot.Remove(tmpName)
		}
	}()

	if runtime.GOOS != "windows" {
		if err := tmpFile.Chmod(perm); err != nil {
			_ = tmpFile.Close()
			return errorResponse(req.ID, err)
		}
	}

	if len(data) > 0 {
		n, werr := tmpFile.Write(data)
		if werr != nil {
			_ = tmpFile.Close()
			return errorResponse(req.ID, werr)
		}
		if n != len(data) {
			_ = tmpFile.Close()
			return errorResponse(req.ID, opErr(CodeIOError, "short write: wrote %d of %d bytes", n, len(data)))
		}
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return errorResponse(req.ID, err)
	}
	if err := tmpFile.Close(); err != nil {
		return errorResponse(req.ID, err)
	}

	// Publish strictly inside the SAME pinned subRoot (*os.Root):
	// - createIfAbsent uses kernel-atomic Link(tmpName, RelName) + Remove(tmpName),
	//   which never overwrites existing entries, never follows symlinks, and never
	//   re-resolves parent directory paths.
	// - overwrite/CAS re-checks Lstat + expectedVersion inside subRoot then Rename.
	if req.CreateIfAbsent {
		if err := subRoot.Link(tmpName, req.RelName); err != nil {
			if errors.Is(err, os.ErrExist) {
				return errorResponse(req.ID, opErr(CodeAlreadyExists, "target %q already exists (createIfAbsent)", req.RelName))
			}
			return errorResponse(req.ID, err)
		}
		_ = subRoot.Remove(tmpName)
		cleanupTmp = false
	} else {
		if existing, err := subRoot.Lstat(req.RelName); err == nil {
			if existing.Mode()&os.ModeSymlink != 0 || !existing.Mode().IsRegular() {
				return errorResponse(req.ID, opErr(CodeSymlinkRejected, "refusing to replace symlink or non-regular file %q", req.RelName))
			}
			if req.ExpectedVersion != "" && fileVersion(existing) != req.ExpectedVersion {
				return errorResponse(req.ID, opErr(CodeStaleVersion, "target %q version changed before rename", req.RelName))
			}
			opKind = "update"
		} else if errors.Is(err, os.ErrNotExist) {
			if req.ExpectedVersion != "" {
				return errorResponse(req.ID, opErr(CodeStaleVersion, "target %q vanished before rename", req.RelName))
			}
		} else {
			return errorResponse(req.ID, err)
		}

		if err := subRoot.Rename(tmpName, req.RelName); err != nil {
			return errorResponse(req.ID, err)
		}
		cleanupTmp = false
	}

	var afterVer string
	var afterMode uint32
	if afterInfo, aerr := subRoot.Lstat(req.RelName); aerr == nil {
		afterVer = fileVersion(afterInfo)
		afterMode = uint32(afterInfo.Mode().Perm())
	}

	return Response{
		ID:        req.ID,
		OK:        true,
		Size:      int64(len(data)),
		Mode:      afterMode,
		Version:   afterVer,
		Operation: opKind,
	}
}

func (s *Server) handleRemove(req Request) Response {
	segs, err := ParseRelPath(req.RelPath, false)
	if err != nil {
		return errorResponse(req.ID, err)
	}
	parentSegs := segs[:len(segs)-1]
	baseName := segs[len(segs)-1]

	base, err := s.ensurePinned(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Removed: false}
		}
		return errorResponse(req.ID, err)
	}

	subRoot, owned, err := openDescendantDir(base, parentSegs, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Removed: false}
		}
		return errorResponse(req.ID, err)
	}
	if owned {
		defer subRoot.Close()
	}

	lst, err := subRoot.Lstat(baseName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Removed: false}
		}
		return errorResponse(req.ID, err)
	}
	if lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
		return errorResponse(req.ID, opErr(CodeSymlinkRejected, "refusing to remove symlink or non-regular file %q", req.RelPath))
	}

	if err := subRoot.Remove(baseName); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Removed: false}
		}
		return errorResponse(req.ID, err)
	}
	return Response{ID: req.ID, OK: true, Removed: true}
}

func (s *Server) handleListDir(req Request) Response {
	dirSegs, err := ParseRelPath(req.RelDir, true)
	if err != nil {
		return errorResponse(req.ID, err)
	}

	base, err := s.ensurePinned(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false, Entries: []DirEntryInfo{}}
		}
		return errorResponse(req.ID, err)
	}

	subRoot, owned, err := openDescendantDir(base, dirSegs, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Response{ID: req.ID, OK: true, Exists: false, Entries: []DirEntryInfo{}}
		}
		return errorResponse(req.ID, err)
	}
	if owned {
		defer subRoot.Close()
	}

	dirFile, err := subRoot.Open(".")
	if err != nil {
		return errorResponse(req.ID, err)
	}
	defer dirFile.Close()

	rawEntries, err := dirFile.ReadDir(-1)
	if err != nil {
		return errorResponse(req.ID, err)
	}

	entries := make([]DirEntryInfo, 0, len(rawEntries))
	for _, e := range rawEntries {
		typ := e.Type()
		entries = append(entries, DirEntryInfo{
			Name:      e.Name(),
			IsDir:     typ.IsDir(),
			IsSymlink: typ&os.ModeSymlink != 0,
			IsRegular: typ.IsRegular(),
		})
	}
	return Response{
		ID:      req.ID,
		OK:      true,
		Exists:  true,
		Entries: entries,
	}
}

var errFrameTooLarge = errors.New("frame exceeds maximum size")

// readLineBounded reads a single newline-delimited frame using bufio.Reader
// (supporting up to maxBytes without bufio.Scanner's 64 KiB token limit).
func readLineBounded(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(buf)+len(chunk) > maxBytes {
			// Drain remainder of oversized line so the stream stays aligned.
			for errors.Is(err, bufio.ErrBufferFull) {
				_, err = r.ReadSlice('\n')
			}
			return nil, errFrameTooLarge
		}
		buf = append(buf, chunk...)
		if err == nil {
			break
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			if len(buf) == 0 {
				return nil, io.EOF
			}
			break
		}
		return nil, err
	}
	return bytes.TrimRight(buf, "\r\n"), nil
}

func writeResponse(w io.Writer, resp Response) error {
	encoded, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	_, err = w.Write(encoded)
	return err
}

// ServeLoop reads newline-delimited JSON requests from stdin and writes JSON
// responses to stdout until stdin reaches EOF (clean exit) or stdout fails.
func (s *Server) ServeLoop(stdin io.Reader, stdout io.Writer) error {
	reader := bufio.NewReaderSize(stdin, 64*1024)
	for {
		line, err := readLineBounded(reader, MaxFrameBytes)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			if errors.Is(err, errFrameTooLarge) {
				if werr := writeResponse(stdout, Response{
					OK:    false,
					Code:  CodeFrameTooLarge,
					Error: fmt.Sprintf("request frame exceeds %d bytes", MaxFrameBytes),
				}); werr != nil {
					return werr
				}
				continue
			}
			return err
		}
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			if werr := writeResponse(stdout, Response{
				OK:    false,
				Code:  CodeInvalidRequest,
				Error: fmt.Sprintf("invalid JSON request: %v", err),
			}); werr != nil {
				return werr
			}
			continue
		}
		resp := s.Handle(req)
		if werr := writeResponse(stdout, resp); werr != nil {
			return werr
		}
	}
}

// RunHelper is the CLI entrypoint for `dsh-sora --internal-rootfs-helper`.
// It exits with code 0 when stdin closes (EOF) to guarantee zero lingering processes.
func RunHelper(args []string, stdin io.Reader, stdout io.Writer) int {
	fs := flag.NewFlagSet("internal-rootfs-helper", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		rootDir = fs.String("root", "", "absolute base directory (e.g. DSH_HOME)")
		subdir  = fs.String("subdir", "", "optional relative subdirectory under --root")
	)
	if err := fs.Parse(args); err != nil {
		_ = writeResponse(stdout, Response{
			OK:    false,
			Code:  CodeInvalidRequest,
			Error: fmt.Sprintf("parse helper flags: %v", err),
		})
		return 2
	}
	if strings.TrimSpace(*rootDir) == "" {
		_ = writeResponse(stdout, Response{
			OK:    false,
			Code:  CodeInvalidRequest,
			Error: "--root flag is required",
		})
		return 2
	}

	srv, err := NewServer(*rootDir, *subdir)
	if err != nil {
		// Still serve requests (returning the startup error) or emit a structured error?
		// Fail-fast on invalid/symlink root so callers receive an immediate error on stderr/exit
		// AND write a structured error response if they read stdout.
		_ = writeResponse(stdout, errorResponse("", err))
		return 3
	}
	defer srv.Close()

	if err := srv.ServeLoop(stdin, stdout); err != nil {
		return 1
	}
	return 0
}

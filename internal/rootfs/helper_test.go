package rootfs

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestOpenPinnedSubRootRejectsAncestorSymlinkZeroWrites(t *testing.T) {
	sandbox := t.TempDir()
	realParent := filepath.Join(sandbox, "real-parent")
	aliasParent := filepath.Join(sandbox, "alias-parent")
	if err := os.MkdirAll(realParent, 0o700); err != nil {
		t.Fatalf("mkdir real-parent: %v", err)
	}
	if err := os.Symlink(realParent, aliasParent); err != nil {
		t.Fatalf("symlink alias-parent: %v", err)
	}

	aliasedHome := filepath.Join(aliasParent, "dsh")
	if r, err := OpenPinnedSubRoot(aliasedHome, "prompt-stash", true); err == nil {
		_ = r.Close()
		t.Fatalf("expected OpenPinnedSubRoot to reject ancestor symlink %s", aliasParent)
	}

	// Also test through RunHelper protocol: must reject with SYMLINK_REJECTED and zero writes.
	var out bytes.Buffer
	code := RunHelper([]string{"--root", aliasedHome, "--subdir", "prompt-stash"}, bytes.NewReader(nil), &out)
	if code == 0 {
		t.Fatalf("expected non-zero exit code for symlinked ancestor, got 0")
	}
	var resp Response
	if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp); err != nil {
		t.Fatalf("parse helper error response %q: %v", out.String(), err)
	}
	if resp.OK || resp.Code != CodeSymlinkRejected {
		t.Fatalf("got response %+v, want ok=false code=%s", resp, CodeSymlinkRejected)
	}

	entries, err := os.ReadDir(realParent)
	if err != nil {
		t.Fatalf("readdir real-parent: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("real-parent was mutated! entries=%v", entries)
	}
}

func TestRealParentDirectorySwapRaceZeroOutsideWrites(t *testing.T) {
	sandbox := t.TempDir()
	dshHome := filepath.Join(sandbox, "dsh-home")
	outsideDir := filepath.Join(sandbox, "outside")
	if err := os.MkdirAll(dshHome, 0o700); err != nil {
		t.Fatalf("mkdir dsh-home: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}

	srv, err := NewServer(dshHome, "prompt-stash")
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	// Seed initial index.json and blob bucket so stashRoot is created & pinned.
	initData := []byte(`{"version":1,"items":[{"id":"1"}]}` + "\n")
	wResp := srv.Handle(Request{
		ID:         "w1",
		Op:         "write_atomic",
		RelDir:     "",
		RelName:    "index.json",
		DataBase64: base64.StdEncoding.EncodeToString(initData),
		Mode:       0o600,
		CreateDirs: true,
	})
	if !wResp.OK {
		t.Fatalf("initial write_atomic failed: %+v", wResp)
	}
	blobPayload := []byte("hello-pinned-blob")
	wBlob := srv.Handle(Request{
		ID:         "wb1",
		Op:         "write_atomic",
		RelDir:     "blobs/ab",
		RelName:    "abcdef",
		DataBase64: base64.StdEncoding.EncodeToString(blobPayload),
		Mode:       0o600,
		CreateDirs: true,
	})
	if !wBlob.OK {
		t.Fatalf("initial blob write_atomic failed: %+v", wBlob)
	}

	// ATTACK 1: Rename dshHome/prompt-stash -> prompt-stash.moved and replace
	// dshHome/prompt-stash with a symlink pointing to outsideDir.
	stashPath := filepath.Join(dshHome, "prompt-stash")
	movedStashPath := filepath.Join(dshHome, "prompt-stash.moved")
	if err := os.Rename(stashPath, movedStashPath); err != nil {
		t.Fatalf("rename prompt-stash: %v", err)
	}
	if err := os.Symlink(outsideDir, stashPath); err != nil {
		t.Fatalf("symlink prompt-stash -> outsideDir: %v", err)
	}

	// Subsequent write_atomic / read / remove on pinned stashRoot MUST NOT touch outsideDir!
	updatedData := []byte(`{"version":1,"items":[{"id":"1"},{"id":"2"}]}` + "\n")
	w2 := srv.Handle(Request{
		ID:         "w2",
		Op:         "write_atomic",
		RelDir:     "",
		RelName:    "index.json",
		DataBase64: base64.StdEncoding.EncodeToString(updatedData),
		Mode:       0o600,
		CreateDirs: true,
	})
	if !w2.OK {
		t.Fatalf("pinned write_atomic after parent swap failed: %+v", w2)
	}
	r2 := srv.Handle(Request{ID: "r2", Op: "read", RelPath: "index.json", MaxBytes: 1024 * 1024})
	if !r2.OK || !r2.Exists {
		t.Fatalf("pinned read after parent swap failed: %+v", r2)
	}
	decoded, err := base64.StdEncoding.DecodeString(r2.DataBase64)
	if err != nil || !bytes.Equal(decoded, updatedData) {
		t.Fatalf("pinned read mismatch: err=%v got=%q", err, string(decoded))
	}

	// ATTACK 2: Inside the original pinned stash directory (now at movedStashPath),
	// rename blobs/ab -> blobs/ab.moved and replace blobs/ab with symlink -> outsideDir!
	bucketPath := filepath.Join(movedStashPath, "blobs", "ab")
	movedBucketPath := filepath.Join(movedStashPath, "blobs", "ab.moved")
	if err := os.Rename(bucketPath, movedBucketPath); err != nil {
		t.Fatalf("rename blobs/ab: %v", err)
	}
	if err := os.Symlink(outsideDir, bucketPath); err != nil {
		t.Fatalf("symlink blobs/ab -> outsideDir: %v", err)
	}

	// Now write_atomic / read / remove targeting blobs/ab MUST be hard-rejected with SYMLINK_REJECTED!
	wBucketAttack := srv.Handle(Request{
		ID:         "wba",
		Op:         "write_atomic",
		RelDir:     "blobs/ab",
		RelName:    "escape.bin",
		DataBase64: base64.StdEncoding.EncodeToString([]byte("pwned")),
		Mode:       0o600,
		CreateDirs: true,
	})
	if wBucketAttack.OK || wBucketAttack.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED on swapped blobs/ab write, got %+v", wBucketAttack)
	}
	rBucketAttack := srv.Handle(Request{ID: "rba", Op: "read", RelPath: "blobs/ab/abcdef", MaxBytes: 1024})
	if rBucketAttack.OK || rBucketAttack.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED on swapped blobs/ab read, got %+v", rBucketAttack)
	}
	rmBucketAttack := srv.Handle(Request{ID: "rmba", Op: "remove", RelPath: "blobs/ab/abcdef"})
	if rmBucketAttack.OK || rmBucketAttack.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED on swapped blobs/ab remove, got %+v", rmBucketAttack)
	}

	// Also verify remove works on pinned stashRoot without touching outsideDir.
	rmIdx := srv.Handle(Request{ID: "rm1", Op: "remove", RelPath: "index.json"})
	if !rmIdx.OK || !rmIdx.Removed {
		t.Fatalf("pinned remove index.json failed: %+v", rmIdx)
	}

	// CRITICAL INVARIANT: outsideDir must have 0 files, 0 bytes!
	assertDirEmpty(t, outsideDir)
}

func TestWriteAtomicRejectsPreExistingSymlinkSubdir(t *testing.T) {
	sandbox := t.TempDir()
	dshHome := filepath.Join(sandbox, "dsh-home")
	outsideDir := filepath.Join(sandbox, "outside")
	blobsDir := filepath.Join(dshHome, "prompt-stash", "blobs")
	if err := os.MkdirAll(blobsDir, 0o700); err != nil {
		t.Fatalf("mkdir blobs: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(blobsDir, "ab")); err != nil {
		t.Fatalf("symlink blobs/ab: %v", err)
	}

	srv, err := NewServer(dshHome, "prompt-stash")
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	resp := srv.Handle(Request{
		ID:         "1",
		Op:         "write_atomic",
		RelDir:     "blobs/ab",
		RelName:    "deadbeef",
		DataBase64: base64.StdEncoding.EncodeToString([]byte("secret")),
		Mode:       0o600,
		CreateDirs: true,
	})
	if resp.OK || resp.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED for pre-existing symlink blobs/ab, got %+v", resp)
	}
	assertDirEmpty(t, outsideDir)
}

func TestWriteAtomicRejectsRelativeSymlinkSubdir(t *testing.T) {
	sandbox := t.TempDir()
	dshHome := filepath.Join(sandbox, "dsh-home")
	blobsDir := filepath.Join(dshHome, "prompt-stash", "blobs")
	decoyDir := filepath.Join(blobsDir, "decoy")
	if err := os.MkdirAll(decoyDir, 0o700); err != nil {
		t.Fatalf("mkdir decoy: %v", err)
	}
	// Relative symlink inside the same root (os.Root alone would follow relative symlinks within root).
	if err := os.Symlink("decoy", filepath.Join(blobsDir, "ab")); err != nil {
		t.Fatalf("symlink relative blobs/ab -> decoy: %v", err)
	}

	srv, err := NewServer(dshHome, "prompt-stash")
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	resp := srv.Handle(Request{
		ID:         "rel-1",
		Op:         "write_atomic",
		RelDir:     "blobs/ab",
		RelName:    "target.bin",
		DataBase64: base64.StdEncoding.EncodeToString([]byte("nope")),
		Mode:       0o600,
		CreateDirs: true,
	})
	if resp.OK || resp.Code != CodeSymlinkRejected {
		t.Fatalf("expected SYMLINK_REJECTED for relative symlink blobs/ab, got %+v", resp)
	}
	assertDirEmpty(t, decoyDir)
}

func TestLargePayloadAndCleanEOFExit(t *testing.T) {
	dshHome := t.TempDir()

	// Build a > 1.5 MiB payload (exceeds default 64 KiB bufio.Scanner limit by >24x).
	payload := bytes.Repeat([]byte("DSH-SORA-ROOTFS-0123456789ABCDEF"), 48*1024) // 1.5 MiB
	if len(payload) <= 1024*1024 {
		t.Fatalf("payload too small: %d", len(payload))
	}

	prIn, pwIn := io.Pipe()
	prOut, pwOut := io.Pipe()

	exitCh := make(chan int, 1)
	go func() {
		code := RunHelper([]string{"--root", dshHome, "--subdir", "prompt-stash"}, prIn, pwOut)
		_ = pwOut.Close()
		exitCh <- code
	}()

	reader := bufio.NewReaderSize(prOut, 64*1024)
	send := func(req Request) Response {
		t.Helper()
		raw, err := json.Marshal(req)
		if err != nil {
			t.Fatalf("marshal req: %v", err)
		}
		raw = append(raw, '\n')
		if _, err := pwIn.Write(raw); err != nil {
			t.Fatalf("write req: %v", err)
		}
		line, err := readLineBounded(reader, MaxFrameBytes)
		if err != nil {
			t.Fatalf("read resp: %v", err)
		}
		var resp Response
		if err := json.Unmarshal(line, &resp); err != nil {
			t.Fatalf("unmarshal resp: %v", err)
		}
		return resp
	}

	if pong := send(Request{ID: "p1", Op: "ping"}); !pong.OK || !pong.Pong {
		t.Fatalf("ping failed: %+v", pong)
	}

	wResp := send(Request{
		ID:         "big-w",
		Op:         "write_atomic",
		RelDir:     "blobs/ff",
		RelName:    "bigblob",
		DataBase64: base64.StdEncoding.EncodeToString(payload),
		Mode:       0o600,
		CreateDirs: true,
	})
	if !wResp.OK || wResp.Size != int64(len(payload)) {
		t.Fatalf("large write_atomic failed: %+v", wResp)
	}

	stResp := send(Request{ID: "big-st", Op: "stat", RelPath: "blobs/ff/bigblob"})
	if !stResp.OK || !stResp.Exists || !stResp.IsRegular || stResp.Size != int64(len(payload)) {
		t.Fatalf("stat failed: %+v", stResp)
	}

	rResp := send(Request{ID: "big-r", Op: "read", RelPath: "blobs/ff/bigblob", MaxBytes: int64(len(payload) + 1024)})
	if !rResp.OK || !rResp.Exists {
		t.Fatalf("large read failed: %+v", rResp)
	}
	gotBytes, err := base64.StdEncoding.DecodeString(rResp.DataBase64)
	if err != nil || !bytes.Equal(gotBytes, payload) {
		t.Fatalf("large read payload mismatch: err=%v len=%d want=%d", err, len(gotBytes), len(payload))
	}

	lsResp := send(Request{ID: "ls", Op: "list_dir", RelDir: "blobs/ff"})
	if !lsResp.OK || !lsResp.Exists || len(lsResp.Entries) != 1 || lsResp.Entries[0].Name != "bigblob" {
		t.Fatalf("list_dir unexpected: %+v", lsResp)
	}

	// Reject disallowed paths (traversal, backslash, drive letter, control char, absolute)
	for _, bad := range []string{"../escape", "a/../b", "/abs", "a\\b", "C:foo", "a//b", "bad\x00name"} {
		badResp := send(Request{ID: "bad", Op: "stat", RelPath: bad})
		if badResp.OK || badResp.Code != CodeInvalidPath {
			t.Fatalf("expected INVALID_PATH for %q, got %+v", bad, badResp)
		}
	}

	// Close stdin -> helper MUST exit cleanly with code 0!
	_ = pwIn.Close()
	code := <-exitCh
	if code != 0 {
		t.Fatalf("helper exit code after stdin EOF = %d, want 0", code)
	}
}

func TestPinnedCreateIfAbsentAndEditCASZeroOutsideWritesOnParentSwap(t *testing.T) {
	sandbox := t.TempDir()
	parentDir := filepath.Join(sandbox, "src")
	movedDir := filepath.Join(sandbox, "src-moved")
	outsideDir := filepath.Join(sandbox, "outside")
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		t.Fatalf("mkdir src: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	editFile := filepath.Join(parentDir, "edit.txt")
	if err := os.WriteFile(editFile, []byte("hello world"), 0o600); err != nil {
		t.Fatalf("seed edit.txt: %v", err)
	}

	srv, err := NewServer(parentDir, "")
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()

	rootStat := srv.Handle(Request{ID: "sr", Op: "stat_root"})
	if !rootStat.OK || !rootStat.IsDir {
		t.Fatalf("stat_root failed: %+v", rootStat)
	}
	wantDev := rootStat.DirDev
	wantIno := rootStat.DirIno

	// Read edit.txt version BEFORE parent swap over the SAME pinned *os.Root.
	rEdit := srv.Handle(Request{
		ID:             "re",
		Op:             "read",
		RelPath:        "edit.txt",
		ExpectedDirDev: &wantDev,
		ExpectedDirIno: &wantIno,
	})
	if !rEdit.OK || !rEdit.Exists || rEdit.Version == "" {
		t.Fatalf("pinned read edit.txt failed: %+v", rEdit)
	}

	// B1 ATTACK: After parent dir is opened & verified, replace parentDir with a symlink to outsideDir!
	if err := os.Rename(parentDir, movedDir); err != nil {
		t.Fatalf("rename parentDir: %v", err)
	}
	if err := os.Symlink(outsideDir, parentDir); err != nil {
		t.Fatalf("symlink parentDir -> outsideDir: %v", err)
	}

	// 1. createIfAbsent over the pinned *os.Root MUST stay in the original pinned dir, NEVER outsideDir!
	wNew := srv.Handle(Request{
		ID:             "w-new",
		Op:             "write_atomic",
		RelDir:         "",
		RelName:        "new.txt",
		DataBase64:     base64.StdEncoding.EncodeToString([]byte("created-safely")),
		Mode:           0o600,
		CreateIfAbsent: true,
		ExpectedDirDev: &wantDev,
		ExpectedDirIno: &wantIno,
	})
	if !wNew.OK || wNew.Operation != "create" || wNew.Version == "" {
		t.Fatalf("pinned createIfAbsent failed: %+v", wNew)
	}
	// Repeat createIfAbsent MUST fail with ALREADY_EXISTS.
	wDup := srv.Handle(Request{
		ID:             "w-dup",
		Op:             "write_atomic",
		RelDir:         "",
		RelName:        "new.txt",
		DataBase64:     base64.StdEncoding.EncodeToString([]byte("overwrite-attempt")),
		Mode:           0o600,
		CreateIfAbsent: true,
		ExpectedDirDev: &wantDev,
		ExpectedDirIno: &wantIno,
	})
	if wDup.OK || wDup.Code != CodeAlreadyExists {
		t.Fatalf("expected ALREADY_EXISTS on repeat createIfAbsent, got %+v", wDup)
	}

	// 2. Stale expectedVersion CAS MUST fail with STALE_VERSION.
	wStale := srv.Handle(Request{
		ID:              "w-stale",
		Op:              "write_atomic",
		RelDir:          "",
		RelName:         "edit.txt",
		DataBase64:      base64.StdEncoding.EncodeToString([]byte("stale")),
		Mode:            0o600,
		ExpectedVersion: "0:0:0:0:0",
		ExpectedDirDev:  &wantDev,
		ExpectedDirIno:  &wantIno,
	})
	if wStale.OK || wStale.Code != CodeStaleVersion {
		t.Fatalf("expected STALE_VERSION on mismatched expectedVersion, got %+v", wStale)
	}

	// 3. Valid expectedVersion CAS edit over SAME pinned *os.Root MUST stay in original pinned dir, NEVER outsideDir!
	wEdit := srv.Handle(Request{
		ID:              "w-edit",
		Op:              "write_atomic",
		RelDir:          "",
		RelName:         "edit.txt",
		DataBase64:      base64.StdEncoding.EncodeToString([]byte("hello pinned")),
		Mode:            0o600,
		ExpectedVersion: rEdit.Version,
		ExpectedDirDev:  &wantDev,
		ExpectedDirIno:  &wantIno,
	})
	if !wEdit.OK || wEdit.Operation != "update" || wEdit.Version == "" {
		t.Fatalf("pinned CAS edit failed: %+v", wEdit)
	}

	// 4. A fresh NewServer after the swap MUST fail immediately with SYMLINK_REJECTED.
	if badSrv, err := NewServer(parentDir, ""); err == nil {
		_ = badSrv.Close()
		t.Fatalf("expected NewServer to reject swapped symlink parentDir")
	}

	// 5. Replacing parentDir with a DIFFERENT real directory MUST fail TOCTOU_DETECTED on expectedDirDev/Ino.
	if err := os.Remove(parentDir); err != nil {
		t.Fatalf("remove symlink parentDir: %v", err)
	}
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		t.Fatalf("mkdir replacement parentDir: %v", err)
	}
	repSrv, err := NewServer(parentDir, "")
	if err != nil {
		t.Fatalf("NewServer on replacement dir: %v", err)
	}
	defer repSrv.Close()
	if wantIno != 0 {
		repResp := repSrv.Handle(Request{
			ID:             "rep-w",
			Op:             "write_atomic",
			RelDir:         "",
			RelName:        "escape.txt",
			DataBase64:     base64.StdEncoding.EncodeToString([]byte("nope")),
			Mode:           0o600,
			CreateIfAbsent: true,
			ExpectedDirDev: &wantDev,
			ExpectedDirIno: &wantIno,
		})
		if repResp.OK || repResp.Code != CodeTOCTOUDetected {
			t.Fatalf("expected TOCTOU_DETECTED for swapped real dir inode, got %+v", repResp)
		}
		assertDirEmpty(t, parentDir)
	}

	// CRITICAL B1 INVARIANT: outsideDir MUST remain 100% empty (0 created, 0 modified)!
	assertDirEmpty(t, outsideDir)
}

func assertDirEmpty(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("readdir %s: %v", dir, err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected %s to remain 100%% empty (0 files, 0 bytes), found: %v", dir, names)
	}
}

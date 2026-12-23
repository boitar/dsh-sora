package turbo

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestMain(m *testing.M) {
	// Dispatch self-trampoline on Unix when go test binary executes exec jobs (B04).
	if len(os.Args) >= 2 && os.Args[1] == ExecTrampolineFlag {
		os.Exit(RunExecTrampoline(os.Args[2:]))
	}
	os.Exit(m.Run())
}

func mustJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return b
}

func intPtr(v int) *int { return &v }

func TestPingAndConfigureGenerationOrdering(t *testing.T) {
	srv := NewServer(ServerOptions{CacheMaxMB: 16, MaxParallel: 4})
	resp := srv.Handle(context.Background(), Request{ID: "p1", Op: "ping"})
	if !resp.OK {
		t.Fatalf("ping failed: %+v", resp.Error)
	}
	pr, ok := resp.Data.(PingResult)
	if !ok {
		t.Fatalf("unexpected ping data type %T", resp.Data)
	}
	if !pr.Pong || pr.Platform != runtime.GOOS || pr.NumCPU <= 0 {
		t.Fatalf("unexpected ping result: %+v", pr)
	}
	if pr.DefaultWorkers < MinWorkers || pr.DefaultWorkers > MaxWorkers {
		t.Fatalf("defaultWorkers out of bounds: %d", pr.DefaultWorkers)
	}
	if !pr.Cache.Enabled || pr.Cache.MaxBytes != 16*1024*1024 {
		t.Fatalf("unexpected cache config: %+v", pr.Cache)
	}
	if pr.ConfigGeneration != 1 {
		t.Fatalf("expected initial ConfigGeneration=1 (Important-03), got %d", pr.ConfigGeneration)
	}

	// Generation 2 disables cache and lowers maxParallel to 2 (I08).
	resp2 := srv.Handle(context.Background(), Request{
		ID:      "cfg-2",
		Op:      "configure",
		Payload: mustJSON(t, ConfigurePayload{Generation: 2, CacheMaxMB: intPtr(0), MaxParallel: intPtr(2)}),
	})
	if !resp2.OK {
		t.Fatalf("configure gen=2 failed: %+v", resp2.Error)
	}
	pr2 := resp2.Data.(PingResult)
	if pr2.ConfigGeneration != 2 || pr2.Cache.Enabled || pr2.Cache.MaxBytes != 0 || pr2.DefaultWorkers != 2 {
		t.Fatalf("expected gen=2 cache disabled & workers=2, got %+v", pr2)
	}

	// Stale generation 1 MUST NOT overwrite generation 2 (I08).
	respStale := srv.Handle(context.Background(), Request{
		ID:      "cfg-1-stale",
		Op:      "configure",
		Payload: mustJSON(t, ConfigurePayload{Generation: 1, CacheMaxMB: intPtr(32), MaxParallel: intPtr(8)}),
	})
	if !respStale.OK {
		t.Fatalf("stale configure failed: %+v", respStale.Error)
	}
	prStale := respStale.Data.(PingResult)
	if prStale.ConfigGeneration != 2 || prStale.Cache.Enabled || prStale.DefaultWorkers != 2 {
		t.Fatalf("stale generation overwrote newer config: %+v", prStale)
	}

	// Generation 0 mutation MUST be rejected once monotonic generations are active (R2-I08).
	respGenZero := srv.Handle(context.Background(), Request{
		ID:      "cfg-0-reject",
		Op:      "configure",
		Payload: mustJSON(t, ConfigurePayload{Generation: 0, CacheMaxMB: intPtr(16)}),
	})
	if respGenZero.OK || respGenZero.Error == nil || respGenZero.Error.Code != CodeInvalidRequest {
		t.Fatalf("expected INVALID_REQUEST for generation=0 mutation after gen=2, got %+v", respGenZero)
	}

	// Read-only ping without mutating fields still succeeds at generation=0.
	respReadPing := srv.Handle(context.Background(), Request{ID: "p-ro", Op: "ping"})
	if !respReadPing.OK || respReadPing.Data.(PingResult).ConfigGeneration != 2 {
		t.Fatalf("expected read-only ping to keep gen=2, got %+v", respReadPing)
	}

	// Newer generation 3 applies cleanly.
	resp3 := srv.Handle(context.Background(), Request{
		ID:      "cfg-3",
		Op:      "configure",
		Payload: mustJSON(t, ConfigurePayload{Generation: 3, CacheMaxMB: intPtr(8), MaxParallel: intPtr(6)}),
	})
	if !resp3.OK {
		t.Fatalf("configure gen=3 failed: %+v", resp3.Error)
	}
	pr3 := resp3.Data.(PingResult)
	if pr3.ConfigGeneration != 3 || !pr3.Cache.Enabled || pr3.Cache.MaxBytes != 8*1024*1024 || pr3.DefaultWorkers != 6 {
		t.Fatalf("expected gen=3 cache 8MiB & workers=6, got %+v", pr3)
	}
}

func TestScanPinnedRootSymlinkTraversalAndBatchedCap(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()

	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("OUTSIDE_SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "src", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "src", "main.go"), []byte("package main\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "src", "nested", "util.ts"), []byte("export const x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "node_modules", "pkg", "index.js"), []byte("module.exports = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	symlinksSupported := true
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(ws, "src", "leak-file.txt")); err != nil {
		if runtime.GOOS == "windows" {
			symlinksSupported = false
		} else {
			t.Fatalf("create symlink file: %v", err)
		}
	}
	if symlinksSupported {
		if err := os.Symlink(outside, filepath.Join(ws, "src", "leak-dir")); err != nil {
			t.Fatalf("create symlink dir: %v", err)
		}
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 16, MaxParallel: 4})

	// 1. Default scan: skips node_modules & symlinks, never follows into outside.
	resp := srv.Handle(context.Background(), Request{
		ID:            "s1",
		Op:            "scan",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ScanPayload{}),
	})
	if !resp.OK {
		t.Fatalf("scan failed: %+v", resp.Error)
	}
	sr := resp.Data.(*ScanResult)
	if symlinksSupported && sr.SkippedSymlinks < 2 {
		t.Fatalf("expected >= 2 skipped symlinks, got %d", sr.SkippedSymlinks)
	}
	if sr.SkippedIgnored < 1 {
		t.Fatalf("expected >= 1 skipped ignored dir, got %d", sr.SkippedIgnored)
	}
	for _, e := range sr.Entries {
		if strings.Contains(e.Path, "leak") || strings.Contains(e.Path, "secret") || strings.Contains(e.Path, "node_modules") {
			t.Fatalf("scan returned forbidden/ignored entry: %s", e.Path)
		}
	}
	if len(sr.Entries) != 2 {
		t.Fatalf("expected 2 entries, got %+v", sr.Entries)
	}

	// 2. Glob filter + includeIgnored.
	respGlob := srv.Handle(context.Background(), Request{
		ID:            "s2",
		Op:            "scan",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ScanPayload{Glob: "*.js", IncludeIgnored: true}),
	})
	if !respGlob.OK {
		t.Fatalf("scan with glob failed: %+v", respGlob.Error)
	}
	srGlob := respGlob.Data.(*ScanResult)
	if len(srGlob.Entries) != 1 || srGlob.Entries[0].Path != "node_modules/pkg/index.js" {
		t.Fatalf("unexpected glob scan entries: %+v", srGlob.Entries)
	}

	// 3. Traversal subpath rejected.
	respTrav := srv.Handle(context.Background(), Request{
		ID:            "s3",
		Op:            "scan",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ScanPayload{Subpath: "../outside"}),
	})
	if respTrav.OK || respTrav.Error == nil || respTrav.Error.Code != CodeInvalidPath {
		t.Fatalf("expected INVALID_PATH for traversal subpath, got %+v", respTrav)
	}

	// 4. Symlink workspaceRoot rejected.
	if symlinksSupported {
		symRoot := filepath.Join(t.TempDir(), "ws-link")
		if err := os.Symlink(ws, symRoot); err != nil {
			t.Fatal(err)
		}
		respSym := srv.Handle(context.Background(), Request{
			ID:            "s4",
			Op:            "scan",
			WorkspaceRoot: symRoot,
		})
		if respSym.OK || respSym.Error == nil || respSym.Error.Code != CodeSymlinkRejected {
			t.Fatalf("expected SYMLINK_REJECTED for symlink workspaceRoot, got %+v", respSym)
		}
	}

	// 5. Batched ReadDir maxEntries ceiling truncates cleanly (B07).
	manyDir := t.TempDir()
	for i := 0; i < 200; i++ {
		name := fmt.Sprintf("f-%03d.txt", i)
		if err := os.WriteFile(filepath.Join(manyDir, name), []byte("x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	respCap := srv.Handle(context.Background(), Request{
		ID:            "s5",
		Op:            "scan",
		WorkspaceRoot: manyDir,
		Payload:       mustJSON(t, ScanPayload{MaxEntries: 15}),
	})
	if !respCap.OK {
		t.Fatalf("capped scan failed: %+v", respCap.Error)
	}
	srCap := respCap.Data.(*ScanResult)
	if !srCap.Truncated || len(srCap.Entries) > 15 {
		t.Fatalf("expected truncated <=15 entries, got truncated=%v len=%d", srCap.Truncated, len(srCap.Entries))
	}
}

func TestSearchMultiPatternLRUCacheIdentityCapsAndScanTrunc(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "ext.txt"), []byte("ALPHA_NEEDLE\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	targetFile := filepath.Join(ws, "alpha.ts")
	if err := os.WriteFile(targetFile, []byte("line1\nconst ALPHA_NEEDLE = 1\nconst BETA_42 = 2\nline4\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "binary.bin"), []byte("ALPHA_NEEDLE\x00binary_payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	// >2 MiB file skipped
	bigBuf := bytes.Repeat([]byte("A"), MaxFileInspectBytes+1024)
	if err := os.WriteFile(filepath.Join(ws, "huge.txt"), bigBuf, 0o600); err != nil {
		t.Fatal(err)
	}
	symlinksSupported := true
	if err := os.Symlink(filepath.Join(outside, "ext.txt"), filepath.Join(ws, "sym.txt")); err != nil {
		if runtime.GOOS == "windows" {
			symlinksSupported = false
		} else {
			t.Fatal(err)
		}
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 16, MaxParallel: 4})
	payload := SearchPayload{
		Patterns:      []string{"ALPHA_NEEDLE", `BETA_\d+`},
		CaseSensitive: true,
		ContextLines:  1,
	}

	// 1. First search: cache miss
	r1 := srv.Handle(context.Background(), Request{ID: "q1", Op: "search", WorkspaceRoot: ws, Payload: mustJSON(t, payload)})
	if !r1.OK {
		t.Fatalf("search 1 failed: %+v", r1.Error)
	}
	s1 := r1.Data.(*SearchResult)
	if len(s1.Matches) != 2 {
		t.Fatalf("expected 2 matches, got %+v", s1.Matches)
	}
	if s1.SkippedBinary < 1 || s1.SkippedLarge < 1 || (symlinksSupported && s1.SkippedSymlinks < 1) {
		t.Fatalf("expected binary/large/symlink skips, got %+v", s1)
	}
	if s1.CacheMisses == 0 || s1.CacheHits != 0 {
		t.Fatalf("expected initial cache miss, got hits=%d misses=%d", s1.CacheHits, s1.CacheMisses)
	}
	if len(s1.Matches[0].Before) != 1 || s1.Matches[0].Before[0] != "line1" {
		t.Fatalf("expected contextLines=1 before match, got %+v", s1.Matches[0])
	}

	// 2. Second search: cache hit
	r2 := srv.Handle(context.Background(), Request{ID: "q2", Op: "search", WorkspaceRoot: ws, Payload: mustJSON(t, payload)})
	if !r2.OK {
		t.Fatalf("search 2 failed: %+v", r2.Error)
	}
	s2 := r2.Data.(*SearchResult)
	if s2.CacheHits == 0 {
		t.Fatalf("expected cache hit on repeated search, got hits=%d misses=%d", s2.CacheHits, s2.CacheMisses)
	}

	// 3. Same-size + same-mtime inode replacement invalidates cache via os.SameFile (I09)!
	idDir := t.TempDir()
	idPath := filepath.Join(idDir, "swap.txt")
	fixedTime := time.Date(2025, 6, 1, 12, 0, 0, 0, time.UTC)
	if err := os.WriteFile(idPath, []byte("TOKEN_A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(idPath, fixedTime, fixedTime); err != nil {
		t.Fatal(err)
	}
	idReq := SearchPayload{Patterns: []string{"TOKEN_[AB]"}, CaseSensitive: true}
	ri1 := srv.Handle(context.Background(), Request{ID: "id1", Op: "search", WorkspaceRoot: idDir, Payload: mustJSON(t, idReq)})
	if !ri1.OK || len(ri1.Data.(*SearchResult).Matches) != 1 || ri1.Data.(*SearchResult).Matches[0].Text != "TOKEN_A" {
		t.Fatalf("unexpected initial identity search: %+v", ri1)
	}

	// Replace with brand-new file (new inode) having IDENTICAL size and IDENTICAL mtime!
	tmpNew := filepath.Join(idDir, "swap-new.tmp")
	if err := os.WriteFile(tmpNew, []byte("TOKEN_B\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(tmpNew, fixedTime, fixedTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmpNew, idPath); err != nil {
		t.Fatal(err)
	}
	ri2 := srv.Handle(context.Background(), Request{ID: "id2", Op: "search", WorkspaceRoot: idDir, Payload: mustJSON(t, idReq)})
	if !ri2.OK {
		t.Fatalf("identity search 2 failed: %+v", ri2.Error)
	}
	si2 := ri2.Data.(*SearchResult)
	if len(si2.Matches) != 1 || si2.Matches[0].Text != "TOKEN_B" {
		t.Fatalf("LRU cache failed to detect inode swap with identical size+mtime! got %+v", si2.Matches)
	}

	// 4. LRU entry ceiling + non-zero byte billing for empty files (B07).
	fc := NewFileCache(32)
	emptyFile := filepath.Join(idDir, "empty.txt")
	if err := os.WriteFile(emptyFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	emptyStat, err := os.Stat(emptyFile)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < MaxCacheEntries+200; i++ {
		k := CacheKey{WorkspaceRoot: idDir, RelPath: fmt.Sprintf("empty-%d.txt", i)}
		fc.Put(k, emptyStat, nil, false)
	}
	st := fc.Stats()
	if st.Entries > MaxCacheEntries {
		t.Fatalf("LRU cache exceeded MaxCacheEntries: got %d > %d", st.Entries, MaxCacheEntries)
	}
	if st.Bytes <= 0 {
		t.Fatalf("expected empty cached entries to bill metadata bytes, got Bytes=%d", st.Bytes)
	}

	// 5. scanTrunc propagates into SearchResult.Truncated (N04).
	truncDir := t.TempDir()
	for i := 0; i < 12; i++ {
		p := filepath.Join(truncDir, fmt.Sprintf("item-%02d.txt", i))
		if err := os.WriteFile(p, []byte("NEEDLE_TRUNC\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	rTrunc := srv.Handle(context.Background(), Request{
		ID:            "q-trunc",
		Op:            "search",
		WorkspaceRoot: truncDir,
		Payload:       mustJSON(t, SearchPayload{Patterns: []string{"NEEDLE_TRUNC"}, MaxFiles: 3}),
	})
	if !rTrunc.OK {
		t.Fatalf("truncated search failed: %+v", rTrunc.Error)
	}
	if !rTrunc.Data.(*SearchResult).Truncated {
		t.Fatalf("expected scanTrunc to propagate into SearchResult.Truncated=true")
	}
}

func TestReadSlicesSubpathAndResponseBudgets(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "nope.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "root-only.txt"), []byte("ROOT_SECRET\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "pkg", "ok.txt"), []byte("line1\nline2\nline3\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Very long single line (> MaxSliceLineBytes) with multi-byte UTF-8 runes (B07, N04)
	longLine := strings.Repeat("界", MaxSliceLineBytes/2) + "\n"
	if err := os.WriteFile(filepath.Join(ws, "pkg", "long.txt"), []byte(longLine), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "pkg", "raw.bin"), []byte{0x89, 0x50, 0x00, 0x01}, 0o600); err != nil {
		t.Fatal(err)
	}

	symlinksSupported := true
	if err := os.Symlink(filepath.Join(outside, "nope.txt"), filepath.Join(ws, "pkg", "link.txt")); err != nil {
		if runtime.GOOS == "windows" {
			symlinksSupported = false
		} else {
			t.Fatal(err)
		}
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 8, MaxParallel: 4})

	// 1. Subpath anchors read_slices so ../root-only.txt is rejected (B05)!
	reqs := []ReadSliceSpec{
		{Path: "ok.txt", StartLine: 1, EndLine: 2},
		{Path: "../root-only.txt"},
		{Path: "raw.bin"},
		{Path: "long.txt", StartLine: 1, EndLine: 1},
	}
	if symlinksSupported {
		reqs = append(reqs, ReadSliceSpec{Path: "link.txt"})
	}
	rSlices := srv.Handle(context.Background(), Request{
		ID:            "rs-sub",
		Op:            "read_slices",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ReadSlicesPayload{
			Subpath:  "pkg",
			Requests: reqs,
		}),
	})
	if !rSlices.OK {
		t.Fatalf("read_slices failed: %+v", rSlices.Error)
	}
	rs := rSlices.Data.(*ReadSlicesResult)
	if !rs.Slices[0].OK || !strings.Contains(rs.Slices[0].Content, "1: line1") {
		t.Fatalf("unexpected slice[0]: %+v", rs.Slices[0])
	}
	if rs.Slices[1].OK || rs.Slices[1].Code != CodeInvalidPath {
		t.Fatalf("expected subpath traversal rejected with INVALID_PATH, got %+v", rs.Slices[1])
	}
	if !rs.Slices[2].OK || !rs.Slices[2].Binary {
		t.Fatalf("expected binary=true for raw.bin, got %+v", rs.Slices[2])
	}
	if !rs.Truncated {
		t.Fatalf("expected top-level ReadSlicesResult.Truncated=true when a slice line was truncated (R2-I13)")
	}
	if !rs.Slices[3].OK || !rs.Slices[3].Truncated {
		t.Fatalf("expected long line truncated=true, got %+v", rs.Slices[3])
	}
	if !utf8.ValidString(rs.Slices[3].Content) {
		t.Fatalf("truncated long line produced invalid UTF-8")
	}
	// Strict 64 KiB ceiling INCLUDING line number prefix "1: " (R2-B05, zero slack!).
	if len(rs.Slices[3].Content) > MaxSliceLineBytes {
		t.Fatalf("long line (including prefix) exceeded strict 64 KiB cap: %d > %d bytes", len(rs.Slices[3].Content), MaxSliceLineBytes)
	}
	if symlinksSupported && (rs.Slices[4].OK || rs.Slices[4].Code != CodeSymlinkRejected) {
		t.Fatalf("expected symlink rejected, got %+v", rs.Slices[4])
	}

	// 2. Cumulative response byte budget caps total read_slices output before json.Marshal (B07).
	chunkData := strings.Repeat(strings.Repeat("x", 1000)+"\n", 500) // ~500 KiB per file
	for i := 0; i < 12; i++ {
		if err := os.WriteFile(filepath.Join(ws, fmt.Sprintf("bulk-%d.txt", i)), []byte(chunkData), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	bulkReqs := make([]ReadSliceSpec, 0, 12)
	for i := 0; i < 12; i++ {
		bulkReqs = append(bulkReqs, ReadSliceSpec{Path: fmt.Sprintf("bulk-%d.txt", i), StartLine: 1, EndLine: 500})
	}
	rBulk := srv.Handle(context.Background(), Request{
		ID:            "rs-bulk",
		Op:            "read_slices",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, ReadSlicesPayload{Requests: bulkReqs}),
	})
	if !rBulk.OK {
		t.Fatalf("bulk read_slices failed: %+v", rBulk.Error)
	}
	bulkRes := rBulk.Data.(*ReadSlicesResult)
	if !bulkRes.Truncated {
		t.Fatalf("expected bulk read_slices >4MiB to set Truncated=true")
	}
	encoded, err := json.Marshal(rBulk)
	if err != nil {
		t.Fatalf("marshal bulk response: %v", err)
	}
	if len(encoded) > MaxReadSlicesResponseBytes+64*1024 {
		t.Fatalf("bulk read_slices response exceeded cumulative cap: %d bytes", len(encoded))
	}
}

func TestOutlineMultiLanguageAndBudgets(t *testing.T) {
	ws := t.TempDir()
	goSrc := "package demo\n\ntype Engine struct {\n\tWorkers int\n}\n\nfunc (e *Engine) Run() error {\n\treturn nil\n}\n"
	tsSrc := "export interface Options {\n  limit: number\n}\n\nexport async function runBatch(opts: Options) {\n  return opts.limit\n}\n"
	pySrc := "class Runner:\n    def execute(self):\n        return True\n\nasync def fetch_data():\n    return None\n"
	mdSrc := "# Title\n\n```bash\n# not a heading\n```\n\n## Architecture\nBody\n"

	for name, body := range map[string]string{
		"engine.go": goSrc,
		"batch.ts":  tsSrc,
		"runner.py": pySrc,
		"README.md": mdSrc,
	} {
		if err := os.WriteFile(filepath.Join(ws, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 8, MaxParallel: 4})
	rOut := srv.Handle(context.Background(), Request{
		ID:            "o1",
		Op:            "outline",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, OutlinePayload{}),
	})
	if !rOut.OK {
		t.Fatalf("outline failed: %+v", rOut.Error)
	}
	out := rOut.Data.(*OutlineResult)
	if len(out.Files) != 4 {
		t.Fatalf("expected 4 outline files, got %+v", out.Files)
	}
	for _, f := range out.Files {
		if f.Path == "README.md" {
			for _, sym := range f.Symbols {
				if strings.Contains(sym.Text, "not a heading") {
					t.Fatalf("code fence comment leaked into markdown outline: %+v", sym)
				}
			}
		}
	}

	// Symbol cap enforces truncation during scan (B07)
	rCap := srv.Handle(context.Background(), Request{
		ID:            "o-cap",
		Op:            "outline",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, OutlinePayload{MaxSymbols: 2}),
	})
	if !rCap.OK {
		t.Fatalf("capped outline failed: %+v", rCap.Error)
	}
	outCap := rCap.Data.(*OutlineResult)
	totalSyms := 0
	for _, f := range outCap.Files {
		totalSyms += len(f.Symbols)
	}
	if !outCap.Truncated || totalSyms > 2 {
		t.Fatalf("expected capped outline truncated=true total<=2, got total=%d res=%+v", totalSyms, outCap)
	}

	rOutMatch := srv.Handle(context.Background(), Request{
		ID:            "o2",
		Op:            "outline",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, OutlinePayload{Match: "runBatch|Architecture"}),
	})
	if !rOutMatch.OK {
		t.Fatalf("outline match failed: %+v", rOutMatch.Error)
	}
	if len(rOutMatch.Data.(*OutlineResult).Files) != 2 {
		t.Fatalf("expected 2 filtered outline files, got %+v", rOutMatch.Data)
	}

	// Explicit missing outline targets report NOT_FOUND error items (R2-I11).
	rOutMissing := srv.Handle(context.Background(), Request{
		ID:            "o-missing",
		Op:            "outline",
		WorkspaceRoot: ws,
		Payload:       mustJSON(t, OutlinePayload{Paths: []string{"does-not-exist.go"}}),
	})
	if !rOutMissing.OK {
		t.Fatalf("explicit missing outline failed: %+v", rOutMissing.Error)
	}
	om := rOutMissing.Data.(*OutlineResult)
	if len(om.Files) != 1 || om.Files[0].Code != "NOT_FOUND" || om.Files[0].Error == "" {
		t.Fatalf("expected explicit missing outline file to carry NOT_FOUND error, got %+v", om.Files)
	}
}

func TestScrubParentEnvRejectsSensitiveExtra(t *testing.T) {
	parent := []string{
		"PATH=/usr/bin",
		"DSH_SORA_TURBO_HELPER=/bin/x",
		"dsh_lower=bad",
		"API_KEY=secret1",
		"DB_PASSWORD=secret2",
		"APP_SECRET=secret3",
		"AUTH_TOKEN=secret4",
		"SAFE_VAR=ok",
	}

	clean, err := ScrubParentEnv(parent, map[string]string{"EXPLICIT_SAFE": "yes"})
	if err != nil {
		t.Fatalf("expected clean scrub, got err: %v", err)
	}
	joined := strings.Join(clean, "\n")
	for _, bad := range []string{"DSH_SORA_TURBO_HELPER", "dsh_lower", "API_KEY", "DB_PASSWORD", "APP_SECRET", "AUTH_TOKEN"} {
		if strings.Contains(joined, bad) {
			t.Fatalf("parent sensitive env leaked: %s", bad)
		}
	}
	if !strings.Contains(joined, "SAFE_VAR=ok") || !strings.Contains(joined, "EXPLICIT_SAFE=yes") {
		t.Fatalf("safe env missing: %s", joined)
	}

	// Explicit sensitive or DSH_* extra keys MUST be rejected (I01).
	for _, badKey := range []string{"DSH_EXTRA", "dsh_foo", "MY_TOKEN", "PRIVATE_KEY", "USER_PASSWORD", "CLIENT_SECRET", "BAD=KEY"} {
		if _, err := ScrubParentEnv(parent, map[string]string{badKey: "v"}); err == nil {
			t.Fatalf("expected ScrubParentEnv to reject explicit env key %q", badKey)
		}
	}

	// Case-colliding explicit extra env keys MUST be rejected (R2-I04).
	if _, err := ScrubParentEnv(parent, map[string]string{"CustomVar": "1", "customvar": "2"}); err == nil {
		t.Fatalf("expected ScrubParentEnv to reject case-colliding env keys")
	}
}

func TestServeLoopRejectsEmptyIDOversizedIDAndOversizedFrame(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	loopDone := make(chan error, 1)
	go func() {
		loopDone <- srv.ServeLoop(stdinR, stdoutW)
		_ = stdoutW.Close()
	}()

	responses := make(chan Response, 16)
	go func() {
		scanner := bufio.NewScanner(stdoutR)
		scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			var r Response
			if err := json.Unmarshal(scanner.Bytes(), &r); err == nil {
				responses <- r
			}
		}
		close(responses)
	}()

	// 1. Empty ID rejected (I12).
	_, _ = stdinW.Write([]byte(`{"id":"","op":"ping"}` + "\n"))
	rEmpty := <-responses
	if rEmpty.OK || rEmpty.Error == nil || rEmpty.Error.Code != CodeInvalidRequest {
		t.Fatalf("expected INVALID_REQUEST for empty ID, got %+v", rEmpty)
	}

	// 2. Over-length ID rejected and NEVER echoed back in error frame (I12, I02).
	longID := strings.Repeat("a", MaxRequestIDLen+10)
	_, _ = stdinW.Write([]byte(`{"id":"` + longID + `","op":"ping"}` + "\n"))
	rLong := <-responses
	if rLong.OK || rLong.Error == nil || rLong.Error.Code != CodeInvalidRequest || rLong.ID != "" {
		t.Fatalf("expected INVALID_REQUEST with empty ID for oversized ID, got %+v", rLong)
	}

	// 3. Oversized frame (> MaxFrameBytes) rejected cleanly without killing loop (I12).
	hugeLine := append(bytes.Repeat([]byte("x"), MaxFrameBytes+256), '\n')
	_, _ = stdinW.Write(hugeLine)
	rHuge := <-responses
	if rHuge.OK || rHuge.Error == nil || rHuge.Error.Code != CodeFrameTooLarge {
		t.Fatalf("expected FRAME_TOO_LARGE, got %+v", rHuge)
	}

	// 4. Subsequent valid ping still succeeds after oversized frame!
	_, _ = stdinW.Write([]byte(`{"id":"after-huge","op":"ping"}` + "\n"))
	rAfter := <-responses
	if !rAfter.OK || rAfter.ID != "after-huge" {
		t.Fatalf("expected ping after oversized frame to succeed, got %+v", rAfter)
	}

	// 5. Direct atomic duplicate-ID rejection check (cross-platform, I12).
	_, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	if err := srv.registerInflightAtomically("dup-id", cancel1); err != nil {
		t.Fatalf("first register failed: %v", err)
	}
	if err := srv.registerInflightAtomically("dup-id", cancel1); err == nil || !strings.Contains(err.Error(), "duplicate") {
		t.Fatalf("expected duplicate ID rejection, got %v", err)
	}
	srv.unregisterInflight("dup-id")

	// 6. Global in-flight request semaphore enforces CodeBusy (B07).
	for i := 0; i < cap(srv.inflightSem); i++ {
		srv.inflightSem <- struct{}{}
	}
	_, _ = stdinW.Write([]byte(`{"id":"busy-1","op":"ping"}` + "\n"))
	rBusy := <-responses
	for i := 0; i < cap(srv.inflightSem); i++ {
		<-srv.inflightSem
	}
	if rBusy.OK || rBusy.Error == nil || rBusy.Error.Code != CodeBusy {
		t.Fatalf("expected BUSY when inflight semaphore saturated, got %+v", rBusy)
	}

	_ = stdinW.Close()
	select {
	case err := <-loopDone:
		if err != nil {
			t.Fatalf("ServeLoop returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("ServeLoop hung on stdin EOF")
	}
}

func TestTruncateUTF8MultiByteSafeAndBoundedStreamCapture(t *testing.T) {
	sample := "hello世界🚀测试"
	for limit := 0; limit <= len(sample)+4; limit++ {
		s, trunc := truncateUTF8Bytes(sample, limit)
		if !utf8.ValidString(s) {
			t.Fatalf("truncateUTF8Bytes(%d) returned invalid UTF-8: %q", limit, s)
		}
		if len(s) > limit {
			t.Fatalf("truncateUTF8Bytes(%d) exceeded byte limit: len=%d", limit, len(s))
		}
		if limit >= len(sample) && (trunc || s != sample) {
			t.Fatalf("truncateUTF8Bytes(%d) unexpectedly truncated: s=%q trunc=%v", limit, s, trunc)
		}

		b, _ := truncateBytesUTF8([]byte(sample), limit)
		if !utf8.Valid(b) || len(b) > limit {
			t.Fatalf("truncateBytesUTF8(%d) invalid or too long: len=%d", limit, len(b))
		}
	}

	// R2-I13 real stream truncation test: feed UTF-8 multi-byte stream exceeding
	// byte limits that cut RIGHT IN THE MIDDLE of 2-, 3-, and 4-byte runes!
	streamInput := "Aé中🚀Z" // byte offsets: A(0..1), é(1..3), 中(3..6), 🚀(6..10), Z(10..11)
	wantPrefix := map[int64]string{
		1:  "A",
		2:  "A",     // split 2-byte 'é'
		3:  "Aé",
		4:  "Aé",    // 1/3 of '中'
		5:  "Aé",    // 2/3 of '中'
		6:  "Aé中",
		7:  "Aé中",   // 1/4 of '🚀'
		8:  "Aé中",   // 2/4 of '🚀'
		9:  "Aé中",   // 3/4 of '🚀'
		10: "Aé中🚀",
	}
	for limit, want := range wantPrefix {
		cap := newBoundedStreamCapture(limit)
		cap.drain(strings.NewReader(streamInput))
		got, trunc, total := cap.snapshot()
		if !trunc || total != int64(len(streamInput)) {
			t.Fatalf("limit=%d: expected trunc=true total=%d, got trunc=%v total=%d", limit, len(streamInput), trunc, total)
		}
		if !utf8.ValidString(got) || strings.ContainsRune(got, utf8.RuneError) {
			t.Fatalf("limit=%d: snapshot produced corrupt UTF-8: %q", limit, got)
		}
		if got != want {
			t.Fatalf("limit=%d: got %q, want %q", limit, got, want)
		}
	}
}

func TestServeLoopBlockedStdoutExitsCleanlyOnStdinEOF(t *testing.T) {
	// R2-I09: Even if stdout has NO reader (pipe write stalls), closing stdin MUST
	// abort the frame writer and return cleanly without deadlocking wg.Wait()!
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	defer stdoutR.Close()

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	loopDone := make(chan error, 1)
	go func() {
		loopDone <- srv.ServeLoop(stdinR, stdoutW)
		_ = stdoutW.Close()
	}()

	// Queue multiple pings while nobody reads stdoutR so writer blocks.
	_, _ = stdinW.Write([]byte(`{"id":"b1","op":"ping"}` + "\n"))
	_, _ = stdinW.Write([]byte(`{"id":"b2","op":"ping"}` + "\n"))
	time.Sleep(40 * time.Millisecond)

	start := time.Now()
	_ = stdinW.Close()
	select {
	case err := <-loopDone:
		if err != nil {
			t.Fatalf("ServeLoop returned unexpected error on stalled stdout teardown: %v", err)
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatalf("ServeLoop deadlocked when stdout was blocked and stdin closed!")
	}
	if time.Since(start) >= time.Second {
		t.Fatalf("stalled stdout teardown took too long: %s", time.Since(start))
	}
}

func TestServeLoopBlockedStdoutAllErrorPathsExitFast(t *testing.T) {
	// Blocking-06, I02, I03 (Test #3): With a completely unread/blocked stdout pipe,
	// send writes from a goroutine under an end-to-end 1500ms timeout covering:
	// initial ping -> duplicate ID BEFORE hitting 16-slot limit -> malformed JSON ->
	// empty ID -> 18 normal requests (HELPER_BUSY) -> 80+ saturated cancel/error frames
	// that overflow the 64-entry priority queue and trigger immediate io.ErrClosedPipe abort!
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	defer stdoutR.Close()

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	loopDone := make(chan error, 1)
	go func() {
		loopDone <- srv.ServeLoop(stdinR, stdoutW)
		_ = stdoutW.Close()
	}()

	start := time.Now()
	go func() {
		defer stdinW.Close()
		send := func(line string) bool {
			_, err := stdinW.Write([]byte(line + "\n"))
			return err == nil
		}
		if !send(`{"id":"init-ping","op":"ping"}`) {
			return
		}
		time.Sleep(20 * time.Millisecond)

		// Hit DUPLICATE_ID while inflight < 16 (before HELPER_BUSY triggers!)
		if !send(`{"id":"dup-target","op":"ping"}`) {
			return
		}
		if !send(`{"id":"dup-target","op":"ping"}`) {
			return
		}

		// Malformed JSON + empty ID + oversized ID
		if !send(`{not-valid-json`) {
			return
		}
		if !send(`{"id":"","op":"ping"}`) {
			return
		}
		if !send(`{"id":"` + strings.Repeat("z", MaxRequestIDLen+16) + `","op":"ping"}`) {
			return
		}

		// Fill 16+ inflight requests to trigger HELPER_BUSY
		for i := 0; i < 20; i++ {
			if !send(fmt.Sprintf(`{"id":"burst-%d","op":"ping"}`, i)) {
				return
			}
		}

		// Saturate 32 cancel slots + overflow 64-entry priority lane -> must abort ServeLoop!
		for i := 0; i < 90; i++ {
			if !send(fmt.Sprintf(`{"id":"c-%d","op":"cancel","payload":{"targetId":"dup-target"}}`, i)) {
				return
			}
		}
	}()

	select {
	case err := <-loopDone:
		if err == nil {
			t.Fatalf("expected non-nil broken-pipe abort error when priority queue overflows on blocked stdout, got nil")
		}
	case <-time.After(1500 * time.Millisecond):
		_ = stdinW.Close()
		t.Fatalf("ServeLoop hung under blocked stdout + error/busy/cancel storm!")
	}
	if elapsed := time.Since(start); elapsed >= 1500*time.Millisecond {
		t.Fatalf("ServeLoop blocked-stdout storm took too long: %s", elapsed)
	}

	// I03: RunHelper with invalid startup flag on blocked stdout must exit code 2 quickly without hanging!
	badInR, badInW := io.Pipe()
	badOutR, badOutW := io.Pipe()
	defer badInW.Close()
	defer badOutR.Close()
	badDone := make(chan int, 1)
	go func() {
		badDone <- RunHelper([]string{"--definitely-invalid-flag"}, badInR, badOutW)
	}()
	select {
	case code := <-badDone:
		if code != 2 {
			t.Fatalf("expected exit code 2 for invalid helper flags, got %d", code)
		}
	case <-time.After(1000 * time.Millisecond):
		t.Fatalf("RunHelper hung on invalid startup flag with blocked stdout!")
	}
}

func TestInvalidUTF8ReadSlicesAndExecBudgetNoAmplification(t *testing.T) {
	// Blocking-05: Invalid UTF-8 bytes expand 1B -> 3B (U+FFFD) during JSON marshaling;
	// read_slices & exec MUST normalize invalid UTF-8 BEFORE byte budgeting/truncation
	// so valid UTF-8 output stays strictly <= MaxSliceLineBytes and 4 MiB total!
	ws := t.TempDir()
	// Case A: 30,000 consecutive 0xFF bytes (would expand to 90,000B under json.Marshal without pre-normalization)
	runBytes := append(bytes.Repeat([]byte{0xff}, 30_000), '\n')
	if err := os.WriteFile(filepath.Join(ws, "invalid-run.txt"), runBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	// Case B: 20,000 alternating {0xFF, 'x'} pairs (40,000 raw bytes -> 80,000 valid UTF-8 bytes > 65,536!)
	altBytes := append(bytes.Repeat([]byte{0xff, 'x'}, 20_000), '\n')
	if err := os.WriteFile(filepath.Join(ws, "invalid-alt.txt"), altBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	srv := NewServer(ServerOptions{CacheMaxMB: 4, MaxParallel: 2})
	resp := srv.Handle(context.Background(), Request{
		ID:            "inv-utf8",
		Op:            "read_slices",
		WorkspaceRoot: ws,
		Payload: mustJSON(t, ReadSlicesPayload{
			Requests: []ReadSliceSpec{
				{Path: "invalid-run.txt", StartLine: 1, EndLine: 1},
				{Path: "invalid-alt.txt", StartLine: 1, EndLine: 1},
			},
		}),
	})
	if !resp.OK {
		t.Fatalf("read_slices on invalid UTF-8 failed: %+v", resp.Error)
	}
	rs := resp.Data.(*ReadSlicesResult)
	if len(rs.Slices) != 2 || !rs.Slices[0].OK || !rs.Slices[1].OK {
		t.Fatalf("expected both slices ok, got %+v", rs.Slices)
	}
	for i, sl := range rs.Slices {
		if !utf8.ValidString(sl.Content) {
			t.Fatalf("slice[%d] content is not valid UTF-8", i)
		}
		if len(sl.Content) > MaxSliceLineBytes {
			t.Fatalf("slice[%d] invalid UTF-8 amplification broke MaxSliceLineBytes: got %d > %d", i, len(sl.Content), MaxSliceLineBytes)
		}
	}
	if !rs.Slices[1].Truncated || !rs.Truncated {
		t.Fatalf("expected Truncated=true on alternating 0xFF slice (%v) and top-level (%v)", rs.Slices[1].Truncated, rs.Truncated)
	}
	marshaled, merr := json.Marshal(resp)
	if merr != nil {
		t.Fatalf("json.Marshal(resp) failed: %v", merr)
	}
	if len(marshaled) > 2*MaxSliceLineBytes {
		t.Fatalf("json.Marshal amplified invalid UTF-8 payload unexpectedly: %d bytes", len(marshaled))
	}

	// Verify boundedStreamCapture also enforces limit AFTER UTF-8 normalization (Blocking-05).
	capStream := newBoundedStreamCapture(1024)
	capStream.drain(bytes.NewReader(bytes.Repeat([]byte{0xff, 'x'}, 400))) // 800B raw -> 1600B valid UTF-8 > 1024B
	gotText, trunc, _ := capStream.snapshot()
	if !utf8.ValidString(gotText) {
		t.Fatalf("stream capture returned invalid UTF-8")
	}
	if len(gotText) > 1024 || !trunc {
		t.Fatalf("invalid UTF-8 amplified stream capture beyond 1024B: len=%d trunc=%v", len(gotText), trunc)
	}
}

func TestMainGoStartBackendASTUnconditionallyRequiresTurboHelper(t *testing.T) {
	// Test #2: Parse cmd/dsh-sora/main.go with go/ast (not fragile source-string ordering)
	// and verify startBackend unconditionally sets DSH_SORA_REQUIRE_TURBO_HELPER=1 at top-level
	// block scope (NOT nested inside an IfStmt) and wires ExtraEnv into harness.Options.
	mainPath := filepath.Join("..", "..", "cmd", "dsh-sora", "main.go")
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, mainPath, nil, 0)
	if err != nil {
		t.Fatalf("parse cmd/dsh-sora/main.go: %v", err)
	}

	var startBackendBody *ast.BlockStmt
	ast.Inspect(file, func(n ast.Node) bool {
		assign, ok := n.(*ast.AssignStmt)
		if !ok || len(assign.Lhs) != 1 || len(assign.Rhs) != 1 {
			return true
		}
		ident, ok := assign.Lhs[0].(*ast.Ident)
		if !ok || ident.Name != "startBackend" {
			return true
		}
		fnLit, ok := assign.Rhs[0].(*ast.FuncLit)
		if ok {
			startBackendBody = fnLit.Body
		}
		return false
	})
	if startBackendBody == nil {
		t.Fatalf("could not find startBackend closure in cmd/dsh-sora/main.go")
	}

	// Test #1 (Data-flow AST check): verify the exact variable initialized with
	// `"DSH_SORA_REQUIRE_TURBO_HELPER=1"` at top-level block scope is preserved
	// (never overwritten except by `append(envVar, ...)`) and flows directly into `ExtraEnv: <envVar>`.
	envVarName := ""
	extraEnvWiredToSameVar := false
	for _, stmt := range startBackendBody.List {
		if assign, ok := stmt.(*ast.AssignStmt); ok && len(assign.Lhs) == 1 && len(assign.Rhs) == 1 {
			if lhsIdent, ok := assign.Lhs[0].(*ast.Ident); ok {
				if comp, ok := assign.Rhs[0].(*ast.CompositeLit); ok {
					for _, elt := range comp.Elts {
						if lit, ok := elt.(*ast.BasicLit); ok && lit.Value == `"DSH_SORA_REQUIRE_TURBO_HELPER=1"` {
							envVarName = lhsIdent.Name
						}
					}
				}
			}
		}
		if envVarName != "" {
			// Ensure no nested statement overwrites envVarName with anything other than `append(envVarName, ...)`
			ast.Inspect(stmt, func(n ast.Node) bool {
				assign, ok := n.(*ast.AssignStmt)
				if !ok || assign.Tok == token.DEFINE || len(assign.Lhs) != 1 || len(assign.Rhs) != 1 {
					return true
				}
				lhsIdent, ok := assign.Lhs[0].(*ast.Ident)
				if !ok || lhsIdent.Name != envVarName {
					return true
				}
				call, ok := assign.Rhs[0].(*ast.CallExpr)
				if !ok {
					t.Fatalf("%s was overwritten with non-append expression in startBackend", envVarName)
				}
				fnIdent, ok := call.Fun.(*ast.Ident)
				if !ok || fnIdent.Name != "append" || len(call.Args) < 1 {
					t.Fatalf("%s was overwritten with non-append call in startBackend", envVarName)
				}
				arg0, ok := call.Args[0].(*ast.Ident)
				if !ok || arg0.Name != envVarName {
					t.Fatalf("append into %s did not preserve original %s slice", envVarName, envVarName)
				}
				return true
			})
			// Verify harness.Options binds `ExtraEnv: <envVarName>`
			ast.Inspect(stmt, func(n ast.Node) bool {
				kv, ok := n.(*ast.KeyValueExpr)
				if !ok {
					return true
				}
				key, ok := kv.Key.(*ast.Ident)
				val, vok := kv.Value.(*ast.Ident)
				if ok && vok && key.Name == "ExtraEnv" && val.Name == envVarName {
					extraEnvWiredToSameVar = true
					return false
				}
				return true
			})
		}
	}
	if envVarName == "" {
		t.Fatalf("startBackend must unconditionally initialize a top-level slice variable with DSH_SORA_REQUIRE_TURBO_HELPER=1")
	}
	if !extraEnvWiredToSameVar {
		t.Fatalf("startBackend must wire ExtraEnv: %s directly into harness.Options", envVarName)
	}
}

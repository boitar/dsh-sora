package redacthelper

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/boitar/dsh-sora/internal/pii/guard"
	"github.com/boitar/dsh-sora/internal/redact"
)

func boolPtr(b bool) *bool { return &b }

type fakeGuard struct {
	delay time.Duration
	fn    func(text string) []guard.Span
}

func (f *fakeGuard) Find(text string) []guard.Span {
	if f.delay > 0 {
		time.Sleep(f.delay)
	}
	if f.fn != nil {
		return f.fn(text)
	}
	return nil
}

func (f *fakeGuard) Close() {}

func makeSyntheticSpecs(t *testing.T) ([]guard.ModelFileSpec, map[string][]byte) {
	t.Helper()
	payloads := map[string][]byte{
		"model_int8.onnx":      []byte("synthetic-onnx-graph-bytes-1234567890"),
		"model_int8.onnx_data": bytes.Repeat([]byte("WEIGHTDATA"), 4096),
		"tokenizer.json":       []byte(`{"model":{"type":"Unigram","vocab":[]}}`),
	}
	names := []string{"model_int8.onnx", "model_int8.onnx_data", "tokenizer.json"}
	specs := make([]guard.ModelFileSpec, 0, len(names))
	for _, name := range names {
		data := payloads[name]
		sum := sha256.Sum256(data)
		specs = append(specs, guard.ModelFileSpec{
			Name:   name,
			Size:   int64(len(data)),
			SHA256: hex.EncodeToString(sum[:]),
		})
	}
	return specs, payloads
}

func writeZipFile(t *testing.T, zipPath string, entries map[string][]byte) {
	t.Helper()
	f, err := os.Create(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestScanMaskPrivateIPKnownKeepKeyFormAllowHashesAndTimeoutFallback(t *testing.T) {
	srv := NewServer(t.TempDir())

	hmacKey := []byte("0123456789abcdef0123456789abcdef")
	allowedSecret := "sk-" + "proj-AllowedSecretKey1234567890AbCdEf"
	maskedSecret := "sk-" + "proj-MaskedSecretKey1234567890AbCdEf"
	allowDigest := redact.AllowHashHex(hmacKey, allowedSecret)

	// 1. Configure with PRIVATE_IP, keepKeyForm, allowHashes, and custom prefix rule.
	cfgPayload, _ := json.Marshal(ConfigurePayload{
		Enabled:      boolPtr(true),
		MaskSecrets:  boolPtr(true),
		MaskPersonal: boolPtr(true),
		KeepKeyForm:  boolPtr(true),
		Kinds:        map[string]bool{"PRIVATE_IP": true, "IP": false},
		Rules:        []CustomRule{{Kind: "CORP_TOK", Mode: "prefix", Pattern: "ctok_"}},
		Actions:      map[string]string{"CORP_TOK": "block"},
		AllowHashes:  []string{allowDigest},
		HMACKeyHex:   hex.EncodeToString(hmacKey),
	})
	resp := srv.Handle(context.Background(), Request{ID: "c1", Op: "configure", Payload: cfgPayload})
	if !resp.OK {
		t.Fatalf("configure failed: %+v", resp.Error)
	}

	// 2. Turn 1 scan_mask: masks maskedSecret (shape-preserving), private IP, password; allows allowedSecret; blocks ctok_.
	pw := "MySuperSecretPwd99!"
	scan1, _ := json.Marshal(ScanMaskPayload{
		SessionID: "sess-a",
		Items: []ScanItem{
			{ID: "m1", Text: "ok=" + allowedSecret + " key=" + maskedSecret + " lan=10.20.30.40 pub=45.76.12.34 DB_PASSWORD=" + pw},
		},
	})
	r1 := srv.Handle(context.Background(), Request{ID: "s1", Op: "scan_mask", Payload: scan1})
	if !r1.OK {
		t.Fatalf("scan1 failed: %+v", r1.Error)
	}
	res1 := r1.Data.(ScanMaskResult)
	if !res1.RulesOnly {
		t.Fatal("expected rulesOnly=true when local model is disabled")
	}
	out1 := res1.Items[0].Text
	if !strings.Contains(out1, allowedSecret) {
		t.Fatalf("expected allowedSecret untouched via allowHashes: %s", out1)
	}
	if strings.Contains(out1, maskedSecret) || strings.Contains(out1, "10.20.30.40") || strings.Contains(out1, pw) {
		t.Fatalf("expected maskedSecret, private IP, and pw to be masked: %s", out1)
	}
	if !strings.Contains(out1, "45.76.12.34") {
		t.Fatalf("expected public IP untouched when IP=false: %s", out1)
	}
	var shapedKey string
	for _, h := range res1.Hits {
		if h.Kind == "API_KEY" {
			shapedKey = h.Placeholder
			if !h.Shape || !strings.HasPrefix(h.Placeholder, "sk-proj-") {
				t.Fatalf("expected shaped sk-proj- placeholder, got %+v", h)
			}
		}
	}
	if shapedKey == "" || res1.PhToRaw[shapedKey] != maskedSecret {
		t.Fatalf("missing phToRaw for shaped key %q: %+v", shapedKey, res1.PhToRaw)
	}

	// 3. Turn 2 in same session: prefixless known re-catch of pw!
	scan2, _ := json.Marshal(ScanMaskPayload{
		SessionID: "sess-a",
		Items:     []ScanItem{{ID: "m2", Text: "Repeating " + pw + " with no label."}},
	})
	r2 := srv.Handle(context.Background(), Request{ID: "s2", Op: "scan_mask", Payload: scan2})
	res2 := r2.Data.(ScanMaskResult)
	if strings.Contains(res2.Items[0].Text, pw) {
		t.Fatalf("turn 2 failed known re-catch: %s", res2.Items[0].Text)
	}
	if len(res2.Hits) == 0 || res2.Hits[0].By != redact.ByKnown {
		t.Fatalf("expected known hit in turn 2, got %+v", res2.Hits)
	}

	// 4. Custom rule block action triggers blockedKinds.
	scanBlock, _ := json.Marshal(ScanMaskPayload{
		SessionID: "sess-a",
		Items:     []ScanItem{{ID: "m3", Text: "token ctok_1234567890abcdef"}},
	})
	rBlock := srv.Handle(context.Background(), Request{ID: "s3", Op: "scan_mask", Payload: scanBlock})
	resBlock := rBlock.Data.(ScanMaskResult)
	if len(resBlock.BlockedKinds) != 1 || resBlock.BlockedKinds[0] != "CORP_TOK" {
		t.Fatalf("expected blockedKinds=[CORP_TOK], got %+v", resBlock.BlockedKinds)
	}

	// 5. Preview does NOT mutate session or return phToRaw.
	scanPrev, _ := json.Marshal(ScanMaskPayload{
		SessionID: "sess-a",
		Preview:   true,
		Items:     []ScanItem{{ID: "p1", Text: "DB_PASSWORD=PreviewOnlyPwd987!"}},
	})
	rPrev := srv.Handle(context.Background(), Request{ID: "s4", Op: "scan_mask", Payload: scanPrev})
	resPrev := rPrev.Data.(ScanMaskResult)
	if len(resPrev.PhToRaw) != 0 {
		t.Fatalf("preview must return empty phToRaw, got %+v", resPrev.PhToRaw)
	}

	// 6. Local model timeout gracefully falls back to rulesOnly=true without hanging.
	resolvedModelDir := srv.models.resolveDir("")
	srv.models.mu.Lock()
	srv.models.loadedModel = &fakeGuard{delay: 800 * time.Millisecond}
	srv.models.loadedDir = resolvedModelDir
	srv.models.mu.Unlock()

	cfgTimeout, _ := json.Marshal(ConfigurePayload{
		LocalModel: &LocalModelConfig{
			Enabled:   true,
			ModelDir:  resolvedModelDir,
			MinScore:  0.8,
			TimeoutMs: 500,
		},
	})
	_ = srv.Handle(context.Background(), Request{ID: "c2", Op: "configure", Payload: cfgTimeout})
	scanSlow, _ := json.Marshal(ScanMaskPayload{
		SessionID: "sess-b",
		Items:     []ScanItem{{ID: "m1", Text: "lan 10.1.2.3"}},
	})
	start := time.Now()
	rSlow := srv.Handle(context.Background(), Request{ID: "s5", Op: "scan_mask", Payload: scanSlow})
	elapsed := time.Since(start)
	resSlow := rSlow.Data.(ScanMaskResult)
	if !resSlow.RulesOnly {
		t.Fatal("expected rulesOnly=true after model inference timeout")
	}
	if strings.Contains(resSlow.Items[0].Text, "10.1.2.3") {
		t.Fatalf("rules fallback should still mask 10.1.2.3: %s", resSlow.Items[0].Text)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("timeout fallback took too long: %v", elapsed)
	}

	// 7. Fast loaded model produces model hits with rulesOnly=false.
	srv.models.mu.Lock()
	srv.models.loadedModel = &fakeGuard{
		fn: func(text string) []guard.Span {
			idx := strings.Index(text, "王小明")
			if idx >= 0 {
				return []guard.Span{{Start: idx, End: idx + len("王小明"), Label: "private_person", Score: 0.94}}
			}
			return nil
		},
	}
	srv.models.mu.Unlock()
	scanModel, _ := json.Marshal(ScanMaskPayload{
		SessionID: "sess-c",
		Items:     []ScanItem{{ID: "m1", Text: "请联系 王小明 处理"}},
	})
	rModel := srv.Handle(context.Background(), Request{ID: "s6", Op: "scan_mask", Payload: scanModel})
	resModel := rModel.Data.(ScanMaskResult)
	if resModel.RulesOnly {
		t.Fatal("expected rulesOnly=false when local model succeeds")
	}
	if strings.Contains(resModel.Items[0].Text, "王小明") {
		t.Fatalf("expected model to mask 王小明: %s", resModel.Items[0].Text)
	}
	foundModelHit := false
	for _, h := range resModel.Hits {
		if h.By == redact.ByModel && h.Kind == "PERSON" {
			foundModelHit = true
		}
	}
	if !foundModelHit {
		t.Fatalf("expected ByModel PERSON hit, got %+v", resModel.Hits)
	}
}

func TestModelDownloadProgressCancelAndTamperRejection(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)
	modelDir := t.TempDir()

	// 1. Happy path direct base URL download.
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		data, ok := payloads[name]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(data)
	}))
	defer ts.Close()

	mm := NewModelManager(modelDir)
	mm.specs = specs
	mm.allowLoopbackForTest = true
	mm.loadBytesFn = func(onnx, data, tok []byte) (guardRunner, error) { return &fakeGuard{}, nil }

	st, err := mm.Download(context.Background(), modelDir, "custom_url", ts.URL, true)
	if err != nil {
		t.Fatalf("direct download failed: %v", err)
	}
	if !st.Installed || !st.Verified || !st.Loaded {
		t.Fatalf("unexpected status after download: %+v", st)
	}

	// 2. Reject non-http(s) URL scheme.
	if _, err := mm.Download(context.Background(), modelDir, "custom_url", "file:///etc/passwd", false); err == nil {
		t.Fatal("expected file:// scheme to be rejected")
	}

	// 3. Tampered SHA-256 must fail and clean up .part files.
	tamperDir := t.TempDir()
	tamperSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		data, ok := payloads[name]
		if !ok {
			http.NotFound(w, r)
			return
		}
		corrupt := append([]byte(nil), data...)
		if name == "tokenizer.json" {
			corrupt[0] ^= 0x01
		}
		_, _ = w.Write(corrupt)
	}))
	defer tamperSrv.Close()

	if _, err := mm.Download(context.Background(), tamperDir, "custom_url", tamperSrv.URL, false); err == nil {
		t.Fatal("expected tampered download to fail SHA-256 verification")
	}
	entries, _ := os.ReadDir(tamperDir)
	if len(entries) != 0 {
		t.Fatalf("expected tamperDir to have 0 leftover files, found %d", len(entries))
	}

	// 4. Single .zip URL download.
	zipBytesPath := filepath.Join(t.TempDir(), "astrlink-guard.zip")
	writeZipFile(t, zipBytesPath, map[string][]byte{
		"int8/model_int8.onnx":      payloads["model_int8.onnx"],
		"int8/model_int8.onnx_data": payloads["model_int8.onnx_data"],
		"int8/tokenizer.json":       payloads["tokenizer.json"],
	})
	zipData, _ := os.ReadFile(zipBytesPath)
	zipSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		_, _ = w.Write(zipData)
	}))
	defer zipSrv.Close()

	zipTarget := t.TempDir()
	stZip, err := mm.Download(context.Background(), zipTarget, "custom_url", zipSrv.URL+"/astrlink-guard.zip", false)
	if err != nil {
		t.Fatalf("zip URL download failed: %v", err)
	}
	if !stZip.Installed || !stZip.Verified {
		t.Fatalf("expected verified status after zip URL download: %+v", stZip)
	}

	// 5. Cancellation during slow stream cleans up .part files.
	cancelDir := t.TempDir()
	started := make(chan struct{})
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		data := payloads[name]
		flusher, _ := w.(http.Flusher)
		if name == "model_int8.onnx_data" {
			_, _ = w.Write(data[:100])
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-started:
			default:
				close(started)
			}
			<-r.Context().Done()
			return
		}
		_, _ = w.Write(data)
	}))
	defer slowSrv.Close()

	var wg sync.WaitGroup
	var dlErr error
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, dlErr = mm.Download(context.Background(), cancelDir, "custom_url", slowSrv.URL, false)
	}()
	<-started
	if !mm.CancelDownload() {
		t.Fatal("expected CancelDownload to report active download cancelled")
	}
	wg.Wait()
	if dlErr == nil {
		t.Fatal("expected cancelled download to return error")
	}
	leftover, _ := os.ReadDir(cancelDir)
	if len(leftover) != 0 {
		t.Fatalf("expected 0 leftover .part files after cancel, found %d", len(leftover))
	}
}

func TestModelImportDirZipSlipAndSafeDelete(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)

	// 1. Offline import from directory with int8/ subdirectory.
	srcRoot := t.TempDir()
	int8Dir := filepath.Join(srcRoot, "int8")
	if err := os.MkdirAll(int8Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, data := range payloads {
		if err := os.WriteFile(filepath.Join(int8Dir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	targetDir := t.TempDir()
	// Place an unrelated user file inside targetDir that model_delete MUST preserve!
	userFile := filepath.Join(targetDir, "my-notes.txt")
	if err := os.WriteFile(userFile, []byte("keep-me-safe"), 0o600); err != nil {
		t.Fatal(err)
	}

	mm := NewModelManager(targetDir)
	mm.specs = specs
	mm.loadBytesFn = func(onnx, data, tok []byte) (guardRunner, error) { return &fakeGuard{}, nil }

	st, err := mm.Import(srcRoot, targetDir, true)
	if err != nil {
		t.Fatalf("import from dir with int8/ failed: %v", err)
	}
	if !st.Installed || !st.Verified || !st.Loaded {
		t.Fatalf("unexpected status after dir import: %+v", st)
	}

	// In-place import (source == target) succeeds without clobbering itself.
	if _, err := mm.Import(targetDir, targetDir, true); err != nil {
		t.Fatalf("in-place import failed: %v", err)
	}

	// 2. Delete removes ONLY the 3 model files and preserves user's unrelated file.
	stDel, err := mm.Delete(targetDir)
	if err != nil {
		t.Fatalf("delete failed: %v", err)
	}
	if stDel.Installed || stDel.Loaded {
		t.Fatalf("expected uninstalled & unloaded after delete: %+v", stDel)
	}
	gotUser, err := os.ReadFile(userFile)
	if err != nil || string(gotUser) != "keep-me-safe" {
		t.Fatalf("model_delete MUST NOT remove unrelated user files! err=%v content=%q", err, string(gotUser))
	}

	// 3. Offline import from valid .zip archive.
	goodZip := filepath.Join(t.TempDir(), "guard-good.zip")
	writeZipFile(t, goodZip, payloads)
	stZip, err := mm.Import(goodZip, targetDir, false)
	if err != nil || !stZip.Verified {
		t.Fatalf("import from valid zip failed: err=%v status=%+v", err, stZip)
	}

	// 4. Zip Slip path traversal MUST be rejected!
	evilZip := filepath.Join(t.TempDir(), "guard-evil.zip")
	evilEntries := map[string][]byte{
		"../escape.txt": []byte("evil"),
	}
	for k, v := range payloads {
		evilEntries[k] = v
	}
	writeZipFile(t, evilZip, evilEntries)
	if _, err := mm.Import(evilZip, t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "path traversal") {
		t.Fatalf("expected Zip Slip rejection, got err=%v", err)
	}

	// 5. Zip size ceiling MUST be enforced!
	mmSmall := NewModelManager(t.TempDir())
	mmSmall.specs = specs
	mmSmall.maxZipBytes = 1024 // smaller than synthetic model_int8.onnx_data
	if _, err := mmSmall.Import(goodZip, t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "limit") {
		t.Fatalf("expected zip decompressed size ceiling error, got err=%v", err)
	}
}

func TestServeLoopStdioRoundTrip(t *testing.T) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()

	srv := NewServer(t.TempDir())
	done := make(chan error, 1)
	go func() {
		done <- srv.ServeLoop(inR, outW)
		_ = outW.Close()
	}()

	_, _ = io.WriteString(inW, `{"id":"1","op":"ping"}`+"\n")
	_, _ = io.WriteString(inW, `{"id":"2","op":"model_status"}`+"\n")

	sc := bufio.NewScanner(outR)
	got := map[string]Response{}
	for len(got) < 2 && sc.Scan() {
		var r Response
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		got[r.ID] = r
	}
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeLoop returned error: %v", err)
	}
	if !got["1"].OK || !got["2"].OK {
		t.Fatalf("expected ping and model_status to succeed: %+v", got)
	}
}

func TestCleanTargetDirRejectsSensitiveSystemDirsAndSymlinks(t *testing.T) {
	mm := NewModelManager(t.TempDir())

	blocked := []string{
		"/",
		"/etc",
		"/etc/dsh-model",
		"/System/Library/Models",
		"/Library/Application Support/test",
		"/usr/local/models",
		"/bin",
		"/sbin",
		"/private/etc",
		"/private/var/log",
		"/var/db",
		"/Applications/Foo.app",
		`C:\`,
		`C:\Windows`,
		`C:\Windows\System32`,
		`C:\Program Files\Model`,
		`C:\Program Files (x86)\Model`,
		`C:\ProgramData\Model`,
	}
	for _, p := range blocked {
		if _, err := mm.CleanTargetDir(p); err == nil {
			t.Errorf("CleanTargetDir(%q) succeeded, expected rejection of protected system directory", p)
		}
	}

	// Symlink inside temp dir pointing to /etc MUST be rejected after EvalSymlinks.
	linkDir := filepath.Join(t.TempDir(), "etc-alias")
	if err := os.Symlink("/etc", linkDir); err == nil {
		if _, err := mm.CleanTargetDir(linkDir); err == nil {
			t.Errorf("CleanTargetDir(%q -> /etc) succeeded, expected symlink-to-system-dir rejection", linkDir)
		}
		if _, err := mm.CleanTargetDir(filepath.Join(linkDir, "sub")); err == nil {
			t.Errorf("CleanTargetDir(%q/sub -> /etc/sub) succeeded, expected rejection", linkDir)
		}
	}

	// Valid user temp directory is accepted.
	okDir := filepath.Join(t.TempDir(), "models", "astrlink-guard")
	if got, err := mm.CleanTargetDir(okDir); err != nil || got == "" {
		t.Fatalf("CleanTargetDir(%q) unexpectedly failed: err=%v", okDir, err)
	}
}

func TestOpenRootRefusesSymlinkWriteAndDelete(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)
	srcDir := t.TempDir()
	for name, data := range payloads {
		if err := os.WriteFile(filepath.Join(srcDir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "precious.txt")
	if err := os.WriteFile(outsideFile, []byte("DO-NOT-TOUCH"), 0o600); err != nil {
		t.Fatal(err)
	}

	targetDir := t.TempDir()
	linkPath := filepath.Join(targetDir, "model_int8.onnx")
	if err := os.Symlink(outsideFile, linkPath); err != nil {
		t.Skipf("symlink not supported in this environment: %v", err)
	}

	mm := NewModelManager(targetDir)
	mm.specs = specs

	// Import MUST refuse overwriting symlink target inside modelDir.
	if _, err := mm.Import(srcDir, targetDir, false); err == nil {
		t.Fatalf("expected Import to reject existing symlink target inside modelDir")
	}
	// Delete MUST refuse deleting symlink entry inside modelDir.
	if _, err := mm.Delete(targetDir); err == nil {
		t.Fatalf("expected Delete to reject symlink entry inside modelDir")
	}

	got, err := os.ReadFile(outsideFile)
	if err != nil || string(got) != "DO-NOT-TOUCH" {
		t.Fatalf("outside file was modified or deleted! err=%v got=%q", err, string(got))
	}
}

func TestImportFromZipRejectsSymlinkAndDisallowedLayout(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)
	mm := NewModelManager(t.TempDir())
	mm.specs = specs

	// 1. Zip archive containing a symlink entry MUST be rejected.
	symZip := filepath.Join(t.TempDir(), "symlink.zip")
	f, err := os.Create(symZip)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	hdr := &zip.FileHeader{Name: "model_int8.onnx", Method: zip.Store}
	hdr.SetMode(os.ModeSymlink | 0o777)
	w, err := zw.CreateHeader(hdr)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte("/etc/passwd"))
	_ = zw.Close()
	_ = f.Close()

	if _, err := mm.Import(symZip, t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("expected symlink zip entry rejection, got err=%v", err)
	}

	// 2. Deeply nested disallowed zip path layout (a/b/c/model_int8.onnx) MUST be rejected.
	badLayoutZip := filepath.Join(t.TempDir(), "bad-layout.zip")
	badEntries := map[string][]byte{}
	for name, data := range payloads {
		badEntries["a/b/c/"+name] = data
	}
	writeZipFile(t, badLayoutZip, badEntries)
	if _, err := mm.Import(badLayoutZip, t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "disallowed zip path layout") {
		t.Fatalf("expected disallowed zip layout rejection, got err=%v", err)
	}
}

func TestDownloadCheckRedirectAndOversizeLimit(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)

	// 1. Redirect to disallowed scheme (file://) MUST be rejected.
	tsBadScheme := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", "file:///etc/passwd")
		w.WriteHeader(http.StatusFound)
	}))
	defer tsBadScheme.Close()

	mm1 := NewModelManager(t.TempDir())
	mm1.specs = specs
	mm1.allowLoopbackForTest = true
	if _, err := mm1.Download(context.Background(), t.TempDir(), "custom_url", tsBadScheme.URL, false); err == nil || !strings.Contains(err.Error(), "disallowed URL scheme") {
		t.Fatalf("expected redirect to file:// to fail, got err=%v", err)
	}

	// 2. Redirect loop (> 5 hops) MUST be rejected.
	tsLoop := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, r.URL.Path, http.StatusFound)
	}))
	defer tsLoop.Close()

	mm2 := NewModelManager(t.TempDir())
	mm2.specs = specs
	mm2.allowLoopbackForTest = true
	if _, err := mm2.Download(context.Background(), t.TempDir(), "custom_url", tsLoop.URL, false); err == nil || !strings.Contains(err.Error(), "5 redirects") {
		t.Fatalf("expected >5 redirect rejection, got err=%v", err)
	}

	// 3. Oversized response body (> expectedSize) MUST abort and clean .part files.
	tsOversize := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		if data, ok := payloads[name]; ok {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
			_, _ = w.Write(bytes.Repeat([]byte("X"), 4096))
			return
		}
		http.NotFound(w, r)
	}))
	defer tsOversize.Close()

	targetDir := t.TempDir()
	mm3 := NewModelManager(targetDir)
	mm3.specs = specs
	mm3.allowLoopbackForTest = true
	if _, err := mm3.Download(context.Background(), targetDir, "custom_url", tsOversize.URL, false); err == nil || !strings.Contains(err.Error(), "exceeds expected size") {
		t.Fatalf("expected oversize body rejection, got err=%v", err)
	}
	leftovers, _ := os.ReadDir(targetDir)
	if len(leftovers) != 0 {
		t.Fatalf("expected temp file cleanup after oversize failure, left %d entries", len(leftovers))
	}
}

type blockingGuardRunner struct {
	started chan struct{}
	release chan struct{}
}

func (b *blockingGuardRunner) Find(text string) []guard.Span {
	select {
	case b.started <- struct{}{}:
	default:
	}
	<-b.release
	return nil
}

func (b *blockingGuardRunner) Close() {}

func TestModelConcurrencySemaphoreDegradesToRulesOnly(t *testing.T) {
	srv := NewServer(t.TempDir())
	blocker := &blockingGuardRunner{
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
	}
	srv.models.mu.Lock()
	srv.models.loadedModel = blocker
	srv.models.loadedDir = t.TempDir()
	srv.models.mu.Unlock()

	en := true
	if err := srv.applyConfigure(ConfigurePayload{
		Enabled:      &en,
		MaskSecrets:  &en,
		MaskPersonal: &en,
		LocalModel: &LocalModelConfig{
			Enabled:   true,
			MinScore:  0.8,
			TimeoutMs: 500,
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Start request 1 which occupies the single model semaphore slot.
	done1 := make(chan struct{})
	go func() {
		defer close(done1)
		_, _ = srv.handleScanMask(context.Background(), ScanMaskPayload{
			SessionID: "sem-1",
			Items:     []ScanItem{{ID: "0", Text: "hello Alice"}},
		})
	}()

	<-blocker.started

	// Request 2 arrives while slot is busy -> MUST immediately degrade to rulesOnly=true without blocking.
	start2 := time.Now()
	res2, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "sem-2",
		Items:     []ScanItem{{ID: "0", Text: "hello Bob"}},
	})
	elapsed2 := time.Since(start2)
	if err != nil {
		t.Fatalf("req 2 failed: %v", err)
	}
	if !res2.RulesOnly {
		t.Fatalf("expected busy semaphore to degrade immediately to rulesOnly=true")
	}
	if elapsed2 > 200*time.Millisecond {
		t.Fatalf("expected non-blocking fallback (<200ms), took %v", elapsed2)
	}

	// Release slot and confirm clean exit.
	close(blocker.release)
	<-done1
}

func TestScanMaskKnownAndKeepKeyFormExportsPhToRaw(t *testing.T) {
	srv := NewServer(t.TempDir())
	en := true
	if err := srv.applyConfigure(ConfigurePayload{
		Enabled:     &en,
		MaskSecrets: &en,
		KeepKeyForm: &en,
	}); err != nil {
		t.Fatal(err)
	}

	rawKey := strings.Join([]string{"sk", "proj", "AaBbCcDdEeFfGgHhIiJjKkLlMmNn01234567"}, "-")
	r1, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "s-ph",
		Items:     []ScanItem{{ID: "0", Text: "key=" + rawKey}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(r1.PhToRaw) == 0 {
		t.Fatalf("expected non-empty phToRaw on turn 1")
	}

	// Turn 2: seed a labeled secret, then re-send bare secret (known) and verify phToRaw exports it!
	rawPass := "Zx9Qp4Lm7Vn2Kr8Ws1Ty"
	_, err = srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "s-ph",
		Items:     []ScanItem{{ID: "0", Text: "DB_PASSWORD=" + rawPass}},
	})
	if err != nil {
		t.Fatal(err)
	}
	rKnown, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "s-ph",
		Items:     []ScanItem{{ID: "0", Text: "repeat " + rawPass + " here"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	foundRaw := false
	for ph, raw := range rKnown.PhToRaw {
		if raw == rawPass && strings.Contains(rKnown.Items[0].Text, ph) {
			foundRaw = true
			break
		}
	}
	if !foundRaw {
		t.Fatalf("expected known turn to export placeholder->raw in phToRaw! masked=%q phToRaw=%+v", rKnown.Items[0].Text, rKnown.PhToRaw)
	}
}

func TestB1B2B3WarnMasksCustomWordBlockAndShortWords(t *testing.T) {
	srv := NewServer(t.TempDir())
	en := true
	if err := srv.applyConfigure(ConfigurePayload{
		Enabled:      &en,
		MaskSecrets:  &en,
		MaskPersonal: &en,
		Words:        []string{"XY", "Z", "ProjectOmega"},
		WordsAnyCase: boolPtr(false),
		WordsWhole:   boolPtr(true),
		Actions: map[string]string{
			"API_KEY":     "warn",
			"CUSTOM_WORD": "block",
		},
	}); err != nil {
		t.Fatal(err)
	}

	// B1: warn action MUST still mask with placeholder (never leak raw value) while preserving action="warn".
	rawKey := strings.Join([]string{"sk", "proj", "Wn8mK2qR9tLp4Vx7Zb3Yc1Df5Gh6Jk0M"}, "-")
	rWarn, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "s-b1",
		Items:     []ScanItem{{ID: "0", Text: "token=" + rawKey}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rWarn.Items[0].Text, rawKey) {
		t.Fatalf("B1 failed: warn action leaked raw secret: %q", rWarn.Items[0].Text)
	}
	if len(rWarn.Hits) != 1 || rWarn.Hits[0].Action != "warn" {
		t.Fatalf("B1 failed: expected 1 hit with action=warn, got %+v", rWarn.Hits)
	}
	if len(rWarn.PhToRaw) == 0 {
		t.Fatalf("B1 failed: warn hit must still populate phToRaw for stream restoration")
	}

	// B2 & B3: short words ("XY", "Z") sent alone MUST NOT bypass masking, and CUSTOM_WORD=block MUST block with kind="CUSTOM_WORD".
	for _, shortWord := range []string{"XY", "Z"} {
		rShort, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
			SessionID: "s-b23",
			Items:     []ScanItem{{ID: "0", Text: shortWord}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(rShort.Items[0].Text, shortWord) {
			t.Fatalf("B3 failed: short word %q was leaked: %q", shortWord, rShort.Items[0].Text)
		}
		if len(rShort.BlockedKinds) != 1 || rShort.BlockedKinds[0] != "CUSTOM_WORD" {
			t.Fatalf("B2 failed: expected blockedKinds=[CUSTOM_WORD] for %q, got %+v", shortWord, rShort.BlockedKinds)
		}
		if len(rShort.Hits) != 1 || rShort.Hits[0].Kind != "CUSTOM_WORD" || rShort.Hits[0].Action != "block" {
			t.Fatalf("B2 failed: expected hit kind=CUSTOM_WORD action=block, got %+v", rShort.Hits)
		}
	}
}

func TestB4HardlinkToPartFileCannotBeTruncated(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)
	srcDir := t.TempDir()
	for name, data := range payloads {
		if err := os.WriteFile(filepath.Join(srcDir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	victimDir := t.TempDir()
	victimFile := filepath.Join(victimDir, "victim.txt")
	if err := os.WriteFile(victimFile, []byte("IMMUTABLE-VICTIM-CONTENT"), 0o600); err != nil {
		t.Fatal(err)
	}

	targetDir := t.TempDir()
	// Pre-plant a hardlink at the old predictable ".model_int8.onnx.part" name!
	if err := os.Link(victimFile, filepath.Join(targetDir, ".model_int8.onnx.part")); err != nil {
		t.Skipf("hardlink not supported: %v", err)
	}

	mm := NewModelManager(targetDir)
	mm.specs = specs
	if _, err := mm.Import(srcDir, targetDir, false); err != nil {
		t.Fatalf("import failed: %v", err)
	}
	got, err := os.ReadFile(victimFile)
	if err != nil || string(got) != "IMMUTABLE-VICTIM-CONTENT" {
		t.Fatalf("B4 failed: hardlinked victim file was modified/truncated! err=%v got=%q", err, string(got))
	}
}

func TestB5DeleteRefusesForeignTokenizerJson(t *testing.T) {
	specs, _ := makeSyntheticSpecs(t)
	otherModelDir := t.TempDir()
	foreignTok := filepath.Join(otherModelDir, "tokenizer.json")
	if err := os.WriteFile(foreignTok, []byte(`{"model":"some-other-llm"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	mm := NewModelManager(otherModelDir)
	mm.specs = specs
	if _, err := mm.Delete(otherModelDir); err == nil || !strings.Contains(err.Error(), "unrecognized file") {
		t.Fatalf("B5 failed: expected Delete to refuse foreign tokenizer.json, got err=%v", err)
	}
	got, err := os.ReadFile(foreignTok)
	if err != nil || string(got) != `{"model":"some-other-llm"}` {
		t.Fatalf("B5 failed: foreign tokenizer.json was modified or deleted!")
	}
}

func TestI6EnsureLoadedLoadsVerifiedBytesWithoutMtimeCacheBypass(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)
	dir := t.TempDir()
	for name, data := range payloads {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	var receivedOnnx, receivedData, receivedTok []byte
	mm := NewModelManager(dir)
	mm.specs = specs
	mm.loadBytesFn = func(onnx, data, tok []byte) (guardRunner, error) {
		receivedOnnx, receivedData, receivedTok = onnx, data, tok
		return &fakeGuard{}, nil
	}

	if err := mm.EnsureLoaded(dir); err != nil {
		t.Fatalf("EnsureLoaded failed: %v", err)
	}
	if !bytes.Equal(receivedOnnx, payloads["model_int8.onnx"]) ||
		!bytes.Equal(receivedData, payloads["model_int8.onnx_data"]) ||
		!bytes.Equal(receivedTok, payloads["tokenizer.json"]) {
		t.Fatalf("I6 failed: loadBytesFn did not receive exact verified byte buffers")
	}

	// Unload, tamper same-size byte while preserving mtime, and verify EnsureLoaded rejects!
	mm.Unload()
	tokPath := filepath.Join(dir, "tokenizer.json")
	origInfo, _ := os.Stat(tokPath)
	corrupt := append([]byte(nil), payloads["tokenizer.json"]...)
	corrupt[0] ^= 0xff
	if err := os.WriteFile(tokPath, corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(tokPath, origInfo.ModTime(), origInfo.ModTime())

	if err := mm.EnsureLoaded(dir); err == nil {
		t.Fatalf("I6 failed: EnsureLoaded accepted same-size/same-mtime tampered file!")
	}
}

func TestI7SSRFProtectionLoopbackMetadataAndPublicToPrivateRedirect(t *testing.T) {
	specs, _ := makeSyntheticSpecs(t)

	// 1. Default production mode (allowLoopbackForTest=false) MUST reject loopback 127.0.0.1 and cloud metadata 169.254.169.254
	mm := NewModelManager(t.TempDir())
	mm.specs = specs
	if _, err := mm.Download(context.Background(), t.TempDir(), "custom_url", "http://127.0.0.1:8080/models", false); err == nil {
		t.Fatal("I7 failed: loopback URL must be rejected by default")
	}
	if _, err := mm.Download(context.Background(), t.TempDir(), "custom_url", "http://169.254.169.254/latest/meta-data", false); err == nil {
		t.Fatal("I7 failed: link-local metadata IP must be rejected")
	}
	if _, err := mm.Download(context.Background(), t.TempDir(), "custom_url", "http://0.0.0.0:8080/models", false); err == nil {
		t.Fatal("I7 failed: unspecified 0.0.0.0 must be rejected")
	}

	// 2. huggingface mode MUST reject private RFC1918 IP via DNS
	mmHF := NewModelManager(t.TempDir())
	mmHF.specs = specs
	mmHF.lookupIPFn = func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("10.0.0.8")}, nil
	}
	if _, err := mmHF.Download(context.Background(), t.TempDir(), "huggingface", "", false); err == nil || !strings.Contains(err.Error(), "private/internal") {
		t.Fatalf("I7 failed: huggingface mode must block private IP, got err=%v", err)
	}

	// 3. custom_url with PUBLIC initial host MUST reject redirect to private RFC1918 IP!
	mmRedir := NewModelManager(t.TempDir())
	mmRedir.specs = specs
	mmRedir.lookupIPFn = func(_ context.Context, host string) ([]netip.Addr, error) {
		if host == "public.example.test" {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}
		if host == "private-hop.example.test" {
			return []netip.Addr{netip.MustParseAddr("10.20.30.40")}, nil
		}
		return nil, os.ErrNotExist
	}
	pubURL, _ := validateHTTPURL("https://public.example.test/models")
	client, err := mmRedir.buildPinnedDownloadClient(context.Background(), pubURL, "custom_url")
	if err != nil {
		t.Fatalf("public custom_url client build failed: %v", err)
	}
	redirReq, _ := http.NewRequest(http.MethodGet, "https://private-hop.example.test/secret", nil)
	if err := client.CheckRedirect(redirReq, []*http.Request{{}}); err == nil || !strings.Contains(err.Error(), "private/internal") {
		t.Fatalf("I7 failed: redirect from public host to private IP must be blocked, got err=%v", err)
	}

	// 4. custom_url with explicit enterprise intranet initial host IS permitted (compatible with VDI mirrors)
	mmCorp := NewModelManager(t.TempDir())
	mmCorp.specs = specs
	mmCorp.lookupIPFn = func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("10.20.30.40")}, nil
	}
	corpURL, _ := validateHTTPURL("https://mirror.private.example/astrlink-guard")
	if _, err := mmCorp.buildPinnedDownloadClient(context.Background(), corpURL, "custom_url"); err != nil {
		t.Fatalf("I7 failed: explicit enterprise intranet custom_url should be allowed, got err=%v", err)
	}
}

func TestI8StartDownloadAsyncClaimsStateAndCancelSynchronously(t *testing.T) {
	specs, _ := makeSyntheticSpecs(t)
	blockCh := make(chan struct{})
	defer close(blockCh)

	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		if f, ok := w.(http.Flusher); ok {
			_, _ = w.Write([]byte("partial"))
			f.Flush()
		}
		select {
		case <-blockCh:
		case <-r.Context().Done():
		}
	}))
	defer slowSrv.Close()

	dir := t.TempDir()
	mm := NewModelManager(dir)
	mm.specs = specs
	mm.allowLoopbackForTest = true

	st, err := mm.StartDownloadAsync(dir, "custom_url", slowSrv.URL, false)
	if err != nil {
		t.Fatalf("StartDownloadAsync failed: %v", err)
	}
	// Immediately after return (zero sleep!), status MUST already report Downloading=true
	if !st.Downloading {
		t.Fatalf("I8 failed: expected Downloading=true synchronously upon StartDownloadAsync return")
	}
	// Immediate second StartDownloadAsync MUST be rejected with BUSY
	if _, err := mm.StartDownloadAsync(dir, "custom_url", slowSrv.URL, false); err == nil {
		t.Fatalf("I8 failed: expected concurrent StartDownloadAsync to fail with BUSY")
	}
	// Immediate CancelDownload MUST return true with zero race!
	if !mm.CancelDownload() {
		t.Fatalf("I8 failed: immediate CancelDownload returned false")
	}
}

func TestRound2B1OverlappingOuterWarnInnerBlockPreservesBlock(t *testing.T) {
	srv := NewServer(t.TempDir())
	en := true
	dis := false
	if err := srv.applyConfigure(ConfigurePayload{
		Enabled:      &en,
		MaskSecrets:  &en,
		MaskPersonal: &dis,
		Actions: map[string]string{
			"SECRET":  "warn",
			"API_KEY": "block",
		},
	}); err != nil {
		t.Fatalf("configure failed: %v", err)
	}

	// Build an OpenAI-style key dynamically so audit_repo never flags a literal secret.
	// "Authorization: Bearer <key>" triggers an outer SECRET (warn) overlapping inner API_KEY (block).
	dynKey := strings.Join([]string{"sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd"}, "-")
	text := "Authorization: Bearer " + dynKey
	res, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "sess-r2-b1",
		Items:     []ScanItem{{ID: "0", Text: text}},
	})
	if err != nil {
		t.Fatalf("scan_mask failed: %v", err)
	}
	foundBlockKind := false
	for _, k := range res.BlockedKinds {
		if k == "API_KEY" {
			foundBlockKind = true
			break
		}
	}
	if !foundBlockKind {
		t.Fatalf("Round2-B1 failed: inner API_KEY=block under outer SECRET=warn MUST block, got blockedKinds=%v hits=%+v", res.BlockedKinds, res.Hits)
	}
}

func TestRound2I3MixedPublicPrivateDNSRejected(t *testing.T) {
	specs, _ := makeSyntheticSpecs(t)
	mm := NewModelManager(t.TempDir())
	mm.specs = specs
	mm.lookupIPFn = func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{
			netip.MustParseAddr("93.184.216.34"),
			netip.MustParseAddr("10.20.30.40"),
		}, nil
	}
	u, err := validateHTTPURL("https://dual-homed.example.test/models")
	if err != nil {
		t.Fatalf("validateHTTPURL failed: %v", err)
	}
	if _, err := mm.buildPinnedDownloadClient(context.Background(), u, "custom_url"); err == nil || !strings.Contains(err.Error(), "mixed public and private") {
		t.Fatalf("Round2-I3 failed: mixed public+private DNS must be rejected outright, got err=%v", err)
	}

	// Even when allowPrivate=true (all-private initial host), mixed public+private DNS
	// MUST still be rejected on both CheckRedirect and DialContext!
	mmPriv := NewModelManager(t.TempDir())
	mmPriv.specs = specs
	mmPriv.lookupIPFn = func(_ context.Context, host string) ([]netip.Addr, error) {
		switch host {
		case "mirror.private.example":
			return []netip.Addr{netip.MustParseAddr("10.20.30.40")}, nil
		case "mixed-hop.example.test":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("10.20.30.41")}, nil
		case "mixed-dial.example.test":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("10.20.30.42")}, nil
		default:
			return nil, os.ErrNotExist
		}
	}
	privURL, _ := validateHTTPURL("https://mirror.private.example/models")
	privClient, err := mmPriv.buildPinnedDownloadClient(context.Background(), privURL, "custom_url")
	if err != nil {
		t.Fatalf("all-private custom_url client build failed: %v", err)
	}
	mixedRedirReq, _ := http.NewRequest(http.MethodGet, "https://mixed-hop.example.test/file", nil)
	if err := privClient.CheckRedirect(mixedRedirReq, []*http.Request{{}}); err == nil || !strings.Contains(err.Error(), "mixed public and private") {
		t.Fatalf("Round2-I3 failed: redirect to mixed public+private DNS must be blocked even with allowPrivate=true, got err=%v", err)
	}
	tr, ok := privClient.Transport.(*http.Transport)
	if !ok || tr.DialContext == nil {
		t.Fatal("expected *http.Transport with custom DialContext")
	}
	if _, err := tr.DialContext(context.Background(), "tcp", "mixed-dial.example.test:443"); err == nil || !strings.Contains(err.Error(), "mixed public and private") {
		t.Fatalf("Round2-I3 failed: dial to mixed public+private DNS must be blocked even with allowPrivate=true, got err=%v", err)
	}
}

type closeTrackingGuard struct {
	closed atomic.Bool
}

func (g *closeTrackingGuard) Find(_ string) []guard.Span { return nil }
func (g *closeTrackingGuard) Close()                     { g.closed.Store(true) }

func TestRound2I4LoadVerifiedModelRespectsCancelDuringLoadWindow(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)
	dir := t.TempDir()
	for _, spec := range specs {
		if err := os.WriteFile(filepath.Join(dir, spec.Name), payloads[spec.Name], 0o600); err != nil {
			t.Fatalf("write %s: %v", spec.Name, err)
		}
	}

	// 1. Pre-cancelled ctx MUST NOT invoke loadBytesFn or publish model
	var preCalls atomic.Int32
	mmPre := NewModelManager(dir)
	mmPre.specs = specs
	mmPre.loadBytesFn = func(_, _, _ []byte) (guardRunner, error) {
		preCalls.Add(1)
		return &closeTrackingGuard{}, nil
	}
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	if err := mmPre.loadVerifiedModel(cctx, dir); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if preCalls.Load() != 0 || mmPre.IsLoaded() {
		t.Fatalf("pre-cancelled loadVerifiedModel must not load or publish: calls=%d loaded=%v", preCalls.Load(), mmPre.IsLoaded())
	}

	// 2. Cancellation occurring DURING loadBytesFn MUST discard & Close() the loaded instance and NEVER publish m.loadedModel
	ctx, cancel := context.WithCancel(context.Background())
	tracker := &closeTrackingGuard{}
	mmRace := NewModelManager(dir)
	mmRace.specs = specs
	mmRace.loadBytesFn = func(_, _, _ []byte) (guardRunner, error) {
		cancel() // simulate CancelDownload firing while guard.LoadBytes is running
		return tracker, nil
	}
	if err := mmRace.loadVerifiedModel(ctx, dir); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled when cancelled during loadBytesFn, got %v", err)
	}
	if mmRace.IsLoaded() {
		t.Fatal("Round2-I4 failed: model must NOT be published after cancellation during load window")
	}
	if !tracker.closed.Load() {
		t.Fatal("Round2-I4 failed: discarded model instance must be Close()d on cancellation")
	}
}

func TestSkipModelBypassesLocalModelButRunsFullRules(t *testing.T) {
	modelDir := t.TempDir()
	srv := NewServer(modelDir)
	var mu sync.Mutex
	var modelSeen []string

	en := true
	if err := srv.applyConfigure(ConfigurePayload{
		Enabled:      &en,
		MaskSecrets:  &en,
		MaskPersonal: &en,
		Kinds:        map[string]bool{"PRIVATE_IP": true},
		Words:        []string{"ProjectNebula"},
		LocalModel: &LocalModelConfig{
			Enabled:   true,
			ModelDir:  modelDir,
			MinScore:  0.8,
			TimeoutMs: 2500,
		},
	}); err != nil {
		t.Fatalf("configure failed: %v", err)
	}

	// Install fake local model after configure so applyConfigure does not unload it.
	const targetName = "张明远"
	srv.models.mu.Lock()
	srv.models.loadedDir = modelDir
	srv.models.loadedModel = &fakeGuard{
		fn: func(text string) []guard.Span {
			mu.Lock()
			modelSeen = append(modelSeen, text)
			mu.Unlock()
			idx := strings.Index(text, targetName)
			if idx < 0 {
				return nil
			}
			return []guard.Span{{
				Start: idx,
				End:   idx + len(targetName),
				Label: "private_person",
				Score: 0.96,
			}}
		},
	}
	srv.models.mu.Unlock()

	dynKey := strings.Join([]string{"sk", "proj", "SkipModelRuleTestKey0123456789abcdef"}, "-")
	largeSystem := strings.Repeat("You are an engineering assistant following strict repository conventions.\n", 360) +
		"\n<available_skills>internal host 10.88.99.77 key=" + dynKey + " codename ProjectNebula</available_skills>"
	if len(largeSystem) < 25*1024 {
		t.Fatalf("expected >25KB system prompt, got %d bytes", len(largeSystem))
	}
	userMsg := "我叫张明远，请帮我检查这条配置。"

	res, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "sess-skip-model",
		Items: []ScanItem{
			{ID: "sys", Text: largeSystem, SkipModel: true},
			{ID: "usr", Text: userMsg, SkipModel: false},
		},
	})
	if err != nil {
		t.Fatalf("scan_mask failed: %v", err)
	}

	// 1. Model MUST only see the non-skipped user message, NEVER the 25KB system prompt.
	mu.Lock()
	seenCopy := append([]string(nil), modelSeen...)
	mu.Unlock()
	if len(seenCopy) != 1 || seenCopy[0] != userMsg {
		t.Fatalf("expected model to inspect ONLY userMsg, got %d call(s): %q", len(seenCopy), seenCopy)
	}

	// 2. rulesOnly MUST be false when model succeeded on non-skipped items.
	if res.RulesOnly {
		t.Fatalf("expected rulesOnly=false for mixed batch with loaded model, got true")
	}

	// 3. System prompt (skipModel=true) MUST STILL run 100% of Magpie rules (API key, PRIVATE_IP, custom word).
	sysOut := res.Items[0].Text
	if strings.Contains(sysOut, dynKey) {
		t.Fatalf("skipModel=true system item leaked API key")
	}
	if strings.Contains(sysOut, "10.88.99.77") {
		t.Fatalf("skipModel=true system item leaked PRIVATE_IP")
	}
	if strings.Contains(sysOut, "ProjectNebula") {
		t.Fatalf("skipModel=true system item leaked custom word")
	}

	// 4. User item MUST be masked by local model (by="model").
	usrOut := res.Items[1].Text
	if strings.Contains(usrOut, targetName) {
		t.Fatalf("user item leaked Chinese name: %q", usrOut)
	}
	sawModelHit := false
	for _, h := range res.Hits {
		if h.ItemID == "usr" && h.By == "model" {
			sawModelHit = true
			break
		}
	}
	if !sawModelHit {
		t.Fatalf("expected at least one by=model hit on usr item, got hits=%+v", res.Hits)
	}

	// 5. All-skipModel batch MUST NOT falsely report rulesOnly=true (even when model is not invoked).
	resSysOnly, err := srv.handleScanMask(context.Background(), ScanMaskPayload{
		SessionID: "sess-skip-only",
		Items:     []ScanItem{{ID: "sys0", Text: "token=" + dynKey, SkipModel: true}},
	})
	if err != nil {
		t.Fatalf("sys-only scan_mask failed: %v", err)
	}
	if resSysOnly.RulesOnly {
		t.Fatalf("all-skipModel batch must not be marked rulesOnly=true")
	}
	if strings.Contains(resSysOnly.Items[0].Text, dynKey) {
		t.Fatalf("all-skipModel batch leaked API key")
	}
}

func TestRound2I4ZipExtractAndInstallRespectCancellation(t *testing.T) {
	specs, payloads := makeSyntheticSpecs(t)

	// Build a valid zip archive containing all 3 synthetic model files
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	for _, spec := range specs {
		fw, err := zw.Create(spec.Name)
		if err != nil {
			t.Fatalf("zip create: %v", err)
		}
		if _, err := fw.Write(payloads[spec.Name]); err != nil {
			t.Fatalf("zip write: %v", err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	zipBytes := zipBuf.Bytes()

	// 1. extractZipVerified with already-cancelled ctx MUST abort immediately without installing any file
	dir1 := t.TempDir()
	zipFile := filepath.Join(dir1, "bundle.zip")
	if err := os.WriteFile(zipFile, zipBytes, 0o600); err != nil {
		t.Fatalf("write zip: %v", err)
	}
	dst1 := filepath.Join(dir1, "model")
	if err := os.MkdirAll(dst1, 0o700); err != nil {
		t.Fatalf("mkdir dst1: %v", err)
	}
	root1, err := os.OpenRoot(dst1)
	if err != nil {
		t.Fatalf("open root1: %v", err)
	}
	defer root1.Close()

	mm1 := NewModelManager(dst1)
	mm1.specs = specs
	cancelledCtx, cancel1 := context.WithCancel(context.Background())
	cancel1()
	if err := mm1.extractZipVerified(cancelledCtx, zipFile, root1); !errors.Is(err, context.Canceled) {
		t.Fatalf("Round2-I4 failed: expected context.Canceled during extractZipVerified, got %v", err)
	}
	for _, spec := range specs {
		if _, err := os.Stat(filepath.Join(dst1, spec.Name)); !os.IsNotExist(err) {
			t.Fatalf("Round2-I4 failed: cancelled zip extraction installed %s", spec.Name)
		}
	}

	// 2. Download(.zip, autoLoad=true) cancelled just as zip bytes finish MUST NOT install or load model
	dst2 := filepath.Join(t.TempDir(), "model2")
	var loadCalled atomic.Int32
	mm2 := NewModelManager(dst2)
	mm2.specs = specs
	mm2.allowLoopbackForTest = true
	mm2.loadBytesFn = func(_, _, _ []byte) (guardRunner, error) {
		loadCalled.Add(1)
		return &fakeGuard{}, nil
	}

	parentCtx, parentCancel := context.WithCancel(context.Background())
	zipSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(zipBytes)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		// Cancel download context as soon as the zip payload is sent (racing extraction/install)
		parentCancel()
	}))
	defer zipSrv.Close()

	st, err := mm2.Download(parentCtx, dst2, "custom_url", zipSrv.URL+"/astrlink-guard.zip", true)
	if err == nil {
		t.Fatalf("Round2-I4 failed: cancelled zip download must return error, got installed=%v", st.Installed)
	}
	if loadCalled.Load() != 0 {
		t.Fatalf("Round2-I4 failed: cancelled zip download must NOT invoke model loader, got %d calls", loadCalled.Load())
	}
	entries, _ := os.ReadDir(dst2)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("Round2-I4 failed: leaked temp file %q after cancellation", e.Name())
		}
	}
}

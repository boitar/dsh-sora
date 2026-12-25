package redacthelper

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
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
	mm.loadFn = func(dir string) (guardRunner, error) { return &fakeGuard{}, nil }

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
	mm.loadFn = func(dir string) (guardRunner, error) { return &fakeGuard{}, nil }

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

package redacthelper

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"runtime"
	"sort"
	"strings"
	"sync"

	"github.com/boitar/dsh-sora/internal/redact"
)

type liveConfig struct {
	enabled      bool
	maskSecrets  bool
	maskPersonal bool
	keepKeyForm  bool
	kinds        map[string]bool
	words        []string
	wordsAnyCase bool
	wordsWhole   bool
	rules        []redact.Rule
	actions      map[string]string
	allowList    []string
	allowHashes  map[string]struct{}
	hmacKey      []byte
	localModel   LocalModelConfig
}

func defaultLiveConfig() liveConfig {
	return liveConfig{
		enabled:      false,
		maskSecrets:  true,
		maskPersonal: false,
		keepKeyForm:  false,
		kinds:        map[string]bool{},
		wordsAnyCase: true,
		wordsWhole:   true,
		actions:      map[string]string{},
		allowHashes:  map[string]struct{}{},
		localModel: LocalModelConfig{
			Enabled:    false,
			SourceMode: "huggingface",
			MinScore:   0.8,
			TimeoutMs:  2500,
		},
	}
}

type sessionEntry struct {
	session *redact.Session
	lastSeq uint64
}

// Server dispatches multiplexed stdio JSON-lines requests for privacy masking
// and optional AstrLink Guard local model lifecycle management.
type Server struct {
	cfgMu sync.RWMutex
	cfg   liveConfig

	sessionsMu sync.Mutex
	sessions   map[string]*sessionEntry
	sessionSeq uint64

	models *ModelManager

	inflightMu  sync.Mutex
	inflight    map[string]context.CancelFunc
	inflightSem chan struct{}
}

// NewServer constructs a redact helper Server.
func NewServer(defaultModelDir string) *Server {
	return &Server{
		cfg:         defaultLiveConfig(),
		sessions:    make(map[string]*sessionEntry),
		models:      NewModelManager(defaultModelDir),
		inflight:    make(map[string]context.CancelFunc),
		inflightSem: make(chan struct{}, MaxInflightRequests),
	}
}

func mergeConfig(base liveConfig, p ConfigurePayload) (liveConfig, error) {
	out := base
	if p.Enabled != nil {
		out.enabled = *p.Enabled
	}
	if p.MaskSecrets != nil {
		out.maskSecrets = *p.MaskSecrets
	}
	if p.MaskPersonal != nil {
		out.maskPersonal = *p.MaskPersonal
	}
	if p.KeepKeyForm != nil {
		out.keepKeyForm = *p.KeepKeyForm
	}
	if p.Kinds != nil {
		kinds := make(map[string]bool, len(p.Kinds))
		for k, v := range p.Kinds {
			kinds[strings.ToLower(strings.TrimSpace(k))] = v
		}
		out.kinds = kinds
	}
	if p.Words != nil {
		words := make([]string, 0, len(p.Words))
		for _, w := range p.Words {
			if t := strings.TrimSpace(w); len(t) >= 1 {
				words = append(words, t)
			}
		}
		out.words = words
	}
	if p.WordsAnyCase != nil {
		out.wordsAnyCase = *p.WordsAnyCase
	}
	if p.WordsWhole != nil {
		out.wordsWhole = *p.WordsWhole
	}
	if p.Rules != nil {
		var rawRules []redact.Rule
		for _, r := range p.Rules {
			pat := strings.TrimSpace(r.Pattern)
			if pat == "" {
				continue
			}
			rr := redact.Rule{Kind: r.Kind}
			if strings.EqualFold(strings.TrimSpace(r.Mode), "prefix") {
				rr.Prefix = pat
			} else {
				rr.Regex = pat
			}
			rawRules = append(rawRules, rr)
		}
		checked, err := redact.CheckRules(rawRules)
		if err != nil {
			return base, protoErr(CodeInvalidRequest, "invalid custom rules: %v", err)
		}
		out.rules = checked
	}
	if p.Actions != nil {
		acts := make(map[string]string, len(p.Actions))
		for k, v := range p.Actions {
			nk := strings.ToUpper(strings.TrimSpace(k))
			nv := strings.ToLower(strings.TrimSpace(v))
			if nv == redact.Warn || nv == redact.Block {
				acts[nk] = nv
				if nk == "CUSTOM_WORD" {
					acts["TERM"] = nv
				} else if nk == "TERM" {
					acts["CUSTOM_WORD"] = nv
				}
			}
		}
		out.actions = acts
	}
	if p.AllowList != nil {
		allow := make([]string, 0, len(p.AllowList))
		for _, a := range p.AllowList {
			if t := strings.TrimSpace(a); t != "" {
				allow = append(allow, t)
			}
		}
		out.allowList = allow
	}
	if p.AllowHashes != nil {
		hashes := make(map[string]struct{}, len(p.AllowHashes))
		for _, h := range p.AllowHashes {
			if t := strings.ToLower(strings.TrimSpace(h)); t != "" {
				hashes[t] = struct{}{}
			}
		}
		out.allowHashes = hashes
	}
	if p.HMACKeyHex != "" {
		keyBytes, err := hex.DecodeString(strings.TrimSpace(p.HMACKeyHex))
		if err != nil || len(keyBytes) == 0 {
			return base, protoErr(CodeInvalidRequest, "invalid hmacKeyHex")
		}
		out.hmacKey = keyBytes
	}
	if p.LocalModel != nil {
		lm := *p.LocalModel
		if lm.SourceMode == "" {
			lm.SourceMode = "huggingface"
		}
		if lm.MinScore <= 0 {
			lm.MinScore = 0.8
		}
		if lm.MinScore < 0.5 {
			lm.MinScore = 0.5
		}
		if lm.MinScore > 0.95 {
			lm.MinScore = 0.95
		}
		if lm.TimeoutMs <= 0 {
			lm.TimeoutMs = 2500
		}
		if lm.TimeoutMs < 500 {
			lm.TimeoutMs = 500
		}
		if lm.TimeoutMs > 15000 {
			lm.TimeoutMs = 15000
		}
		out.localModel = lm
	}
	return out, nil
}

func (s *Server) snapshotConfig() liveConfig {
	s.cfgMu.RLock()
	defer s.cfgMu.RUnlock()
	return s.cfg
}

func (s *Server) getSession(sessionID string) *redact.Session {
	id := strings.TrimSpace(sessionID)
	if id == "" {
		id = "__default__"
	}
	s.sessionsMu.Lock()
	defer s.sessionsMu.Unlock()
	s.sessionSeq++
	if ent, ok := s.sessions[id]; ok {
		ent.lastSeq = s.sessionSeq
		return ent.session
	}
	if len(s.sessions) >= MaxSessions {
		var oldestID string
		var oldestSeq uint64
		for k, v := range s.sessions {
			if oldestID == "" || v.lastSeq < oldestSeq {
				oldestID = k
				oldestSeq = v.lastSeq
			}
		}
		if oldestID != "" {
			delete(s.sessions, oldestID)
		}
	}
	sess := redact.NewSession()
	s.sessions[id] = &sessionEntry{session: sess, lastSeq: s.sessionSeq}
	return sess
}

func (s *Server) resetSession(sessionID string) {
	id := strings.TrimSpace(sessionID)
	s.sessionsMu.Lock()
	defer s.sessionsMu.Unlock()
	if id == "" {
		for _, ent := range s.sessions {
			ent.session.Reset()
		}
		s.sessions = make(map[string]*sessionEntry)
		return
	}
	if ent, ok := s.sessions[id]; ok {
		ent.session.Reset()
		delete(s.sessions, id)
	}
}

func (s *Server) applyConfigure(p ConfigurePayload) error {
	s.cfgMu.Lock()
	next, err := mergeConfig(s.cfg, p)
	if err != nil {
		s.cfgMu.Unlock()
		return err
	}
	if strings.TrimSpace(next.localModel.ModelDir) != "" {
		if _, dirErr := s.models.CleanTargetDir(next.localModel.ModelDir); dirErr != nil {
			s.cfgMu.Unlock()
			return dirErr
		}
	}
	prevLM := s.cfg.localModel
	s.cfg = next
	s.cfgMu.Unlock()

	// Synchronize local model RAM state with configuration changes.
	if !next.localModel.Enabled {
		s.models.Unload()
	} else {
		if prevLM.ModelDir != next.localModel.ModelDir && s.models.IsLoaded() {
			s.models.Unload()
		}
		// Best-effort lazy hot-load if verified model files already exist on disk.
		_ = s.models.EnsureLoaded(next.localModel.ModelDir)
	}
	return nil
}

func (s *Server) handleScanMask(ctx context.Context, p ScanMaskPayload) (ScanMaskResult, error) {
	cfg := s.snapshotConfig()
	if p.ConfigOverride != nil {
		var err error
		cfg, err = mergeConfig(cfg, *p.ConfigOverride)
		if err != nil {
			return ScanMaskResult{}, err
		}
	}

	effectiveEnabled := cfg.enabled
	switch strings.ToLower(strings.TrimSpace(p.Override)) {
	case "on":
		effectiveEnabled = true
	case "off":
		effectiveEnabled = false
	}
	if p.Preview {
		effectiveEnabled = true
	}

	outItems := make([]ScanItem, len(p.Items))
	for i, item := range p.Items {
		outItems[i] = item
	}
	if !effectiveEnabled || len(p.Items) == 0 {
		return ScanMaskResult{
			Items:        outItems,
			Hits:         []ScanHit{},
			BlockedKinds: []string{},
			RulesOnly:    true,
			PhToRaw:      map[string]string{},
		}, nil
	}

	texts := make([]string, len(p.Items))
	needModelTexts := make(map[string]struct{}, len(p.Items))
	hasModelCandidate := false
	for i, item := range p.Items {
		texts[i] = item.Text
		if !item.SkipModel {
			hasModelCandidate = true
			if len(item.Text) >= 3 {
				needModelTexts[item.Text] = struct{}{}
			}
		}
	}

	// rulesOnly is true ONLY when the local model is disabled OR at least one
	// non-skipped (!SkipModel) item degraded to rules because the model was
	// unavailable, busy, or timed out. SkipModel items (e.g. system prompts)
	// intentionally bypass CPU ONNX inference while still running 100% of
	// Magpie rules, and MUST NOT cause the request to be marked rulesOnly=true.
	rulesOnly := true
	var modelFn redact.Model
	if cfg.localModel.Enabled {
		if !hasModelCandidate {
			rulesOnly = false
		} else {
			if !s.models.IsLoaded() {
				_ = s.models.EnsureLoaded(cfg.localModel.ModelDir)
			}
			if s.models.IsLoaded() {
				rulesOnly = false
				minScore := cfg.localModel.MinScore
				timeoutMs := cfg.localModel.TimeoutMs
				modelFn = func(ask []string) [][]redact.Found {
					out := make([][]redact.Found, len(ask))
					filtered := make([]string, 0, len(ask))
					origIdx := make([]int, 0, len(ask))
					for i, t := range ask {
						if _, ok := needModelTexts[t]; ok {
							filtered = append(filtered, t)
							origIdx = append(origIdx, i)
						}
					}
					if len(filtered) == 0 {
						return out
					}
					res, fellBack := s.models.FindWithTimeout(ctx, filtered, minScore, timeoutMs)
					if fellBack {
						rulesOnly = true
						return out
					}
					for j, idx := range origIdx {
						if j < len(res) {
							out[idx] = res[j]
						}
					}
					return out
				}
			}
		}
	}

	opts := redact.Options{
		Secrets:         cfg.maskSecrets,
		Personal:        cfg.maskPersonal,
		Words:           cfg.words,
		WordsAnyCase:    cfg.wordsAnyCase,
		WordsWhole:      cfg.wordsWhole,
		Rules:           cfg.rules,
		Kinds:           cfg.kinds,
		Shape:           cfg.keepKeyForm,
		Actions:         cfg.actions,
		Allow:           cfg.allowList,
		AllowHashes:     cfg.allowHashes,
		AllowHashKey:    cfg.hmacKey,
		Model:           modelFn,
		MinScore:        cfg.localModel.MinScore,
		NamesByModel:    modelFn != nil,
		WarnMasks:       true,
		WordKind:        "CUSTOM_WORD",
		AllowShortWords: true,
	}

	var (
		maskedTexts []string
		sessionHits []redact.SessionHit
		phToRaw     map[string]string
	)
	if p.Preview {
		ephemeral := redact.NewSession()
		maskedTexts, sessionHits = ephemeral.PreviewTexts(texts, opts)
		phToRaw = map[string]string{}
	} else {
		sess := s.getSession(p.SessionID)
		maskedTexts, sessionHits, phToRaw = sess.MaskTexts(texts, opts)
	}

	for i := range outItems {
		outItems[i].Text = maskedTexts[i]
	}

	hits := make([]ScanHit, 0, len(sessionHits))
	blockedSet := make(map[string]struct{})
	for _, h := range sessionHits {
		normKind := h.Kind
		if normKind == "TERM" {
			normKind = "CUSTOM_WORD"
		}
		act := h.Action
		if act == "" {
			act = "mask"
		}
		if act == redact.Block {
			blockedSet[normKind] = struct{}{}
		}
		itemID := ""
		if h.ItemIndex >= 0 && h.ItemIndex < len(p.Items) {
			itemID = p.Items[h.ItemIndex].ID
		}
		hits = append(hits, ScanHit{
			ItemID:      itemID,
			Kind:        normKind,
			Placeholder: h.Placeholder,
			Shape:       h.Shape,
			By:          h.By,
			Action:      act,
			Head:        h.Head,
			Len:         h.Len,
		})
	}
	blockedKinds := make([]string, 0, len(blockedSet))
	for k := range blockedSet {
		blockedKinds = append(blockedKinds, k)
	}
	sort.Strings(blockedKinds)

	return ScanMaskResult{
		Items:        outItems,
		Hits:         hits,
		BlockedKinds: blockedKinds,
		RulesOnly:    rulesOnly,
		PhToRaw:      phToRaw,
	}, nil
}

// Handle executes one RPC request synchronously under ctx.
func (s *Server) Handle(ctx context.Context, req Request) Response {
	switch req.Op {
	case "ping":
		cfg := s.snapshotConfig()
		return Response{
			ID: req.ID,
			OK: true,
			Data: PingResult{
				Pong:        true,
				Version:     HelperVersion,
				Platform:    runtime.GOOS,
				Arch:        runtime.GOARCH,
				ModelLoaded: s.models.IsLoaded(),
				ModelDir:    s.models.resolveDir(cfg.localModel.ModelDir),
			},
		}

	case "configure":
		var p ConfigurePayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &p); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode configure payload: %v", err))
			}
		}
		if err := s.applyConfigure(p); err != nil {
			return errorResponse(req.ID, err)
		}
		cfg := s.snapshotConfig()
		return Response{
			ID: req.ID,
			OK: true,
			Data: PingResult{
				Pong:        true,
				Version:     HelperVersion,
				Platform:    runtime.GOOS,
				Arch:        runtime.GOARCH,
				ModelLoaded: s.models.IsLoaded(),
				ModelDir:    s.models.resolveDir(cfg.localModel.ModelDir),
			},
		}

	case "scan_mask":
		var p ScanMaskPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &p); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode scan_mask payload: %v", err))
			}
		}
		res, err := s.handleScanMask(ctx, p)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: res}

	case "session_reset":
		var p SessionResetPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &p); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode session_reset payload: %v", err))
			}
		}
		s.resetSession(p.SessionID)
		return Response{ID: req.ID, OK: true, Data: map[string]any{"reset": true}}

	case "model_status":
		var p ModelStatusPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &p); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode model_status payload: %v", err))
			}
		}
		dir := p.ModelDir
		if dir == "" {
			dir = s.snapshotConfig().localModel.ModelDir
		}
		if _, err := s.models.CleanTargetDir(dir); err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: s.models.Status(dir)}

	case "model_download":
		var p ModelDownloadPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &p); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode model_download payload: %v", err))
			}
		}
		cfg := s.snapshotConfig()
		dir := p.ModelDir
		if dir == "" {
			dir = cfg.localModel.ModelDir
		}
		if _, err := s.models.CleanTargetDir(dir); err != nil {
			return errorResponse(req.ID, err)
		}
		srcMode := p.SourceMode
		if srcMode == "" {
			srcMode = cfg.localModel.SourceMode
		}
		customURL := p.CustomBaseURL
		if customURL == "" {
			customURL = cfg.localModel.CustomBaseURL
		}
		if p.Async {
			st, err := s.models.StartDownloadAsync(dir, srcMode, customURL, cfg.localModel.Enabled)
			if err != nil {
				return errorResponse(req.ID, err)
			}
			return Response{
				ID: req.ID,
				OK: true,
				Data: map[string]any{
					"started": true,
					"status":  st,
				},
			}
		}
		st, err := s.models.Download(ctx, dir, srcMode, customURL, cfg.localModel.Enabled)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: st}

	case "model_cancel":
		cancelled := s.models.CancelDownload()
		dir := s.snapshotConfig().localModel.ModelDir
		return Response{
			ID: req.ID,
			OK: true,
			Data: map[string]any{
				"cancelled": cancelled,
				"status":    s.models.Status(dir),
			},
		}

	case "model_import":
		var p ModelImportPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &p); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode model_import payload: %v", err))
			}
		}
		cfg := s.snapshotConfig()
		dir := p.ModelDir
		if dir == "" {
			dir = cfg.localModel.ModelDir
		}
		st, err := s.models.Import(p.SourcePath, dir, cfg.localModel.Enabled)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: st}

	case "model_delete":
		var p ModelDeletePayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &p); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode model_delete payload: %v", err))
			}
		}
		dir := p.ModelDir
		if dir == "" {
			dir = s.snapshotConfig().localModel.ModelDir
		}
		st, err := s.models.Delete(dir)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: st}

	default:
		return errorResponse(req.ID, protoErr(CodeInvalidRequest, "unsupported op %q", req.Op))
	}
}

func errorResponse(id string, err error) Response {
	var pe *ProtoError
	if errors.As(err, &pe) {
		return Response{
			ID: id,
			OK: false,
			Error: &ErrorPayload{
				Code:    pe.Code,
				Message: pe.Message,
			},
		}
	}
	return Response{
		ID: id,
		OK: false,
		Error: &ErrorPayload{
			Code:    CodeIOError,
			Message: err.Error(),
		},
	}
}

func (s *Server) registerInflight(id string, cancel context.CancelFunc) error {
	if id == "" || len(id) > MaxRequestIDLen {
		return protoErr(CodeInvalidRequest, "request id must be 1..%d bytes", MaxRequestIDLen)
	}
	s.inflightMu.Lock()
	defer s.inflightMu.Unlock()
	if _, exists := s.inflight[id]; exists {
		return protoErr(CodeDuplicateID, "duplicate in-flight request id %q", id)
	}
	s.inflight[id] = cancel
	return nil
}

func (s *Server) unregisterInflight(id string) {
	s.inflightMu.Lock()
	delete(s.inflight, id)
	s.inflightMu.Unlock()
}

func (s *Server) cancelAllInflight() {
	s.inflightMu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.inflight))
	for _, fn := range s.inflight {
		if fn != nil {
			cancels = append(cancels, fn)
		}
	}
	s.inflightMu.Unlock()
	for _, fn := range cancels {
		fn()
	}
}

// ServeLoop runs the multiplexed stdio JSON-lines dispatch loop until stdin EOF.
func (s *Server) ServeLoop(stdin io.Reader, stdout io.Writer) error {
	rootCtx, cancelRoot := context.WithCancel(context.Background())
	defer cancelRoot()

	reader := bufio.NewReaderSize(stdin, 64*1024)
	writer := &syncFrameWriter{w: stdout}

	var (
		wg       sync.WaitGroup
		writeMu  sync.Mutex
		writeErr error
	)
	recordWriteErr := func(err error) {
		if err == nil {
			return
		}
		writeMu.Lock()
		if writeErr == nil {
			writeErr = err
		}
		writeMu.Unlock()
		cancelRoot()
	}

	var loopErr error
	for {
		line, err := readLineBounded(reader, MaxFrameBytes)
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			if errors.Is(err, errFrameTooLarge) {
				if werr := writer.Write(Response{
					OK:    false,
					Error: &ErrorPayload{Code: CodeFrameTooLarge, Message: fmt.Sprintf("request frame exceeds %d bytes", MaxFrameBytes)},
				}); werr != nil {
					recordWriteErr(werr)
					break
				}
				continue
			}
			loopErr = err
			break
		}
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			if werr := writer.Write(Response{
				OK:    false,
				Error: &ErrorPayload{Code: CodeInvalidRequest, Message: fmt.Sprintf("invalid JSON request: %v", err)},
			}); werr != nil {
				recordWriteErr(werr)
				break
			}
			continue
		}
		if req.ID == "" || len(req.ID) > MaxRequestIDLen {
			if werr := writer.Write(errorResponse("", protoErr(CodeInvalidRequest, "request id must be 1..%d bytes", MaxRequestIDLen))); werr != nil {
				recordWriteErr(werr)
				break
			}
			continue
		}

		// Handle model_cancel and model_status immediately without blocking behind long downloads.
		if req.Op == "model_cancel" || req.Op == "model_status" {
			wg.Add(1)
			go func(r Request) {
				defer wg.Done()
				resp := s.Handle(rootCtx, r)
				if rootCtx.Err() != nil {
					return
				}
				if werr := writer.Write(resp); werr != nil && rootCtx.Err() == nil {
					recordWriteErr(werr)
				}
			}(req)
			continue
		}

		select {
		case s.inflightSem <- struct{}{}:
		default:
			if werr := writer.Write(errorResponse(req.ID, protoErr(CodeBusy, "helper reached maximum of %d concurrent in-flight requests", MaxInflightRequests))); werr != nil {
				recordWriteErr(werr)
				break
			}
			continue
		}

		reqCtx, reqCancel := context.WithCancel(rootCtx)
		if regErr := s.registerInflight(req.ID, reqCancel); regErr != nil {
			reqCancel()
			<-s.inflightSem
			if werr := writer.Write(errorResponse(req.ID, regErr)); werr != nil {
				recordWriteErr(werr)
				break
			}
			continue
		}

		wg.Add(1)
		go func(r Request, c context.Context, cancel context.CancelFunc) {
			defer wg.Done()
			defer func() { <-s.inflightSem }()
			defer cancel()
			defer s.unregisterInflight(r.ID)

			resp := s.Handle(c, r)
			if rootCtx.Err() != nil {
				return
			}
			if werr := writer.Write(resp); werr != nil && rootCtx.Err() == nil {
				recordWriteErr(werr)
			}
		}(req, reqCtx, reqCancel)
	}

	cancelRoot()
	s.models.CancelDownload()
	s.cancelAllInflight()
	wg.Wait()
	s.models.Unload()

	if loopErr != nil {
		return loopErr
	}
	writeMu.Lock()
	defer writeMu.Unlock()
	return writeErr
}

// RunHelper is the CLI entrypoint for `dsh-sora --internal-redact-helper`.
func RunHelper(args []string, stdin io.Reader, stdout io.Writer) int {
	fs := flag.NewFlagSet("internal-redact-helper", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	modelDir := fs.String("model-dir", "", "default directory for optional AstrLink Guard model files")
	if err := fs.Parse(args); err != nil {
		fw := &syncFrameWriter{w: stdout}
		_ = fw.Write(Response{
			OK:    false,
			Error: &ErrorPayload{Code: CodeInvalidRequest, Message: fmt.Sprintf("parse redact helper flags: %v", err)},
		})
		return 2
	}
	srv := NewServer(*modelDir)
	if err := srv.ServeLoop(stdin, stdout); err != nil {
		return 1
	}
	return 0
}

package turbo

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
)

// HelperVersion identifies the internal Go turbo helper protocol version.
const HelperVersion = "2.1.0"

// ServerOptions configures a turbo Helper Server instance.
type ServerOptions struct {
	CacheMaxMB  int
	MaxParallel int
}

// PingResult reports runtime platform metadata, concurrency defaults, and cache stats.
type PingResult struct {
	Pong             bool       `json:"pong"`
	Version          string     `json:"version"`
	Platform         string     `json:"platform"`
	Arch             string     `json:"arch"`
	NumCPU           int        `json:"numCpu"`
	DefaultWorkers   int        `json:"defaultWorkers"`
	MaxWorkers       int        `json:"maxWorkers"`
	ConfigGeneration int64      `json:"configGeneration"`
	Cache            CacheStats `json:"cache"`
}

// ConfigurePayload hot-updates cacheMaxMb / maxParallel guarded by monotonic generation (I08).
type ConfigurePayload struct {
	Generation  int64 `json:"generation,omitempty"`
	CacheMaxMB  *int  `json:"cacheMaxMb,omitempty"`
	MaxParallel *int  `json:"maxParallel,omitempty"`
}

// CancelPayload cancels an in-flight request by its original request ID.
type CancelPayload struct {
	TargetID string `json:"targetId"`
}

// CancelResult reports whether an active task matched targetId.
type CancelResult struct {
	TargetID  string `json:"targetId"`
	Cancelled bool   `json:"cancelled"`
}

// Server dispatches multiplexed JSON-lines requests concurrently, enforces
// global in-flight & worker concurrency caps, rejects duplicate request IDs,
// and tracks per-request cancellation tokens.
type Server struct {
	configMu       sync.Mutex
	configGen      int64
	defaultWorkers int
	workers        *workerGate
	cache          *FileCache

	inflightMu  sync.Mutex
	inflight    map[string]context.CancelFunc
	inflightSem chan struct{}
	cancelSem   chan struct{}
}

// NewServer constructs a turbo Server with VDI-safe defaults and global caps.
func NewServer(opts ServerOptions) *Server {
	cacheMB := opts.CacheMaxMB
	if cacheMB < 0 {
		cacheMB = DefaultCacheMaxMB
	}
	w := clampWorkers(opts.MaxParallel)
	return &Server{
		configGen:      1,
		defaultWorkers: w,
		workers:        newWorkerGate(w),
		cache:          NewFileCache(cacheMB),
		inflight:       make(map[string]context.CancelFunc),
		inflightSem:    make(chan struct{}, MaxInflightRequests),
		cancelSem:      make(chan struct{}, MaxInflightCancels),
	}
}

func (s *Server) applyLiveConfig(p ConfigurePayload) (int64, error) {
	s.configMu.Lock()
	defer s.configMu.Unlock()

	mutates := p.CacheMaxMB != nil || p.MaxParallel != nil
	if !mutates {
		return s.configGen, nil
	}

	// Reject un-generationed mutations once monotonic generations are active (R2-I08).
	if s.configGen > 0 && p.Generation <= 0 {
		return s.configGen, protoErr(
			CodeInvalidRequest,
			"configuration mutation requires generation >= %d (got %d)",
			s.configGen,
			p.Generation,
		)
	}
	if p.Generation < 0 {
		return s.configGen, protoErr(CodeInvalidRequest, "configuration generation must be non-negative")
	}
	if p.Generation > 0 && p.Generation < s.configGen {
		// Ignore stale out-of-order generation updates (I08).
		return s.configGen, nil
	}
	if p.Generation > s.configGen {
		s.configGen = p.Generation
	}
	if p.CacheMaxMB != nil {
		s.cache.SetMaxMB(*p.CacheMaxMB)
	}
	if p.MaxParallel != nil {
		clamped := clampWorkers(*p.MaxParallel)
		s.defaultWorkers = clamped
		s.workers.SetLimit(clamped)
	}
	return s.configGen, nil
}

func (s *Server) resolveWorkers(requested int) int {
	s.configMu.Lock()
	maxAllowed := s.defaultWorkers
	s.configMu.Unlock()
	if requested > 0 {
		clamped := clampWorkers(requested)
		if clamped < maxAllowed {
			return clamped
		}
	}
	return maxAllowed
}

func (s *Server) snapshotConfig() (workers int, gen int64) {
	s.configMu.Lock()
	defer s.configMu.Unlock()
	return s.defaultWorkers, s.configGen
}

// registerInflightAtomically validates non-empty/bounded ID and atomically
// reserves the ID in inflight map, rejecting duplicate active IDs (I12).
func (s *Server) registerInflightAtomically(id string, cancel context.CancelFunc) error {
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
	if id == "" {
		return
	}
	s.inflightMu.Lock()
	delete(s.inflight, id)
	s.inflightMu.Unlock()
}

func (s *Server) cancelInflight(targetID string) bool {
	if targetID == "" {
		return false
	}
	s.inflightMu.Lock()
	cancel, ok := s.inflight[targetID]
	s.inflightMu.Unlock()
	if ok && cancel != nil {
		cancel()
		return true
	}
	return false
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

// Handle executes one Request synchronously under ctx and returns a Response.
func (s *Server) Handle(ctx context.Context, req Request) Response {
	switch req.Op {
	case "ping", "configure":
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			var opts ConfigurePayload
			if err := json.Unmarshal(req.Payload, &opts); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode %s payload: %v", req.Op, err))
			}
			if _, err := s.applyLiveConfig(opts); err != nil {
				return errorResponse(req.ID, err)
			}
		}
		dw, gen := s.snapshotConfig()
		return Response{
			ID: req.ID,
			OK: true,
			Data: PingResult{
				Pong:             true,
				Version:          HelperVersion,
				Platform:         runtime.GOOS,
				Arch:             runtime.GOARCH,
				NumCPU:           runtime.NumCPU(),
				DefaultWorkers:   dw,
				MaxWorkers:       MaxWorkers,
				ConfigGeneration: gen,
				Cache:            s.cache.Stats(),
			},
		}

	case "cancel":
		var payload CancelPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &payload); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode cancel payload: %v", err))
			}
		}
		cancelled := s.cancelInflight(strings.TrimSpace(payload.TargetID))
		return Response{
			ID:   req.ID,
			OK:   true,
			Data: CancelResult{TargetID: payload.TargetID, Cancelled: cancelled},
		}

	case "scan":
		var payload ScanPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &payload); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode scan payload: %v", err))
			}
		}
		res, err := s.handleScan(ctx, req.WorkspaceRoot, payload)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: res}

	case "search":
		var payload SearchPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &payload); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode search payload: %v", err))
			}
		}
		res, err := s.handleSearch(ctx, req.WorkspaceRoot, payload)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: res}

	case "read_slices":
		var payload ReadSlicesPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &payload); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode read_slices payload: %v", err))
			}
		}
		res, err := s.handleReadSlices(ctx, req.WorkspaceRoot, payload)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: res}

	case "outline":
		var payload OutlinePayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &payload); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode outline payload: %v", err))
			}
		}
		res, err := s.handleOutline(ctx, req.WorkspaceRoot, payload)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: res}

	case "exec":
		var payload ExecPayload
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			if err := json.Unmarshal(req.Payload, &payload); err != nil {
				return errorResponse(req.ID, protoErr(CodeInvalidRequest, "decode exec payload: %v", err))
			}
		}
		res, err := s.handleExec(ctx, req.WorkspaceRoot, payload)
		if err != nil {
			return errorResponse(req.ID, err)
		}
		return Response{ID: req.ID, OK: true, Data: res}

	default:
		return errorResponse(req.ID, protoErr(CodeInvalidRequest, "unsupported op %q", req.Op))
	}
}

func errorResponse(id string, err error) Response {
	mapped := mapRootFSErr(err)
	var pe *ProtoError
	if errors.As(mapped, &pe) {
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

// ServeLoop runs the multiplexed stdio JSON-lines dispatch loop.
// Multiple requests may run concurrently up to MaxInflightRequests; cancel
// requests preempt immediately on a bounded high-priority lane; stdin EOF
// immediately cancels every in-flight task and aborts stalled writes to guarantee
// deadlock-free teardown (R2-I09).
func (s *Server) ServeLoop(stdin io.Reader, stdout io.Writer) error {
	rootCtx, cancelRoot := context.WithCancel(context.Background())
	defer cancelRoot()

	reader := bufio.NewReaderSize(stdin, 64*1024)
	writer := newFrameWriter(stdout)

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
		writer.Abort(err)
		cancelRoot()
	}

	var loopErr error
readLoop:
	for {
		line, err := readLineBounded(reader, MaxFrameBytes)
		if err != nil {
			if errors.Is(err, io.EOF) {
				break readLoop
			}
			if errors.Is(err, errFrameTooLarge) {
				if !writer.TryEnqueuePriority(Response{
					OK: false,
					Error: &ErrorPayload{
						Code:    CodeFrameTooLarge,
						Message: fmt.Sprintf("request frame exceeds %d bytes", MaxFrameBytes),
					},
				}) {
					recordWriteErr(io.ErrClosedPipe)
					break readLoop
				}
				continue
			}
			loopErr = err
			break readLoop
		}
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}

		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			if !writer.TryEnqueuePriority(Response{
				OK: false,
				Error: &ErrorPayload{
					Code:    CodeInvalidRequest,
					Message: fmt.Sprintf("invalid JSON request: %v", err),
				},
			}) {
				recordWriteErr(io.ErrClosedPipe)
				break readLoop
			}
			continue
		}

		// Validate non-empty bounded request ID for every frame; NEVER echo oversized IDs (I12, I02).
		if req.ID == "" || len(req.ID) > MaxRequestIDLen {
			if !writer.TryEnqueuePriority(errorResponse(
				"",
				protoErr(CodeInvalidRequest, "request id must be 1..%d bytes", MaxRequestIDLen),
			)) {
				recordWriteErr(io.ErrClosedPipe)
				break readLoop
			}
			continue
		}

		// Handle cancel immediately without consuming regular inflight slots,
		// while bounding concurrent cancel reply goroutines and never blocking readLoop (R2-I09, Blocking-06).
		if req.Op == "cancel" {
			resp := s.Handle(rootCtx, req)
			select {
			case s.cancelSem <- struct{}{}:
				wg.Add(1)
				go func(r Response) {
					defer wg.Done()
					defer func() { <-s.cancelSem }()
					if rootCtx.Err() != nil {
						return
					}
					if werr := writer.WritePriorityContext(rootCtx, r); werr != nil && rootCtx.Err() == nil {
						recordWriteErr(werr)
					}
				}(resp)
			default:
				// Cancel itself was already triggered synchronously above; if >32 cancel
				// replies are already backed up, enqueue busy non-blockingly on priority lane.
				if !writer.TryEnqueuePriority(errorResponse(
					req.ID,
					protoErr(CodeBusy, "cancel reply queue saturated (%d pending)", MaxInflightCancels),
				)) {
					recordWriteErr(io.ErrClosedPipe)
					break readLoop
				}
			}
			continue
		}

		// Enforce global in-flight cap non-blockingly so helper stays responsive to cancel (B07/R2-I09/Blocking-06).
		select {
		case s.inflightSem <- struct{}{}:
		default:
			if !writer.TryEnqueuePriority(errorResponse(
				req.ID,
				protoErr(CodeBusy, "helper reached maximum of %d concurrent in-flight requests", MaxInflightRequests),
			)) {
				recordWriteErr(io.ErrClosedPipe)
				break readLoop
			}
			continue
		}

		reqCtx, reqCancel := context.WithCancel(rootCtx)
		if regErr := s.registerInflightAtomically(req.ID, reqCancel); regErr != nil {
			reqCancel()
			<-s.inflightSem
			if !writer.TryEnqueuePriority(errorResponse(req.ID, regErr)) {
				recordWriteErr(io.ErrClosedPipe)
				break readLoop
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
			if werr := writer.WriteContext(rootCtx, resp); werr != nil && rootCtx.Err() == nil {
				recordWriteErr(werr)
			}
		}(req, reqCtx, reqCancel)
	}

	// Stdin reached EOF or failed: cancel all in-flight tasks and abort any
	// stalled stdout writes BEFORE waiting so teardown never deadlocks (R2-I09).
	cancelRoot()
	s.cancelAllInflight()
	writer.Abort(io.ErrClosedPipe)
	wg.Wait()
	writer.Close()

	if loopErr != nil {
		return loopErr
	}
	writeMu.Lock()
	defer writeMu.Unlock()
	return writeErr
}

// RunHelper is the CLI entrypoint for `dsh-sora --internal-turbo-helper`.
// Exits with code 0 when stdin closes (EOF) after cancelling all in-flight work.
func RunHelper(args []string, stdin io.Reader, stdout io.Writer) int {
	fs := flag.NewFlagSet("internal-turbo-helper", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		cacheMB     = fs.Int("cache-mb", DefaultCacheMaxMB, "maximum LRU cache size in MiB (0..32)")
		maxParallel = fs.Int("max-parallel", DefaultWorkers(), "default worker concurrency (1..8)")
	)
	if err := fs.Parse(args); err != nil {
		// Bounded startup error frame write: never hang on a blocked stdout pipe (I03).
		encoded, encErr := encodeFrame(Response{
			OK: false,
			Error: &ErrorPayload{
				Code:    CodeInvalidRequest,
				Message: fmt.Sprintf("parse turbo helper flags: %v", err),
			},
		})
		if encErr == nil {
			written := make(chan struct{})
			go func() {
				_, _ = stdout.Write(encoded)
				close(written)
			}()
			select {
			case <-written:
			case <-time.After(150 * time.Millisecond):
				if dl, ok := stdout.(interface{ SetWriteDeadline(time.Time) error }); ok {
					_ = dl.SetWriteDeadline(time.Now())
				}
				if c, ok := stdout.(io.Closer); ok && stdout != os.Stdout && stdout != os.Stderr {
					_ = c.Close()
				}
			}
		}
		return 2
	}

	srv := NewServer(ServerOptions{
		CacheMaxMB:  *cacheMB,
		MaxParallel: *maxParallel,
	})
	if err := srv.ServeLoop(stdin, stdout); err != nil {
		return 1
	}
	return 0
}

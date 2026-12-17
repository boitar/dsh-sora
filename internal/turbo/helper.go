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
	"runtime"
	"strings"
	"sync"
)

// HelperVersion identifies the internal Go turbo helper protocol version.
const HelperVersion = "2.0.0"

// ServerOptions configures a turbo Helper Server instance.
type ServerOptions struct {
	CacheMaxMB  int
	MaxParallel int
}

// PingResult reports runtime platform metadata, concurrency defaults, and cache stats.
type PingResult struct {
	Pong           bool       `json:"pong"`
	Version        string     `json:"version"`
	Platform       string     `json:"platform"`
	Arch           string     `json:"arch"`
	NumCPU         int        `json:"numCpu"`
	DefaultWorkers int        `json:"defaultWorkers"`
	MaxWorkers     int        `json:"maxWorkers"`
	Cache          CacheStats `json:"cache"`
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

// Server dispatches multiplexed JSON-lines requests concurrently and tracks
// per-request cancellation tokens.
type Server struct {
	defaultWorkers int
	cache          *FileCache

	inflightMu sync.Mutex
	inflight   map[string]context.CancelFunc
}

// NewServer constructs a turbo Server with VDI-safe defaults.
func NewServer(opts ServerOptions) *Server {
	cacheMB := opts.CacheMaxMB
	if cacheMB < 0 {
		cacheMB = DefaultCacheMaxMB
	}
	return &Server{
		defaultWorkers: clampWorkers(opts.MaxParallel),
		cache:          NewFileCache(cacheMB),
		inflight:       make(map[string]context.CancelFunc),
	}
}

func (s *Server) resolveWorkers(requested int) int {
	if requested > 0 {
		return clampWorkers(requested)
	}
	return s.defaultWorkers
}

func (s *Server) registerInflight(id string, cancel context.CancelFunc) {
	if id == "" {
		return
	}
	s.inflightMu.Lock()
	s.inflight[id] = cancel
	s.inflightMu.Unlock()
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
	case "ping":
		// Optionally allow callers to hot-tune cacheMaxMb via ping payload.
		if len(bytes.TrimSpace(req.Payload)) > 0 {
			var opts struct {
				CacheMaxMB *int `json:"cacheMaxMb"`
			}
			if err := json.Unmarshal(req.Payload, &opts); err == nil && opts.CacheMaxMB != nil {
				s.cache.SetMaxMB(*opts.CacheMaxMB)
			}
		}
		return Response{
			ID: req.ID,
			OK: true,
			Data: PingResult{
				Pong:           true,
				Version:        HelperVersion,
				Platform:       runtime.GOOS,
				Arch:           runtime.GOARCH,
				NumCPU:         runtime.NumCPU(),
				DefaultWorkers: s.defaultWorkers,
				MaxWorkers:     MaxWorkers,
				Cache:          s.cache.Stats(),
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
// Multiple requests may run concurrently; cancel requests execute immediately;
// stdin EOF immediately cancels every in-flight task and waits for clean teardown.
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
					OK: false,
					Error: &ErrorPayload{
						Code:    CodeFrameTooLarge,
						Message: fmt.Sprintf("request frame exceeds %d bytes", MaxFrameBytes),
					},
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
				OK: false,
				Error: &ErrorPayload{
					Code:    CodeInvalidRequest,
					Message: fmt.Sprintf("invalid JSON request: %v", err),
				},
			}); werr != nil {
				recordWriteErr(werr)
				break
			}
			continue
		}

		// Handle cancel inline on the reader loop so it can preempt heavy work immediately.
		if req.Op == "cancel" {
			resp := s.Handle(rootCtx, req)
			if werr := writer.Write(resp); werr != nil {
				recordWriteErr(werr)
				break
			}
			continue
		}

		reqCtx, reqCancel := context.WithCancel(rootCtx)
		s.registerInflight(req.ID, reqCancel)

		wg.Add(1)
		go func(r Request, c context.Context, cancel context.CancelFunc) {
			defer wg.Done()
			defer cancel()
			defer s.unregisterInflight(r.ID)

			resp := s.Handle(c, r)
			if rootCtx.Err() != nil {
				// Stdin already closed or stdout failed; avoid blocking on dead stdout.
				return
			}
			if werr := writer.Write(resp); werr != nil {
				recordWriteErr(werr)
			}
		}(req, reqCtx, reqCancel)
	}

	// Stdin reached EOF or failed: cancel all in-flight tasks immediately and wait
	// for every goroutine and child process tree to clean up before exiting.
	cancelRoot()
	s.cancelAllInflight()
	wg.Wait()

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
		fw := newFrameWriter(stdout)
		_ = fw.Write(Response{
			OK: false,
			Error: &ErrorPayload{
				Code:    CodeInvalidRequest,
				Message: fmt.Sprintf("parse turbo helper flags: %v", err),
			},
		})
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

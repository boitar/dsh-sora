package turbo

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	// MaxFrameBytes bounds a single JSON-lines request or response frame (16 MiB).
	MaxFrameBytes = 16 * 1024 * 1024
	// MaxRequestIDLen bounds request ID length to prevent memory abuse.
	MaxRequestIDLen = 128
	// MaxInflightRequests bounds concurrent non-cancel requests in ServeLoop.
	MaxInflightRequests = 16
	// MaxInflightCancels bounds concurrent cancel response dispatches in ServeLoop (R2-I09).
	MaxInflightCancels = 32
	// MaxWalkDirs caps total directories enqueued/visited during scan/search/outline (R2-B05).
	MaxWalkDirs = 50_000
	// DefaultCacheMaxMB is the default LRU file content cache ceiling in MiB.
	DefaultCacheMaxMB = 16
	// MaxCacheMaxMB is the hard upper bound for LRU file content cache in MiB.
	MaxCacheMaxMB = 32
	// MaxCacheEntries bounds total entries in the LRU cache even for tiny/empty files.
	MaxCacheEntries = 4096
	// MinWorkers is the minimum VDI-friendly worker count.
	MinWorkers = 1
	// MaxWorkers is the maximum VDI-friendly worker count.
	MaxWorkers = 8
	// MaxFileInspectBytes skips files larger than 2 MiB during search/outline/read.
	MaxFileInspectBytes = 2 * 1024 * 1024
	// MaxSliceLineBytes caps any single returned line (including line number prefix) in read_slices (64 KiB).
	MaxSliceLineBytes = 64 * 1024
	// MaxReadSlicesResponseBytes caps cumulative content bytes across one read_slices response (4 MiB).
	MaxReadSlicesResponseBytes = 4 * 1024 * 1024
	// MaxOutlineResponseBytes caps cumulative outline text bytes across one outline response (2 MiB).
	MaxOutlineResponseBytes = 2 * 1024 * 1024
	// MaxExecStreamBytes bounds each stdout/stderr capture stream (2 MiB) to prevent OOM.
	MaxExecStreamBytes = 2 * 1024 * 1024
	// DefaultExecGraceMs is the short drain grace after main process Wait() returns.
	DefaultExecGraceMs = 200
)

const (
	CodeInvalidRequest  = "INVALID_REQUEST"
	CodeDuplicateID     = "DUPLICATE_REQUEST_ID"
	CodeBusy            = "HELPER_BUSY"
	CodeFrameTooLarge   = "FRAME_TOO_LARGE"
	CodeInvalidPath     = "INVALID_PATH"
	CodeSymlinkRejected = "SYMLINK_REJECTED"
	CodeTOCTOUDetected  = "TOCTOU_DETECTED"
	CodeCancelled       = "CANCELLED"
	CodeTimeout         = "TIMEOUT"
	CodeExecFailed      = "EXEC_FAILED"
	CodeIOError         = "IO_ERROR"
)

// Request is a single multiplexed JSON-lines command frame received over stdin.
type Request struct {
	ID            string          `json:"id,omitempty"`
	Op            string          `json:"op"`
	WorkspaceRoot string          `json:"workspaceRoot,omitempty"`
	Payload       json.RawMessage `json:"payload,omitempty"`
}

// ErrorPayload carries a structured error code and message in Response.
type ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Response is a single JSON-lines reply frame written to stdout.
type Response struct {
	ID    string        `json:"id,omitempty"`
	OK    bool          `json:"ok"`
	Data  any           `json:"data,omitempty"`
	Error *ErrorPayload `json:"error,omitempty"`
}

// ProtoError is an internal error carrying a protocol error code.
type ProtoError struct {
	Code    string
	Message string
	Err     error
}

func (e *ProtoError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return e.Code
}

func (e *ProtoError) Unwrap() error {
	return e.Err
}

func protoErr(code, format string, args ...any) *ProtoError {
	return &ProtoError{
		Code:    code,
		Message: fmt.Sprintf(format, args...),
	}
}

// trimIncompleteTrailingUTF8 strips an incomplete multi-byte UTF-8 sequence at
// the end of a byte slice that was cut at a fixed byte ceiling (R2-I13).
// Complete UTF-8 sequences and ASCII tails are returned untouched.
func trimIncompleteTrailingUTF8(b []byte) []byte {
	n := len(b)
	if n == 0 {
		return b
	}
	// Walk back across up to 3 trailing continuation bytes (10xxxxxx).
	cont := 0
	for cont < 3 && n-1-cont >= 0 && (b[n-1-cont]&0xc0) == 0x80 {
		cont++
	}
	start := n - 1 - cont
	if start < 0 {
		return b
	}
	lead := b[start]
	expectedLen := 0
	switch {
	case lead&0x80 == 0x00:
		expectedLen = 1
	case lead&0xe0 == 0xc0:
		expectedLen = 2
	case lead&0xf0 == 0xe0:
		expectedLen = 3
	case lead&0xf8 == 0xf0:
		expectedLen = 4
	default:
		return b
	}
	if expectedLen > 1 && n-start < expectedLen {
		return b[:start]
	}
	return b
}

// truncateUTF8Bytes trims s to at most maxBytes without splitting a multi-byte UTF-8 rune.
func truncateUTF8Bytes(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 {
		return "", len(s) > 0
	}
	if len(s) <= maxBytes {
		return s, false
	}
	n := maxBytes
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	for n > 0 {
		r, size := utf8.DecodeLastRuneInString(s[:n])
		if r == utf8.RuneError && size == 1 {
			n--
			continue
		}
		break
	}
	return s[:n], true
}

// truncateBytesUTF8 trims a raw byte slice to at most maxBytes on a valid UTF-8 boundary.
func truncateBytesUTF8(b []byte, maxBytes int) ([]byte, bool) {
	if maxBytes <= 0 {
		return nil, len(b) > 0
	}
	if len(b) <= maxBytes {
		return b, false
	}
	return trimIncompleteTrailingUTF8(b[:maxBytes]), true
}

func truncateLine(line string, maxBytes int) string {
	if len(line) <= maxBytes {
		return line
	}
	const ellipsis = "…"
	if maxBytes <= len(ellipsis) {
		out, _ := truncateUTF8Bytes(line, maxBytes)
		return out
	}
	head, _ := truncateUTF8Bytes(line, maxBytes-len(ellipsis))
	return head + ellipsis
}

var errFrameTooLarge = errors.New("frame exceeds maximum size")

// readLineBounded reads one newline-delimited frame up to maxBytes, draining
// any oversized line so subsequent frames remain properly aligned.
func readLineBounded(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(buf)+len(chunk) > maxBytes {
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

// frameWriter serializes concurrent JSON-lines writes onto stdout with a
// dedicated high-priority lane for cancel responses and abortable shutdown so
// stalled stdout pipes can never deadlock ServeLoop teardown (R2-I09).
type frameWriter struct {
	w         io.Writer
	priority  chan writeJob
	normal    chan writeJob
	stopCh    chan struct{}
	done      chan struct{}
	stopOnce  sync.Once
	closeOnce sync.Once
	errMu     sync.Mutex
	writeErr  error
}

type writeJob struct {
	data []byte
	done chan error
}

func newFrameWriter(w io.Writer) *frameWriter {
	fw := &frameWriter{
		w:        w,
		priority: make(chan writeJob, 64),
		normal:   make(chan writeJob, 64),
		stopCh:   make(chan struct{}),
		done:     make(chan struct{}),
	}
	go fw.loop()
	return fw
}

func (fw *frameWriter) loop() {
	defer close(fw.done)
	for {
		// Always drain high-priority lane (cancel responses) before normal frames.
		select {
		case <-fw.stopCh:
			return
		case job, ok := <-fw.priority:
			if !ok {
				return
			}
			fw.deliver(job)
			continue
		default:
		}
		select {
		case <-fw.stopCh:
			return
		case job, ok := <-fw.priority:
			if !ok {
				return
			}
			fw.deliver(job)
		case job, ok := <-fw.normal:
			if !ok {
				for {
					select {
					case <-fw.stopCh:
						return
					case p, pok := <-fw.priority:
						if !pok {
							return
						}
						fw.deliver(p)
					default:
						return
					}
				}
			}
			fw.deliver(job)
		}
	}
}

func (fw *frameWriter) deliver(job writeJob) {
	select {
	case <-fw.stopCh:
		if job.done != nil {
			if prev := fw.currentErr(); prev != nil {
				job.done <- prev
			} else {
				job.done <- io.ErrClosedPipe
			}
		}
		return
	default:
	}
	fw.errMu.Lock()
	prevErr := fw.writeErr
	fw.errMu.Unlock()
	if prevErr != nil {
		if job.done != nil {
			job.done <- prevErr
		}
		return
	}
	_, err := fw.w.Write(job.data)
	if err != nil {
		fw.recordErr(err)
	}
	if job.done != nil {
		job.done <- err
	}
}

func (fw *frameWriter) recordErr(err error) {
	if err == nil {
		return
	}
	fw.errMu.Lock()
	if fw.writeErr == nil {
		fw.writeErr = err
	}
	fw.errMu.Unlock()
}

func (fw *frameWriter) currentErr() error {
	fw.errMu.Lock()
	defer fw.errMu.Unlock()
	return fw.writeErr
}

// Abort immediately unblocks all queued and waiting writers so shutdown never
// deadlocks on a stalled stdout pipe (R2-I09).
func (fw *frameWriter) Abort(err error) {
	if err == nil {
		err = io.ErrClosedPipe
	}
	fw.recordErr(err)
	fw.stopOnce.Do(func() {
		close(fw.stopCh)
	})
}

func encodeFrame(resp Response) ([]byte, error) {
	encoded, err := json.Marshal(resp)
	if err != nil {
		fallback := Response{
			ID: resp.ID,
			OK: false,
			Error: &ErrorPayload{
				Code:    CodeIOError,
				Message: fmt.Sprintf("marshal response: %v", err),
			},
		}
		encoded, err = json.Marshal(fallback)
		if err != nil {
			return nil, err
		}
	}
	if len(encoded) > MaxFrameBytes {
		fallback := Response{
			ID: resp.ID,
			OK: false,
			Error: &ErrorPayload{
				Code:    CodeFrameTooLarge,
				Message: fmt.Sprintf("response frame exceeds %d bytes", MaxFrameBytes),
			},
		}
		encoded, err = json.Marshal(fallback)
		if err != nil {
			return nil, err
		}
	}
	return append(encoded, '\n'), nil
}

func (fw *frameWriter) Write(resp Response) error {
	return fw.writeLane(context.Background(), resp, false)
}

func (fw *frameWriter) WritePriority(resp Response) error {
	return fw.writeLane(context.Background(), resp, true)
}

func (fw *frameWriter) WriteContext(ctx context.Context, resp Response) error {
	return fw.writeLane(ctx, resp, false)
}

func (fw *frameWriter) WritePriorityContext(ctx context.Context, resp Response) error {
	return fw.writeLane(ctx, resp, true)
}

// TryEnqueuePriority attempts a strictly non-blocking enqueue onto the priority
// lane so ServeLoop's read loop NEVER blocks on a stalled stdout pipe (Blocking-06).
// Returns false if the writer is stopped/errored or the priority queue is saturated.
func (fw *frameWriter) TryEnqueuePriority(resp Response) bool {
	if fw.currentErr() != nil {
		return false
	}
	select {
	case <-fw.stopCh:
		return false
	case <-fw.done:
		return false
	default:
	}
	encoded, err := encodeFrame(resp)
	if err != nil {
		fw.recordErr(err)
		return false
	}
	job := writeJob{data: encoded, done: nil}
	select {
	case <-fw.stopCh:
		return false
	case <-fw.done:
		return false
	case fw.priority <- job:
		return true
	default:
		return false
	}
}

func (fw *frameWriter) writeLane(ctx context.Context, resp Response, highPriority bool) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := fw.currentErr(); err != nil {
		return err
	}
	encoded, err := encodeFrame(resp)
	if err != nil {
		return err
	}
	doneCh := make(chan error, 1)
	job := writeJob{data: encoded, done: doneCh}
	if highPriority {
		select {
		case fw.priority <- job:
		case <-ctx.Done():
			return ctx.Err()
		case <-fw.stopCh:
			if e := fw.currentErr(); e != nil {
				return e
			}
			return io.ErrClosedPipe
		case <-fw.done:
			return io.ErrClosedPipe
		}
	} else {
		select {
		case fw.normal <- job:
		case <-ctx.Done():
			return ctx.Err()
		case <-fw.stopCh:
			if e := fw.currentErr(); e != nil {
				return e
			}
			return io.ErrClosedPipe
		case <-fw.done:
			return io.ErrClosedPipe
		}
	}
	select {
	case err := <-doneCh:
		return err
	case <-ctx.Done():
		return ctx.Err()
	case <-fw.stopCh:
		if e := fw.currentErr(); e != nil {
			return e
		}
		return io.ErrClosedPipe
	case <-fw.done:
		return io.ErrClosedPipe
	}
}

func (fw *frameWriter) Close() {
	fw.closeOnce.Do(func() {
		fw.stopOnce.Do(func() {
			close(fw.stopCh)
		})
		// Wait briefly for loop exit without hanging forever if fw.w.Write is blocked on an unread pipe.
		select {
		case <-fw.done:
		case <-time.After(150 * time.Millisecond):
		}
	})
}

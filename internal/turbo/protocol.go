package turbo

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

const (
	// MaxFrameBytes bounds a single JSON-lines request or response frame (16 MiB).
	MaxFrameBytes = 16 * 1024 * 1024
	// DefaultCacheMaxMB is the default LRU file content cache ceiling in MiB.
	DefaultCacheMaxMB = 16
	// MaxCacheMaxMB is the hard upper bound for LRU file content cache in MiB.
	MaxCacheMaxMB = 32
	// MinWorkers is the minimum VDI-friendly worker count.
	MinWorkers = 1
	// MaxWorkers is the maximum VDI-friendly worker count.
	MaxWorkers = 8
	// MaxFileInspectBytes skips files larger than 2 MiB during search/outline/read.
	MaxFileInspectBytes = 2 * 1024 * 1024
	// MaxExecStreamBytes bounds each stdout/stderr capture stream (2 MiB) to prevent OOM.
	MaxExecStreamBytes = 2 * 1024 * 1024
	// DefaultExecGraceMs is the short drain grace after main process Wait() returns.
	DefaultExecGraceMs = 200
)

const (
	CodeInvalidRequest  = "INVALID_REQUEST"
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

// frameWriter serializes concurrent JSON-lines writes onto stdout.
type frameWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func newFrameWriter(w io.Writer) *frameWriter {
	return &frameWriter{w: w}
}

func (fw *frameWriter) Write(resp Response) error {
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
			return err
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
			return err
		}
	}
	encoded = append(encoded, '\n')
	fw.mu.Lock()
	defer fw.mu.Unlock()
	_, err = fw.w.Write(encoded)
	return err
}

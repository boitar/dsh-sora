package redacthelper

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

// HelperVersion identifies the internal Go redact helper protocol version.
const HelperVersion = "1.0.0"

const (
	MaxFrameBytes       = 16 * 1024 * 1024 // 16 MiB per JSON-lines frame
	MaxRequestIDLen     = 128
	MaxInflightRequests = 16
	MaxZipExtractBytes  = 128 * 1024 * 1024 // 128 MiB total decompressed limit
	MaxSessions         = 256
)

const (
	CodeInvalidRequest = "INVALID_REQUEST"
	CodeFrameTooLarge  = "FRAME_TOO_LARGE"
	CodeDuplicateID    = "DUPLICATE_ID"
	CodeBusy           = "BUSY"
	CodeModelError     = "MODEL_ERROR"
	CodeCancelled      = "CANCELLED"
	CodeIOError        = "IO_ERROR"
)

// Request is one JSON-lines RPC frame from Node to the Go redact helper.
type Request struct {
	ID      string          `json:"id"`
	Op      string          `json:"op"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

// Response is one JSON-lines RPC reply from the Go redact helper to Node.
type Response struct {
	ID    string        `json:"id"`
	OK    bool          `json:"ok"`
	Data  any           `json:"data,omitempty"`
	Error *ErrorPayload `json:"error,omitempty"`
}

// ErrorPayload carries a structured error code and human-readable message.
type ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// ProtoError is an internal typed RPC error.
type ProtoError struct {
	Code    string
	Message string
}

func (e *ProtoError) Error() string { return e.Message }

func protoErr(code, format string, args ...any) *ProtoError {
	return &ProtoError{Code: code, Message: fmt.Sprintf(format, args...)}
}

// CustomRule mirrors Node's PrivacyMaskConfig.rules item.
type CustomRule struct {
	Kind    string `json:"kind"`
	Mode    string `json:"mode"` // "prefix" | "regex"
	Pattern string `json:"pattern"`
}

// LocalModelConfig configures the optional AstrLink Guard local ONNX model.
type LocalModelConfig struct {
	Enabled       bool    `json:"enabled"`
	ModelDir      string  `json:"modelDir"`
	SourceMode    string  `json:"sourceMode"`    // "huggingface" | "custom_url"
	CustomBaseURL string  `json:"customBaseUrl"` // HTTP(S) base dir URL or .zip URL
	MinScore      float64 `json:"minScore"`      // 0.5..0.95 (default 0.8)
	TimeoutMs     int     `json:"timeoutMs"`     // 500..15000 (default 2500)
}

// ConfigurePayload hot-updates the helper's global masking policy and model settings.
type ConfigurePayload struct {
	Enabled      *bool             `json:"enabled,omitempty"`
	MaskSecrets  *bool             `json:"maskSecrets,omitempty"`
	MaskPersonal *bool             `json:"maskPersonal,omitempty"`
	KeepKeyForm  *bool             `json:"keepKeyForm,omitempty"`
	Kinds        map[string]bool   `json:"kinds,omitempty"`
	Words        []string          `json:"words,omitempty"`
	WordsAnyCase *bool             `json:"wordsAnyCase,omitempty"`
	WordsWhole   *bool             `json:"wordsWhole,omitempty"`
	Rules        []CustomRule      `json:"rules,omitempty"`
	Actions      map[string]string `json:"actions,omitempty"`
	AllowList    []string          `json:"allowList,omitempty"`
	AllowHashes  []string          `json:"allowHashes,omitempty"`
	HMACKeyHex   string            `json:"hmacKeyHex,omitempty"`
	LocalModel   *LocalModelConfig `json:"localModel,omitempty"`
}

// PingResult reports helper readiness and model runtime metadata.
type PingResult struct {
	Pong        bool   `json:"pong"`
	Version     string `json:"version"`
	Platform    string `json:"platform"`
	Arch        string `json:"arch"`
	ModelLoaded bool   `json:"modelLoaded"`
	ModelDir    string `json:"modelDir"`
}

// ScanItem is one text segment in a scan_mask batch.
type ScanItem struct {
	ID        string `json:"id"`
	Text      string `json:"text"`
	SkipModel bool   `json:"skipModel,omitempty"`
}

// ScanMaskPayload is the input to scan_mask.
type ScanMaskPayload struct {
	SessionID      string            `json:"sessionId"`
	Items          []ScanItem        `json:"items"`
	Preview        bool              `json:"preview,omitempty"`
	Override       string            `json:"override,omitempty"` // "inherit" | "on" | "off"
	ConfigOverride *ConfigurePayload `json:"configOverride,omitempty"`
}

// ScanHit is one detected & processed sensitive span.
type ScanHit struct {
	ItemID      string `json:"itemId"`
	Kind        string `json:"kind"`
	Placeholder string `json:"placeholder"`
	Shape       bool   `json:"shape"`
	By          string `json:"by"`     // "rule" | "word" | "yours" | "model" | "known"
	Action      string `json:"action"` // "mask" | "warn" | "block"
	Head        string `json:"head"`
	Len         int    `json:"len"`
}

// ScanMaskResult is the output of scan_mask.
type ScanMaskResult struct {
	Items        []ScanItem        `json:"items"`
	Hits         []ScanHit         `json:"hits"`
	BlockedKinds []string          `json:"blockedKinds"`
	RulesOnly    bool              `json:"rulesOnly"`
	PhToRaw      map[string]string `json:"phToRaw"`
}

// SessionResetPayload resets one or all in-memory sessions.
type SessionResetPayload struct {
	SessionID string `json:"sessionId,omitempty"`
}

// ModelFileStatus reports verification status for one pinned model artifact.
type ModelFileStatus struct {
	Name         string `json:"name"`
	Exists       bool   `json:"exists"`
	Size         int64  `json:"size"`
	ExpectedSize int64  `json:"expectedSize"`
	SHA256OK     bool   `json:"sha256Ok"`
}

// DownloadProgress reports real-time download progress.
type DownloadProgress struct {
	DoneBytes   int64  `json:"doneBytes"`
	TotalBytes  int64  `json:"totalBytes"`
	CurrentFile string `json:"currentFile"`
}

// ModelStatus is the full disk + RAM + download state of AstrLink Guard.
type ModelStatus struct {
	ModelDir      string            `json:"modelDir"`
	Installed     bool              `json:"installed"`
	Verified      bool              `json:"verified"`
	Loaded        bool              `json:"loaded"`
	Backend       string            `json:"backend"`
	TotalBytes    int64             `json:"totalBytes"`
	ExpectedBytes int64             `json:"expectedBytes"`
	Files         []ModelFileStatus `json:"files"`
	Downloading   bool              `json:"downloading"`
	Progress      DownloadProgress  `json:"progress"`
	Error         string            `json:"error,omitempty"`
}

// ModelStatusPayload optionally specifies modelDir.
type ModelStatusPayload struct {
	ModelDir string `json:"modelDir,omitempty"`
}

// ModelDownloadPayload starts an online download of AstrLink Guard files.
type ModelDownloadPayload struct {
	ModelDir      string `json:"modelDir,omitempty"`
	SourceMode    string `json:"sourceMode,omitempty"`    // "huggingface" | "custom_url"
	CustomBaseURL string `json:"customBaseUrl,omitempty"` // base dir URL or .zip URL
	Async         bool   `json:"async,omitempty"`         // true: return immediately while downloading
}

// ModelImportPayload imports AstrLink Guard files from a local directory or .zip archive.
type ModelImportPayload struct {
	SourcePath string `json:"sourcePath"`
	ModelDir   string `json:"modelDir,omitempty"`
}

// ModelDeletePayload removes only the pinned model artifacts from modelDir.
type ModelDeletePayload struct {
	ModelDir string `json:"modelDir,omitempty"`
}

var errFrameTooLarge = errors.New("frame exceeds maximum size")

func readLineBounded(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf bytes.Buffer
	oversized := false
	for {
		frag, err := r.ReadSlice('\n')
		if !oversized {
			if buf.Len()+len(frag) > maxBytes {
				oversized = true
				buf.Reset()
			} else {
				buf.Write(frag)
			}
		}
		if err == nil {
			if oversized {
				return nil, errFrameTooLarge
			}
			return bytes.TrimRight(buf.Bytes(), "\r\n"), nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			if oversized {
				return nil, errFrameTooLarge
			}
			if buf.Len() > 0 {
				return bytes.TrimRight(buf.Bytes(), "\r\n"), nil
			}
			return nil, io.EOF
		}
		return nil, err
	}
}

type syncFrameWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (fw *syncFrameWriter) Write(resp Response) error {
	b, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	fw.mu.Lock()
	defer fw.mu.Unlock()
	_, err = fw.w.Write(b)
	return err
}

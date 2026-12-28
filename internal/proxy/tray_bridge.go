package proxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/boitar/dsh-sora/internal/config"
)

const (
	// TraySettingsPath reads or updates the window close policy.
	TraySettingsPath = "/__dsh_sora/api/tray-settings"
	// TrayStatusPath updates the live background task/approval/schedule counts for the tray.
	TrayStatusPath = "/__dsh_sora/api/tray-status"

	maxTrayBodyBytes    = 4 * 1024
	maxTrayStatusCount  = 10000
	maxTraySummaryRunes = 160
)

// TrayStatusPayload mirrors the non-sensitive activity summary sent from the frontend.
type TrayStatusPayload struct {
	ActiveTasks      int    `json:"activeTasks"`
	PendingApprovals int    `json:"pendingApprovals"`
	ActiveSchedules  int    `json:"activeSchedules"`
	Summary          string `json:"summary"`
}

// TraySettingsSnapshot is the canonical response shape for /__dsh_sora/api/tray-settings.
type TraySettingsSnapshot struct {
	Supported bool              `json:"supported"`
	Policy    string            `json:"policy"`
	Status    TrayStatusPayload `json:"status"`
}

// TrayBridge connects the local proxy API to the desktop shell's TrayController.
type TrayBridge interface {
	GetSettings() TraySettingsSnapshot
	SetPolicy(policy string) (TraySettingsSnapshot, error)
	UpdateStatus(status TrayStatusPayload) (TraySettingsSnapshot, error)
}

func isStrictJSONContentType(raw string) bool {
	if strings.TrimSpace(raw) == "" {
		return false
	}
	mediaType, params, err := mime.ParseMediaType(raw)
	if err != nil {
		return false
	}
	if !strings.EqualFold(mediaType, "application/json") {
		return false
	}
	if cs, ok := params["charset"]; ok && !strings.EqualFold(strings.TrimSpace(cs), "utf-8") {
		return false
	}
	return true
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	trimmed := strings.TrimSpace(remoteAddr)
	if trimmed == "" {
		return false
	}
	host := trimmed
	if h, _, err := net.SplitHostPort(trimmed); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	return isLoopbackHost(host)
}

// validateTrayBridgeRequest enforces loopback remote address, custom bridge header,
// Fetch Metadata, and same-origin Origin (required on writes).
func (s *Server) validateTrayBridgeRequest(r *http.Request, requireOrigin bool) bool {
	if !isLoopbackRemoteAddr(r.RemoteAddr) {
		return false
	}
	if !s.validateSameOriginBridge(r) {
		return false
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if requireOrigin {
		if origin == "" || !s.validateOrigin(origin) {
			return false
		}
	} else if origin != "" && !s.validateOrigin(origin) {
		return false
	}
	return true
}

func decodeStrictTrayPolicy(r io.Reader) (string, error) {
	fields, err := decodeStrictStringObject(r, maxTrayBodyBytes, map[string]struct{}{"policy": {}})
	if err != nil {
		return "", err
	}
	policy, ok := fields["policy"]
	if !ok {
		return "", errors.New("policy field is required")
	}
	if !config.IsValidWindowClosePolicy(policy) {
		return "", errors.New("policy must be one of: auto, always, quit")
	}
	return policy, nil
}

func decodeStrictTrayStatus(r io.Reader) (TrayStatusPayload, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxTrayBodyBytes+1))
	if err != nil {
		return TrayStatusPayload{}, errors.New("failed to read JSON payload")
	}
	if int64(len(raw)) > maxTrayBodyBytes {
		return TrayStatusPayload{}, errors.New("request body exceeds maximum allowed size")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return TrayStatusPayload{}, errors.New("invalid JSON object payload")
	}

	var payload TrayStatusPayload
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&payload); err != nil {
		return TrayStatusPayload{}, errors.New("invalid tray status JSON payload")
	}
	if _, err := dec.Token(); err != io.EOF {
		return TrayStatusPayload{}, errors.New("unexpected trailing content in JSON payload")
	}

	if payload.ActiveTasks < 0 || payload.ActiveTasks > maxTrayStatusCount {
		return TrayStatusPayload{}, fmt.Errorf("activeTasks must be between 0 and %d", maxTrayStatusCount)
	}
	if payload.PendingApprovals < 0 || payload.PendingApprovals > maxTrayStatusCount {
		return TrayStatusPayload{}, fmt.Errorf("pendingApprovals must be between 0 and %d", maxTrayStatusCount)
	}
	if payload.ActiveSchedules < 0 || payload.ActiveSchedules > maxTrayStatusCount {
		return TrayStatusPayload{}, fmt.Errorf("activeSchedules must be between 0 and %d", maxTrayStatusCount)
	}
	if utf8.RuneCountInString(payload.Summary) > maxTraySummaryRunes {
		return TrayStatusPayload{}, fmt.Errorf("summary must not exceed %d characters", maxTraySummaryRunes)
	}
	for _, ch := range payload.Summary {
		if unicode.IsControl(ch) {
			return TrayStatusPayload{}, errors.New("summary must not contain control characters")
		}
	}
	payload.Summary = strings.TrimSpace(payload.Summary)
	return payload, nil
}

func (s *Server) handleTraySettings(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Vary", "Origin, Sec-Fetch-Site, Sec-Fetch-Mode")
	switch r.Method {
	case http.MethodGet:
		if !s.validateTrayBridgeRequest(r, false) {
			writeJSONError(w, http.StatusForbidden, "forbidden: same-origin loopback bridge header required")
			return
		}
		if s.opts.TrayBridge == nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":        true,
				"supported": false,
				"policy":    config.WindowClosePolicyAuto,
				"status":    TrayStatusPayload{},
			})
			return
		}
		snap := s.opts.TrayBridge.GetSettings()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"supported": snap.Supported,
			"policy":    snap.Policy,
			"status":    snap.Status,
		})

	case http.MethodPost:
		if !s.validateTrayBridgeRequest(r, true) {
			writeJSONError(w, http.StatusForbidden, "forbidden: same-origin loopback bridge header and origin required")
			return
		}
		if !s.validateCSRF(r) {
			writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
			return
		}
		if !isStrictJSONContentType(r.Header.Get("Content-Type")) {
			writeJSONError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
			return
		}
		if s.opts.TrayBridge == nil {
			writeJSONError(w, http.StatusNotImplemented, "system tray is not available in this mode")
			return
		}
		policy, err := decodeStrictTrayPolicy(r.Body)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		snap, err := s.opts.TrayBridge.SetPolicy(policy)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"supported": snap.Supported,
			"policy":    snap.Policy,
			"status":    snap.Status,
		})

	default:
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleTrayStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Vary", "Origin, Sec-Fetch-Site, Sec-Fetch-Mode")
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if !s.validateTrayBridgeRequest(r, true) {
		writeJSONError(w, http.StatusForbidden, "forbidden: same-origin loopback bridge header and origin required")
		return
	}
	if !s.validateCSRF(r) {
		writeJSONError(w, http.StatusForbidden, "invalid or missing CSRF token")
		return
	}
	if !isStrictJSONContentType(r.Header.Get("Content-Type")) {
		writeJSONError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return
	}
	if s.opts.TrayBridge == nil {
		writeJSONError(w, http.StatusNotImplemented, "system tray is not available in this mode")
		return
	}
	status, err := decodeStrictTrayStatus(r.Body)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := s.opts.TrayBridge.UpdateStatus(status)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"supported": snap.Supported,
		"policy":    snap.Policy,
		"status":    snap.Status,
	})
}

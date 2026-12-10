package credentials

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"

	"gopkg.in/yaml.v3"
)

var (
	pathLocksMu sync.Mutex
	pathLocks   = map[string]*sync.Mutex{}
)

// lockForPath returns a process-wide mutex keyed by the symlink-resolved,
// canonicalized target file path so aliases to the same directory serialize.
func lockForPath(dshHome string) *sync.Mutex {
	target := canonicalLockKey(Path(dshHome))

	pathLocksMu.Lock()
	defer pathLocksMu.Unlock()
	mu, ok := pathLocks[target]
	if !ok {
		mu = &sync.Mutex{}
		pathLocks[target] = mu
	}
	return mu
}

// canonicalLockKey resolves symlinks on the nearest existing ancestor and
// re-attaches any non-existent trailing path components.
func canonicalLockKey(path string) string {
	abs := path
	if resolvedAbs, err := filepath.Abs(path); err == nil {
		abs = resolvedAbs
	}
	abs = filepath.Clean(abs)

	var tail []string
	cur := abs
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, resolved)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			abs = filepath.Clean(filepath.Join(parts...))
			break
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}

	if runtime.GOOS == "windows" {
		abs = strings.ToLower(abs)
	}
	return abs
}

const (
	// Filename is the credentials document name under $DSH_HOME.
	Filename = ".credentials.yaml"
	// DocumentVersion matches deepseek-harness dsh-v0.2.2-rc.5 credentials-local schema.
	DocumentVersion = 1
)

var validRefRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// Document represents a parsed $DSH_HOME/.credentials.yaml file.
type Document struct {
	Version            int
	Refs               map[string]string
	Records            map[string]any
	OtherTopLevel      map[string]any
	LegacyFlatDetected bool
	LegacyWarning      string
}

// Path returns the canonical credentials file path under dshHome.
func Path(dshHome string) string {
	return filepath.Join(dshHome, Filename)
}

// ValidateRef checks whether name is a valid POSIX credential reference name.
func ValidateRef(name string) error {
	if !validRefRe.MatchString(name) {
		return fmt.Errorf("invalid credential ref %q: must match POSIX identifier ^[A-Za-z_][A-Za-z0-9_]*$", name)
	}
	return nil
}

// Load reads and parses $DSH_HOME/.credentials.yaml.
// Missing or empty files return an empty version-1 document.
// Pre-release flat documents (mapping of ref -> string without `version`) are
// safely parsed with LegacyFlatDetected=true and a non-empty LegacyWarning so
// callers can surface migration guidance without losing any data.
func Load(dshHome string) (*Document, error) {
	mu := lockForPath(dshHome)
	mu.Lock()
	defer mu.Unlock()
	return loadUnlocked(dshHome)
}

func loadUnlocked(dshHome string) (*Document, error) {
	path := Path(dshHome)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &Document{
				Version:       DocumentVersion,
				Refs:          map[string]string{},
				Records:       map[string]any{},
				OtherTopLevel: map[string]any{},
			}, nil
		}
		return nil, fmt.Errorf("read credentials file: %w", err)
	}

	if len(bytes.TrimSpace(raw)) == 0 {
		return &Document{
			Version:       DocumentVersion,
			Refs:          map[string]string{},
			Records:       map[string]any{},
			OtherTopLevel: map[string]any{},
		}, nil
	}

	var root map[string]any
	if err := yaml.Unmarshal(raw, &root); err != nil {
		return nil, fmt.Errorf("parse %s: invalid YAML syntax", Filename)
	}
	if len(root) == 0 {
		return &Document{
			Version:       DocumentVersion,
			Refs:          map[string]string{},
			Records:       map[string]any{},
			OtherTopLevel: map[string]any{},
		}, nil
	}

	doc := &Document{
		Version:       DocumentVersion,
		Refs:          map[string]string{},
		Records:       map[string]any{},
		OtherTopLevel: map[string]any{},
	}

	verVal, hasVersion := root["version"]
	if !hasVersion {
		// Detect legacy flat layout: every entry must be POSIX ref -> non-empty string.
		flatRefs := make(map[string]string, len(root))
		for k, v := range root {
			if err := ValidateRef(k); err != nil {
				return nil, fmt.Errorf("%s is missing `version: %d` and contains non-ref key %q", Filename, DocumentVersion, k)
			}
			s, ok := v.(string)
			if !ok || s == "" {
				return nil, fmt.Errorf("%s is missing `version: %d` and entry %q is not a non-empty string", Filename, DocumentVersion, k)
			}
			flatRefs[k] = s
		}
		doc.Refs = flatRefs
		doc.LegacyFlatDetected = true
		doc.LegacyWarning = fmt.Sprintf(
			"Detected legacy flat %s (%d entries). Saving will safely upgrade it to version: %d with nested refs: without losing existing keys.",
			Filename, len(flatRefs), DocumentVersion,
		)
		return doc, nil
	}

	verInt, ok := toInt(verVal)
	if !ok || verInt != DocumentVersion {
		return nil, fmt.Errorf("%s declares unsupported version %v (expected %d)", Filename, verVal, DocumentVersion)
	}

	if refsRaw, exists := root["refs"]; exists && refsRaw != nil {
		refsMap, ok := refsRaw.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("%s field `refs` must be a mapping", Filename)
		}
		for k, v := range refsMap {
			if err := ValidateRef(k); err != nil {
				return nil, err
			}
			s, ok := v.(string)
			if !ok || s == "" {
				return nil, fmt.Errorf("%s refs.%s must be a non-empty string", Filename, k)
			}
			doc.Refs[k] = s
		}
	}

	if recordsRaw, exists := root["records"]; exists && recordsRaw != nil {
		recMap, ok := recordsRaw.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("%s field `records` must be a mapping", Filename)
		}
		for k, v := range recMap {
			doc.Records[k] = v
		}
	}

	for k, v := range root {
		if k == "version" || k == "refs" || k == "records" {
			continue
		}
		doc.OtherTopLevel[k] = v
	}

	return doc, nil
}

// SetRef updates or adds a single credential reference and atomically saves the
// file in strict version: 1 + refs: format with 0600 permissions on POSIX.
// Existing refs, records, and foreign top-level keys are preserved intact.
func SetRef(dshHome, refName, secretValue string) (*Document, error) {
	if err := ValidateRef(refName); err != nil {
		return nil, err
	}
	if strings.TrimSpace(secretValue) == "" {
		return nil, fmt.Errorf("credential value for %q must not be empty", refName)
	}

	mu := lockForPath(dshHome)
	mu.Lock()
	defer mu.Unlock()

	doc, err := loadUnlocked(dshHome)
	if err != nil {
		return nil, err
	}
	doc.Refs[refName] = secretValue
	doc.LegacyFlatDetected = false
	doc.LegacyWarning = ""
	if err := saveUnlocked(dshHome, doc); err != nil {
		return nil, err
	}
	return doc, nil
}

// Save atomically persists doc to $DSH_HOME/.credentials.yaml using the strict
// version: 1 + refs: schema. On POSIX platforms, directory mode is 0700 and file
// mode is strictly 0600 before rename.
func Save(dshHome string, doc *Document) error {
	mu := lockForPath(dshHome)
	mu.Lock()
	defer mu.Unlock()
	return saveUnlocked(dshHome, doc)
}

func saveUnlocked(dshHome string, doc *Document) error {
	if doc == nil {
		return errors.New("nil credentials document")
	}
	for k, v := range doc.Refs {
		if err := ValidateRef(k); err != nil {
			return err
		}
		if v == "" {
			return fmt.Errorf("credential ref %q has empty value", k)
		}
	}

	out := orderedDocumentYAML(doc)
	encoded, err := yaml.Marshal(out)
	if err != nil {
		return fmt.Errorf("marshal credentials YAML: %w", err)
	}

	if err := os.MkdirAll(dshHome, 0o700); err != nil {
		return fmt.Errorf("create DSH_HOME %s: %w", dshHome, err)
	}

	return writeFileAtomic(Path(dshHome), encoded, 0o600)
}

// isSystemConnectionRecord reports whether a `.credentials.yaml` records key
// belongs to DSH's internal browser/client connection subsystem rather than a
// user-configured model provider credential.
func isSystemConnectionRecord(key string) bool {
	return strings.HasPrefix(key, "client-connection/")
}

// HasAnyCredential reports whether at least one model/provider credential is
// configured in $DSH_HOME/.credentials.yaml (refs or non-system records) or in
// any of the given environment variable names.
//
// DSH writes `records.client-connection/browser-session` on startup for browser
// auth cookies; those system records MUST NOT be treated as configured model
// credentials, otherwise first-run setup is skipped when no API key exists.
func HasAnyCredential(dshHome string, envNames ...string) (bool, *Document, error) {
	doc, err := Load(dshHome)
	if err != nil {
		return false, nil, err
	}
	if len(doc.Refs) > 0 {
		return true, doc, nil
	}
	for k := range doc.Records {
		if !isSystemConnectionRecord(k) {
			return true, doc, nil
		}
	}
	for _, env := range envNames {
		if strings.TrimSpace(env) != "" && strings.TrimSpace(os.Getenv(env)) != "" {
			return true, doc, nil
		}
	}
	return false, doc, nil
}

// orderedDocumentYAML builds a yaml.Node with deterministic key ordering:
// `version: 1`, then `refs:`, then optional `records:` and preserved foreign keys.
func orderedDocumentYAML(doc *Document) *yaml.Node {
	root := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}

	appendKV := func(k string, v any) {
		var valNode yaml.Node
		_ = valNode.Encode(v)
		root.Content = append(root.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: k},
			&valNode,
		)
	}

	appendKV("version", DocumentVersion)
	refs := doc.Refs
	if refs == nil {
		refs = map[string]string{}
	}
	appendKV("refs", refs)
	if len(doc.Records) > 0 {
		appendKV("records", doc.Records)
	}
	for k, v := range doc.OtherTopLevel {
		appendKV(k, v)
	}
	return root
}

func writeFileAtomic(targetPath string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(targetPath)
	tmpFile, err := os.CreateTemp(dir, ".credentials-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp credentials file: %w", err)
	}
	tmpName := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if runtime.GOOS != "windows" {
		if err := tmpFile.Chmod(mode); err != nil {
			_ = tmpFile.Close()
			return fmt.Errorf("chmod temp credentials file: %w", err)
		}
	}
	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write temp credentials file: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("sync temp credentials file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp credentials file: %w", err)
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return fmt.Errorf("atomic rename credentials file: %w", err)
	}
	cleanup = false

	if runtime.GOOS != "windows" {
		if err := os.Chmod(targetPath, mode); err != nil {
			return fmt.Errorf("ensure mode 0600 on credentials file: %w", err)
		}
	}
	return nil
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case uint64:
		return int(n), true
	default:
		return 0, false
	}
}

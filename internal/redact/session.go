package redact

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"net/netip"
	"sort"
	"strings"
	"sync"
)

// AllowHashHex computes the canonical one-way lowercase hex HMAC-SHA256 digest
// of a trimmed, lowercased candidate value for AllowHashes matching.
func AllowHashHex(hmacKey []byte, value string) string {
	if len(hmacKey) == 0 {
		return ""
	}
	norm := strings.ToLower(strings.TrimSpace(value))
	if norm == "" {
		return ""
	}
	mac := hmac.New(sha256.New, hmacKey)
	mac.Write([]byte(norm))
	return hex.EncodeToString(mac.Sum(nil))
}

func (o Options) allowsHash(v string) bool {
	if len(o.AllowHashes) == 0 || len(o.AllowHashKey) == 0 {
		return false
	}
	h := AllowHashHex(o.AllowHashKey, v)
	if h == "" {
		return false
	}
	_, ok := o.AllowHashes[h]
	return ok
}

// SessionHit is a detailed hit reported by Session.MaskTexts / PreviewTexts.
type SessionHit struct {
	Hit
	ItemIndex int
	Shape     bool
}

const sessionMaxValues = 8_000

// Session holds per-conversation in-memory masking state: a random 32-byte
// ephemeral HMAC key (never persisted), placeholder/shape mappings, and
// prefixless "known" re-catch tables isolated strictly to this session.
type Session struct {
	mu          sync.RWMutex
	key         []byte
	values      map[string]string
	shapes      map[string]string
	exactShapes shapeTree
	foldShapes  shapeTree
	known       map[string][]knownValue
	crowded     map[string]*crowd
	sources     map[string][]knownSource
	scores      map[string]float64
	knownBits   [1 << 14]uint64
	used        map[string]uint64
	clock       uint64
}

// NewSession constructs a fresh in-memory isolated Session.
func NewSession() *Session {
	s := &Session{}
	s.Reset()
	return s
}

// Reset wipes all in-memory mappings and rotates the ephemeral session key.
func (s *Session) Reset() {
	k := make([]byte, 32)
	_, _ = rand.Read(k)
	s.mu.Lock()
	s.key = k
	s.values = make(map[string]string)
	s.shapes = make(map[string]string)
	s.exactShapes = shapeTree{}
	s.foldShapes = shapeTree{}
	s.known = make(map[string][]knownValue)
	s.crowded = make(map[string]*crowd)
	s.sources = make(map[string][]knownSource)
	s.scores = make(map[string]float64)
	s.knownBits = [1 << 14]uint64{}
	s.used = make(map[string]uint64)
	s.clock = 0
	s.mu.Unlock()
}

func (s *Session) keyBytes() []byte {
	s.mu.RLock()
	k := s.key
	s.mu.RUnlock()
	if len(k) > 0 {
		return k
	}
	s.Reset()
	s.mu.RLock()
	k = s.key
	s.mu.RUnlock()
	return k
}

// Value looks up the raw value behind placeholder p inside this session.
func (s *Session) Value(p string) (string, bool) {
	s.mu.RLock()
	v, ok := s.values[p]
	s.mu.RUnlock()
	return v, ok
}

// IsShape reports whether p is a made-up shape or stand-in recorded in this session.
func (s *Session) IsShape(p string) bool {
	s.mu.RLock()
	_, ok := s.shapes[p]
	s.mu.RUnlock()
	return ok
}

func (s *Session) tag(kind, v string) string {
	k := takeKeys()
	defer giveKeys(k)
	var name [8]byte
	b32.Encode(name[:], k.tag(s.keyBytes(), kind, v)[:5])
	for i, c := range name {
		if 'A' <= c && c <= 'Z' {
			name[i] = c + 'a' - 'A'
		}
	}
	return "{{" + kind + "_" + string(name[:]) + "}}"
}

func (s *Session) shapeOfKey(kind, v string, o Options) (string, bool) {
	if o.pluginPersonalKind(kind) {
		return "", false
	}
	if _, personal := kindCats[kind]; personal || kind == "TERM" || len(v) < minShape {
		return "", false
	}
	head := keyHead(v)
	if head == "" && !strings.ContainsAny(v, "0123456789") {
		return "", false
	}
	for i := 0; i < len(v); i++ {
		if !shapeByte(v[i]) {
			return "", false
		}
	}
	rest := v[len(head):]
	hexLower, hexUpper := true, true
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		switch {
		case c >= '0' && c <= '9', c == '-' || c == '_' || c == '.':
		case c >= 'a' && c <= 'f':
			hexUpper = false
		case c >= 'A' && c <= 'F':
			hexLower = false
		default:
			hexLower, hexUpper = false, false
		}
	}
	h := hmac.New(sha256.New, s.keyBytes())
	h.Write([]byte("shape\x00" + kind + "\x00" + v))
	seed := h.Sum(nil)
	var stream []byte
	n := 0
	next := func(k int) byte {
		if len(stream) == 0 {
			h := hmac.New(sha256.New, seed)
			var c [8]byte
			binary.BigEndian.PutUint64(c[:], uint64(n))
			n++
			h.Write(c[:])
			stream = h.Sum(nil)
		}
		b := stream[0]
		stream = stream[1:]
		return b % byte(k)
	}
	const (
		upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
		lower = "abcdefghijklmnopqrstuvwxyz"
		digit = "0123456789"
	)
	out, made := []byte(head), 0
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		set := ""
		switch {
		case c == '-' || c == '_' || c == '.':
		case hexLower:
			set = digit + "abcdef"
		case hexUpper:
			set = digit + "ABCDEF"
		case c >= 'A' && c <= 'Z':
			set = upper
		case c >= 'a' && c <= 'z':
			set = lower
		default:
			set = digit
		}
		if set == "" {
			out = append(out, c)
			continue
		}
		made++
		out = append(out, set[next(len(set))])
	}
	if made < minRandom {
		return "", false
	}
	f := string(out)
	return f, f != v
}

func (s *Session) standInOf(v string) string {
	h := hmac.New(sha256.New, s.keyBytes())
	h.Write([]byte("user\x00" + v))
	sum := h.Sum(nil)
	out := make([]byte, standInLen)
	for i := range out {
		out[i] = 'a' + sum[i]%26
	}
	return string(out)
}

func (s *Session) ipStandIns(v string) (at func(i int) string, n int, ok bool) {
	a, err := netip.ParseAddr(v)
	if err != nil {
		return nil, 0, false
	}
	k := s.keyBytes()
	return func(i int) string {
		h := hmac.New(sha256.New, k)
		h.Write([]byte("ip\x00" + a.Unmap().String()))
		var c [8]byte
		binary.BigEndian.PutUint64(c[:], uint64(i))
		h.Write(c[:])
		sum := h.Sum(nil)
		out := []byte(ipStandInHead)
		for j := 0; j < ipStandInLen; j++ {
			out = append(out, 'a'+sum[j]%26)
		}
		return string(out)
	}, 8, true
}

func (s *Session) touchLocked(p string) {
	s.clock++
	s.used[p] = s.clock
}

func (s *Session) makeRoomLocked() {
	if len(s.values) < sessionMaxValues {
		return
	}
	ps := make([]string, 0, len(s.values))
	for p := range s.values {
		ps = append(ps, p)
	}
	sort.Slice(ps, func(i, j int) bool { return s.used[ps[i]] < s.used[ps[j]] })
	for _, p := range ps[:len(ps)/2] {
		delete(s.values, p)
		delete(s.shapes, p)
		delete(s.used, p)
	}
	if len(s.sources) > 0 {
		live := make(map[string]struct{}, len(s.values))
		for _, v := range s.values {
			live[v] = struct{}{}
		}
		for v := range s.sources {
			if _, ok := live[v]; !ok {
				delete(s.sources, v)
			}
		}
	}
	s.reindexKnownLocked()
	s.reindexShapesLocked()
}

func (s *Session) addShapeLocked(f, kind string) {
	s.shapes[f] = kind
	t := &s.exactShapes
	if foldStandIn(kind) {
		t = &s.foldShapes
	}
	k := knownValue{v: f}
	if t.all == nil {
		t.all = newCrowd([]knownValue{k})
	} else {
		t.all.add(k)
	}
	g := gram(f, 0)
	t.bits[g/64] |= 1 << (g % 64)
	t.longest = max(t.longest, len(f))
}

func (s *Session) reindexShapesLocked() {
	s.exactShapes, s.foldShapes = shapeTree{}, shapeTree{}
	for f, kind := range s.shapes {
		s.addShapeLocked(f, kind)
	}
}

func (s *Session) kindOfLocked(p string) string {
	if k, ok := s.shapes[p]; ok {
		return k
	}
	if i := strings.LastIndexByte(p, '_'); i > 2 {
		return p[2:i]
	}
	return ""
}

func (s *Session) addKnownLocked(p, v string) {
	kind := s.kindOfLocked(p)
	if kind == "TERM" || len(v) < minKnown {
		return
	}
	head, k := v[:minKnown], knownValue{v, p, kind}
	if c := s.crowded[head]; c != nil {
		c.add(k)
		return
	}
	few := s.known[head]
	for i := range few {
		if few[i].v == v {
			few[i].better(k)
			return
		}
	}
	if few = append(few, k); len(few) > knownFew {
		s.crowded[head] = newCrowd(few)
		delete(s.known, head)
	} else {
		s.known[head] = few
	}
	g := gram(v, 0)
	s.knownBits[g/64] |= 1 << (g % 64)
}

func (s *Session) reindexKnownLocked() {
	s.known = map[string][]knownValue{}
	s.crowded = map[string]*crowd{}
	s.knownBits = [1 << 14]uint64{}
	for p, v := range s.values {
		s.addKnownLocked(p, v)
	}
}

func (s *Session) recordPlaceholder(kind, v string, added map[string]string) string {
	p := s.tag(kind, v)
	s.mu.Lock()
	if _, ok := s.values[p]; !ok {
		s.makeRoomLocked()
		vc := strings.Clone(v)
		s.values[p] = vc
		s.addKnownLocked(p, vc)
	}
	if added != nil {
		added[p] = s.values[p]
	}
	s.touchLocked(p)
	s.mu.Unlock()
	return p
}

func (s *Session) recordShaped(o Options, kind, v string, added map[string]string) string {
	name, k := splitName(v)
	f, ok := s.shapeOfKey(kind, k, o)
	if !ok {
		return s.recordPlaceholder(kind, v, added)
	}
	s.mu.Lock()
	have, taken := s.values[f]
	if !taken {
		s.makeRoomLocked()
		kc := strings.Clone(k)
		s.values[f] = kc
		s.addShapeLocked(f, kind)
		s.addKnownLocked(f, kc)
	}
	if !(taken && have != k) {
		if added != nil {
			added[f] = s.values[f]
		}
		s.touchLocked(f)
		s.mu.Unlock()
		return name + f
	}
	s.mu.Unlock()
	return s.recordPlaceholder(kind, v, added)
}

func (s *Session) putFunc(o Options, added map[string]string) func(kind, v string) string {
	base := func(kind, v string) string {
		if o.Shape {
			return s.recordShaped(o, kind, v, added)
		}
		return s.recordPlaceholder(kind, v, added)
	}
	return func(kind, v string) string {
		if kind == "IP" {
			if at, n, ok := s.ipStandIns(v); ok {
				s.mu.Lock()
				free := ""
				for i := 0; i < n; i++ {
					f := at(i)
					have, taken := s.values[f]
					if taken && have == v {
						if added != nil {
							added[f] = have
						}
						s.touchLocked(f)
						s.mu.Unlock()
						return f
					}
					if !taken && free == "" {
						free = f
					}
				}
				if free != "" {
					s.makeRoomLocked()
					vc := strings.Clone(v)
					s.values[free] = vc
					s.addShapeLocked(free, "IP")
					s.addKnownLocked(free, vc)
					if added != nil {
						added[free] = vc
					}
					s.touchLocked(free)
					s.mu.Unlock()
					return free
				}
				s.mu.Unlock()
			}
			return base(kind, v)
		}
		if kind != "USERNAME" {
			return base(kind, v)
		}
		f := s.standInOf(v)
		if f == v {
			return base(kind, v)
		}
		s.mu.Lock()
		have, taken := s.values[f]
		if !taken {
			s.makeRoomLocked()
			vc := strings.Clone(v)
			s.values[f] = vc
			s.addShapeLocked(f, kind)
			s.addKnownLocked(f, vc)
		}
		if !(taken && have != v) {
			if added != nil {
				added[f] = s.values[f]
			}
			s.touchLocked(f)
			s.mu.Unlock()
			return f
		}
		s.mu.Unlock()
		return base(kind, v)
	}
}

func (s *Session) previewPutFunc(o Options) func(kind, v string) string {
	base := func(kind, v string) string {
		if o.Shape {
			name, k := splitName(v)
			if f, ok := s.shapeOfKey(kind, k, o); ok {
				return name + f
			}
		}
		return s.tag(kind, v)
	}
	return func(kind, v string) string {
		if kind == "USERNAME" {
			return s.standInOf(v)
		}
		if kind == "IP" {
			if at, _, ok := s.ipStandIns(v); ok {
				return at(0)
			}
		}
		return base(kind, v)
	}
}

func (s *Session) outsideShapes(text string, found []span) []span {
	if len(found) == 0 {
		return found
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if len(s.shapes) == 0 {
		return found
	}
	found = outsideOf(s.exactShapes.in(text, false), found)
	if s.foldShapes.all != nil && len(found) > 0 {
		found = outsideOf(s.foldShapes.in(lowerASCII(text), false), found)
	}
	return found
}

func (s *Session) addKnownSourceLocked(v string, src knownSource) {
	more := s.sources[v]
	for j := range more {
		if more[j].by == src.by && more[j].kind == src.kind && more[j].cat == src.cat {
			if src.score > more[j].score {
				more[j].score = src.score
			}
			return
		}
	}
	s.sources[strings.Clone(v)] = append(more, src)
}

func (s *Session) noteScores(text string, found []span) {
	if len(found) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.scores) >= sessionMaxValues {
		s.scores = map[string]float64{}
	}
	if len(s.sources) > 2*sessionMaxValues {
		live := make(map[string]struct{}, len(s.values))
		for _, v := range s.values {
			live[v] = struct{}{}
		}
		for v := range s.sources {
			if _, ok := live[v]; !ok {
				delete(s.sources, v)
			}
		}
	}
	for _, f := range found {
		if f.by == ByKnown || f.end-f.start < minKnown {
			continue
		}
		v, sc := text[f.start:f.end], float64(ruleFound)
		if f.by == ByModel && f.score > 0 {
			sc = f.score
		}
		if old, ok := s.scores[v]; !ok || sc > old {
			s.scores[strings.Clone(v)] = sc
		}
		var by knower
		switch f.by {
		case ByRule:
			by = knownByRule
		case ByYours:
			by = knownByYours
		case ByPlugin:
			by = knownByPlugin
		case ByModel:
			by = knownByModel
		default:
			continue
		}
		score := f.score
		if by == knownByModel && score <= 0 {
			score = ruleFound
		}
		s.addKnownSourceLocked(v, knownSource{kind: f.kind, cat: f.cat, by: by, score: score})
	}
}

func (s *Session) knownSpans(text string, o Options) []span {
	if !o.Secrets && !o.Personal || len(text) < minKnown {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if len(s.known) == 0 && len(s.crowded) == 0 {
		return nil
	}
	var out []span
	var near []knownValue
	end := 0
	for i := 0; i+minKnown <= len(text); i++ {
		if g := gram(text, i); s.knownBits[g/64]&(1<<(g%64)) == 0 {
			continue
		}
		var best *knownPick
		head := text[i : i+minKnown]
		here := s.known[head]
		if c := s.crowded[head]; c != nil {
			near, _ = c.startOf(text[i:], near[:0])
			here = near
		}
		for _, k := range here {
			if !strings.HasPrefix(text[i:], k.v) {
				continue
			}
			srcs, sourced := s.sources[k.v]
			pick, ok := o.pickKnown(text, i, k, srcs, sourced)
			if !ok {
				continue
			}
			if !sourced {
				sc, scored := s.scores[k.v]
				if scored && sc < o.MinScore {
					continue
				}
				if scored && sc < ruleFound && k.kind == "SECRET" && wordsOnly(k.v) && !assignedSecret(text, i) {
					continue
				}
				if scored && sc < ruleFound && k.kind == "SECRET" && codeName(k.v) && !credentialAt(text, i) {
					continue
				}
			}
			if best != nil && len(k.v) <= len(best.v) || !standsAlone(pick.kind, text, i, i+len(k.v)) {
				continue
			}
			if pick.cat == "" && pick.by != knownByPlugin && pick.by != knownByYours && packageAt(text, i, i+len(k.v)) {
				continue
			}
			next := pick
			best = &next
		}
		if best != nil && i+len(best.v) > end {
			out = append(out, span{i, i + len(best.v), best.kind, ByKnown, best.score, false, best.by, best.cat})
			end = i + len(best.v)
		}
	}
	return out
}

// MaskTexts masks a batch of texts in this session, running o.Model once across
// all texts, updating the session's in-memory vault and known index, and
// returning the masked texts, collected hits, and placeholders touched in this
// call (ph -> raw) so callers can perform zero-IPC streaming restore.
func (s *Session) MaskTexts(texts []string, o Options) ([]string, []SessionHit, map[string]string) {
	o.Session = s
	o.sent = true
	o.keys = takeKeys()
	defer giveKeys(o.keys)
	o = withModel(o, texts)

	added := make(map[string]string)
	put := s.putFunc(o, added)

	out := make([]string, len(texts))
	var hits []SessionHit
	prevSeen := o.Seen
	for idx, text := range texts {
		i := idx
		o.Seen = func(h Hit) {
			isShape := !strings.HasPrefix(h.Placeholder, "{{")
			hits = append(hits, SessionHit{Hit: h, ItemIndex: i, Shape: isShape})
			// Ensure every placeholder seen in this turn (new, keepKeyForm shape, stand-in,
			// or ByKnown historical reuse) is always exported in phToRaw for StreamRestorer.
			if raw, ok := s.Value(h.Placeholder); ok && raw != "" {
				added[h.Placeholder] = raw
			} else if _, bare := splitName(h.Placeholder); bare != "" && bare != h.Placeholder {
				if raw, ok := s.Value(bare); ok && raw != "" {
					added[bare] = raw
				}
			}
			if prevSeen != nil {
				prevSeen(h)
			}
		}
		masked, _ := mask(text, o, put, false)
		out[i] = masked
	}

	// Also export any existing session placeholder (brace tag or shaped stand-in)
	// that appears verbatim in the masked texts (e.g. echoed across turns) so
	// Node's StreamRestorer is guaranteed 100% synchronized even after vault churn.
	s.mu.RLock()
	for _, text := range out {
		if text == "" || len(s.values) == 0 {
			continue
		}
		if strings.Contains(text, "{{") {
			for p, raw := range s.values {
				if strings.HasPrefix(p, "{{") && strings.Contains(text, p) {
					added[p] = raw
				}
			}
		}
		if len(s.shapes) > 0 {
			for _, sp := range s.exactShapes.in(text, false) {
				if raw, ok := s.values[sp.f]; ok {
					added[sp.f] = raw
				}
			}
			if s.foldShapes.all != nil {
				low := lowerASCII(text)
				for _, sp := range s.foldShapes.in(low, false) {
					if raw, ok := s.values[sp.f]; ok {
						added[sp.f] = raw
					}
				}
			}
		}
	}
	s.mu.RUnlock()

	return out, hits, added
}

// PreviewTexts runs the exact same detection and formatting pipeline without
// mutating the session's vault or known index.
func (s *Session) PreviewTexts(texts []string, o Options) ([]string, []SessionHit) {
	o.Session = s
	o.sent = false
	o.keys = takeKeys()
	defer giveKeys(o.keys)
	o = withModel(o, texts)

	put := s.previewPutFunc(o)
	out := make([]string, len(texts))
	var hits []SessionHit
	prevSeen := o.Seen
	for idx, text := range texts {
		i := idx
		o.Seen = func(h Hit) {
			isShape := !strings.HasPrefix(h.Placeholder, "{{")
			hits = append(hits, SessionHit{Hit: h, ItemIndex: i, Shape: isShape})
			if prevSeen != nil {
				prevSeen(h)
			}
		}
		masked, _ := mask(text, o, put, false)
		out[i] = masked
	}
	return out, hits
}

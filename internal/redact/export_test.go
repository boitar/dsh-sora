package redact

// ModelKinds is modelKinds, exported for tests.
var ModelKinds = modelKinds

// Forget lets go of every value masked so far, so tests run cleanly in isolation.
func Forget() {
	mu.Lock()
	values = map[string]string{}
	used = map[string]uint64{}
	shapes = map[string]string{}
	scores = map[string]float64{}
	sources = map[string][]knownSource{}
	reindexKnown()
	reindexShapes()
	mu.Unlock()
	warnedMu.Lock()
	warned = map[string]warnedValue{}
	warnedMu.Unlock()
	resetSent()
}

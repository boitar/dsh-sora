package turbo

import (
	"container/list"
	"sync"
)

// CacheKey uniquely identifies a workspace file entry in the LRU cache.
type CacheKey struct {
	WorkspaceRoot string
	RelPath       string
}

type cacheEntry struct {
	key         CacheKey
	size        int64
	modTimeNano int64
	data        []byte
	isBinary    bool
}

// CacheStats reports current memory cache utilization and hit counters.
type CacheStats struct {
	Enabled  bool  `json:"enabled"`
	MaxBytes int64 `json:"maxBytes"`
	Bytes    int64 `json:"bytes"`
	Entries  int   `json:"entries"`
	Hits     int64 `json:"hits"`
	Misses   int64 `json:"misses"`
}

// FileCache is a small, bounded, thread-safe LRU content cache validated on
// every lookup by (size, modTimeUnixNano) — zero OS filesystem watchers needed.
type FileCache struct {
	mu       sync.Mutex
	maxBytes int64
	curBytes int64
	ll       *list.List
	items    map[CacheKey]*list.Element
	hits     int64
	misses   int64
}

// NewFileCache creates a bounded LRU cache capped to maxMB MiB (clamped to 0..32).
// Passing 0 disables caching completely.
func NewFileCache(maxMB int) *FileCache {
	if maxMB < 0 {
		maxMB = 0
	}
	if maxMB > MaxCacheMaxMB {
		maxMB = MaxCacheMaxMB
	}
	return &FileCache{
		maxBytes: int64(maxMB) * 1024 * 1024,
		ll:       list.New(),
		items:    make(map[CacheKey]*list.Element),
	}
}

// SetMaxMB adjusts the cache capacity (clamped to 0..32 MiB) and evicts excess entries.
func (c *FileCache) SetMaxMB(maxMB int) {
	if maxMB < 0 {
		maxMB = 0
	}
	if maxMB > MaxCacheMaxMB {
		maxMB = MaxCacheMaxMB
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.maxBytes = int64(maxMB) * 1024 * 1024
	if c.maxBytes == 0 {
		c.ll.Init()
		c.items = make(map[CacheKey]*list.Element)
		c.curBytes = 0
		return
	}
	c.evictLocked()
}

// Get returns cached file bytes only if (size, modTimeNano) still match exactly.
func (c *FileCache) Get(key CacheKey, size, modTimeNano int64) ([]byte, bool, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxBytes <= 0 {
		c.misses++
		return nil, false, false
	}
	elem, ok := c.items[key]
	if !ok {
		c.misses++
		return nil, false, false
	}
	ent := elem.Value.(*cacheEntry)
	if ent.size != size || ent.modTimeNano != modTimeNano {
		c.removeElementLocked(elem)
		c.misses++
		return nil, false, false
	}
	c.ll.MoveToFront(elem)
	c.hits++
	return ent.data, ent.isBinary, true
}

// Put stores file bytes under key if they fit within the configured ceiling.
func (c *FileCache) Put(key CacheKey, size, modTimeNano int64, data []byte, isBinary bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxBytes <= 0 {
		return
	}
	entryBytes := int64(len(data))
	if entryBytes > c.maxBytes {
		return
	}
	if elem, ok := c.items[key]; ok {
		c.removeElementLocked(elem)
	}
	// Make an owned copy so callers cannot mutate cached buffers.
	owned := make([]byte, len(data))
	copy(owned, data)
	ent := &cacheEntry{
		key:         key,
		size:        size,
		modTimeNano: modTimeNano,
		data:        owned,
		isBinary:    isBinary,
	}
	elem := c.ll.PushFront(ent)
	c.items[key] = elem
	c.curBytes += entryBytes
	c.evictLocked()
}

// Stats returns a snapshot of cache usage and hit/miss counters.
func (c *FileCache) Stats() CacheStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	return CacheStats{
		Enabled:  c.maxBytes > 0,
		MaxBytes: c.maxBytes,
		Bytes:    c.curBytes,
		Entries:  len(c.items),
		Hits:     c.hits,
		Misses:   c.misses,
	}
}

func (c *FileCache) evictLocked() {
	for c.curBytes > c.maxBytes && c.ll.Len() > 0 {
		back := c.ll.Back()
		if back == nil {
			break
		}
		c.removeElementLocked(back)
	}
}

func (c *FileCache) removeElementLocked(elem *list.Element) {
	ent := elem.Value.(*cacheEntry)
	c.ll.Remove(elem)
	delete(c.items, ent.key)
	c.curBytes -= int64(len(ent.data))
	if c.curBytes < 0 {
		c.curBytes = 0
	}
}

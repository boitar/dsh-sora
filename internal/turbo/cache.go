package turbo

import (
	"container/list"
	"os"
	"sync"
)

const cacheEntryOverheadBytes = 256

// CacheKey uniquely identifies a workspace file entry in the LRU cache.
type CacheKey struct {
	WorkspaceRoot string
	RelPath       string
}

type cacheEntry struct {
	key         CacheKey
	fileInfo    os.FileInfo
	size        int64
	modTimeNano int64
	costBytes   int64
	data        []byte
	isBinary    bool
}

// CacheStats reports current memory cache utilization and hit counters.
type CacheStats struct {
	Enabled    bool  `json:"enabled"`
	MaxBytes   int64 `json:"maxBytes"`
	MaxEntries int   `json:"maxEntries"`
	Bytes      int64 `json:"bytes"`
	Entries    int   `json:"entries"`
	Hits       int64 `json:"hits"`
	Misses     int64 `json:"misses"`
}

// FileCache is a small, bounded, thread-safe LRU content cache validated on
// every lookup by opened file identity (os.SameFile + size + modTimeUnixNano)
// with both byte and entry-count ceilings — zero OS filesystem watchers needed.
type FileCache struct {
	mu         sync.Mutex
	maxBytes   int64
	maxEntries int
	curBytes   int64
	ll         *list.List
	items      map[CacheKey]*list.Element
	hits       int64
	misses     int64
}

// NewFileCache creates a bounded LRU cache capped to maxMB MiB (clamped to 0..32)
// and MaxCacheEntries entries. Passing 0 disables caching completely.
func NewFileCache(maxMB int) *FileCache {
	if maxMB < 0 {
		maxMB = 0
	}
	if maxMB > MaxCacheMaxMB {
		maxMB = MaxCacheMaxMB
	}
	return &FileCache{
		maxBytes:   int64(maxMB) * 1024 * 1024,
		maxEntries: MaxCacheEntries,
		ll:         list.New(),
		items:      make(map[CacheKey]*list.Element),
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

func computeEntryCost(key CacheKey, dataLen int) int64 {
	return int64(dataLen) + int64(len(key.WorkspaceRoot)) + int64(len(key.RelPath)) + cacheEntryOverheadBytes
}

// Get returns cached file bytes ONLY if the safely opened file's identity
// (os.SameFile), size, and modTimeUnixNano all still match exactly.
func (c *FileCache) Get(key CacheKey, openedStat os.FileInfo) ([]byte, bool, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxBytes <= 0 || openedStat == nil {
		c.misses++
		return nil, false, false
	}
	elem, ok := c.items[key]
	if !ok {
		c.misses++
		return nil, false, false
	}
	ent := elem.Value.(*cacheEntry)
	if ent.fileInfo == nil ||
		!os.SameFile(ent.fileInfo, openedStat) ||
		ent.size != openedStat.Size() ||
		ent.modTimeNano != openedStat.ModTime().UnixNano() {
		c.removeElementLocked(elem)
		c.misses++
		return nil, false, false
	}
	c.ll.MoveToFront(elem)
	c.hits++
	return ent.data, ent.isBinary, true
}

// Put stores file bytes under key bound to openedStat if conservative entry cost fits.
func (c *FileCache) Put(key CacheKey, openedStat os.FileInfo, data []byte, isBinary bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxBytes <= 0 || openedStat == nil {
		return
	}
	cost := computeEntryCost(key, len(data))
	if cost > c.maxBytes {
		return
	}
	if elem, ok := c.items[key]; ok {
		c.removeElementLocked(elem)
	}
	owned := make([]byte, len(data))
	copy(owned, data)
	ent := &cacheEntry{
		key:         key,
		fileInfo:    openedStat,
		size:        openedStat.Size(),
		modTimeNano: openedStat.ModTime().UnixNano(),
		costBytes:   cost,
		data:        owned,
		isBinary:    isBinary,
	}
	elem := c.ll.PushFront(ent)
	c.items[key] = elem
	c.curBytes += cost
	c.evictLocked()
}

// Stats returns a snapshot of cache usage and hit/miss counters.
func (c *FileCache) Stats() CacheStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	return CacheStats{
		Enabled:    c.maxBytes > 0,
		MaxBytes:   c.maxBytes,
		MaxEntries: c.maxEntries,
		Bytes:      c.curBytes,
		Entries:    len(c.items),
		Hits:       c.hits,
		Misses:     c.misses,
	}
}

func (c *FileCache) evictLocked() {
	for (c.curBytes > c.maxBytes || len(c.items) > c.maxEntries) && c.ll.Len() > 0 {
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
	c.curBytes -= ent.costBytes
	if c.curBytes < 0 {
		c.curBytes = 0
	}
}

package harness

import (
	"sort"
	"strings"
	"unicode/utf16"
)

// encodeWindowsEnvBlock encodes KEY=VALUE environment entries into a Win32
// CREATE_UNICODE_ENVIRONMENT block (case-insensitively sorted, NUL-separated,
// double-NUL terminated UTF-16 code units).
func encodeWindowsEnvBlock(env []string) []uint16 {
	if len(env) == 0 {
		return nil
	}

	// Deduplicate case-insensitively (last value wins) and skip malformed entries.
	type kv struct {
		keyLower string
		raw      string
	}
	dedup := make(map[string]int, len(env))
	items := make([]kv, 0, len(env))
	for _, entry := range env {
		if entry == "" || strings.IndexByte(entry, 0) >= 0 {
			continue
		}
		eq := strings.IndexByte(entry, '=')
		if eq <= 0 {
			continue
		}
		keyLower := strings.ToLower(entry[:eq])
		if idx, exists := dedup[keyLower]; exists {
			items[idx].raw = entry
		} else {
			dedup[keyLower] = len(items)
			items = append(items, kv{keyLower: keyLower, raw: entry})
		}
	}
	if len(items) == 0 {
		return nil
	}

	sort.Slice(items, func(i, j int) bool {
		return items[i].keyLower < items[j].keyLower
	})

	var block []uint16
	for _, item := range items {
		block = append(block, utf16.Encode([]rune(item.raw))...)
		block = append(block, 0)
	}
	block = append(block, 0)
	return block
}

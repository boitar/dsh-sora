//go:build darwin

package rootfs

import (
	"fmt"
	"os"
	"syscall"
)

func fileIdentity(info os.FileInfo) (dev uint64, ino uint64, ok bool) {
	if info == nil {
		return 0, 0, false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, 0, false
	}
	return uint64(st.Dev), st.Ino, true
}

// fileVersion matches @deepseek-ai/dsh-fs-local versionOf(stat({ bigint: true })):
// `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`.
func fileVersion(info os.FileInfo) string {
	if info == nil {
		return ""
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return fmt.Sprintf("fallback:%d:%d", info.Size(), info.ModTime().UnixNano())
	}
	mtimeNs := st.Mtimespec.Nano()
	ctimeNs := st.Ctimespec.Nano()
	return fmt.Sprintf("%d:%d:%d:%d:%d", uint64(st.Dev), st.Ino, st.Size, mtimeNs, ctimeNs)
}

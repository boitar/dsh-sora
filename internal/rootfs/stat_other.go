//go:build !darwin && !linux

package rootfs

import (
	"fmt"
	"os"
)

func fileIdentity(_ os.FileInfo) (dev uint64, ino uint64, ok bool) {
	return 0, 0, false
}

func fileVersion(info os.FileInfo) string {
	if info == nil {
		return ""
	}
	return fmt.Sprintf("win:%d:%d", info.Size(), info.ModTime().UnixNano())
}

//go:build !windows

package rootfs

import (
	"errors"
	"syscall"
)

func openNoFollowFlag() int {
	return syscall.O_NOFOLLOW
}

func isPlatformSymlinkErr(err error) bool {
	return errors.Is(err, syscall.ELOOP)
}

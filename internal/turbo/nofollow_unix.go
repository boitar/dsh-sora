//go:build !windows

package turbo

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

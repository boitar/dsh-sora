//go:build !windows

package turbo

import (
	"errors"
	"syscall"
)

// openReadFlags uses O_NOFOLLOW | O_NONBLOCK so swapping a regular file with a
// symlink or FIFO never follows links and never hangs indefinitely in open().
func openReadFlags() int {
	return syscall.O_NOFOLLOW | syscall.O_NONBLOCK
}

func isPlatformSymlinkErr(err error) bool {
	return errors.Is(err, syscall.ELOOP)
}

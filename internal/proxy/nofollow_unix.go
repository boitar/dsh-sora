//go:build !windows

package proxy

import "syscall"

func openNoFollowFlag() int {
	return syscall.O_NOFOLLOW
}

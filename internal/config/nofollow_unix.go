//go:build !windows

package config

import "syscall"

func openNoFollowFlag() int {
	return syscall.O_NOFOLLOW
}

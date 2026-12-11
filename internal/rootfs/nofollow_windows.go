//go:build windows

package rootfs

func openNoFollowFlag() int {
	return 0
}

func isPlatformSymlinkErr(err error) bool {
	return false
}

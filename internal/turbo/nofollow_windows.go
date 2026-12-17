//go:build windows

package turbo

func openNoFollowFlag() int {
	return 0
}

func isPlatformSymlinkErr(err error) bool {
	return false
}

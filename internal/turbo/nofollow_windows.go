//go:build windows

package turbo

func openReadFlags() int {
	return 0
}

func isPlatformSymlinkErr(err error) bool {
	return false
}

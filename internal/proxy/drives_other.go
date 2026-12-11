//go:build !windows

package proxy

// detectFixedDrives returns an empty non-nil slice on non-Windows platforms.
func detectFixedDrives() []string {
	return []string{}
}

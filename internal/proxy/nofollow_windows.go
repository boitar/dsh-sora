//go:build windows

package proxy

func openNoFollowFlag() int {
	return 0
}

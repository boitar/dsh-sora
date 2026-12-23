//go:build windows

package turbo

// RunExecTrampoline is a no-op on Windows where CreateProcessW locks cwd handles directly.
func RunExecTrampoline(_ []string) int {
	return 2
}

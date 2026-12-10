//go:build !windows

package webview

func detectGPUEnvironment() GPUProbeResult {
	return GPUProbeResult{}
}

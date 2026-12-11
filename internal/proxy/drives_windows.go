//go:build windows

package proxy

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modKernel32          = windows.NewLazySystemDLL("kernel32.dll")
	procGetLogicalDrives = modKernel32.NewProc("GetLogicalDrives")
	procGetDriveTypeW    = modKernel32.NewProc("GetDriveTypeW")
)

// detectFixedDrives probes local fixed Windows drives via Win32
// kernel32!GetLogicalDrives + GetDriveTypeW (zero subprocesses, skips
// disconnected DRIVE_REMOTE shares).
func detectFixedDrives() []string {
	if err := procGetLogicalDrives.Find(); err != nil {
		return []string{}
	}
	if err := procGetDriveTypeW.Find(); err != nil {
		return []string{}
	}
	r1, _, _ := procGetLogicalDrives.Call()
	mask := uint32(r1)
	return filterFixedDrives(mask, func(root string) uint32 {
		ptr, err := windows.UTF16PtrFromString(root)
		if err != nil {
			return winDriveUnknown
		}
		dt, _, _ := procGetDriveTypeW.Call(uintptr(unsafe.Pointer(ptr)))
		return uint32(dt)
	})
}

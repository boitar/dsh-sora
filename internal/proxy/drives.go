package proxy

import "fmt"

const (
	// Win32 GetDriveTypeW return constants (documented in WinBase.h).
	winDriveUnknown   uint32 = 0
	winDriveNoRootDir uint32 = 1
	winDriveRemovable uint32 = 2
	winDriveFixed     uint32 = 3
	winDriveRemote    uint32 = 4
	winDriveCDROM     uint32 = 5
	winDriveRAMDisk   uint32 = 6
)

// filterFixedDrives converts a Win32 GetLogicalDrives bitmask into sorted
// fixed-drive root paths (e.g. "C:\\", "D:\\"), strictly keeping only
// DRIVE_FIXED (3) and never touching DRIVE_REMOTE or removable media.
// Always returns a non-nil slice so JSON marshals as `[]` rather than `null`.
func filterFixedDrives(mask uint32, getDriveType func(root string) uint32) []string {
	drives := []string{}
	if mask == 0 || getDriveType == nil {
		return drives
	}
	for i := 0; i < 26; i++ {
		if (mask & (1 << uint(i))) == 0 {
			continue
		}
		root := fmt.Sprintf("%c:\\", 'A'+i)
		if getDriveType(root) == winDriveFixed {
			drives = append(drives, root)
		}
	}
	return drives
}

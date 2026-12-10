//go:build windows

package webview

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	smRemoteSession           = 0x1000
	dxgiVendorMicrosoftBasic  = 0x1414
	dxgiAdapterFlagSoftware   = 0x2
	dxgiErrorNotFound         = 0x887A0002
)

var (
	iidIDXGIFactory1 = windows.GUID{
		Data1: 0x770aae78,
		Data2: 0xf26f,
		Data3: 0x4dba,
		Data4: [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87},
	}

	user32DLL           = windows.NewLazySystemDLL("user32.dll")
	procGetSystemMetric = user32DLL.NewProc("GetSystemMetrics")

	dxgiDLL                 = windows.NewLazySystemDLL("dxgi.dll")
	procCreateDXGIFactory1  = dxgiDLL.NewProc("CreateDXGIFactory1")
)

type comObject struct {
	vtbl uintptr
}

type dxgiFactory1Vtbl struct {
	QueryInterface        uintptr
	AddRef                uintptr
	Release               uintptr
	SetPrivateData        uintptr
	SetPrivateDataIface   uintptr
	GetPrivateData        uintptr
	GetParent             uintptr
	EnumAdapters          uintptr
	MakeWindowAssociation uintptr
	GetWindowAssociation  uintptr
	CreateSwapChain       uintptr
	CreateSoftwareAdapter uintptr
	EnumAdapters1         uintptr
}

type dxgiAdapter1Vtbl struct {
	QueryInterface        uintptr
	AddRef                uintptr
	Release               uintptr
	SetPrivateData        uintptr
	SetPrivateDataIface   uintptr
	GetPrivateData        uintptr
	GetParent             uintptr
	EnumOutputs           uintptr
	GetDesc               uintptr
	CheckInterfaceSupport uintptr
	GetDesc1              uintptr
}

type dxgiAdapterDesc1 struct {
	Description           [128]uint16
	VendorID              uint32
	DeviceID              uint32
	SubSysID              uint32
	Revision              uint32
	DedicatedVideoMemory  uintptr
	DedicatedSystemMemory uintptr
	SharedSystemMemory    uintptr
	AdapterLuid           [2]uint32
	Flags                 uint32
	_                     uint32
}

func detectGPUEnvironment() GPUProbeResult {
	var res GPUProbeResult
	if isWindowsRemoteSession() {
		res.IsRemoteSession = true
		res.Reason = "SM_REMOTESESSION detected (RDP/virtual desktop)"
	}
	if isDXGISoftwareOnly() {
		res.SoftwareRendererOnly = true
		if res.Reason == "" {
			res.Reason = "DXGI reports only software renderer adapters (0x1414 / DXGI_ADAPTER_FLAG_SOFTWARE)"
		} else {
			res.Reason += "; DXGI software renderer only"
		}
	}
	return res
}

func isWindowsRemoteSession() bool {
	if err := procGetSystemMetric.Find(); err != nil {
		return false
	}
	r1, _, _ := procGetSystemMetric.Call(uintptr(smRemoteSession))
	return r1 != 0
}

func isDXGISoftwareOnly() bool {
	if err := procCreateDXGIFactory1.Find(); err != nil {
		return false
	}

	var factoryPtr uintptr
	hr, _, _ := procCreateDXGIFactory1.Call(
		uintptr(unsafe.Pointer(&iidIDXGIFactory1)),
		uintptr(unsafe.Pointer(&factoryPtr)),
	)
	if int32(hr) < 0 || factoryPtr == 0 {
		return false
	}
	factory := (*comObject)(unsafe.Pointer(factoryPtr))
	fvtbl := (*dxgiFactory1Vtbl)(unsafe.Pointer(factory.vtbl))
	defer syscall.SyscallN(fvtbl.Release, factoryPtr)

	totalAdapters := 0
	hardwareAdapters := 0

	for i := uint32(0); i < 32; i++ {
		var adapterPtr uintptr
		enumHR, _, _ := syscall.SyscallN(
			fvtbl.EnumAdapters1,
			factoryPtr,
			uintptr(i),
			uintptr(unsafe.Pointer(&adapterPtr)),
		)
		if uint32(enumHR) == dxgiErrorNotFound {
			break
		}
		if int32(enumHR) < 0 || adapterPtr == 0 {
			break
		}

		adapter := (*comObject)(unsafe.Pointer(adapterPtr))
		avtbl := (*dxgiAdapter1Vtbl)(unsafe.Pointer(adapter.vtbl))

		var desc dxgiAdapterDesc1
		descHR, _, _ := syscall.SyscallN(
			avtbl.GetDesc1,
			adapterPtr,
			uintptr(unsafe.Pointer(&desc)),
		)
		syscall.SyscallN(avtbl.Release, adapterPtr)

		if int32(descHR) < 0 {
			continue
		}
		totalAdapters++
		isSoftware := desc.VendorID == dxgiVendorMicrosoftBasic || (desc.Flags&dxgiAdapterFlagSoftware) != 0
		if !isSoftware {
			hardwareAdapters++
		}
	}

	return totalAdapters > 0 && hardwareAdapters == 0
}

package runtime

import (
	"errors"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

// Snapshots need a generation check per bound terminal. Avoid launching ps on
// this path and keep sub-second precision even when the OS reuses a PID.
func coreProcessGeneration(pid int) (coreProcessInfo, error) {
	if pid <= 1 || int(int32(pid)) != pid {
		return coreProcessInfo{}, errors.New("invalid process")
	}
	info, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || int(info.Proc.P_pid) != pid || info.Proc.P_starttime.Sec <= 0 {
		return coreProcessInfo{}, errors.New("process generation unavailable")
	}
	return coreProcessInfo{
		birth:  strconv.FormatInt(info.Proc.P_starttime.Nano(), 10),
		parent: int(info.Eproc.Ppid), group: int(info.Eproc.Pgid),
		name: unix.ByteSliceToString(info.Proc.P_comm[:]),
	}, nil
}

func nativeClaudePIDDomain() string { return "darwin" }

// Claude uses the UTC ps lstart format, including the space-padded day.
func nativeClaudeProcStart(birth string) string {
	ns, err := strconv.ParseInt(birth, 10, 64)
	if err != nil {
		return ""
	}
	return time.Unix(0, ns).UTC().Format(time.ANSIC)
}

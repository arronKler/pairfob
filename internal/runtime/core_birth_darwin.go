package runtime

import (
	"errors"
	"strconv"

	"golang.org/x/sys/unix"
)

// Snapshots need a generation check per bound terminal. Avoid launching ps on
// this path and keep sub-second precision even when the OS reuses a PID.
func coreProcessBirth(pid, shell int) (string, error) {
	if pid <= 1 || int(int32(pid)) != pid {
		return "", errors.New("invalid process")
	}
	info, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || int(info.Proc.P_pid) != pid || info.Proc.P_starttime.Sec <= 0 {
		return "", errors.New("process generation unavailable")
	}
	if shell != 0 && (int(info.Eproc.Ppid) != shell || int(info.Eproc.Pgid) != shell) {
		return "", errors.New("Claude is outside the foreground shell job")
	}
	return strconv.FormatInt(info.Proc.P_starttime.Nano(), 10), nil
}

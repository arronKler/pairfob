package runtime

import (
	"errors"
	"os"
	"strconv"
	"strings"
)

// /proc/PID/stat field 22 is the start tick within this boot. The command
// in field 2 may contain spaces or parentheses. Only split after its last ')'.
func coreProcessGeneration(pid int) (coreProcessInfo, error) {
	if pid <= 1 {
		return coreProcessInfo{}, errors.New("invalid process")
	}
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return coreProcessInfo{}, err
	}
	stat := string(data)
	start, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	fields := strings.Fields(stat[end+1:])
	if start < 0 || end <= start || len(fields) <= 19 || fields[0] == "Z" {
		return coreProcessInfo{}, errors.New("process generation unavailable")
	}
	parent, err := strconv.Atoi(fields[1])
	if err != nil {
		return coreProcessInfo{}, err
	}
	group, err := strconv.Atoi(fields[2])
	if err != nil {
		return coreProcessInfo{}, err
	}
	if _, err := strconv.ParseUint(fields[19], 10, 64); err != nil {
		return coreProcessInfo{}, err
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return coreProcessInfo{}, err
	}
	return coreProcessInfo{
		birth:  strings.TrimSpace(string(boot)) + ":" + fields[19],
		parent: parent, group: group, name: stat[start+1 : end],
	}, nil
}

// A shared Claude profile can contain records from other hosts or containers.
func nativeClaudePIDDomain() string {
	machine, err := os.ReadFile("/etc/machine-id")
	if err != nil || len(strings.TrimSpace(string(machine))) != 32 {
		return ""
	}
	ns, err := os.Readlink("/proc/self/ns/pid")
	if err != nil {
		return ""
	}
	return "linux:" + strings.TrimSpace(string(machine)) + ":" + ns
}

func nativeClaudeProcStart(birth string) string {
	_, ticks, _ := strings.Cut(birth, ":")
	return ticks
}

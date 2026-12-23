package runtime

import (
	"errors"
	"os"
	"strconv"
	"strings"
)

// /proc/PID/stat field 22 is the start tick within this boot. The command
// in field 2 may contain spaces or parentheses. Only split after its last ')'.
func coreProcessGeneration(pid int) (string, int, error) {
	if pid <= 1 {
		return "", 0, errors.New("invalid process")
	}
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return "", 0, err
	}
	end := strings.LastIndexByte(string(data), ')')
	fields := strings.Fields(string(data[end+1:]))
	if end < 0 || len(fields) <= 19 || fields[0] == "Z" {
		return "", 0, errors.New("process generation unavailable")
	}
	var leader int
	if fields[1] == fields[2] {
		leader, _ = strconv.Atoi(fields[1])
	}
	if _, err := strconv.ParseUint(fields[19], 10, 64); err != nil {
		return "", 0, err
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return "", 0, err
	}
	return strings.TrimSpace(string(boot)) + ":" + fields[19], leader, nil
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

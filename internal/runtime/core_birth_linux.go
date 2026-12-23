package runtime

import (
	"errors"
	"os"
	"strconv"
	"strings"
)

// /proc/PID/stat field 22 is the start tick within this boot. The command
// in field 2 may contain spaces or parentheses. Only split after its last ')'.
func coreProcessBirth(pid, shell int) (string, error) {
	if pid <= 1 {
		return "", errors.New("invalid process")
	}
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return "", err
	}
	end := strings.LastIndexByte(string(data), ')')
	fields := strings.Fields(string(data[end+1:]))
	if end < 0 || len(fields) <= 19 || fields[0] == "Z" {
		return "", errors.New("process generation unavailable")
	}
	if shell != 0 && (fields[1] != strconv.Itoa(shell) || fields[2] != strconv.Itoa(shell)) {
		return "", errors.New("Claude is outside the foreground shell job")
	}
	if _, err := strconv.ParseUint(fields[19], 10, 64); err != nil {
		return "", err
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(boot)) + ":" + fields[19], nil
}

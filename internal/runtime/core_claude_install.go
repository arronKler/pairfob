package runtime

import (
	"errors"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
)

const claudeHookMarker = " # pairfob-hc-claude"

// Pin both executables at install time. A hook runs in arbitrary project
// directories whose PATH may not match the daemon's. Outside hc do nothing.
func installCoreClaudeHook(binary, command string) error {
	if goruntime.GOOS != "darwin" && goruntime.GOOS != "linux" {
		return errors.New("Claude observation requires macOS or Linux")
	}
	root, err := claudeConfigDir()
	if err != nil || !filepath.IsAbs(root) {
		return errors.New("Claude configuration directory unavailable")
	}
	hc, err := exec.LookPath(command)
	if err != nil {
		return errors.New("herdr-core (hc) is required for Claude observation")
	}
	hc, err = filepath.Abs(hc)
	if err != nil || !filepath.IsAbs(binary) || strings.ContainsAny(binary+hc, "\x00\r\n") {
		return errors.New("invalid hook executable path")
	}
	hook := "if [ -n \"$HC_TERMINAL_ID\" ] && [ -n \"$HC_TERMINAL_SOCKET\" ] && [ -x " + shellQuoteHook(binary) + " ]; then " +
		`HC_SOCKET="$HC_TERMINAL_SOCKET" exec ` + shellQuoteHook(binary) + " agent-hook claude " + shellQuoteHook(hc) + "; fi" + claudeHookMarker
	agentHookInstallMu.Lock()
	defer agentHookInstallMu.Unlock()
	return installSettingsHooks(filepath.Join(root, "settings.json"), "Claude", []string{"SessionStart", "SessionEnd"}, map[string]any{
		"type": "command", "command": hook, "timeout": 5,
	})
}

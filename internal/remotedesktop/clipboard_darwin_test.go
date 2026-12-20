//go:build darwin && cgo

package remotedesktop

import (
	"os/exec"
	"path/filepath"
	"testing"
)

func TestClipboardChecksPFUnlockedDirectly(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "clipboard-lock")
	cmd := exec.Command(
		"xcrun", "clang", "-fblocks", "testdata/clipboard_lock.m",
		"-framework", "Cocoa", "-framework", "ApplicationServices",
		"-framework", "ScreenCaptureKit", "-framework", "VideoToolbox",
		"-o", exe,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compile: %v: %s", err, out)
	}
	if out, err := exec.Command(exe).CombinedOutput(); err != nil {
		t.Fatalf("clipboard lock test failed: %v: %s", err, out)
	}
}

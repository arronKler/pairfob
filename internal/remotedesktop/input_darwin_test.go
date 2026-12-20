//go:build darwin && cgo

package remotedesktop

import (
	"os/exec"
	"path/filepath"
	"testing"
)

func TestDesktopKeyboardAutorepeatAndRelease(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "input-repeat")
	cmd := exec.Command("xcrun", "clang", "-fblocks", "testdata/input_repeat.m",
		"-framework", "Cocoa", "-framework", "ApplicationServices", "-framework", "CoreGraphics", "-o", exe)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compile: %v: %s", err, out)
	}
	if out, err := exec.Command(exe).CombinedOutput(); err != nil {
		t.Fatalf("input repeat test: %v: %s", err, out)
	}
}

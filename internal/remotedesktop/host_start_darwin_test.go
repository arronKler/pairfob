//go:build darwin && cgo

package remotedesktop

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestHelperFlushesDisplayBeforeMedia(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "host-start")
	cmd := exec.Command("xcrun", "clang", "-fblocks", "testdata/host_start.m", "-framework", "Cocoa",
		"-framework", "Carbon", "-framework", "ApplicationServices", "-framework", "ScreenCaptureKit", "-framework", "IOKit", "-o", exe)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compile: %v: %s", err, out)
	}
	for _, tc := range []struct {
		args []string
		data []byte
	}{
		{nil, []byte{1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 'o', 'k'}},
		{[]string{"reject-flush"}, nil},
	} {
		out, err := exec.Command(exe, tc.args...).Output()
		if err != nil {
			t.Fatal(err)
		}
		line, data, ok := bytes.Cut(out, []byte{'\n'})
		var status struct{ Display string }
		if !ok || json.Unmarshal(line, &status) != nil || status.Display != "Test display" || !bytes.Equal(data, tc.data) {
			t.Fatalf("helper stdout: %q", out)
		}
	}
}

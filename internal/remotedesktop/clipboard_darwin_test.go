//go:build darwin && cgo

package remotedesktop

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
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

func TestClipboardRoundTripAndBounds(t *testing.T) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		t.Fatal(err)
	}
	board := "pairfob.test.clipboard." + hex.EncodeToString(raw[:])

	if got, err := readClipboardFrom(board); errors.Is(err, ErrLocked) {
		t.Skip("macOS GUI session is locked or headless")
	} else if err != nil || got != "" {
		t.Fatalf("empty pasteboard read = (%q, %v), want (\"\", nil)", got, err)
	}

	want := "hello macOS clipboard 日本語\nline2"
	if err := writeClipboardTo(board, want); err != nil {
		t.Fatalf("writeClipboardTo: %v", err)
	}
	if got, err := readClipboardFrom(board); err != nil || got != want {
		t.Fatalf("readClipboardFrom = (%q, %v), want %q", got, err, want)
	}

	if err := writeClipboardTo(board, ""); err != nil {
		t.Fatalf("write empty: %v", err)
	}
	if got, err := readClipboardFrom(board); err != nil || got != "" {
		t.Fatalf("read after empty write = (%q, %v), want (\"\", nil)", got, err)
	}

	exact := strings.Repeat("a", MaxClipboardBytes)
	if err := writeClipboardTo(board, exact); err != nil {
		t.Fatalf("write exact limit: %v", err)
	}
	if got, err := readClipboardFrom(board); err != nil || len(got) != MaxClipboardBytes {
		t.Fatalf("read exact limit = (%d, %v), want %d", len(got), err, MaxClipboardBytes)
	}

	over := strings.Repeat("b", MaxClipboardBytes+1)
	if err := writeClipboardTo(board, over); !errors.Is(err, ErrClipboardTooLarge) {
		t.Fatalf("over-limit write = %v, want ErrClipboardTooLarge", err)
	}
	if err := writeClipboardTo(board, string([]byte{0xff, 0xfe})); err == nil {
		t.Fatal("expected invalid UTF-8 write to fail")
	}
}

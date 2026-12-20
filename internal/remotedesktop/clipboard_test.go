package remotedesktop

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"runtime"
	"strings"
	"testing"
)

func TestClipboardRoundTripAndBounds(t *testing.T) {
	if runtime.GOOS != "darwin" {
		if _, err := ReadClipboard(); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("non-darwin ReadClipboard = %v, want ErrUnavailable", err)
		}
		if err := WriteClipboard("hi"); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("non-darwin WriteClipboard = %v, want ErrUnavailable", err)
		}
		return
	}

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

//go:build !darwin || !cgo

package remotedesktop

import (
	"errors"
	"testing"
)

func TestClipboardUnavailable(t *testing.T) {
	if _, err := ReadClipboard(); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("stub ReadClipboard = %v, want ErrUnavailable", err)
	}
	if err := WriteClipboard("hi"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("stub WriteClipboard = %v, want ErrUnavailable", err)
	}
}

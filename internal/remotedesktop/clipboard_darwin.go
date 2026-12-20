//go:build darwin && cgo

package remotedesktop

/*
#cgo CFLAGS: -fblocks
#cgo LDFLAGS: -framework Cocoa
#include <stddef.h>
#include <stdlib.h>
int pfClipboardRead(const char *name, char **outText, size_t *outLen, size_t maxBytes);
int pfClipboardWrite(const char *name, const char *text, size_t len, size_t maxBytes);
*/
import "C"
import (
	"errors"
	"sync"
	"unicode/utf8"
	"unsafe"
)

var clipboardMu sync.Mutex

func readClipboardFrom(name string) (string, error) {
	var cName *C.char
	if name != "" {
		cName = C.CString(name)
		defer C.free(unsafe.Pointer(cName))
	}
	var outText *C.char
	var outLen C.size_t
	clipboardMu.Lock()
	rc := C.pfClipboardRead(cName, &outText, &outLen, C.size_t(MaxClipboardBytes))
	clipboardMu.Unlock()
	if outText != nil {
		defer C.free(unsafe.Pointer(outText))
	}
	switch rc {
	case 0:
		if outText == nil || outLen == 0 {
			return "", nil
		}
		text := C.GoStringN(outText, C.int(outLen))
		if !utf8.ValidString(text) {
			return "", errors.New("clipboard contains invalid UTF-8")
		}
		return text, nil
	case -2:
		return "", ErrClipboardTooLarge
	case -3:
		return "", errors.New("clipboard contains invalid UTF-8")
	case -4:
		return "", ErrLocked
	default:
		return "", errors.New("failed to read macOS clipboard")
	}
}

func writeClipboardTo(name, text string) error {
	if !utf8.ValidString(text) {
		return errors.New("clipboard text is not valid UTF-8")
	}
	if len(text) > MaxClipboardBytes {
		return ErrClipboardTooLarge
	}
	var cName *C.char
	if name != "" {
		cName = C.CString(name)
		defer C.free(unsafe.Pointer(cName))
	}
	var ptr *C.char
	if len(text) > 0 {
		buf := C.CBytes([]byte(text))
		defer C.free(buf)
		ptr = (*C.char)(buf)
	}
	clipboardMu.Lock()
	rc := C.pfClipboardWrite(cName, ptr, C.size_t(len(text)), C.size_t(MaxClipboardBytes))
	clipboardMu.Unlock()
	switch rc {
	case 0:
		return nil
	case -2:
		return ErrClipboardTooLarge
	case -3:
		return errors.New("clipboard text is not valid UTF-8")
	case -4:
		return ErrLocked
	default:
		return errors.New("failed to write macOS clipboard")
	}
}

// ReadClipboard reads UTF-8 plain text from the macOS general pasteboard, capped at 192 KiB.
func ReadClipboard() (string, error) {
	return readClipboardFrom("")
}

// WriteClipboard writes UTF-8 plain text to the macOS general pasteboard, capped at 192 KiB.
func WriteClipboard(text string) error {
	return writeClipboardTo("", text)
}

func (LocalHost) ReadClipboard() (string, error)   { return ReadClipboard() }
func (LocalHost) WriteClipboard(text string) error { return WriteClipboard(text) }

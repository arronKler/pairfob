//go:build !darwin || !cgo

package remotedesktop

// ReadClipboard is unavailable on non-macOS hosts.
func ReadClipboard() (string, error) { return "", ErrUnavailable }

// WriteClipboard is unavailable on non-macOS hosts.
func WriteClipboard(string) error { return ErrUnavailable }

func (LocalHost) ReadClipboard() (string, error) { return "", ErrUnavailable }
func (LocalHost) WriteClipboard(string) error    { return ErrUnavailable }

package remotedesktop

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"testing"

	"github.com/pion/webrtc/v4"
)

// 180 interleaved video/audio records of each kind model three seconds of
// capture continuing during ICE negotiation. No transport sends are timed.
func BenchmarkDesktopMediaDrain(b *testing.B) {
	var stream bytes.Buffer
	for i := 0; i < 180; i++ {
		for _, payload := range []struct {
			kind byte
			size int
		}{{4, 16 << 10}, {2, 240}} {
			var header [13]byte
			header[0] = payload.kind
			binary.BigEndian.PutUint32(header[1:5], uint32(payload.size))
			stream.Write(header[:])
			stream.Write(make([]byte, payload.size))
		}
	}
	p := &mediaPeer{pc: &webrtc.PeerConnection{}}
	b.SetBytes(int64(stream.Len()))
	b.ReportAllocs()
	for b.Loop() {
		pumpMedia(bufio.NewReader(bytes.NewReader(stream.Bytes())), p)
	}
}

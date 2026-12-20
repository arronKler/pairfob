package remotedesktop

import (
	"sync"
	"testing"
	"time"

	"github.com/pion/rtcp"
)

func TestDesktopVideoFeedback(t *testing.T) {
	f := newVideoFeedback("motion")
	now := time.Now()
	rr := func(loss uint8) rtcp.Packet {
		return &rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{FractionLost: loss}}}
	}
	f.receive([]rtcp.Packet{&rtcp.PictureLossIndication{}, rr(32)}, now)
	select {
	case <-f.keyframes:
	default:
		t.Fatal("missing keyframe")
	}
	if rate := <-f.rates; rate != 3375000 {
		t.Fatal(rate)
	}
	f.receive([]rtcp.Packet{&rtcp.FullIntraRequest{}, rr(45)}, now.Add(time.Millisecond))
	if len(f.keyframes) != 0 || len(f.rates) != 0 {
		t.Fatal("feedback flood")
	}
	f.receive([]rtcp.Packet{&rtcp.FullIntraRequest{}, &rtcp.ReceiverEstimatedMaximumBitrate{Bitrate: 300000}}, now.Add(time.Second))
	if len(f.keyframes) != 1 || <-f.rates != 500000 {
		t.Fatal("FIR or bitrate floor")
	}
	f.receive([]rtcp.Packet{rr(0)}, now.Add(5*time.Second))
	if <-f.rates != 750000 {
		t.Fatal("clean network did not recover")
	}
}

func TestDesktopVideoFeedbackSetQualityConcurrent(t *testing.T) {
	f := newVideoFeedback("balanced")
	f.setQuality("detail")
	now := time.Now()
	// After switching to detail (12 Mbps ceiling), 12.5% loss drops to 9 Mbps.
	f.receive([]rtcp.Packet{&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{FractionLost: 32}}}}, now)
	if rate := <-f.rates; rate != 9000000 {
		t.Fatalf("detail loss rate = %d, want 9000000", rate)
	}
	// Switching to motion drains any stale queued rate and resets ceiling to 4.5 Mbps.
	f.receive([]rtcp.Packet{&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{FractionLost: 32}}}}, now.Add(2*time.Second))
	f.setQuality("motion")
	if len(f.rates) != 0 {
		t.Fatalf("setQuality did not drain stale queued rate")
	}
	f.receive([]rtcp.Packet{&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{FractionLost: 32}}}}, now.Add(3*time.Second))
	if rate := <-f.rates; rate != 3375000 {
		t.Fatalf("motion loss rate = %d, want 3375000", rate)
	}

	// Concurrent receive + setQuality must be race-free under -race.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		base := time.Now()
		for i := 0; i < 200; i++ {
			f.receive([]rtcp.Packet{
				&rtcp.PictureLossIndication{},
				&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{FractionLost: uint8(i % 40)}}},
			}, base.Add(time.Duration(i)*time.Second))
		}
	}()
	go func() {
		defer wg.Done()
		presets := []string{"balanced", "detail", "motion"}
		for i := 0; i < 200; i++ {
			f.setQuality(presets[i%len(presets)])
		}
	}()
	wg.Wait()
}

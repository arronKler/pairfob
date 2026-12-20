package remotedesktop

import (
	"sync"
	"time"

	"github.com/pion/rtcp"
)

// A single RTCP reader owns the rate estimate, while setQuality may update
// the quality ceiling from an RPC goroutine. The helper writer consumes only
// the latest target and at most one outstanding keyframe request.
type videoFeedback struct {
	mu                sync.Mutex
	keyframes         chan struct{}
	rates             chan int
	lastKey, lastRate time.Time
	rate, ceiling     int
}

func qualityBitrate(quality string) int {
	switch quality {
	case "motion":
		return 4500000
	case "detail":
		return 12000000
	default:
		return 8000000
	}
}

func newVideoFeedback(quality string) *videoFeedback {
	capacity := qualityBitrate(quality)
	return &videoFeedback{rate: capacity, ceiling: capacity, keyframes: make(chan struct{}, 1), rates: make(chan int, 1)}
}

func (f *videoFeedback) setQuality(quality string) {
	capacity := qualityBitrate(quality)
	f.mu.Lock()
	f.ceiling = capacity
	f.rate = capacity
	f.lastRate = time.Time{}
	f.mu.Unlock()
	select {
	case <-f.rates:
	default:
	}
}

func (f *videoFeedback) receive(packets []rtcp.Packet, now time.Time) {
	loss := -1
	remb := -1
	key := false
	for _, packet := range packets {
		switch report := packet.(type) {
		case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
			key = true
		case *rtcp.ReceiverReport:
			for _, block := range report.Reports {
				loss = max(loss, int(block.FractionLost))
			}
		case *rtcp.ReceiverEstimatedMaximumBitrate:
			if report.Bitrate > 0 {
				r := int(report.Bitrate)
				if remb < 0 || r < remb {
					remb = r
				}
			}
		}
	}
	sendKey := false
	sendRate := false
	target := 0
	f.mu.Lock()
	if key && now.Sub(f.lastKey) >= 250*time.Millisecond {
		f.lastKey = now
		sendKey = true
	}
	if now.Sub(f.lastRate) >= time.Second {
		target = f.ceiling
		if remb > 0 && remb < target {
			target = remb
		}
		// RR loss is a fraction of 256. Decrease promptly and recover slowly.
		switch {
		case loss >= 13:
			target = min(target, f.rate*3/4)
		case loss >= 0 && loss <= 2 && now.Sub(f.lastRate) >= 3*time.Second:
			target = min(target, f.rate+250000)
		default:
			target = min(target, f.rate)
		}
		target = max(500000, target)
		if target != f.rate {
			f.rate, f.lastRate = target, now
			sendRate = true
		}
	}
	f.mu.Unlock()
	if sendKey {
		select {
		case f.keyframes <- struct{}{}:
		default:
		}
	}
	if sendRate {
		select {
		case <-f.rates:
		default:
		}
		f.rates <- target
	}
}

func (f *videoFeedback) requestKeyframe() {
	f.mu.Lock()
	f.lastKey = time.Time{}
	f.mu.Unlock()
	select {
	case f.keyframes <- struct{}{}:
	default:
	}
}

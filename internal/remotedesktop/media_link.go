package remotedesktop

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

const mediaDisconnectGrace = 3500 * time.Millisecond

// ErrMediaPaused means that this input was refused before entering the helper queue.
var ErrMediaPaused = errors.New("desktop input paused")

type queuedInput struct {
	event Event
	epoch uint64
}

type mediaLink struct {
	mu         sync.Mutex
	connected  bool
	overloaded bool
	restarting bool
	epoch      uint64
	grace      *time.Timer
	ctx        context.Context
	cancel     context.CancelFunc
	current    func() webrtc.PeerConnectionState
	onConnect  func()
	input      chan queuedInput
}

func (l *mediaLink) stopGrace() {
	if l.grace != nil {
		l.grace.Stop()
		l.grace = nil
	}
}

func (l *mediaLink) armGraceLocked() {
	if l.restarting || l.grace != nil {
		return
	}
	epoch := l.epoch
	l.grace = time.AfterFunc(mediaDisconnectGrace, func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.ctx.Err() == nil && !l.restarting && !l.connected && epoch == l.epoch && l.current() != webrtc.PeerConnectionStateConnected {
			l.cancel()
		}
	})
}

func (l *mediaLink) beginRestart() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.restarting = true
	l.stopGrace()
}

func (l *mediaLink) endRestart() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.restarting = false
	if l.ctx.Err() != nil {
		return
	}
	if !l.connected && l.current() == webrtc.PeerConnectionStateDisconnected {
		l.armGraceLocked()
	}
}

// Disconnect invalidates events that have not reached the helper. Its single
// writer sends the release after any write already in flight and before new input.
func (l *mediaLink) pause() {
	if !l.connected {
		return
	}
	l.connected = false
	l.overloaded = false
	l.discardAndRelease()
}

func (l *mediaLink) discardAndRelease() {
	l.epoch++
	for {
		select {
		case <-l.input:
		default:
			l.input <- queuedInput{event: Event{Kind: "release"}, epoch: l.epoch}
			return
		}
	}
}

func (l *mediaLink) changed(notice webrtc.PeerConnectionState) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.ctx.Err() != nil {
		l.stopGrace()
		return
	}
	// Pion invokes notices on separate goroutines. Even a delayed disconnect
	// invalidates queued input, but only the current state can arm the deadline.
	if notice == webrtc.PeerConnectionStateDisconnected {
		l.pause()
	}
	switch l.current() {
	case webrtc.PeerConnectionStateConnected:
		l.stopGrace()
		if !l.connected {
			l.connected = true
			l.onConnect()
		}
	case webrtc.PeerConnectionStateDisconnected:
		l.pause()
		l.armGraceLocked()
	case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
		l.pause()
		l.stopGrace()
		l.cancel()
	}
}

func (l *mediaLink) enqueue(e Event) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.ctx.Err() != nil {
		return ErrUnavailable
	}
	if !l.connected || l.current() != webrtc.PeerConnectionStateConnected {
		l.pause()
		if e.Kind == "release" {
			return nil // pause already queued a release, or control was never active
		}
		return ErrMediaPaused
	}
	// A burst may include a key-up that never fits. Release locally even if
	// the viewer disappears before it can acknowledge the pause.
	if l.overloaded {
		if e.Kind != "release" {
			return ErrMediaPaused
		}
		l.overloaded = false
		return nil // the local release precedes any newly admitted input
	}
	select {
	case l.input <- queuedInput{event: e, epoch: l.epoch}:
		return nil
	default:
		l.discardAndRelease()
		if e.Kind == "release" {
			return nil
		}
		l.overloaded = true
		return ErrMediaPaused
	}
}

func (l *mediaLink) canWrite(input queuedInput) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.ctx.Err() == nil && (input.event.Kind == "release" ||
		(l.connected && input.epoch == l.epoch && l.current() == webrtc.PeerConnectionStateConnected))
}

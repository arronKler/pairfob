package remotedesktop

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestMediaDisconnectPurgesInputAndRecoversBeforeDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		state := webrtc.PeerConnectionStateNew
		connected := 0
		link := &mediaLink{ctx: ctx, cancel: cancel, input: make(chan queuedInput, 2),
			current: func() webrtc.PeerConnectionState { return state }, onConnect: func() { connected++ }}
		x := 0.5
		down := Event{Kind: "down", X: &x, Y: &x, Button: "left"}
		release := Event{Kind: "release"}
		if !errors.Is(link.enqueue(down), ErrMediaPaused) {
			t.Fatal("accepted control before the first media connection")
		}
		change := func(next webrtc.PeerConnectionState) {
			state = next
			link.changed(next)
		}
		change(webrtc.PeerConnectionStateConnected)
		if err := link.enqueue(down); err != nil {
			t.Fatal(err)
		}
		inFlight := <-link.input
		for i := 0; i < cap(link.input); i++ {
			if err := link.enqueue(down); err != nil {
				t.Fatal(err)
			}
		}

		state = webrtc.PeerConnectionStateDisconnected
		if !errors.Is(link.enqueue(down), ErrMediaPaused) {
			t.Fatal("accepted input before disconnect callback")
		}
		link.changed(state)
		if err := link.enqueue(release); err != nil || len(link.input) != 1 {
			t.Fatalf("release during grace: err=%v queued=%d", err, len(link.input))
		}
		time.Sleep(mediaDisconnectGrace - time.Millisecond)
		change(webrtc.PeerConnectionStateConnected)
		time.Sleep(mediaDisconnectGrace)
		if ctx.Err() != nil || connected != 2 || link.canWrite(inFlight) {
			t.Fatalf("recovery: context=%v connected=%d stale input=%v", ctx.Err(), connected, link.canWrite(inFlight))
		}
		if err := link.enqueue(down); err != nil {
			t.Fatal(err)
		}
		first, second := <-link.input, <-link.input
		if first.event.Kind != "release" || !link.canWrite(first) || second.event.Kind != "down" || !link.canWrite(second) {
			t.Fatal("held buttons were not released before resumed control")
		}

		change(webrtc.PeerConnectionStateDisconnected)
		time.Sleep(time.Second)
		link.changed(state)
		time.Sleep(mediaDisconnectGrace - time.Second)
		synctest.Wait()
		if ctx.Err() == nil {
			t.Fatal("repeated disconnected callback extended media lease")
		}
	})
}

func TestMediaGraceDoesNotMaskFailureOrOverrideControlLease(t *testing.T) {
	for _, cause := range []string{"media failed", "control lease expired"} {
		t.Run(cause, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			state := webrtc.PeerConnectionStateConnected
			link := &mediaLink{ctx: ctx, cancel: cancel, input: make(chan queuedInput, 1),
				current: func() webrtc.PeerConnectionState { return state }, onConnect: func() {}}
			link.changed(state)
			state = webrtc.PeerConnectionStateDisconnected
			link.changed(state)
			if cause == "media failed" {
				state = webrtc.PeerConnectionStateFailed
			} else {
				cancel()
			}
			link.changed(state)
			if ctx.Err() == nil || link.grace != nil {
				t.Fatal("grace kept terminated stream alive")
			}
		})
	}
}

func TestInputBurstReleasesHeldInputWithoutClosingMedia(t *testing.T) {
	link := &mediaLink{ctx: t.Context(), connected: true, input: make(chan queuedInput, 32),
		current: func() webrtc.PeerConnectionState { return webrtc.PeerConnectionStateConnected }}
	key := Event{Kind: "keydown", Code: "ShiftLeft"}
	for burst := 0; burst < 100; burst++ {
		for i := 0; i < cap(link.input); i++ {
			if err := link.enqueue(key); err != nil {
				t.Fatal(err)
			}
		}
		for i := 0; i < 4; i++ {
			if err := link.enqueue(key); !errors.Is(err, ErrMediaPaused) {
				t.Fatalf("burst %d: expected recoverable rejection, got %v", burst, err)
			}
		}
		if len(link.input) != 1 || (<-link.input).event.Kind != "release" {
			t.Fatal("saturation did not release held input")
		}
		if err := link.enqueue(Event{Kind: "release"}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-link.input:
		default:
		}
	}
}

func TestMediaDisconnectGracePausesDuringRestartAndResumesAfter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		state := webrtc.PeerConnectionStateConnected
		link := &mediaLink{ctx: ctx, cancel: cancel, input: make(chan queuedInput, 2),
			current: func() webrtc.PeerConnectionState { return state }, onConnect: func() {}}
		link.changed(state)

		state = webrtc.PeerConnectionStateDisconnected
		link.changed(state)
		link.beginRestart()
		time.Sleep(mediaDisconnectGrace * 2)
		synctest.Wait()
		if ctx.Err() != nil {
			t.Fatal("disconnect grace expired while DesktopRestart was in flight")
		}

		link.endRestart()
		time.Sleep(mediaDisconnectGrace - time.Millisecond)
		synctest.Wait()
		if ctx.Err() != nil {
			t.Fatal("re-armed grace expired too early after endRestart")
		}
		time.Sleep(time.Millisecond)
		synctest.Wait()
		if ctx.Err() == nil {
			t.Fatal("expected stream to cancel after post-restart grace elapsed")
		}
	})
}

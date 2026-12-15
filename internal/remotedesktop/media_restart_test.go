package remotedesktop

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func gatherOffer(t *testing.T, pc *webrtc.PeerConnection, opts *webrtc.OfferOptions) string {
	t.Helper()
	done := webrtc.GatheringCompletePromise(pc)
	offer, err := pc.CreateOffer(opts)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-done
	return pc.LocalDescription().SDP
}

func iceUfrag(sdp string) string {
	for _, line := range strings.Split(sdp, "\n") {
		line = strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(line, "a=ice-ufrag:"); ok {
			return rest
		}
	}
	return ""
}

func TestMediaPeerRestartKeepsCaptureAndTracksAlive(t *testing.T) {
	client, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	packets := make(chan uint32, 16)
	client.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			pkt, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			if track.Kind() == webrtc.RTPCodecTypeVideo {
				packets <- pkt.Timestamp
			}
		}
	})

	if _, err := client.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	initialOffer := gatherOffer(t, client, nil)
	p, err := createMedia(Request{SDP: initialOffer})
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()

	connected := make(chan struct{}, 4)
	p.pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		if s == webrtc.PeerConnectionStateConnected {
			select {
			case connected <- struct{}{}:
			default:
			}
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	initialAnswer, err := p.answer(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: initialAnswer}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-connected:
	case <-ctx.Done():
		t.Fatal("initial peer connection did not connect")
	}

	if err := p.writeVideo([]byte{0, 0, 0, 1, 0x65, 0x88, 0x41}, 10000); err != nil {
		t.Fatal(err)
	}
	var firstStamp uint32
	select {
	case firstStamp = <-packets:
	case <-ctx.Done():
		t.Fatal("initial video frame not received")
	}

	// Reject invalid restart offers before mutating PeerConnection state.
	if _, err := p.Restart(ctx, strings.ReplaceAll(initialOffer, "a=recvonly", "a=sendrecv")); err == nil {
		t.Fatal("expected sendrecv restart offer to be rejected")
	}

	restartOffer := gatherOffer(t, client, &webrtc.OfferOptions{ICERestart: true})
	restartAnswer, err := p.Restart(ctx, restartOffer)
	if err != nil {
		t.Fatalf("Restart failed: %v", err)
	}
	if iceUfrag(restartAnswer) == "" || iceUfrag(restartAnswer) == iceUfrag(initialAnswer) {
		t.Fatalf("expected new ice-ufrag on restart: before=%q after=%q", iceUfrag(initialAnswer), iceUfrag(restartAnswer))
	}
	if err := client.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: restartAnswer}); err != nil {
		t.Fatal(err)
	}

	// Send frames periodically while ICE completes restart (RTP is unreliable).
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	pts := uint64(30000)
	for {
		if p.pc.ConnectionState() == webrtc.PeerConnectionStateConnected {
			if err := p.writeVideo([]byte{0, 0, 0, 1, 0x41, 0x9a, 0x22}, pts); err != nil {
				t.Fatal(err)
			}
			pts += 16000
		}
		select {
		case secondStamp := <-packets:
			if secondStamp == firstStamp {
				t.Fatalf("expected advancing timestamp after restart, got %d", secondStamp)
			}
			return
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("post-restart video frame not received")
		}
	}
}

func TestLocalStreamRestartRejectsClosedOrNil(t *testing.T) {
	var nilStream *localStream
	if _, err := nilStream.Restart(context.Background(), "v=0"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("nilStream.Restart = %v, want ErrUnavailable", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	s := &localStream{ctx: ctx, peer: &mediaPeer{}}
	if _, err := s.Restart(context.Background(), "v=0"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("cancelled localStream.Restart = %v, want ErrUnavailable", err)
	}
}

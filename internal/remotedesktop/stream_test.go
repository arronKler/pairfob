package remotedesktop

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
)

func TestParseStopReason(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "locked", in: "PF_STOP_REASON:locked\n", want: "locked"},
		{name: "sleeping", in: "noise\nPF_STOP_REASON:sleeping  \n", want: "sleeping"},
		{name: "perm_screen", in: "PF_STOP_REASON:perm_screen\n", want: "perm_screen"},
		{name: "perm_accessibility", in: "PF_STOP_REASON:perm_accessibility\n", want: "perm_accessibility"},
		{name: "stopped_on_host", in: "PF_STOP_REASON:stopped_on_host\n", want: "stopped_on_host"},
		{name: "display_unavailable", in: "PF_STOP_REASON:display_unavailable\n", want: "display_unavailable"},
		{name: "long_line_before", in: strings.Repeat("x", 9000) + "\nPF_STOP_REASON:locked\n", want: "locked"},
		{name: "unknown_ignored", in: "PF_STOP_REASON:bogus\n", want: ""},
		{name: "empty", in: "", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseStopReason(strings.NewReader(tc.in)); got != tc.want {
				t.Fatalf("parseStopReason = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestNormalizeReasonError(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		fallback string
		want     string
	}{
		{name: "locked", err: errors.New("Unlock this Mac to share a display"), want: "[reason:locked] Unlock this Mac to share a display"},
		{name: "sleeping_asleep", err: errors.New("The selected display is still asleep"), want: "[reason:sleeping] The selected display is still asleep"},
		{name: "sleeping_wake", err: errors.New("Unable to wake the selected display"), want: "[reason:sleeping] Unable to wake the selected display"},
		{name: "perm_screen", err: errors.New("Enable Screen Recording for Pairfob in System Settings on the Mac"), want: "[reason:perm_screen] Enable Screen Recording for Pairfob in System Settings on the Mac"},
		{name: "perm_accessibility", err: errors.New("Enable Accessibility for Pairfob in System Settings on the Mac"), want: "[reason:perm_accessibility] Enable Accessibility for Pairfob in System Settings on the Mac"},
		{name: "display_unavailable", err: errors.New("The display selected during desktop setup is unavailable"), want: "[reason:display_unavailable] The display selected during desktop setup is unavailable"},
		{name: "already_prefixed", err: errors.New("[reason:locked] Unlock this Mac to share a display"), want: "[reason:locked] Unlock this Mac to share a display"},
		{name: "fallback_used", err: errors.New("screen capture failed"), fallback: "perm_screen", want: "[reason:perm_screen] screen capture failed"},
		{name: "unknown_unchanged", err: errors.New("no direct media candidates"), want: "no direct media candidates"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := NormalizeReasonError(tc.err, tc.fallback)
			if got == nil || got.Error() != tc.want {
				t.Fatalf("NormalizeReasonError = %v, want %q", got, tc.want)
			}
		})
	}
	if !errors.Is(NormalizeReasonError(context.Canceled, "locked"), context.Canceled) {
		t.Fatal("NormalizeReasonError broke errors.Is(context.Canceled)")
	}
}

func TestVideoFeedbackRequestKeyframeBypassesThrottle(t *testing.T) {
	f := newVideoFeedback("balanced")
	now := time.Now()
	f.receive([]rtcp.Packet{&rtcp.PictureLossIndication{}}, now)
	select {
	case <-f.keyframes:
	default:
		t.Fatal("expected initial keyframe")
	}
	// Within 250ms, RTCP PLI is throttled.
	f.receive([]rtcp.Packet{&rtcp.PictureLossIndication{}}, now.Add(10*time.Millisecond))
	if len(f.keyframes) != 0 {
		t.Fatal("expected RTCP PLI to be throttled")
	}
	// Connected callback bypasses and resets the throttle.
	f.requestKeyframe()
	select {
	case <-f.keyframes:
	default:
		t.Fatal("requestKeyframe did not enqueue unthrottled keyframe")
	}
	f.receive([]rtcp.Packet{&rtcp.PictureLossIndication{}}, now.Add(20*time.Millisecond))
	select {
	case <-f.keyframes:
	default:
		t.Fatal("requestKeyframe did not reset RTCP throttle")
	}

	v := videoObservation{requests: make(chan uint64, 1)}
	v.observe(now, false, true, f)
	<-f.keyframes
	v.observe(now.Add(100*time.Millisecond), false, true, f)
	if len(f.keyframes) != 0 {
		t.Fatal("expected observation keyframe throttle")
	}
	v.reconnected()
	v.observe(now.Add(150*time.Millisecond), false, true, f)
	select {
	case <-f.keyframes:
	default:
		t.Fatal("resetKeyframe did not reset observation throttle")
	}
}

func TestLocalStreamCloseReasonAndCancelledAnswer(t *testing.T) {
	s := &localStream{}
	s.setCloseReason("bogus")
	if got := s.CloseReason(); got != "" {
		t.Fatalf("unexpected reason %q", got)
	}
	s.setCloseReason("locked")
	s.setCloseReason("sleeping")
	if got := s.CloseReason(); got != "locked" {
		t.Fatalf("CloseReason = %q, want locked", got)
	}

	client, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err := client.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	done := webrtc.GatheringCompletePromise(client)
	offer, err := client.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = client.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-done
	p, err := createMedia(Request{SDP: client.LocalDescription().SDP})
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := p.answer(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled answer = %v, want context.Canceled", err)
	}
}

func TestEventValidSupportsKeyDownAndKeyUp(t *testing.T) {
	cases := []struct {
		name string
		ev   Event
		want bool
	}{
		{name: "key", ev: Event{Kind: "key", Code: "KeyA", Modifiers: 8}, want: true},
		{name: "keydown", ev: Event{Kind: "keydown", Code: "ShiftLeft", Modifiers: 1}, want: true},
		{name: "keyup", ev: Event{Kind: "keyup", Code: "KeyW", Modifiers: 0}, want: true},
		{name: "keydown_missing_code", ev: Event{Kind: "keydown", Modifiers: 1}, want: false},
		{name: "keyup_bad_mods", ev: Event{Kind: "keyup", Code: "KeyA", Modifiers: 16}, want: false},
		{name: "keydown_invalid_utf8", ev: Event{Kind: "keydown", Code: "KeyA", Text: string([]byte{0xff})}, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.ev.Valid(); got != tc.want {
				t.Fatalf("Valid() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestLocalHostOpenRejectsUnauthorizedDisplay(t *testing.T) {
	if !Supported() {
		t.Skip("macOS native desktop required")
	}
	h := LocalHost{Dir: t.TempDir()}
	if err := h.save(nil, true, "view", "uuid-only"); err != nil {
		t.Fatal(err)
	}
	_, _, err := h.Open(context.Background(), "phone", Request{
		SDP:     "v=0\r\n",
		Quality: "balanced",
		Display: "uuid-other",
	})
	if !errors.Is(err, ErrDisplayForbidden) {
		t.Fatalf("Open with unauthorized display = %v, want ErrDisplayForbidden", err)
	}
}

func TestPumpMediaDeliversControlWhileDisconnected(t *testing.T) {
	var records bytes.Buffer
	// Write a video record (kind 4) followed by a control reply (kind 5) while pc is NOT connected.
	writeRec := func(kind byte, pts uint64, payload []byte) {
		records.WriteByte(kind)
		binary.Write(&records, binary.BigEndian, uint32(len(payload)))
		binary.Write(&records, binary.BigEndian, pts)
		records.Write(payload)
	}
	writeRec(4, 1000, make([]byte, 32))
	replyJSON := []byte(`{"ok":true,"display":"Studio","source_id":"uuid-2","width":2560,"height":1440}`)
	writeRec(5, 42, replyJSON)

	p := &mediaPeer{pc: &webrtc.PeerConnection{}}
	var gotSeq uint64
	var gotBody []byte
	pumpMediaWithControl(bufio.NewReader(&records), p, func(seq uint64, b []byte) {
		gotSeq = seq
		gotBody = append([]byte(nil), b...)
	})
	if gotSeq != 42 || !bytes.Equal(gotBody, replyJSON) {
		t.Fatalf("control reply = (%d, %q), want (42, %q)", gotSeq, gotBody, replyJSON)
	}
}

func TestLocalStreamSelectSourceAndSetQuality(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Helper routine simulating host_darwin.m stdin/stdout control replies.
	s := &localStream{
		peer: &mediaPeer{
			feedback: newVideoFeedback("balanced"),
		},
		ctx:            ctx,
		done:           make(chan struct{}),
		controlCh:      make(chan map[string]any, 4),
		pending:        make(map[uint64]chan controlReply),
		activeSourceID: "uuid-1",
		quality:        "balanced",
		audio:          false,
	}

	// Audio not negotiated: SetQuality(Audio=true) fails immediately without messaging helper.
	wantAudio := true
	if _, err := s.SetQuality(ctx, QualityRequest{Audio: &wantAudio}); !errors.Is(err, ErrAudioNotNegotiated) {
		t.Fatalf("SetQuality(audio=true) without track = %v, want ErrAudioNotNegotiated", err)
	}
	if len(s.controlCh) != 0 {
		t.Fatal("SetQuality sent control message despite unnegotiated audio")
	}

	// Start mock helper responder.
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case cmd := <-s.controlCh:
				seq := cmd["reconfigure"].(uint64)
				if sel, ok := cmd["select_display"].(string); ok {
					if sel == "forbidden-id" {
						raw, _ := json.Marshal(controlReply{OK: false, Error: "display not authorized"})
						s.deliverControl(seq, raw)
						continue
					}
					raw, _ := json.Marshal(controlReply{
						OK:       true,
						SourceID: sel,
						Display:  "Studio Display",
						Width:    2560,
						Height:   1440,
					})
					s.deliverControl(seq, raw)
					continue
				}
				q := "balanced"
				if v, ok := cmd["quality"].(string); ok {
					q = v
				}
				a := false
				if v, ok := cmd["audio"].(bool); ok {
					a = v
				}
				raw, _ := json.Marshal(controlReply{OK: true, Quality: q, Audio: a})
				s.deliverControl(seq, raw)
			}
		}
	}()

	// SelectSource updates ActiveSourceID and requests a keyframe.
	selRes, err := s.SelectSource(ctx, "uuid-2")
	if err != nil {
		t.Fatalf("SelectSource: %v", err)
	}
	if selRes.SourceID != "uuid-2" || selRes.Display != "Studio Display" || selRes.Width != 2560 || selRes.Height != 1440 {
		t.Fatalf("unexpected SelectSourceResult: %+v", selRes)
	}
	if got := s.ActiveSourceID(); got != "uuid-2" {
		t.Fatalf("ActiveSourceID = %q, want uuid-2", got)
	}
	select {
	case <-s.peer.feedback.keyframes:
	default:
		t.Fatal("SelectSource did not request a keyframe")
	}

	// Unauthorized display maps to ErrDisplayForbidden.
	if _, err := s.SelectSource(ctx, "forbidden-id"); !errors.Is(err, ErrDisplayForbidden) {
		t.Fatalf("unauthorized SelectSource = %v, want ErrDisplayForbidden", err)
	}

	// SetQuality updates quality + videoFeedback ceiling, and supports audio toggle when track exists.
	audioTrack, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2},
		"system", "desktop",
	)
	if err != nil {
		t.Fatal(err)
	}
	s.peer.audio = audioTrack

	qRes, err := s.SetQuality(ctx, QualityRequest{Quality: "detail", Audio: &wantAudio})
	if err != nil {
		t.Fatalf("SetQuality(detail, audio=true): %v", err)
	}
	if qRes.Quality != "detail" || !qRes.Audio {
		t.Fatalf("unexpected QualityResult: %+v", qRes)
	}
	s.peer.feedback.mu.Lock()
	gotCeiling := s.peer.feedback.ceiling
	s.peer.feedback.mu.Unlock()
	if gotCeiling != 12000000 {
		t.Fatalf("feedback ceiling = %d, want 12000000", gotCeiling)
	}

	muteAudio := false
	qRes, err = s.SetQuality(ctx, QualityRequest{Audio: &muteAudio})
	if err != nil {
		t.Fatalf("SetQuality(audio=false): %v", err)
	}
	if qRes.Audio {
		t.Fatalf("expected Audio=false, got %+v", qRes)
	}
}

func TestPumpMediaAudioPTSDurationAndConnectingTolerance(t *testing.T) {
	// Verify real audio PTS propagation through pumpMedia into TrackLocalStaticSample.
	client, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err := client.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	done := webrtc.GatheringCompletePromise(client)
	offer, err := client.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-done
	p, err := createMedia(Request{SDP: client.LocalDescription().SDP, Audio: true})
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	audioStamps := make(chan uint32, 4)
	client.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if track.Kind() != webrtc.RTPCodecTypeAudio {
			return
		}
		for i := 0; i < 3; i++ {
			pkt, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			audioStamps <- pkt.Timestamp
		}
	})
	connected := make(chan struct{})
	p.pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		if s == webrtc.PeerConnectionStateConnected {
			select {
			case <-connected:
			default:
				close(connected)
			}
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	answer, err := p.answer(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-connected:
	case <-ctx.Done():
		t.Fatal("peer did not connect")
	}

	var buf bytes.Buffer
	// 1.000s, 1.040s (+40ms -> 1920 samples at 48kHz), 1.060s (+20ms -> 960 samples).
	for _, pts := range []uint64{1_000_000, 1_040_000, 1_060_000} {
		payload := []byte{0xf8, 0xff, 0xfe}
		buf.WriteByte(2)
		binary.Write(&buf, binary.BigEndian, uint32(len(payload)))
		binary.Write(&buf, binary.BigEndian, pts)
		buf.Write(payload)
	}
	pumpMedia(bufio.NewReader(&buf), p)
	var ts [3]uint32
	for i := range ts {
		select {
		case ts[i] = <-audioStamps:
		case <-ctx.Done():
			t.Fatal("missing audio RTP packet")
		}
	}
	// Packet 0 -> default 20ms (960), Packet 1 -> +40ms (1920), or note WriteSample advances AFTER sending!
	// Specifically, WriteSample writes packet N with current RTP timestamp and advances by Duration.
	// So ts[1]-ts[0] reflects packet 0's duration (960), and ts[2]-ts[1] reflects packet 1's duration (1920 = 40ms)!
	if ts[1]-ts[0] != 960 || ts[2]-ts[1] != 1920 {
		t.Fatalf("audio RTP timestamp deltas = [%d, %d], want [960, 1920]", ts[1]-ts[0], ts[2]-ts[1])
	}
}

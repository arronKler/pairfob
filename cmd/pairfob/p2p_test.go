package main

import (
	"context"
	"net"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"

	"pairfob/internal/envelope"
	"pairfob/internal/mux"
)

// These tests assert frame transport and queue closure, not ICE latency. Give
// instrumented builds time to connect on a busy host, including one shard per
// core running the other cmd/pairfob tests beside this one; p2p_gather_test.go
// checks the product's answer budget separately.
const p2pTransportTestWait = 30 * time.Second

// closeP2PTestWithin bounds a Pion teardown. After a failed ICE restart,
// PeerConnection.Close can block in DTLS. Without this, one failed assertion
// holds the test binary until the shard's go test -timeout.
func closeP2PTestWithin(t *testing.T, label string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		fn()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Logf("%s close did not return within 5s", label)
	}
}

func TestWebRTCAcceptorCarriesPairfobFramesBothWays(t *testing.T) {
	caller, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
	protocol := p2pDataChannelProtocol
	channel, err := caller.CreateDataChannel(p2pDataChannelLabel, &webrtc.DataChannelInit{
		Ordered:  boolPointer(true),
		Protocol: &protocol,
	})
	if err != nil {
		t.Fatal(err)
	}
	callerFrames := make(chan envelope.Frame, 1)
	var callerAssembler p2pFrameAssembler
	channel.OnMessage(func(message webrtc.DataChannelMessage) {
		encoded, assembleErr := callerAssembler.Push(message.Data)
		if assembleErr != nil || encoded == nil {
			return
		}
		frame, decodeErr := envelope.Decode(encoded)
		if decodeErr == nil {
			callerFrames <- frame
		}
	})
	opened := make(chan struct{})
	channel.OnOpen(func() { close(opened) })

	offer, err := caller.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(caller)
	if err := caller.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-time.After(5 * time.Second):
		t.Fatal("caller ICE gathering timed out")
	}

	acceptor := &webRTCAcceptor{configuration: webrtc.Configuration{}}
	daemonFrames := make(chan envelope.Frame, 1)
	closed := make(chan struct{}, 1)
	ctx, cancel := context.WithTimeout(context.Background(), p2pTransportTestWait)
	defer cancel()
	answer, link, err := acceptor.Accept(ctx, caller.LocalDescription().SDP, func(_ mux.Conn, frame envelope.Frame) {
		daemonFrames <- frame
	}, func(mux.Conn) {
		closed <- struct{}{}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeP2PTestWithin(t, "acceptor", link.Close)
	if err := caller.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-opened:
	case <-ctx.Done():
		t.Fatalf("data channel did not open: peer=%s ice=%s", caller.ConnectionState(), caller.ICEConnectionState())
	}

	route := [16]byte{1, 3, 5, 7}
	toDaemon := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: route, Payload: make([]byte, 130_000)}
	toDaemon.Payload[0], toDaemon.Payload[len(toDaemon.Payload)-1] = 17, 29
	phoneChunks, err := splitP2PFrame(envelope.Encode(toDaemon))
	if err != nil {
		t.Fatal(err)
	}
	for _, chunk := range phoneChunks {
		if err := channel.Send(chunk); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case got := <-daemonFrames:
		if got.RouteID != route || len(got.Payload) != len(toDaemon.Payload) || got.Payload[0] != 17 || got.Payload[len(got.Payload)-1] != 29 {
			t.Fatalf("daemon frame=%+v", got)
		}
	case <-ctx.Done():
		t.Fatal("daemon did not receive frame")
	}

	toPhone := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: route, Payload: make([]byte, 200_000)}
	toPhone.Payload[0], toPhone.Payload[len(toPhone.Payload)-1] = 31, 43
	if err := link.Send(toPhone); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-callerFrames:
		if got.RouteID != route || got.Typ != envelope.TypFWD || len(got.Payload) != len(toPhone.Payload) || got.Payload[0] != 31 || got.Payload[len(got.Payload)-1] != 43 {
			t.Fatalf("caller frame=%+v", got)
		}
	case <-ctx.Done():
		t.Fatal("caller did not receive frame")
	}

	restarter, ok := link.(interface {
		Restart(context.Context, string) (string, error)
	})
	if !ok {
		t.Fatal("webRTCConn does not implement Restart")
	}
	restartOffer, err := caller.CreateOffer(&webrtc.OfferOptions{ICERestart: true})
	if err != nil {
		t.Fatal(err)
	}
	restartGathered := webrtc.GatheringCompletePromise(caller)
	if err := caller.SetLocalDescription(restartOffer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-restartGathered:
	case <-ctx.Done():
		t.Fatal("restart ICE gathering timed out")
	}
	restartAnswer, err := restarter.Restart(ctx, caller.LocalDescription().SDP)
	if err != nil {
		t.Fatal(err)
	}
	if err := caller.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: restartAnswer}); err != nil {
		t.Fatal(err)
	}
	ping := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: route, Payload: []byte{9, 8, 7}}
	if err := link.Send(ping); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-callerFrames:
		if got.Typ != envelope.TypFWD || string(got.Payload) != string(ping.Payload) {
			t.Fatalf("post-restart frame=%+v", got)
		}
	case <-ctx.Done():
		t.Fatal("caller did not receive frame after ICE restart")
	}

	closeP2PTestWithin(t, "acceptor", link.Close)
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("close callback was not delivered")
	}
}

func boolPointer(value bool) *bool { return &value }

type p2pTestPair struct {
	received    <-chan envelope.Frame
	link        *webRTCConn
	closed      chan struct{}
	onCloseHook func()
	cleanup     func()
}

func openP2PTestPair(t *testing.T) *p2pTestPair {
	t.Helper()
	caller, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	protocol := p2pDataChannelProtocol
	channel, err := caller.CreateDataChannel(p2pDataChannelLabel, &webrtc.DataChannelInit{
		Ordered:  boolPointer(true),
		Protocol: &protocol,
	})
	if err != nil {
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal(err)
	}
	received := make(chan envelope.Frame, 64)
	var assembler p2pFrameAssembler
	channel.OnMessage(func(message webrtc.DataChannelMessage) {
		wire, err := assembler.Push(message.Data)
		if err == nil && wire != nil {
			frame, err := envelope.Decode(wire)
			if err == nil {
				received <- frame
			}
		}
	})
	opened := make(chan struct{})
	channel.OnOpen(func() { close(opened) })
	offer, err := caller.CreateOffer(nil)
	if err != nil {
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(caller)
	if err := caller.SetLocalDescription(offer); err != nil {
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-time.After(5 * time.Second):
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal("caller ICE gathering timed out")
	}
	pair := &p2pTestPair{closed: make(chan struct{}, 1), received: received}
	ctx, cancel := context.WithTimeout(context.Background(), p2pTransportTestWait)
	acceptor := &webRTCAcceptor{configuration: webrtc.Configuration{}}
	answer, link, err := acceptor.Accept(ctx, caller.LocalDescription().SDP, func(mux.Conn, envelope.Frame) {}, func(mux.Conn) {
		if pair.onCloseHook != nil {
			pair.onCloseHook()
		}
		select {
		case pair.closed <- struct{}{}:
		default:
		}
	})
	if err != nil {
		cancel()
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal(err)
	}
	rtc, ok := link.(*webRTCConn)
	if !ok {
		cancel()
		closeP2PTestWithin(t, "acceptor", link.Close)
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal("Accept did not return webRTCConn")
	}
	pair.link = rtc
	if err := caller.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
		cancel()
		closeP2PTestWithin(t, "acceptor", link.Close)
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal(err)
	}
	select {
	case <-opened:
	case <-ctx.Done():
		cancel()
		closeP2PTestWithin(t, "acceptor", link.Close)
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		t.Fatal("data channel did not open")
	}
	pair.cleanup = func() {
		closeP2PTestWithin(t, "acceptor", link.Close)
		closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })
		cancel()
	}
	return pair
}

func TestWebRTCQueueFullClosesEpochAndDoesNotDeadlock(t *testing.T) {
	pair := openP2PTestPair(t)
	defer pair.cleanup()
	pair.link.maxBuffered = 1
	frame := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: [16]byte{1}, Payload: []byte{1, 2, 3}}

	var sendMu sync.Mutex
	pair.onCloseHook = func() {
		sendMu.Lock()
		sendMu.Unlock()
	}
	sendMu.Lock()
	done := make(chan error, 1)
	go func() { done <- pair.link.Send(frame) }()
	select {
	case err := <-done:
		if err == nil || err.Error() != "P2P send queue is full" {
			t.Fatalf("queue-full Send = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Send deadlocked while the caller held sendMu")
	}
	sendMu.Unlock()

	select {
	case <-pair.closed:
	case <-time.After(time.Second):
		t.Fatal("queue-full did not close the P2P epoch")
	}
	if err := pair.link.Send(frame); err == nil {
		t.Fatal("Send succeeded on the closed epoch after a simulated buffer drain")
	}
}

func TestNewWebRTCAcceptorUsesSharedICEServers(t *testing.T) {
	t.Setenv("PAIRFOB_STUN_SERVERS", "")
	t.Setenv("PAIRFOB_TURN_URL", "")
	acceptor := newWebRTCAcceptor()
	want := []webrtc.ICEServer{{
		URLs: []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"},
	}}
	if !reflect.DeepEqual(acceptor.configuration.ICEServers, want) {
		t.Fatalf("ICEServers = %+v, want %+v", acceptor.configuration.ICEServers, want)
	}

	t.Setenv("PAIRFOB_TURN_URL", "turn:turn.example.com:3478")
	acceptor = newWebRTCAcceptor()
	if len(acceptor.configuration.ICEServers) != 2 {
		t.Fatalf("expected opt-in TURN server in acceptor config, got %+v", acceptor.configuration.ICEServers)
	}
}

func TestWebRTCAcceptorEnablesICETCPAndClosesListener(t *testing.T) {
	tcpListener, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	callerMux := webrtc.NewICETCPMux(nil, tcpListener, 16)
	defer callerMux.Close()

	var settings webrtc.SettingEngine
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeTCP4, webrtc.NetworkTypeTCP6})
	// The acceptor advertises candidates on every interface, including IPv6
	// tunnel and link-local addresses that are not dialable from the test
	// host. Stay on IPv4 so those dead candidates cannot stall ICE under -race.
	settings.SetRemoteIPFilter(func(ip net.IP) bool { return ip.To4() != nil })
	settings.SetICETCPMux(callerMux)
	caller, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer closeP2PTestWithin(t, "caller", func() { _ = caller.Close() })

	protocol := p2pDataChannelProtocol
	channel, err := caller.CreateDataChannel(p2pDataChannelLabel, &webrtc.DataChannelInit{
		Ordered:  boolPointer(true),
		Protocol: &protocol,
	})
	if err != nil {
		t.Fatal(err)
	}
	opened := make(chan struct{})
	channel.OnOpen(func() { close(opened) })

	offer, err := caller.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(caller)
	if err := caller.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-time.After(5 * time.Second):
		t.Fatal("caller ICE gathering timed out")
	}

	acceptor := &webRTCAcceptor{configuration: webrtc.Configuration{}}
	daemonFrames := make(chan envelope.Frame, 1)
	ctx, cancel := context.WithTimeout(context.Background(), p2pTransportTestWait)
	defer cancel()
	answer, link, err := acceptor.Accept(ctx, caller.LocalDescription().SDP, func(_ mux.Conn, frame envelope.Frame) {
		daemonFrames <- frame
	}, func(mux.Conn) {})
	if err != nil {
		t.Fatal(err)
	}
	rtc := link.(*webRTCConn)
	if !strings.Contains(answer, "tcptype passive") {
		closeP2PTestWithin(t, "acceptor", link.Close)
		t.Fatalf("expected passive ICE-TCP candidate in answer:\n%s", answer)
	}

	if err := caller.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
		closeP2PTestWithin(t, "acceptor", link.Close)
		t.Fatal(err)
	}
	select {
	case <-opened:
	case <-ctx.Done():
		closeP2PTestWithin(t, "acceptor", link.Close)
		t.Fatalf("ICE-TCP data channel did not open: peer=%s ice=%s", caller.ConnectionState(), caller.ICEConnectionState())
	}

	// Verify frames flow over ICE-TCP.
	frame := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: [16]byte{4, 2}, Payload: []byte("ice-tcp-ok")}
	chunks, err := splitP2PFrame(envelope.Encode(frame))
	if err != nil {
		t.Fatal(err)
	}
	for _, chunk := range chunks {
		if err := channel.Send(chunk); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case got := <-daemonFrames:
		if string(got.Payload) != "ice-tcp-ok" {
			t.Fatalf("payload = %q", got.Payload)
		}
	case <-ctx.Done():
		t.Fatal("did not receive frame over ICE-TCP")
	}

	// Verify Close closes the ICE-TCP mux so no listener socket leaks.
	var tcpAddr string
	for _, line := range strings.Split(answer, "\r\n") {
		if strings.HasPrefix(line, "a=candidate:") && strings.Contains(line, "tcptype passive") {
			c, uErr := ice.UnmarshalCandidate(strings.TrimPrefix(line, "a=candidate:"))
			if uErr == nil {
				tcpAddr = net.JoinHostPort(c.Address(), strings.TrimSpace(strings.Split(line, " ")[5]))
				break
			}
		}
	}
	closeP2PTestWithin(t, "acceptor", rtc.Close)
	if tcpAddr != "" {
		dialConn, dialErr := net.DialTimeout("tcp", tcpAddr, 200*time.Millisecond)
		if dialErr == nil {
			_ = dialConn.Close()
			t.Fatalf("ICE-TCP listener %s still accepting after Close", tcpAddr)
		}
	}
	if _, _, err := acceptor.Accept(ctx, "not-an-sdp", func(mux.Conn, envelope.Frame) {}, func(mux.Conn) {}); err == nil {
		t.Fatal("expected invalid SDP Accept to fail")
	}
}

type fakeP2PChannel struct {
	mu       sync.Mutex
	state    webrtc.DataChannelState
	buffered uint64
	sent     [][]byte
	onLow    func()
	closed   bool
}

func (f *fakeP2PChannel) ReadyState() webrtc.DataChannelState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state
}

func (f *fakeP2PChannel) BufferedAmount() uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.buffered
}

func (f *fakeP2PChannel) Send(data []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := append([]byte(nil), data...)
	f.sent = append(f.sent, cp)
	f.buffered += uint64(len(data))
	return nil
}

func (f *fakeP2PChannel) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
	f.state = webrtc.DataChannelStateClosed
	return nil
}

func (f *fakeP2PChannel) SetBufferedAmountLowThreshold(uint64) {}

func (f *fakeP2PChannel) OnBufferedAmountLow(fn func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.onLow = fn
}

func (f *fakeP2PChannel) setBuffered(v uint64, notify bool) {
	f.mu.Lock()
	f.buffered = v
	cb := f.onLow
	f.mu.Unlock()
	if notify && cb != nil {
		cb()
	}
}

func newFakeBackpressureConn(t *testing.T, buffered, maxBuffered uint64, sendWait time.Duration) (*webRTCConn, *fakeP2PChannel, <-chan struct{}) {
	t.Helper()
	ch := &fakeP2PChannel{state: webrtc.DataChannelStateOpen, buffered: buffered}
	closed := make(chan struct{}, 1)
	conn := &webRTCConn{
		maxBuffered: maxBuffered,
		sendWait:    sendWait,
		closeCh:     make(chan struct{}),
		onClose: func(mux.Conn) {
			select {
			case closed <- struct{}{}:
			default:
			}
		},
	}
	if !conn.attach(ch) {
		t.Fatal("attach failed")
	}
	return conn, ch, closed
}

func TestWebRTCSendWaitsForBackpressureDrain(t *testing.T) {
	frame := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: [16]byte{1}, Payload: []byte{1, 2, 3, 4}}
	encoded, err := envelope.EncodeChecked(frame)
	if err != nil {
		t.Fatal(err)
	}
	wireLen := p2pWireBytes(len(encoded))
	conn, ch, closed := newFakeBackpressureConn(t, 1980, 1980+wireLen-1, 500*time.Millisecond)

	done := make(chan error, 1)
	go func() { done <- conn.Send(frame) }()

	// Verify Send is waiting and does not hold c.mu while blocked.
	time.Sleep(25 * time.Millisecond)
	select {
	case err := <-done:
		t.Fatalf("Send returned early before drain: %v", err)
	default:
	}
	var unlocked atomic.Bool
	muCheck := make(chan struct{})
	go func() {
		conn.mu.Lock()
		unlocked.Store(true)
		conn.mu.Unlock()
		close(muCheck)
	}()
	select {
	case <-muCheck:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("Send held c.mu while waiting for drain")
	}
	if !unlocked.Load() {
		t.Fatal("c.mu was not released")
	}

	// Simulate buffer draining and firing OnBufferedAmountLow.
	ch.setBuffered(0, true)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Send failed after drain: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Send did not resume after drain")
	}
	select {
	case <-closed:
		t.Fatal("healthy drain should not close epoch")
	default:
	}
	ch.mu.Lock()
	sentCount := len(ch.sent)
	ch.mu.Unlock()
	if sentCount == 0 {
		t.Fatal("expected frame chunk to be sent after drain")
	}
}

func TestWebRTCSendWaitsForPartialDrainAboveLowWatermark(t *testing.T) {
	frame := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: [16]byte{2}, Payload: []byte{5, 6, 7}}
	encoded, err := envelope.EncodeChecked(frame)
	if err != nil {
		t.Fatal(err)
	}
	wireLen := p2pWireBytes(len(encoded))
	conn, ch, _ := newFakeBackpressureConn(t, 1980, 1980+wireLen-1, 500*time.Millisecond)

	done := make(chan error, 1)
	go func() { done <- conn.Send(frame) }()
	time.Sleep(25 * time.Millisecond)
	// Drain just enough for the frame without invoking OnBufferedAmountLow.
	ch.setBuffered(1970-wireLen, false)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Send failed after partial drain: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Send did not resume after partial drain")
	}
}

func TestWebRTCSendBackpressureTimeoutClosesWithSendQueueFull(t *testing.T) {
	frame := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: [16]byte{3}, Payload: []byte{1, 2, 3}}
	encoded, err := envelope.EncodeChecked(frame)
	if err != nil {
		t.Fatal(err)
	}
	wireLen := p2pWireBytes(len(encoded))
	conn, _, closed := newFakeBackpressureConn(t, 1980, 1980+wireLen-1, 60*time.Millisecond)

	started := time.Now()
	err = conn.Send(frame)
	elapsed := time.Since(started)
	if err == nil || err.Error() != "P2P send queue is full" {
		t.Fatalf("err = %v, want P2P send queue is full", err)
	}
	if elapsed < 50*time.Millisecond {
		t.Fatalf("Send returned too quickly (%v) without waiting for drain timeout", elapsed)
	}
	if info := conn.CloseInfo(); info.Reason != "send_queue_full" {
		t.Fatalf("CloseInfo().Reason = %q, want send_queue_full", info.Reason)
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("timeout did not trigger onClose")
	}
}

func TestWebRTCSendWakesImmediatelyOnCloseWhileWaiting(t *testing.T) {
	frame := envelope.Frame{Version: 1, Typ: envelope.TypFWD, RouteID: [16]byte{4}, Payload: []byte{1, 2, 3}}
	encoded, err := envelope.EncodeChecked(frame)
	if err != nil {
		t.Fatal(err)
	}
	wireLen := p2pWireBytes(len(encoded))
	conn, _, _ := newFakeBackpressureConn(t, 1980, 1980+wireLen-1, 2*time.Second)

	done := make(chan error, 1)
	go func() { done <- conn.Send(frame) }()
	time.Sleep(20 * time.Millisecond)
	conn.Close()

	select {
	case err := <-done:
		if err == nil || err.Error() != "P2P data channel is not open" {
			t.Fatalf("err = %v, want P2P data channel is not open", err)
		}
	case <-time.After(300 * time.Millisecond):
		t.Fatal("Send did not wake promptly on Close")
	}
	if got := (&webRTCConn{}).sendWaitTimeout(); got != 2*time.Second {
		t.Fatalf("default sendWaitTimeout = %v, want 2s", got)
	}
}

func TestAcceptFailureOrEarlyPeerCloseDoesNotLeakOrTriggerPrematureOnClose(t *testing.T) {
	caller, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer caller.Close()
	if _, err := caller.CreateDataChannel(p2pDataChannelLabel, nil); err != nil {
		t.Fatal(err)
	}
	done := webrtc.GatheringCompletePromise(caller)
	offer, err := caller.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := caller.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-done

	onCloseCalls := 0
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // Pre-cancelled context forces SetLocalAnswer failure during Accept.
	acceptor := &webRTCAcceptor{configuration: webrtc.Configuration{}}
	_, _, err = acceptor.Accept(ctx, caller.LocalDescription().SDP, func(mux.Conn, envelope.Frame) {}, func(mux.Conn) {
		onCloseCalls++
	})
	if err == nil {
		t.Fatal("expected cancelled Accept to fail")
	}
	time.Sleep(25 * time.Millisecond)
	if onCloseCalls != 0 {
		t.Fatalf("onCloseCalls = %d after failed Accept, want 0", onCloseCalls)
	}

	// Simulate early PeerConnectionStateFailed before Accept returns.
	peer, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	link := &webRTCConn{
		peer:          peer,
		onClose:       func(mux.Conn) { onCloseCalls++ },
		closeCh:       make(chan struct{}),
		pendingAccept: true,
	}
	link.closeWithReason("peer_failed", nil)
	time.Sleep(25 * time.Millisecond)
	if !link.closed || onCloseCalls != 0 {
		t.Fatalf("early close during Accept: closed=%v onCloseCalls=%d, want true/0", link.closed, onCloseCalls)
	}
}

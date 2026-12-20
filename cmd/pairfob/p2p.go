package main

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"

	"pairfob/internal/daemon"
	"pairfob/internal/directice"
	"pairfob/internal/envelope"
	"pairfob/internal/mux"
)

const (
	p2pDataChannelLabel    = "pairfob"
	p2pDataChannelProtocol = "pairfob.v1"
	p2pMaxBufferedBytes    = 2 * 1024 * 1024
	p2pSendDrainTimeout    = 2 * time.Second
)

type p2pDataChannel interface {
	ReadyState() webrtc.DataChannelState
	BufferedAmount() uint64
	Send(data []byte) error
	Close() error
	SetBufferedAmountLowThreshold(uint64)
	OnBufferedAmountLow(func())
}

type webRTCAcceptor struct {
	configuration webrtc.Configuration
}

func newWebRTCAcceptor() *webRTCAcceptor {
	return &webRTCAcceptor{configuration: webrtc.Configuration{
		ICEServers: directice.ICEServers(),
	}}
}

func (a *webRTCAcceptor) Accept(
	ctx context.Context,
	offer string,
	onFrame func(mux.Conn, envelope.Frame),
	onClose func(mux.Conn),
) (string, mux.Conn, error) {
	tcpListener, err := net.Listen("tcp", ":0")
	if err != nil {
		return "", nil, err
	}
	tcpMux := webrtc.NewICETCPMux(nil, tcpListener, 16)
	var settings webrtc.SettingEngine
	settings.SetNetworkTypes([]webrtc.NetworkType{
		webrtc.NetworkTypeUDP4,
		webrtc.NetworkTypeUDP6,
		webrtc.NetworkTypeTCP4,
		webrtc.NetworkTypeTCP6,
	})
	settings.SetICETCPMux(tcpMux)
	peer, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(a.configuration)
	if err != nil {
		_ = tcpMux.Close()
		return "", nil, err
	}
	link := &webRTCConn{
		peer:          peer,
		tcpMux:        tcpMux,
		onFrame:       onFrame,
		onClose:       onClose,
		createdAt:     time.Now(),
		closeCh:       make(chan struct{}),
		pendingAccept: true,
	}
	peer.OnDataChannel(func(channel *webrtc.DataChannel) {
		if channel.Label() != p2pDataChannelLabel || channel.Protocol() != p2pDataChannelProtocol ||
			!channel.Ordered() || channel.MaxPacketLifeTime() != nil || channel.MaxRetransmits() != nil ||
			channel.Negotiated() || !link.attach(channel) {
			_ = channel.Close()
			return
		}
		channel.OnMessage(func(message webrtc.DataChannelMessage) {
			encoded, assembleErr := link.assembler.Push(message.Data)
			if assembleErr != nil {
				link.closeWithReason("invalid_fragment", assembleErr)
				return
			}
			if encoded == nil {
				return
			}
			frame, decodeErr := envelope.Decode(encoded)
			if decodeErr != nil {
				link.closeWithReason("invalid_frame", decodeErr)
				return
			}
			onFrame(link, frame)
		})
		channel.OnClose(func() { link.notifyClosedWithReason("data_channel_closed", nil) })
		channel.OnError(func(err error) { link.notifyClosedWithReason("data_channel_error", err) })
	})
	peer.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			link.closeWithReason("peer_"+state.String(), nil)
		}
	})
	gatherer := directice.PrepareAnswer(peer)
	if err := peer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		link.Close()
		return "", nil, err
	}
	answer, err := peer.CreateAnswer(nil)
	if err != nil {
		link.Close()
		return "", nil, err
	}
	if err := gatherer.SetLocalAnswer(ctx, answer); err != nil {
		link.Close()
		return "", nil, err
	}
	local := peer.LocalDescription()
	if local == nil || local.SDP == "" {
		link.Close()
		return "", nil, errors.New("WebRTC answer missing local description")
	}
	link.mu.Lock()
	state := peer.ConnectionState()
	if link.closed || state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
		link.mu.Unlock()
		link.Close()
		return "", nil, errors.New("WebRTC peer closed during accept")
	}
	link.pendingAccept = false
	link.mu.Unlock()
	return local.SDP, link, nil
}

type webRTCConn struct {
	peer          *webrtc.PeerConnection
	tcpMux        ice.TCPMux
	onFrame       func(mux.Conn, envelope.Frame)
	onClose       func(mux.Conn)
	mu            sync.Mutex
	restartMu     sync.Mutex
	channel       p2pDataChannel
	closed        bool
	pendingAccept bool
	createdAt     time.Time
	diagnosticMu  sync.Mutex
	closeInfo     daemon.DirectCloseInfo
	closeOnce     sync.Once
	assembler     p2pFrameAssembler
	// maxBuffered is 0 for the product 2 MiB cap; tests may lower it.
	maxBuffered uint64
	// sendWait is 0 for the product p2pSendDrainTimeout; tests may shorten it.
	sendWait time.Duration
	drained  chan struct{}
	closeCh  chan struct{}
}

func (c *webRTCConn) Restart(ctx context.Context, offer string) (string, error) {
	if !c.restartMu.TryLock() {
		return "", errors.New("P2P restart already active")
	}
	defer c.restartMu.Unlock()
	c.mu.Lock()
	if c.closed || c.peer == nil {
		c.mu.Unlock()
		return "", errors.New("P2P connection is closed")
	}
	peer := c.peer
	c.mu.Unlock()
	gatherer := directice.PrepareAnswer(peer)
	if err := peer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		return "", err
	}
	answer, err := peer.CreateAnswer(nil)
	if err != nil {
		return "", err
	}
	if err := gatherer.SetLocalAnswer(ctx, answer); err != nil {
		return "", err
	}
	local := peer.LocalDescription()
	if local == nil || local.SDP == "" || !strings.Contains(local.SDP, "m=application") {
		return "", errors.New("WebRTC restart answer missing local description")
	}
	return local.SDP, nil
}

func (c *webRTCConn) attach(channel p2pDataChannel) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.channel != nil {
		return false
	}
	c.channel = channel
	c.drained = make(chan struct{}, 1)
	channel.SetBufferedAmountLowThreshold(p2pMaxBufferedBytes / 4)
	channel.OnBufferedAmountLow(func() {
		select {
		case c.drained <- struct{}{}:
		default:
		}
	})
	return true
}

func (c *webRTCConn) maxBufferedAmount() uint64 {
	if c.maxBuffered > 0 {
		return c.maxBuffered
	}
	return p2pMaxBufferedBytes
}

func (c *webRTCConn) sendWaitTimeout() time.Duration {
	if c.sendWait > 0 {
		return c.sendWait
	}
	return p2pSendDrainTimeout
}

func (c *webRTCConn) closeSignalLocked() <-chan struct{} {
	if c.closeCh == nil {
		c.closeCh = make(chan struct{})
		if c.closed {
			close(c.closeCh)
		}
	}
	return c.closeCh
}

func (c *webRTCConn) waitForSendCapacity(incoming uint64) error {
	c.mu.Lock()
	var deadline *time.Timer
	var ticker *time.Ticker
	defer func() {
		if deadline != nil {
			deadline.Stop()
		}
		if ticker != nil {
			ticker.Stop()
		}
	}()
	for {
		if c.closed || c.channel == nil || c.channel.ReadyState() != webrtc.DataChannelStateOpen {
			c.mu.Unlock()
			c.noteClose("send_not_open", nil)
			return errors.New("P2P data channel is not open")
		}
		maxBuf := c.maxBufferedAmount()
		if incoming > maxBuf {
			c.mu.Unlock()
			c.closeWithReason("send_queue_full", nil)
			return errors.New("P2P send queue is full")
		}
		if c.channel.BufferedAmount()+incoming <= maxBuf {
			return nil
		}
		if deadline == nil {
			deadline = time.NewTimer(c.sendWaitTimeout())
			ticker = time.NewTicker(10 * time.Millisecond)
		}
		drained := c.drained
		closed := c.closeSignalLocked()
		c.mu.Unlock()

		timedOut := false
		select {
		case <-closed:
		case <-drained:
		case <-ticker.C:
		case <-deadline.C:
			timedOut = true
		}

		c.mu.Lock()
		if !timedOut {
			continue
		}
		if c.closed || c.channel == nil || c.channel.ReadyState() != webrtc.DataChannelStateOpen {
			c.mu.Unlock()
			c.noteClose("send_not_open", nil)
			return errors.New("P2P data channel is not open")
		}
		if c.channel.BufferedAmount()+incoming <= c.maxBufferedAmount() {
			return nil
		}
		c.mu.Unlock()
		c.closeWithReason("send_queue_full", nil)
		return errors.New("P2P send queue is full")
	}
}

func (c *webRTCConn) Send(frame envelope.Frame) error {
	encoded, err := envelope.EncodeChecked(frame)
	if err != nil {
		return err
	}
	chunks, err := splitP2PFrame(encoded)
	if err != nil {
		return err
	}
	incoming := uint64(0)
	for _, chunk := range chunks {
		incoming += uint64(len(chunk))
	}
	if err := c.waitForSendCapacity(incoming); err != nil {
		return err
	}
	for _, chunk := range chunks {
		if err := c.channel.Send(chunk); err != nil {
			c.mu.Unlock()
			c.closeWithReason("send_failed", err)
			return err
		}
	}
	c.mu.Unlock()
	return nil
}

func (c *webRTCConn) Close() {
	c.noteClose("local_close", nil)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	if c.closeCh == nil {
		c.closeCh = make(chan struct{})
	}
	close(c.closeCh)
	channel := c.channel
	peer := c.peer
	tcpMux := c.tcpMux
	c.mu.Unlock()
	if channel != nil {
		_ = channel.Close()
	}
	if peer != nil {
		_ = peer.Close()
	}
	if tcpMux != nil {
		_ = tcpMux.Close()
	}
	c.notifyClosed()
}

func (c *webRTCConn) notifyClosed() {
	c.mu.Lock()
	pending := c.pendingAccept
	c.mu.Unlock()
	if pending {
		return
	}
	c.closeOnce.Do(func() {
		// Close can run while a daemon sender still holds sess.sendMu.
		// Deliver onClose asynchronously so handleDirectClose/closeSession
		// never lock-inverts with that sender.
		go c.onClose(c)
	})
}

package remotedesktop

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

type controlReply struct {
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Display  string `json:"display,omitempty"`
	SourceID string `json:"source_id,omitempty"`
	Width    int    `json:"width,omitempty"`
	Height   int    `json:"height,omitempty"`
	Quality  string `json:"quality,omitempty"`
	Audio    bool   `json:"audio,omitempty"`
}

type localStream struct {
	peer           *mediaPeer
	ctx            context.Context
	link           *mediaLink
	done           chan struct{}
	restartMu      sync.Mutex
	reasonMu       sync.Mutex
	closeReason    string
	controlCh      chan map[string]any
	controlMu      sync.Mutex
	nextSeq        uint64
	pending        map[uint64]chan controlReply
	stateMu        sync.Mutex
	activeSourceID string
	quality        string
	audio          bool
}

func normalizeQuality(q string) string {
	switch q {
	case "motion", "detail":
		return q
	default:
		return "balanced"
	}
}

func (s *localStream) Done() <-chan struct{} { return s.done }

func (s *localStream) ActiveSourceID() string {
	if s == nil {
		return ""
	}
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	return s.activeSourceID
}

func (s *localStream) deliverControl(seq uint64, raw []byte) {
	var reply controlReply
	if err := json.Unmarshal(raw, &reply); err != nil {
		reply = controlReply{OK: false, Error: "invalid helper reconfigure response"}
	}
	s.controlMu.Lock()
	ch := s.pending[seq]
	delete(s.pending, seq)
	s.controlMu.Unlock()
	if ch != nil {
		ch <- reply
	}
}

func (s *localStream) sendControl(ctx context.Context, payload map[string]any) (controlReply, error) {
	if s == nil || s.ctx == nil || s.controlCh == nil || s.ctx.Err() != nil {
		return controlReply{}, ErrUnavailable
	}
	ch := make(chan controlReply, 1)
	s.controlMu.Lock()
	s.nextSeq++
	seq := s.nextSeq
	if s.pending == nil {
		s.pending = make(map[uint64]chan controlReply)
	}
	s.pending[seq] = ch
	s.controlMu.Unlock()

	cleanup := func() {
		s.controlMu.Lock()
		delete(s.pending, seq)
		s.controlMu.Unlock()
	}

	cmd := make(map[string]any, len(payload)+1)
	for k, v := range payload {
		cmd[k] = v
	}
	cmd["reconfigure"] = seq

	select {
	case s.controlCh <- cmd:
	case <-ctx.Done():
		cleanup()
		return controlReply{}, ctx.Err()
	case <-s.ctx.Done():
		cleanup()
		return controlReply{}, ErrUnavailable
	case <-s.done:
		cleanup()
		return controlReply{}, ErrUnavailable
	}

	select {
	case reply := <-ch:
		if !reply.OK {
			msg := reply.Error
			if msg == "" {
				msg = "reconfigure failed"
			}
			if strings.Contains(strings.ToLower(msg), "not authorized") {
				return controlReply{}, ErrDisplayForbidden
			}
			return controlReply{}, NormalizeReasonError(errors.New(msg), "")
		}
		return reply, nil
	case <-ctx.Done():
		cleanup()
		return controlReply{}, ctx.Err()
	case <-s.ctx.Done():
		cleanup()
		return controlReply{}, ErrUnavailable
	case <-s.done:
		cleanup()
		return controlReply{}, ErrUnavailable
	}
}

func (s *localStream) SelectSource(ctx context.Context, sourceID string) (SelectSourceResult, error) {
	if s == nil || s.ctx == nil || s.ctx.Err() != nil {
		return SelectSourceResult{}, ErrUnavailable
	}
	if sourceID == "" {
		return SelectSourceResult{}, errors.New("missing display source id")
	}
	reply, err := s.sendControl(ctx, map[string]any{"select_display": sourceID})
	if err != nil {
		return SelectSourceResult{}, err
	}
	resolvedID := reply.SourceID
	if resolvedID == "" {
		resolvedID = sourceID
	}
	s.stateMu.Lock()
	s.activeSourceID = resolvedID
	s.stateMu.Unlock()
	if s.peer != nil && s.peer.feedback != nil {
		s.peer.feedback.requestKeyframe()
	}
	return SelectSourceResult{
		SourceID: resolvedID,
		Display:  reply.Display,
		Width:    reply.Width,
		Height:   reply.Height,
	}, nil
}

func (s *localStream) SetQuality(ctx context.Context, req QualityRequest) (QualityResult, error) {
	if s == nil || s.ctx == nil || s.ctx.Err() != nil {
		return QualityResult{}, ErrUnavailable
	}
	if req.Quality != "" && req.Quality != "balanced" && req.Quality != "detail" && req.Quality != "motion" {
		return QualityResult{}, errors.New("invalid quality preset")
	}
	if req.Audio != nil && *req.Audio && (s.peer == nil || s.peer.audio == nil) {
		return QualityResult{}, ErrAudioNotNegotiated
	}
	if req.Quality == "" && req.Audio == nil {
		s.stateMu.Lock()
		out := QualityResult{Quality: s.quality, Audio: s.audio}
		s.stateMu.Unlock()
		return out, nil
	}
	payload := map[string]any{}
	if req.Quality != "" {
		payload["quality"] = req.Quality
	}
	if req.Audio != nil {
		payload["audio"] = *req.Audio
	}
	reply, err := s.sendControl(ctx, payload)
	if err != nil {
		return QualityResult{}, err
	}
	s.stateMu.Lock()
	if reply.Quality != "" {
		s.quality = reply.Quality
	} else if req.Quality != "" {
		s.quality = req.Quality
	}
	if req.Audio != nil {
		s.audio = *req.Audio
	} else {
		s.audio = reply.Audio
	}
	out := QualityResult{Quality: s.quality, Audio: s.audio}
	s.stateMu.Unlock()
	if req.Quality != "" && s.peer != nil && s.peer.feedback != nil {
		s.peer.feedback.setQuality(out.Quality)
	}
	return out, nil
}

// Restart renegotiates ICE on the live mediaPeer without restarting capture.
func (s *localStream) Restart(ctx context.Context, offerSDP string) (string, error) {
	if s == nil || s.peer == nil || s.ctx.Err() != nil {
		return "", ErrUnavailable
	}
	if !s.restartMu.TryLock() {
		return "", errors.New("desktop restart already active")
	}
	defer s.restartMu.Unlock()
	s.link.beginRestart()
	defer s.link.endRestart()
	rctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(s.ctx, cancel)
	defer stop()
	return s.peer.Restart(rctx, offerSDP)
}

func (s *localStream) setCloseReason(reason string) {
	if !IsKnownReason(reason) {
		return
	}
	s.reasonMu.Lock()
	if s.closeReason == "" {
		s.closeReason = reason
	}
	s.reasonMu.Unlock()
}

func (s *localStream) CloseReason() string {
	s.reasonMu.Lock()
	defer s.reasonMu.Unlock()
	return s.closeReason
}

func parseStopReason(r io.Reader) string {
	br := bufio.NewReaderSize(r, 4096)
	prefix := []byte("PF_STOP_REASON:")
	var reason string
	for {
		line, isPrefix, err := br.ReadLine()
		if len(line) > 0 && !isPrefix && bytes.HasPrefix(line, prefix) {
			code := strings.TrimSpace(string(line[len(prefix):]))
			if IsKnownReason(code) && reason == "" {
				reason = code
			}
		}
		for isPrefix && err == nil {
			_, isPrefix, err = br.ReadLine()
		}
		if err != nil {
			return reason
		}
	}
}

func (s *localStream) Observe(observe, keyframe bool) StreamObservation {
	s.link.mu.Lock()
	defer s.link.mu.Unlock()
	if !s.link.connected || s.ctx.Err() != nil || s.peer.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
		return StreamObservation{}
	}
	return s.peer.observations.observe(time.Now(), observe, keyframe, s.peer.feedback)
}

func (s *localStream) Input(e Event) error {
	if !e.Valid() {
		return ErrUnavailable
	}
	return s.link.enqueue(e)
}

func (h LocalHost) Open(parent context.Context, label string, req Request) (Stream, Result, error) {
	var result Result
	p := h.Policy()
	if !p.View || (req.Control && !p.Control) {
		return nil, result, ErrUnavailable
	}
	if !p.AllowsDisplay(req.Display) {
		return nil, result, ErrDisplayForbidden
	}
	quality := normalizeQuality(req.Quality)
	req.Quality = quality
	peer, err := createMedia(req)
	if err != nil {
		return nil, result, err
	}
	ctx, cancel := context.WithCancel(parent)
	exe, err := os.Executable()
	if err != nil {
		cancel()
		peer.close()
		return nil, result, err
	}
	mode, sound := "view", "silent"
	if req.Control {
		mode = "control"
	}
	if req.Audio {
		sound = "audio"
	}
	cmd := exec.CommandContext(ctx, exe, "__desktop_host", label, mode, quality, sound, p.Display, req.Display)
	in, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		peer.close()
		return nil, result, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		peer.close()
		in.Close()
		return nil, result, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		peer.close()
		in.Close()
		out.Close()
		return nil, result, err
	}
	// EOF lets the helper release held buttons before forced shutdown.
	cmd.Cancel = func() error { return in.Close() }
	cmd.WaitDelay = time.Second
	if err = cmd.Start(); err != nil {
		cancel()
		peer.close()
		in.Close()
		out.Close()
		stderr.Close()
		return nil, result, err
	}
	link := &mediaLink{
		ctx: ctx, cancel: cancel, current: peer.pc.ConnectionState,
		input: make(chan queuedInput, 32),
		onConnect: func() {
			peer.observations.reconnected()
			peer.feedback.requestKeyframe()
		},
	}
	s := &localStream{
		peer:      peer,
		ctx:       ctx,
		link:      link,
		done:      make(chan struct{}),
		controlCh: make(chan map[string]any, 8),
		pending:   make(map[uint64]chan controlReply),
		quality:   quality,
		audio:     req.Audio,
	}
	stderrDone := make(chan struct{})
	go func() {
		defer close(stderrDone)
		if code := parseStopReason(stderr); code != "" {
			s.setCloseReason(code)
		}
	}()
	ready := make(chan error, 1)
	peer.pc.OnConnectionStateChange(link.changed)
	go func() {
		defer close(s.done)
		defer peer.close()
		reader := bufio.NewReader(out)
		status, err := reader.ReadSlice('\n')
		var meta struct {
			Display  string `json:"display"`
			SourceID string `json:"source_id"`
			Quality  string `json:"quality"`
			Error    string `json:"error"`
		}
		if err == nil {
			err = json.Unmarshal(status, &meta)
		}
		if err == nil && meta.Display == "" {
			if meta.Error == "" {
				meta.Error = "screen capture failed"
			}
			s.setCloseReason(ClassifyReason(meta.Error))
			err = errors.New(meta.Error)
		}
		if err == nil {
			q := meta.Quality
			if q == "" {
				q = quality
			}
			result.Display = meta.Display
			result.SourceID = meta.SourceID
			result.Control = req.Control
			result.Audio = req.Audio
			result.Quality = q
			s.stateMu.Lock()
			s.activeSourceID = meta.SourceID
			s.quality = q
			s.audio = req.Audio
			s.stateMu.Unlock()
		}
		ready <- err
		if err == nil {
			pumpMediaWithControl(reader, peer, s.deliverControl)
		}
		cancel()
		out.Close()
		<-stderrDone
		cmd.Wait()
	}()
	go func() {
		enc := json.NewEncoder(in)
		for {
			var command any
			select {
			case <-ctx.Done():
				return
			case cmd := <-s.controlCh:
				command = cmd
			case token := <-peer.observations.requests:
				command = map[string]uint64{"observe": token}
			case <-peer.feedback.keyframes:
				command = map[string]bool{"keyframe": true}
			case rate := <-peer.feedback.rates:
				command = map[string]int{"bitrate": rate}
			case input := <-link.input:
				if !link.canWrite(input) {
					continue
				}
				command = input.event
			}
			if enc.Encode(command) != nil {
				cancel()
				return
			}
		}
	}()
	type answerResult struct {
		sdp string
		err error
	}
	answerCh := make(chan answerResult, 1)
	go func() {
		sdp, err := peer.answer(ctx)
		answerCh <- answerResult{sdp: sdp, err: err}
	}()
	var firstErr error
	var ans answerResult
	readyDone, answerDone := false, false
	for !readyDone || !answerDone {
		select {
		case err := <-ready:
			readyDone = true
			if err != nil {
				if firstErr == nil {
					firstErr = err
				}
				cancel()
			}
		case a := <-answerCh:
			ans = a
			answerDone = true
			if a.err != nil {
				if firstErr == nil {
					firstErr = a.err
				}
				cancel()
			}
		}
	}
	if firstErr != nil || ctx.Err() != nil {
		cancel()
		<-s.done
		if firstErr == nil {
			firstErr = ctx.Err()
		}
		return nil, Result{}, NormalizeReasonError(firstErr, s.CloseReason())
	}
	result.SDP = ans.sdp
	return s, result, nil
}

func pumpMedia(r *bufio.Reader, p *mediaPeer) {
	pumpMediaWithControl(r, p, nil)
}

func pumpMediaWithControl(r *bufio.Reader, p *mediaPeer, onControl func(uint64, []byte)) {
	var hdr [13]byte
	var lastAudioPTS uint64
	var hasAudioPTS bool
	for {
		if _, err := io.ReadFull(r, hdr[:]); err != nil {
			return
		}
		n := binary.BigEndian.Uint32(hdr[1:5])
		if n == 0 || n > 8<<20 {
			return
		}
		// Control replies must never be dropped even while the peer is reconnecting.
		if hdr[0] == 5 {
			b := make([]byte, n)
			if _, err := io.ReadFull(r, b); err != nil {
				return
			}
			if onControl != nil {
				onControl(binary.BigEndian.Uint64(hdr[5:]), b)
			}
			continue
		}
		// Capture continues during gathering and handoff. Drain whole records
		// through the existing pipe buffer until the peer can use the media.
		if p.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
			if _, err := r.Discard(int(n)); err != nil {
				return
			}
			continue
		}
		b := make([]byte, n)
		if _, err := io.ReadFull(r, b); err != nil {
			return
		}
		if p.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
			continue
		}
		pts := binary.BigEndian.Uint64(hdr[5:])
		var sendErr error
		switch hdr[0] {
		case 1:
			sendErr = p.writeVideo(b, pts)
		case 3: // display revision, observation query token and native capture age
			if len(b) != 16 {
				return
			}
			p.observations.capture(pts, binary.BigEndian.Uint64(b[:8]), binary.BigEndian.Uint64(b[8:]))
		case 4: // encoded video with revision and encoder duration
			if len(b) <= 16 {
				return
			}
			stamp, sent, err := p.writeFrame(b[16:], pts)
			sendErr = err
			if sent {
				p.observations.sent(binary.BigEndian.Uint64(b[:8]), stamp, binary.BigEndian.Uint64(b[8:16]))
			}
		case 2:
			if p.audio == nil {
				return
			}
			dur := 20 * time.Millisecond
			if hasAudioPTS && pts > lastAudioPTS && pts-lastAudioPTS <= 200_000 {
				dur = time.Duration(pts-lastAudioPTS) * time.Microsecond
			}
			if pts > 0 || hasAudioPTS {
				lastAudioPTS = pts
				hasAudioPTS = true
			}
			sendErr = p.audio.WriteSample(media.Sample{Data: b, Duration: dur})
		default:
			return
		}
		// A disconnect or ICE restart can race the write after the initial connection check.
		// Keep draining the helper while the media grace timer owns its lifetime.
		if sendErr != nil {
			state := p.pc.ConnectionState()
			if state != webrtc.PeerConnectionStateDisconnected && state != webrtc.PeerConnectionStateConnecting {
				return
			}
		}
	}
}

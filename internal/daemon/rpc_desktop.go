package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"pairfob/internal/crypto/aead"
	"pairfob/internal/remotedesktop"
)

const maxDesktopClipboardOps = 1024

type desktopClipboardOps struct {
	seen  map[string]struct{}
	order []string
}

func (c *desktopClipboardOps) claim(opID string) bool {
	if c.seen == nil {
		c.seen = make(map[string]struct{})
	}
	if _, exists := c.seen[opID]; exists {
		return false
	}
	if len(c.order) >= maxDesktopClipboardOps {
		delete(c.seen, c.order[0])
		c.order = c.order[1:]
	}
	c.order = append(c.order, opID)
	c.seen[opID] = struct{}{}
	return true
}

// Engine.mu owns the single reservation, including while capture is starting.
type desktopSlot struct {
	released     chan struct{}
	grantID      string
	owner        *sess
	id           string
	cancel       context.CancelFunc
	ctx          context.Context
	stream       remotedesktop.Stream
	control      bool
	restarting   bool
	sequence     uint64
	lease        *time.Timer
	closeReason  string
	clipboardOps desktopClipboardOps
}

// Called with Engine.mu held. Keep the first host decision through cleanup.
func (slot *desktopSlot) revoke() {
	if slot.closeReason == "" {
		slot.closeReason = "permission_revoked"
	}
	slot.cancel()
}

const maxDesktopEnded = 32

type desktopEndedLog struct {
	byID  map[string]string
	order []string
}

// Engine.mu guards each owner's termination history. A different epoch can
// use the same operation ID without replacing this viewer's stop reason.
func (log *desktopEndedLog) record(id, reason string) {
	if id == "" {
		return
	}
	if log.byID == nil {
		log.byID = make(map[string]string, maxDesktopEnded)
	}
	if _, exists := log.byID[id]; !exists {
		if len(log.order) == maxDesktopEnded {
			delete(log.byID, log.order[0])
			log.order = log.order[1:]
		}
		log.order = append(log.order, id)
	}
	log.byID[id] = reason
}

func streamCloseReason(stream remotedesktop.Stream) string {
	if stream == nil {
		return ""
	}
	if cr, ok := stream.(interface{ CloseReason() string }); ok {
		return cr.CloseReason()
	}
	return ""
}

func (e *Engine) desktopPolicy() remotedesktop.Policy {
	if e.Desktop == nil || e.Direct == nil {
		return remotedesktop.Policy{}
	}
	return e.Desktop.Policy()
}

func (e *Engine) rpcDesktopOpen(s *sess, id string, raw json.RawMessage) {
	var req remotedesktop.Request
	if badParams(raw, &req) || !operationName.MatchString(req.OperationID) || len(req.SDP) == 0 || len(req.SDP) > maxSDPBytes ||
		(req.Quality != "balanced" && req.Quality != "detail" && req.Quality != "motion") {
		e.replyErr(s, id, "invalid_argument", "invalid desktop offer")
		return
	}
	policy := e.desktopPolicy()
	if !policy.View || (req.Control && !policy.Control) {
		e.replyErr(s, id, "unsupported", "desktop access is disabled on this computer")
		return
	}
	e.mu.Lock()
	if !e.desktopLiveLocked(s) {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop requires a direct connection")
		return
	}
	opens := &s.desktopOpens
	if opens.stale(req.OperationID) {
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "duplicate desktop request")
		return
	}
	if opens.legacyFull(req.OperationID) {
		// Only the legacy viewer needs to renew. Its other RPCs can finish
		// on the current transport until the operator reconnects.
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "reconnect this device to renew the desktop request history")
		return
	}
	if e.desktopPreempting {
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "the desktop is already in use")
		return
	}
	if prev := e.desktop; prev != nil {
		if prev.owner == nil || prev.owner.deviceID == "" || prev.owner.deviceID != s.deviceID {
			e.mu.Unlock()
			e.replyErr(s, id, "conflict", "the desktop is already in use")
			return
		}
		e.desktopPreempting = true
		if prev.closeReason == "" {
			prev.closeReason = "preempted"
		}
		prev.cancel()
		e.mu.Unlock()

		timer := time.NewTimer(1500 * time.Millisecond)
		select {
		case <-prev.released:
			timer.Stop()
		case <-timer.C:
		}

		e.mu.Lock()
		e.desktopPreempting = false
		policy = e.desktopPolicy()
		if !e.desktopLiveLocked(s) {
			e.mu.Unlock()
			e.replyErr(s, id, "forbidden", "desktop requires a direct connection")
			return
		}
		if e.desktop != nil {
			e.mu.Unlock()
			e.replyErr(s, id, "conflict", "the desktop is already in use")
			return
		}
		if !policy.View || (req.Control && !policy.Control) {
			e.mu.Unlock()
			e.replyErr(s, id, "unsupported", "desktop access is disabled on this computer")
			return
		}
	}
	opens.record(req.OperationID)
	ctx, cancel := context.WithCancel(s.outputContext())
	slot := &desktopSlot{released: make(chan struct{}), grantID: policy.GrantID, owner: s, id: req.OperationID, ctx: ctx, cancel: cancel}
	e.desktop = slot
	label := s.deviceID
	if device := e.Devices[s.deviceID]; device != nil && device.Label != "" {
		label = strings.Map(func(r rune) rune {
			if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
				return -1
			}
			return r
		}, device.Label) + " (" + s.deviceID + ")"
	}
	e.mu.Unlock()
	go e.startDesktop(slot, id, label, req)
}

func (e *Engine) desktopLiveLocked(s *sess) bool {
	return s != nil && s.state == "established" && s.sendEpochLive() && s.transport == "p2p" && e.sessions[s.routeID] == s
}

func (e *Engine) startDesktop(slot *desktopSlot, id, label string, req remotedesktop.Request) {
	var stream remotedesktop.Stream
	opened := false
	defer func() {
		slot.cancel()
		if stream != nil {
			<-stream.Done()
		}
		e.mu.Lock()
		if slot.lease != nil {
			slot.lease.Stop()
		}
		reason := slot.closeReason
		if reason == "" {
			reason = streamCloseReason(stream)
		}
		slot.owner.desktopEnded.record(slot.id, reason)
		if e.desktop == slot {
			e.desktop = nil
		}
		e.mu.Unlock()
		if opened {
			fields := map[string]any{"device_id": slot.owner.deviceID}
			if reason != "" {
				fields["reason"] = reason
			}
			e.audit("desktop_closed", fields)
		}
		close(slot.released)
	}()
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-slot.ctx.Done():
				return
			case <-ticker.C:
				p := e.desktopPolicy()
				if p.GrantID != slot.grantID || !p.View || (req.Control && !p.Control) {
					e.mu.Lock()
					slot.revoke()
					e.mu.Unlock()
					return
				}
			}
		}
	}()
	pending := time.AfterFunc(60*time.Second, slot.cancel)
	var result remotedesktop.Result
	var err error
	stream, result, err = e.Desktop.Open(slot.ctx, label, req)
	pending.Stop()
	if err != nil || slot.ctx.Err() != nil {
		e.mu.Lock()
		reason := slot.closeReason
		e.mu.Unlock()
		if reason == "preempted" {
			e.audit("desktop_open_failed", map[string]any{"device_id": slot.owner.deviceID, "reason": reason})
			e.replyErr(slot.owner, id, "kicked", "desktop session taken over by another window")
			return
		}
		message := "desktop startup expired or was cancelled"
		if err != nil && !errors.Is(err, context.Canceled) {
			err = remotedesktop.NormalizeReasonError(err, "")
			message = err.Error()
		}
		fields := map[string]any{"device_id": slot.owner.deviceID}
		if r := remotedesktop.ParseReasonCode(message); r != "" {
			fields["reason"] = r
		}
		e.audit("desktop_open_failed", fields)
		e.replyErr(slot.owner, id, "conflict", message)
		return
	}
	e.mu.Lock()
	policy := e.desktopPolicy()
	if policy.GrantID != slot.grantID || !policy.View || (req.Control && !policy.Control) {
		slot.revoke()
	}
	if !e.desktopLiveLocked(slot.owner) || slot.ctx.Err() != nil {
		reason := slot.closeReason
		e.mu.Unlock()
		if reason == "preempted" {
			e.audit("desktop_open_failed", map[string]any{"device_id": slot.owner.deviceID, "reason": reason})
			e.replyErr(slot.owner, id, "kicked", "desktop session taken over by another window")
			return
		}
		e.replyErr(slot.owner, id, "forbidden", "desktop permission changed during startup")
		return
	}
	slot.stream, slot.control = stream, req.Control && result.Control
	slot.lease = time.AfterFunc(12*time.Second, slot.cancel)
	e.mu.Unlock()
	opened = true
	e.audit("desktop_open", map[string]any{"device_id": slot.owner.deviceID, "control": slot.control, "audio": result.Audio})
	if !e.reply(slot.owner, id, result) {
		return
	}
	select {
	case <-stream.Done():
	case <-slot.ctx.Done():
	}
}

type desktopCommand struct {
	Desktop   string               `json:"desktop_id"`
	Operation string               `json:"operation_id,omitempty"`
	Sequence  uint64               `json:"sequence,omitempty"`
	Observe   bool                 `json:"observe,omitempty"`
	Keyframe  bool                 `json:"keyframe,omitempty"`
	Event     *remotedesktop.Event `json:"event,omitempty"`
}

func (e *Engine) rpcDesktopCommand(s *sess, id, op string, raw json.RawMessage) {
	var p desktopCommand
	if badParams(raw, &p) || !operationName.MatchString(p.Desktop) || (p.Observe && op != "DesktopPing") || (p.Keyframe && !p.Observe) {
		e.replyErr(s, id, "invalid_argument", "invalid desktop session")
		return
	}
	switch op {
	case "DesktopClose":
		if !operationName.MatchString(p.Operation) || p.Event != nil || p.Sequence != 0 {
			e.replyErr(s, id, "invalid_argument", "invalid desktop close")
			return
		}
	case "DesktopPing":
		if p.Event != nil || p.Operation != "" || p.Sequence != 0 {
			e.replyErr(s, id, "invalid_argument", "invalid desktop ping")
			return
		}
	case "DesktopInput":
		if p.Event == nil || !p.Event.Valid() || p.Sequence == 0 || p.Operation != p.Desktop+"_"+strconv.FormatUint(p.Sequence, 10) {
			e.replyErr(s, id, "invalid_argument", "invalid desktop input")
			return
		}
	default:
		e.replyErr(s, id, "unknown_op", op)
		return
	}
	policy := e.desktopPolicy()
	e.mu.Lock()
	slot := e.desktop
	if !e.desktopLiveLocked(s) {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop session is unavailable")
		return
	}
	owned := slot != nil && slot.owner == s && slot.id == p.Desktop
	archivedReason, archived := s.desktopEnded.byID[p.Desktop]
	_, legacy := s.desktopOpens.legacy[p.Desktop]
	if op == "DesktopClose" && (owned || archived || legacy) {
		if !owned {
			// The media peer may have stopped before the close RPC arrived.
			e.mu.Unlock()
			e.reply(s, id, struct{}{})
			return
		}
		slot.cancel()
		e.mu.Unlock()
		go func() {
			select {
			case <-slot.released:
				e.reply(s, id, struct{}{})
			case <-s.outputContext().Done():
			}
		}()
		return
	}
	_, _ = archivedReason, archived
	slot, ok := e.authorizeActiveDesktopLocked(s, id, op, p.Desktop, policy)
	if !ok {
		return
	}
	if op == "DesktopPing" {
		if slot.lease != nil {
			leaseWindow := 4 * time.Second
			if slot.restarting {
				leaseWindow = directRestartTimeout + 4*time.Second
			}
			slot.lease.Reset(leaseWindow)
		}
		observer, ok := slot.stream.(interface {
			Observe(bool, bool) remotedesktop.StreamObservation
		})
		e.mu.Unlock()
		if ok {
			e.reply(s, id, observer.Observe(p.Observe, p.Keyframe))
		} else {
			e.reply(s, id, struct{}{})
		}
		return
	}
	if !slot.control || p.Sequence != slot.sequence+1 {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "invalid or stale desktop input")
		return
	}
	slot.sequence = p.Sequence
	stream := slot.stream
	e.mu.Unlock()
	if err := stream.Input(*p.Event); err != nil {
		if errors.Is(err, remotedesktop.ErrMediaPaused) {
			e.replyErr(s, id, "backpressure", "desktop input temporarily paused")
			return
		}
		slot.cancel()
		e.replyErr(s, id, "unknown_outcome", "desktop input interrupted")
		return
	}
	e.reply(s, id, struct{}{})
}

func (e *Engine) replyDesktopEndedLocked(s *sess, id, op, desktopID string, slot *desktopSlot, owned bool) {
	archivedReason, archived := s.desktopEnded.byID[desktopID]
	var endedReason string
	if !owned {
		endedReason = archivedReason
	} else {
		endedReason = slot.closeReason
		if endedReason == "" {
			endedReason = streamCloseReason(slot.stream)
		}
	}
	e.mu.Unlock()
	switch {
	case endedReason == "preempted":
		e.replyErr(s, id, "kicked", "desktop session taken over by another window")
	case endedReason == "permission_revoked":
		e.replyErr(s, id, "forbidden", "desktop permission revoked")
	case endedReason != "":
		e.replyErr(s, id, "forbidden", "[reason:"+endedReason+"] desktop session is closed")
	case archived:
		e.replyErr(s, id, "forbidden", "desktop session closed normally")
	case op == "DesktopPing":
		e.replyErr(s, id, "unknown_outcome", "desktop session end is unconfirmed")
	default:
		e.replyErr(s, id, "forbidden", "desktop session is unavailable")
	}
}

func (e *Engine) authorizeActiveDesktopLocked(s *sess, id, op, desktopID string, policy remotedesktop.Policy) (*desktopSlot, bool) {
	slot := e.desktop
	if !e.desktopLiveLocked(s) {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop session is unavailable")
		return nil, false
	}
	owned := slot != nil && slot.owner == s && slot.id == desktopID
	if !owned || slot.ctx.Err() != nil {
		e.replyDesktopEndedLocked(s, id, op, desktopID, slot, owned)
		return nil, false
	}
	if policy.GrantID != slot.grantID || !policy.View || (slot.control && !policy.Control) {
		slot.revoke()
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop permission revoked")
		return nil, false
	}
	if slot.stream == nil {
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "desktop stream is starting")
		return nil, false
	}
	return slot, true
}

type desktopRestartParams struct {
	Desktop string `json:"desktop_id"`
	SDP     string `json:"sdp"`
}

func (e *Engine) rpcDesktopRestart(s *sess, id string, raw json.RawMessage) {
	var p desktopRestartParams
	if badParams(raw, &p) || !operationName.MatchString(p.Desktop) || len(p.SDP) == 0 || len(p.SDP) > maxSDPBytes {
		e.replyErr(s, id, "invalid_argument", "invalid desktop restart offer")
		return
	}
	policy := e.desktopPolicy()
	e.mu.Lock()
	slot, ok := e.authorizeActiveDesktopLocked(s, id, "DesktopRestart", p.Desktop, policy)
	if !ok {
		return
	}
	restarter, ok := slot.stream.(directRestarter)
	if !ok {
		e.mu.Unlock()
		e.replyErr(s, id, "unsupported", "desktop restart is unavailable")
		return
	}
	if slot.restarting {
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "desktop restart already active")
		return
	}
	slot.restarting = true
	if slot.lease != nil {
		slot.lease.Reset(directRestartTimeout + 4*time.Second)
	}
	slotCtx := slot.ctx
	deviceID := slot.owner.deviceID
	e.mu.Unlock()

	ctx, cancel := context.WithTimeout(slotCtx, directRestartTimeout)
	defer cancel()
	answerSDP, err := restarter.Restart(ctx, p.SDP)

	e.mu.Lock()
	slot.restarting = false
	if err != nil {
		if !e.desktopLiveLocked(s) {
			e.mu.Unlock()
			e.replyErr(s, id, "forbidden", "desktop session is unavailable")
			return
		}
		if e.desktop != slot || slot.ctx.Err() != nil {
			owned := e.desktop == slot && slot.owner == s && slot.id == p.Desktop
			e.replyDesktopEndedLocked(s, id, "DesktopRestart", p.Desktop, e.desktop, owned)
			return
		}
		if slot.lease != nil {
			slot.lease.Reset(12 * time.Second)
		}
		e.mu.Unlock()
		e.audit("desktop_restart_failed", map[string]any{"device_id": deviceID})
		if errors.Is(err, remotedesktop.ErrUnavailable) {
			e.replyErr(s, id, "unsupported", "desktop restart is unavailable")
			return
		}
		e.replyErr(s, id, "conflict", err.Error())
		return
	}
	if !e.desktopLiveLocked(s) {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop session is unavailable")
		return
	}
	if e.desktop != slot || slot.ctx.Err() != nil {
		owned := e.desktop == slot && slot.owner == s && slot.id == p.Desktop
		e.replyDesktopEndedLocked(s, id, "DesktopRestart", p.Desktop, e.desktop, owned)
		return
	}
	if slot.lease != nil {
		slot.lease.Reset(12 * time.Second)
	}
	e.mu.Unlock()
	if !e.reply(s, id, map[string]string{"sdp": answerSDP}) {
		return
	}
	e.audit("desktop_restart", map[string]any{"device_id": deviceID})
}

type desktopClipboard interface {
	ReadClipboard() (string, error)
	WriteClipboard(string) error
}

type desktopClipboardReadParams struct {
	Desktop string `json:"desktop_id"`
}

func (e *Engine) rpcDesktopClipboardRead(s *sess, id string, raw json.RawMessage) {
	var p desktopClipboardReadParams
	if badParams(raw, &p) || !operationName.MatchString(p.Desktop) {
		e.replyErr(s, id, "invalid_argument", "invalid desktop clipboard read")
		return
	}
	policy := e.desktopPolicy()
	e.mu.Lock()
	slot, ok := e.authorizeActiveDesktopLocked(s, id, "DesktopClipboardRead", p.Desktop, policy)
	if !ok {
		return
	}
	if !slot.control || !policy.Control {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop control is not enabled")
		return
	}
	clip, ok := e.Desktop.(desktopClipboard)
	e.mu.Unlock()
	if !ok {
		e.replyErr(s, id, "unsupported", "desktop clipboard is unavailable")
		return
	}
	text, err := clip.ReadClipboard()
	if err != nil {
		switch {
		case errors.Is(err, remotedesktop.ErrUnavailable):
			e.replyErr(s, id, "unsupported", "desktop clipboard is unavailable")
		case errors.Is(err, remotedesktop.ErrLocked):
			e.replyErr(s, id, "forbidden", "[reason:locked] Mac is locked")
		case errors.Is(err, remotedesktop.ErrClipboardTooLarge):
			e.replyErr(s, id, "too_large", "clipboard text exceeds 192 KiB")
		default:
			e.replyErr(s, id, "internal", "could not read desktop clipboard")
		}
		return
	}
	if !utf8.ValidString(text) {
		e.replyErr(s, id, "internal", "desktop clipboard is not valid UTF-8")
		return
	}
	if len(text) > remotedesktop.MaxClipboardBytes {
		e.replyErr(s, id, "too_large", "clipboard text exceeds 192 KiB")
		return
	}
	if e.reply(s, id, map[string]string{"text": text}) {
		e.audit("desktop_clipboard_read", map[string]any{"device_id": s.deviceID, "bytes": len(text)})
	}
}

type desktopClipboardWriteParams struct {
	Desktop     string  `json:"desktop_id"`
	OperationID string  `json:"operation_id"`
	Text        *string `json:"text"`
}

func (e *Engine) rpcDesktopClipboardWrite(s *sess, id string, raw json.RawMessage) {
	if len(raw) > aead.MaxPlaintext {
		e.replyErr(s, id, "too_large", "clipboard text exceeds 192 KiB")
		return
	}
	var p desktopClipboardWriteParams
	if badParams(raw, &p) || !operationName.MatchString(p.Desktop) || !operationName.MatchString(p.OperationID) ||
		p.Text == nil || !utf8.ValidString(*p.Text) {
		e.replyErr(s, id, "invalid_argument", "invalid desktop clipboard write")
		return
	}
	if len(*p.Text) > remotedesktop.MaxClipboardBytes {
		e.replyErr(s, id, "too_large", "clipboard text exceeds 192 KiB")
		return
	}
	policy := e.desktopPolicy()
	e.mu.Lock()
	slot, ok := e.authorizeActiveDesktopLocked(s, id, "DesktopClipboardWrite", p.Desktop, policy)
	if !ok {
		return
	}
	if !slot.control || !policy.Control {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop control is not enabled")
		return
	}
	clip, ok := e.Desktop.(desktopClipboard)
	if !ok {
		e.mu.Unlock()
		e.replyErr(s, id, "unsupported", "desktop clipboard is unavailable")
		return
	}
	if !slot.clipboardOps.claim(p.OperationID) {
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "duplicate desktop clipboard write")
		return
	}
	e.mu.Unlock()
	if err := clip.WriteClipboard(*p.Text); err != nil {
		switch {
		case errors.Is(err, remotedesktop.ErrUnavailable):
			e.replyErr(s, id, "unsupported", "desktop clipboard is unavailable")
		case errors.Is(err, remotedesktop.ErrLocked):
			e.replyErr(s, id, "forbidden", "[reason:locked] Mac is locked")
		case errors.Is(err, remotedesktop.ErrClipboardTooLarge):
			e.replyErr(s, id, "too_large", "clipboard text exceeds 192 KiB")
		default:
			e.replyErr(s, id, "internal", "could not write desktop clipboard")
		}
		return
	}
	e.audit("desktop_clipboard_write", map[string]any{"device_id": s.deviceID, "bytes": len(*p.Text)})
	e.reply(s, id, struct{}{})
}

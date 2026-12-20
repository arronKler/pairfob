package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"pairfob/internal/remotedesktop"
)

var desktopDisplayID = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

func validDisplayID(id string) bool {
	return len(id) > 0 && len(id) <= 128 && desktopDisplayID.MatchString(id)
}

func validDesktopQuality(q string) bool {
	return q == "balanced" || q == "detail" || q == "motion"
}

// Engine.mu owns the single reservation, including while capture is starting.
type desktopSlot struct {
	released      chan struct{}
	grantID       string
	owner         *sess
	id            string
	cancel        context.CancelFunc
	ctx           context.Context
	stream        remotedesktop.Stream
	control       bool
	restarting    bool
	reconfiguring bool
	sequence      uint64
	lease         *time.Timer
	closeReason   string
	clipboardOps  desktopOpSet
	reconfigOps   desktopOpSet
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
		!validDesktopQuality(req.Quality) || (req.Display != "" && !validDisplayID(req.Display)) {
		e.replyErr(s, id, "invalid_argument", "invalid desktop offer")
		return
	}
	policy := e.desktopPolicy()
	if !policy.View || (req.Control && !policy.Control) {
		e.replyErr(s, id, "unsupported", "desktop access is disabled on this computer")
		return
	}
	if req.Display != "" && !policy.AllowsDisplay(req.Display) {
		e.replyErr(s, id, "forbidden", "requested display is not authorized")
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
		if req.Display != "" && !policy.AllowsDisplay(req.Display) {
			e.mu.Unlock()
			e.replyErr(s, id, "forbidden", "requested display is not authorized")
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
				if p.GrantID != slot.grantID || !p.View || (req.Control && !p.Control) || (req.Display != "" && !p.AllowsDisplay(req.Display)) {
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
		if errors.Is(err, remotedesktop.ErrDisplayForbidden) {
			e.audit("desktop_open_failed", map[string]any{"device_id": slot.owner.deviceID})
			e.replyErr(slot.owner, id, "forbidden", err.Error())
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
	if policy.GrantID != slot.grantID || !policy.View || (req.Control && !policy.Control) || (req.Display != "" && !policy.AllowsDisplay(req.Display)) {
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
		if errors.Is(err, remotedesktop.ErrDisplayForbidden) {
			e.audit("desktop_open_failed", map[string]any{"device_id": slot.owner.deviceID})
			e.replyErr(slot.owner, id, "forbidden", err.Error())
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

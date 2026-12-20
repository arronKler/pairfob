package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"time"
	"unicode/utf8"

	"pairfob/internal/crypto/aead"
	"pairfob/internal/remotedesktop"
)

const (
	maxDesktopOps          = 1024
	desktopReconfigTimeout = 6 * time.Second
)

type desktopOpSet struct {
	seen  map[string]struct{}
	order []string
}

func (c *desktopOpSet) claim(opID string) bool {
	if c.seen == nil {
		c.seen = make(map[string]struct{})
	}
	if _, exists := c.seen[opID]; exists {
		return false
	}
	if len(c.order) >= maxDesktopOps {
		delete(c.seen, c.order[0])
		c.order = c.order[1:]
	}
	c.order = append(c.order, opID)
	c.seen[opID] = struct{}{}
	return true
}

type desktopClipboard interface {
	ReadClipboard() (string, error)
	WriteClipboard(string) error
}

type desktopSourceLister interface {
	Sources(activeSourceID string) (remotedesktop.SourcesResult, error)
}

type desktopReconfigurer interface {
	SelectSource(ctx context.Context, sourceID string) (remotedesktop.SelectSourceResult, error)
	SetQuality(ctx context.Context, req remotedesktop.QualityRequest) (remotedesktop.QualityResult, error)
	ActiveSourceID() string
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

func (e *Engine) rpcDesktopSources(s *sess, id string, raw json.RawMessage) {
	var p struct{}
	if badParams(raw, &p) {
		e.replyErr(s, id, "invalid_argument", "DesktopSources takes no parameters")
		return
	}
	policy := e.desktopPolicy()
	if !policy.View {
		e.replyErr(s, id, "unsupported", "desktop access is disabled on this computer")
		return
	}
	e.mu.Lock()
	if !e.desktopLiveLocked(s) {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop requires a direct connection")
		return
	}
	var activeReconf desktopReconfigurer
	if e.desktop != nil && e.desktop.owner == s && e.desktop.stream != nil && e.desktop.ctx.Err() == nil {
		activeReconf, _ = e.desktop.stream.(desktopReconfigurer)
	}
	lister, ok := e.Desktop.(desktopSourceLister)
	e.mu.Unlock()
	if !ok {
		e.replyErr(s, id, "unsupported", "desktop display listing is unavailable")
		return
	}
	activeSourceID := ""
	if activeReconf != nil {
		activeSourceID = activeReconf.ActiveSourceID()
	}
	res, err := lister.Sources(activeSourceID)
	if err != nil {
		if errors.Is(err, remotedesktop.ErrUnavailable) {
			e.replyErr(s, id, "unsupported", "desktop display listing is unavailable")
			return
		}
		e.replyErr(s, id, "internal", "could not list desktop displays")
		return
	}
	if res.Sources == nil {
		res.Sources = []remotedesktop.DisplaySource{}
	}
	e.reply(s, id, res)
}

func (e *Engine) claimDesktopReconfigLocked(s *sess, id, op, desktopID, opID, unavailMsg string, policy remotedesktop.Policy, sourceID string) (*desktopSlot, desktopReconfigurer, bool) {
	slot, ok := e.authorizeActiveDesktopLocked(s, id, op, desktopID, policy)
	if !ok {
		return nil, nil, false
	}
	if sourceID != "" && !policy.AllowsDisplay(sourceID) {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "requested display is not authorized")
		return nil, nil, false
	}
	reconf, ok := slot.stream.(desktopReconfigurer)
	if !ok {
		e.mu.Unlock()
		e.replyErr(s, id, "unsupported", unavailMsg)
		return nil, nil, false
	}
	if slot.reconfiguring {
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "desktop reconfigure already active")
		return nil, nil, false
	}
	if !slot.reconfigOps.claim(opID) {
		e.mu.Unlock()
		e.replyErr(s, id, "conflict", "duplicate desktop reconfigure")
		return nil, nil, false
	}
	slot.reconfiguring = true
	return slot, reconf, true
}

func (e *Engine) verifyDesktopReconfigLiveLocked(s *sess, id, op, desktopID string, slot *desktopSlot) bool {
	if !e.desktopLiveLocked(s) {
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop session is unavailable")
		return false
	}
	if e.desktop != slot || slot.ctx.Err() != nil {
		owned := e.desktop == slot && slot.owner == s && slot.id == desktopID
		e.replyDesktopEndedLocked(s, id, op, desktopID, e.desktop, owned)
		return false
	}
	return true
}

type desktopSelectSourceParams struct {
	Desktop     string `json:"desktop_id"`
	OperationID string `json:"operation_id"`
	SourceID    string `json:"source_id"`
}

func (e *Engine) rpcDesktopSelectSource(s *sess, id string, raw json.RawMessage) {
	var p desktopSelectSourceParams
	if badParams(raw, &p) || !operationName.MatchString(p.Desktop) || !operationName.MatchString(p.OperationID) || !validDisplayID(p.SourceID) {
		e.replyErr(s, id, "invalid_argument", "invalid desktop source selection")
		return
	}
	policy := e.desktopPolicy()
	e.mu.Lock()
	slot, reconf, ok := e.claimDesktopReconfigLocked(s, id, "DesktopSelectSource", p.Desktop, p.OperationID, "desktop display switching is unavailable", policy, p.SourceID)
	if !ok {
		return
	}
	slotCtx := slot.ctx
	deviceID := slot.owner.deviceID
	e.mu.Unlock()

	ctx, cancel := context.WithTimeout(slotCtx, desktopReconfigTimeout)
	defer cancel()
	res, err := reconf.SelectSource(ctx, p.SourceID)

	postPolicy := e.desktopPolicy()
	e.mu.Lock()
	slot.reconfiguring = false
	if !e.verifyDesktopReconfigLiveLocked(s, id, "DesktopSelectSource", p.Desktop, slot) {
		return
	}
	if err != nil {
		e.mu.Unlock()
		switch {
		case errors.Is(err, remotedesktop.ErrDisplayForbidden):
			e.replyErr(s, id, "forbidden", err.Error())
		case errors.Is(err, remotedesktop.ErrUnavailable):
			e.replyErr(s, id, "unsupported", "desktop display switching is unavailable")
		default:
			e.replyErr(s, id, "conflict", remotedesktop.NormalizeReasonError(err, "").Error())
		}
		return
	}
	if postPolicy.GrantID != slot.grantID || !postPolicy.View || (slot.control && !postPolicy.Control) || !postPolicy.AllowsDisplay(p.SourceID) {
		slot.revoke()
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop permission revoked")
		return
	}
	if slot.lease != nil {
		slot.lease.Reset(4 * time.Second)
	}
	e.mu.Unlock()
	sourceID := res.SourceID
	if sourceID == "" {
		sourceID = p.SourceID
	}
	e.audit("desktop_select_source", map[string]any{"device_id": deviceID, "source_id": sourceID})
	e.reply(s, id, res)
}

type desktopSetQualityParams struct {
	Desktop     string  `json:"desktop_id"`
	OperationID string  `json:"operation_id"`
	Quality     *string `json:"quality,omitempty"`
	Audio       *bool   `json:"audio,omitempty"`
}

func (e *Engine) rpcDesktopSetQuality(s *sess, id string, raw json.RawMessage) {
	var p desktopSetQualityParams
	if badParams(raw, &p) || !operationName.MatchString(p.Desktop) || !operationName.MatchString(p.OperationID) ||
		(p.Quality == nil && p.Audio == nil) ||
		(p.Quality != nil && !validDesktopQuality(*p.Quality)) {
		e.replyErr(s, id, "invalid_argument", "invalid desktop quality request")
		return
	}
	qReq := remotedesktop.QualityRequest{Audio: p.Audio}
	if p.Quality != nil {
		qReq.Quality = *p.Quality
	}
	policy := e.desktopPolicy()
	e.mu.Lock()
	slot, reconf, ok := e.claimDesktopReconfigLocked(s, id, "DesktopSetQuality", p.Desktop, p.OperationID, "desktop quality switching is unavailable", policy, "")
	if !ok {
		return
	}
	slotCtx := slot.ctx
	deviceID := slot.owner.deviceID
	e.mu.Unlock()

	ctx, cancel := context.WithTimeout(slotCtx, desktopReconfigTimeout)
	defer cancel()
	res, err := reconf.SetQuality(ctx, qReq)

	postPolicy := e.desktopPolicy()
	e.mu.Lock()
	slot.reconfiguring = false
	if !e.verifyDesktopReconfigLiveLocked(s, id, "DesktopSetQuality", p.Desktop, slot) {
		return
	}
	if err != nil {
		e.mu.Unlock()
		switch {
		case errors.Is(err, remotedesktop.ErrAudioNotNegotiated):
			e.replyErr(s, id, "conflict", err.Error())
		case errors.Is(err, remotedesktop.ErrUnavailable):
			e.replyErr(s, id, "unsupported", "desktop quality switching is unavailable")
		default:
			e.replyErr(s, id, "conflict", remotedesktop.NormalizeReasonError(err, "").Error())
		}
		return
	}
	if postPolicy.GrantID != slot.grantID || !postPolicy.View || (slot.control && !postPolicy.Control) {
		slot.revoke()
		e.mu.Unlock()
		e.replyErr(s, id, "forbidden", "desktop permission revoked")
		return
	}
	if slot.lease != nil {
		slot.lease.Reset(4 * time.Second)
	}
	e.mu.Unlock()
	e.audit("desktop_set_quality", map[string]any{"device_id": deviceID, "quality": res.Quality, "audio": res.Audio})
	e.reply(s, id, res)
}

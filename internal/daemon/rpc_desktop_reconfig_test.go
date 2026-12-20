package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"pairfob/internal/audit"
	"pairfob/internal/remotedesktop"
	"pairfob/internal/runtime"
)

type reconfigStream struct {
	*scriptedStream
	mu            sync.Mutex
	activeSource  string
	quality       string
	audio         bool
	audioAllowed  bool
	selectStarted chan struct{}
	selectRelease chan struct{}
	selectErr     error
	qualityErr    error
}

func (s *reconfigStream) ActiveSourceID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeSource
}

func (s *reconfigStream) SelectSource(ctx context.Context, sourceID string) (remotedesktop.SelectSourceResult, error) {
	s.mu.Lock()
	started := s.selectStarted
	release := s.selectRelease
	err := s.selectErr
	s.mu.Unlock()
	if started != nil {
		close(started)
	}
	if release != nil {
		select {
		case <-release:
		case <-ctx.Done():
			return remotedesktop.SelectSourceResult{}, ctx.Err()
		}
	}
	if err != nil {
		return remotedesktop.SelectSourceResult{}, err
	}
	s.mu.Lock()
	s.activeSource = sourceID
	s.mu.Unlock()
	return remotedesktop.SelectSourceResult{
		SourceID: sourceID,
		Display:  "Display " + sourceID,
		Width:    2560,
		Height:   1440,
	}, nil
}

func (s *reconfigStream) SetQuality(_ context.Context, req remotedesktop.QualityRequest) (remotedesktop.QualityResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.qualityErr != nil {
		return remotedesktop.QualityResult{}, s.qualityErr
	}
	if req.Audio != nil && *req.Audio && !s.audioAllowed {
		return remotedesktop.QualityResult{}, remotedesktop.ErrAudioNotNegotiated
	}
	if req.Quality != "" {
		s.quality = req.Quality
	}
	if req.Audio != nil {
		s.audio = *req.Audio
	}
	return remotedesktop.QualityResult{Quality: s.quality, Audio: s.audio}, nil
}

type reconfigDesktopHost struct {
	mu           sync.Mutex
	policy       remotedesktop.Policy
	sources      []remotedesktop.DisplaySource
	sourcesErr   error
	lastActiveID string
	openErr      error
	lastOpenReq  remotedesktop.Request
	openCalls    int
	audioAllowed bool
	stream       *reconfigStream
}

func (h *reconfigDesktopHost) Policy() remotedesktop.Policy {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.policy
}

func (h *reconfigDesktopHost) Open(ctx context.Context, _ string, req remotedesktop.Request) (remotedesktop.Stream, remotedesktop.Result, error) {
	h.mu.Lock()
	h.openCalls++
	h.lastOpenReq = req
	openErr := h.openErr
	audioAllowed := h.audioAllowed
	h.mu.Unlock()
	if openErr != nil {
		return nil, remotedesktop.Result{}, openErr
	}
	active := req.Display
	if active == "" {
		active = "disp-1"
	}
	st := &reconfigStream{
		scriptedStream: &scriptedStream{done: make(chan struct{})},
		activeSource:   active,
		quality:        req.Quality,
		audio:          req.Audio,
		audioAllowed:   audioAllowed || req.Audio,
	}
	go func() {
		<-ctx.Done()
		close(st.done)
	}()
	h.mu.Lock()
	h.stream = st
	h.mu.Unlock()
	return st, remotedesktop.Result{
		SDP:      "answer",
		Display:  "Display " + active,
		SourceID: active,
		Control:  req.Control,
		Audio:    req.Audio,
		Quality:  req.Quality,
	}, nil
}

func (h *reconfigDesktopHost) Sources(activeSourceID string) (remotedesktop.SourcesResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.lastActiveID = activeSourceID
	if h.sourcesErr != nil {
		return remotedesktop.SourcesResult{}, h.sourcesErr
	}
	if h.sources == nil {
		return remotedesktop.SourcesResult{Sources: nil, Switchable: h.policy.Display == "all"}, nil
	}
	out := make([]remotedesktop.DisplaySource, len(h.sources))
	for i, src := range h.sources {
		src.Active = activeSourceID != "" && src.ID == activeSourceID
		out[i] = src
	}
	return remotedesktop.SourcesResult{
		Sources:    out,
		Switchable: h.policy.Display == "all",
	}, nil
}

func TestDesktopSourcesRPC(t *testing.T) {
	host := &reconfigDesktopHost{
		policy: remotedesktop.Policy{Supported: true, View: true, Control: true, Display: "all", GrantID: "g1"},
		sources: []remotedesktop.DisplaySource{
			{ID: "disp-1", Name: "Built-in", Width: 1728, Height: 1117, Primary: true},
			{ID: "disp-2", Name: "Studio Display", Width: 2560, Height: 1440},
		},
	}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop = host
	e.Direct = &blockingDirectAcceptor{}
	s, recv := newDirectDesktopSession(t, e, "dev_src")

	// Rejects unexpected parameters.
	e.dispatch(s, "bad", "DesktopSources", mustMarshalRaw(t, map[string]any{"extra": 1}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "invalid_argument" {
		t.Fatalf("extra params = %+v, want invalid_argument", rep)
	}

	// Rejects when view permission is disabled.
	host.mu.Lock()
	host.policy.View = false
	host.mu.Unlock()
	e.dispatch(s, "noview", "DesktopSources", json.RawMessage(`{}`))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "unsupported" {
		t.Fatalf("view disabled = %+v, want unsupported", rep)
	}
	host.mu.Lock()
	host.policy.View = true
	host.mu.Unlock()

	// Rejects on relay transport.
	s.transport = "relay"
	e.dispatch(s, "relay", "DesktopSources", json.RawMessage(`{}`))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "forbidden" {
		t.Fatalf("relay sources = %+v, want forbidden", rep)
	}
	s.transport = "p2p"

	// Open a desktop on disp-2 and verify DesktopSources marks it active.
	const deskID = "op_AAECAwQFBgcICQoL"
	e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{
		OperationID: deskID, SDP: "offer", Quality: "balanced", Display: "disp-2",
	}))
	if rep := recv(); !rep.OK {
		t.Fatalf("open failed: %+v", rep.Error)
	}
	e.dispatch(s, "src1", "DesktopSources", json.RawMessage(`{}`))
	rep := recv()
	if !rep.OK {
		t.Fatalf("DesktopSources failed: %+v", rep.Error)
	}
	var got remotedesktop.SourcesResult
	if err := json.Unmarshal(rep.Result, &got); err != nil {
		t.Fatalf("unmarshal sources: %v", err)
	}
	if !got.Switchable || len(got.Sources) != 2 || got.Sources[0].Active || !got.Sources[1].Active {
		t.Fatalf("unexpected sources result: %+v", got)
	}

	// Another session does not see the first session's active display marked active.
	other, recvOther := newDirectDesktopSession(t, e, "dev_other_src")
	e.dispatch(other, "src_other", "DesktopSources", json.RawMessage(`{}`))
	repOther := recvOther()
	if !repOther.OK {
		t.Fatalf("other DesktopSources failed: %+v", repOther.Error)
	}
	var gotOther remotedesktop.SourcesResult
	if err := json.Unmarshal(repOther.Result, &gotOther); err != nil || gotOther.Sources[0].Active || gotOther.Sources[1].Active {
		t.Fatalf("other session sources leaked active flag: %+v (err=%v)", gotOther, err)
	}

	// Nil Sources slice must serialize as [] rather than null.
	host.mu.Lock()
	host.sources = nil
	host.mu.Unlock()
	e.dispatch(s, "src_empty", "DesktopSources", json.RawMessage(`{}`))
	rep = recv()
	if !rep.OK || strings.Contains(string(rep.Result), `"sources":null`) || !strings.Contains(string(rep.Result), `"sources":[]`) {
		t.Fatalf("nil sources serialization = %s (err=%+v)", rep.Result, rep.Error)
	}

	// ErrUnavailable -> unsupported; other error -> internal.
	host.mu.Lock()
	host.sourcesErr = remotedesktop.ErrUnavailable
	host.mu.Unlock()
	e.dispatch(s, "src_unavail", "DesktopSources", json.RawMessage(`{}`))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "unsupported" {
		t.Fatalf("ErrUnavailable = %+v, want unsupported", rep)
	}
	host.mu.Lock()
	host.sourcesErr = errors.New("boom")
	host.mu.Unlock()
	e.dispatch(s, "src_err", "DesktopSources", json.RawMessage(`{}`))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "internal" {
		t.Fatalf("generic error = %+v, want internal", rep)
	}

	// Host without desktopSourceLister returns unsupported.
	e2 := NewEngine(nil, nil, runtime.NewFake())
	e2.Desktop = &scriptedDesktopHost{}
	e2.Direct = &blockingDirectAcceptor{}
	s2, recv2 := newDirectDesktopSession(t, e2, "dev_nolist")
	e2.dispatch(s2, "nolist", "DesktopSources", json.RawMessage(`{}`))
	if rep := recv2(); rep.OK || rep.Error == nil || rep.Error.Code != "unsupported" {
		t.Fatalf("host without lister = %+v, want unsupported", rep)
	}
}

func TestDesktopOpenOptionalDisplay(t *testing.T) {
	host := &reconfigDesktopHost{
		policy: remotedesktop.Policy{Supported: true, View: true, Control: true, Display: "disp-1", GrantID: "g1"},
	}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop = host
	e.Direct = &blockingDirectAcceptor{}
	s, recv := newDirectDesktopSession(t, e, "dev_disp")

	// Invalid display patterns -> invalid_argument.
	for _, bad := range []string{"bad/display", "disp with space", strings.Repeat("a", 129)} {
		e.rpcDesktopOpen(s, "bad", mustMarshalRaw(t, remotedesktop.Request{
			OperationID: "op_AAECAwQFBgcICQoL", SDP: "offer", Quality: "balanced", Display: bad,
		}))
		if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "invalid_argument" {
			t.Fatalf("display %q = %+v, want invalid_argument", bad, rep)
		}
	}

	// Unauthorized display under pinned policy -> forbidden before calling Host.Open.
	e.rpcDesktopOpen(s, "forbid", mustMarshalRaw(t, remotedesktop.Request{
		OperationID: "op_AAECAwQFBgcICQoL", SDP: "offer", Quality: "balanced", Display: "disp-2",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "forbidden" {
		t.Fatalf("unauthorized display = %+v, want forbidden", rep)
	}
	if host.openCalls != 0 {
		t.Fatalf("unauthorized open reached host (%d calls)", host.openCalls)
	}

	// Authorized pinned display -> accepted.
	const id1 = "op_AAECAwQFBgcICQoL"
	e.rpcDesktopOpen(s, "ok", mustMarshalRaw(t, remotedesktop.Request{
		OperationID: id1, SDP: "offer", Quality: "balanced", Display: "disp-1",
	}))
	if rep := recv(); !rep.OK {
		t.Fatalf("authorized display failed: %+v", rep.Error)
	}
	if host.lastOpenReq.Display != "disp-1" {
		t.Fatalf("host received display = %q, want disp-1", host.lastOpenReq.Display)
	}
	e.rpcDesktopCommand(s, "close1", "DesktopClose", mustMarshalRaw(t, desktopCommand{Desktop: id1, Operation: "op_BBECAwQFBgcICQoL"}))
	if rep := recv(); !rep.OK {
		t.Fatalf("close1: %+v", rep.Error)
	}

	// Host returning ErrDisplayForbidden during Open -> forbidden.
	host.mu.Lock()
	host.policy.Display = "all"
	host.openErr = remotedesktop.ErrDisplayForbidden
	host.mu.Unlock()
	e.rpcDesktopOpen(s, "host_forbid", mustMarshalRaw(t, remotedesktop.Request{
		OperationID: "op_CCECAwQFBgcICQoL", SDP: "offer", Quality: "balanced", Display: "disp-3",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "forbidden" {
		t.Fatalf("host ErrDisplayForbidden = %+v, want forbidden", rep)
	}
}

func TestDesktopSelectSourceRPC(t *testing.T) {
	auditPath := filepath.Join(t.TempDir(), "audit.log")
	logger, err := audit.Open(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	host := &reconfigDesktopHost{
		policy: remotedesktop.Policy{Supported: true, View: true, Control: true, Display: "all", GrantID: "g1"},
	}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop = host
	e.Direct = &blockingDirectAcceptor{}
	e.Audit = logger
	s, recv := newDirectDesktopSession(t, e, "dev_sel")

	const deskID = "op_AAECAwQFBgcICQoL"
	e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{
		OperationID: deskID, SDP: "offer", Quality: "balanced", Display: "disp-1",
	}))
	if rep := recv(); !rep.OK {
		t.Fatalf("open: %+v", rep.Error)
	}

	// Invalid source_id -> invalid_argument.
	e.dispatch(s, "bad_src", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_BBECAwQFBgcICQoL", SourceID: "bad/id",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "invalid_argument" {
		t.Fatalf("invalid source_id = %+v, want invalid_argument", rep)
	}

	// Unauthorized display when policy pins disp-1 -> forbidden.
	host.mu.Lock()
	host.policy.Display = "disp-1"
	host.mu.Unlock()
	e.dispatch(s, "forbid", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_BBECAwQFBgcICQoL", SourceID: "disp-2",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "forbidden" {
		t.Fatalf("unauthorized select = %+v, want forbidden", rep)
	}
	host.mu.Lock()
	host.policy.Display = "all"
	host.mu.Unlock()

	// Authorized display succeeds and audits desktop_select_source.
	const selOp1 = "op_BBECAwQFBgcICQoL"
	e.dispatch(s, "sel1", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: selOp1, SourceID: "disp-2",
	}))
	rep := recv()
	if !rep.OK {
		t.Fatalf("select source failed: %+v", rep.Error)
	}
	var selRes remotedesktop.SelectSourceResult
	if err := json.Unmarshal(rep.Result, &selRes); err != nil || selRes.SourceID != "disp-2" || selRes.Width != 2560 {
		t.Fatalf("select result = %s (err=%v)", rep.Result, err)
	}

	// Duplicate operation_id -> conflict.
	e.dispatch(s, "sel_dup", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: selOp1, SourceID: "disp-1",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "conflict" {
		t.Fatalf("duplicate select = %+v, want conflict", rep)
	}

	// Concurrent reconfigure (SelectSource + SetQuality) -> conflict.
	started := make(chan struct{})
	release := make(chan struct{})
	host.stream.mu.Lock()
	host.stream.selectStarted = started
	host.stream.selectRelease = release
	host.stream.mu.Unlock()

	e.dispatch(s, "sel_inflight", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_CCECAwQFBgcICQoL", SourceID: "disp-1",
	}))
	<-started

	e.dispatch(s, "sel_conc", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_DDECAwQFBgcICQoL", SourceID: "disp-2",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "conflict" {
		t.Fatalf("concurrent select = %+v, want conflict", rep)
	}
	q := "detail"
	e.dispatch(s, "qual_conc", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: "op_EEECAwQFBgcICQoL", Quality: &q,
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "conflict" {
		t.Fatalf("concurrent set quality = %+v, want conflict", rep)
	}
	close(release)
	if rep := recv(); !rep.OK {
		t.Fatalf("in-flight select failed: %+v", rep.Error)
	}

	// Error mappings on SelectSource: ErrDisplayForbidden, ErrUnavailable, normalized display_unavailable.
	host.stream.mu.Lock()
	host.stream.selectStarted = nil
	host.stream.selectRelease = nil
	host.stream.selectErr = remotedesktop.ErrDisplayForbidden
	host.stream.mu.Unlock()
	e.dispatch(s, "sel_err_forbid", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_11ECAwQFBgcICQoL", SourceID: "disp-2",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "forbidden" {
		t.Fatalf("ErrDisplayForbidden = %+v, want forbidden", rep)
	}
	host.stream.mu.Lock()
	host.stream.selectErr = remotedesktop.ErrUnavailable
	host.stream.mu.Unlock()
	e.dispatch(s, "sel_err_unavail", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_22ECAwQFBgcICQoL", SourceID: "disp-2",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "unsupported" {
		t.Fatalf("ErrUnavailable = %+v, want unsupported", rep)
	}
	host.stream.mu.Lock()
	host.stream.selectErr = errors.New("display not found")
	host.stream.mu.Unlock()
	e.dispatch(s, "sel_err_reason", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_33ECAwQFBgcICQoL", SourceID: "disp-2",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "conflict" || !strings.Contains(rep.Error.Message, "[reason:display_unavailable]") {
		t.Fatalf("display not found = %+v, want conflict with [reason:display_unavailable]", rep)
	}
	host.stream.mu.Lock()
	host.stream.selectErr = nil
	host.stream.mu.Unlock()

	// Slot closed mid-reconfigure returns ended error.
	started2 := make(chan struct{})
	release2 := make(chan struct{})
	host.stream.mu.Lock()
	host.stream.selectStarted = started2
	host.stream.selectRelease = release2
	host.stream.closeReason = "stopped_on_host"
	host.stream.mu.Unlock()

	e.dispatch(s, "sel_midclose", "DesktopSelectSource", mustMarshalRaw(t, desktopSelectSourceParams{
		Desktop: deskID, OperationID: "op_FFECAwQFBgcICQoL", SourceID: "disp-2",
	}))
	<-started2
	e.mu.Lock()
	slot := e.desktop
	e.mu.Unlock()
	slot.cancel()
	select {
	case <-slot.released:
	case <-time.After(2 * time.Second):
		t.Fatal("slot did not release")
	}
	rep = recv()
	if rep.OK || rep.Error == nil || rep.Error.Code != "forbidden" || !strings.Contains(rep.Error.Message, "[reason:stopped_on_host]") {
		t.Fatalf("mid-reconfigure close = %+v, want forbidden with stopped_on_host", rep)
	}

	// Verify desktop_select_source audit entry.
	events := readAuditEvents(t, auditPath)
	found := false
	for _, ev := range events {
		if ev["op"] == "desktop_select_source" && ev["device_id"] == "dev_sel" && ev["source_id"] == "disp-2" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("missing desktop_select_source audit in %v", events)
	}
}

func TestDesktopSetQualityRPC(t *testing.T) {
	auditPath := filepath.Join(t.TempDir(), "audit.log")
	logger, err := audit.Open(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	host := &reconfigDesktopHost{
		policy:       remotedesktop.Policy{Supported: true, View: true, Control: true, Display: "all", GrantID: "g1"},
		audioAllowed: true,
	}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop = host
	e.Direct = &blockingDirectAcceptor{}
	e.Audit = logger
	s, recv := newDirectDesktopSession(t, e, "dev_qual")

	const deskID = "op_AAECAwQFBgcICQoL"
	e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{
		OperationID: deskID, SDP: "offer", Quality: "balanced", Audio: false,
	}))
	if rep := recv(); !rep.OK {
		t.Fatalf("open: %+v", rep.Error)
	}

	// Empty (neither quality nor audio) -> invalid_argument.
	e.dispatch(s, "q_empty", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: "op_BBECAwQFBgcICQoL",
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "invalid_argument" {
		t.Fatalf("empty SetQuality = %+v, want invalid_argument", rep)
	}

	// Invalid quality preset -> invalid_argument.
	badQ := "ultra"
	e.dispatch(s, "q_bad", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: "op_BBECAwQFBgcICQoL", Quality: &badQ,
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "invalid_argument" {
		t.Fatalf("bad quality = %+v, want invalid_argument", rep)
	}

	// Quality-only update.
	qDetail := "detail"
	const qOp1 = "op_BBECAwQFBgcICQoL"
	e.dispatch(s, "q_only", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: qOp1, Quality: &qDetail,
	}))
	rep := recv()
	if !rep.OK {
		t.Fatalf("quality-only failed: %+v", rep.Error)
	}
	var qRes remotedesktop.QualityResult
	if err := json.Unmarshal(rep.Result, &qRes); err != nil || qRes.Quality != "detail" || qRes.Audio {
		t.Fatalf("quality-only result = %s (err=%v)", rep.Result, err)
	}

	// Duplicate operation_id -> conflict.
	e.dispatch(s, "q_dup", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: qOp1, Quality: &qDetail,
	}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "conflict" {
		t.Fatalf("duplicate SetQuality = %+v, want conflict", rep)
	}

	// Audio-only update.
	audioOn := true
	e.dispatch(s, "a_only", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: "op_CCECAwQFBgcICQoL", Audio: &audioOn,
	}))
	rep = recv()
	if !rep.OK {
		t.Fatalf("audio-only failed: %+v", rep.Error)
	}
	if err := json.Unmarshal(rep.Result, &qRes); err != nil || qRes.Quality != "detail" || !qRes.Audio {
		t.Fatalf("audio-only result = %s (err=%v)", rep.Result, err)
	}

	// Both quality and audio.
	qMotion := "motion"
	audioOff := false
	e.dispatch(s, "both", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: "op_DDECAwQFBgcICQoL", Quality: &qMotion, Audio: &audioOff,
	}))
	rep = recv()
	if !rep.OK {
		t.Fatalf("both quality+audio failed: %+v", rep.Error)
	}
	if err := json.Unmarshal(rep.Result, &qRes); err != nil || qRes.Quality != "motion" || qRes.Audio {
		t.Fatalf("both result = %s (err=%v)", rep.Result, err)
	}

	// ErrAudioNotNegotiated -> conflict with exact message.
	host.stream.mu.Lock()
	host.stream.audioAllowed = false
	host.stream.mu.Unlock()
	e.dispatch(s, "a_notneg", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: "op_EEECAwQFBgcICQoL", Audio: &audioOn,
	}))
	rep = recv()
	if rep.OK || rep.Error == nil || rep.Error.Code != "conflict" || rep.Error.Message != remotedesktop.ErrAudioNotNegotiated.Error() {
		t.Fatalf("ErrAudioNotNegotiated = %+v, want conflict %q", rep, remotedesktop.ErrAudioNotNegotiated.Error())
	}

	// Stream without desktopReconfigurer -> unsupported.
	e2 := NewEngine(nil, nil, runtime.NewFake())
	e2.Desktop = &scriptedDesktopHost{}
	e2.Direct = &blockingDirectAcceptor{}
	s2, recv2 := newDirectDesktopSession(t, e2, "dev_noreconf")
	e2.rpcDesktopOpen(s2, "open2", mustMarshalRaw(t, remotedesktop.Request{
		OperationID: deskID, SDP: "offer", Quality: "balanced",
	}))
	if rep := recv2(); !rep.OK {
		t.Fatalf("open2: %+v", rep.Error)
	}
	e2.dispatch(s2, "q_unsup", "DesktopSetQuality", mustMarshalRaw(t, desktopSetQualityParams{
		Desktop: deskID, OperationID: "op_FFECAwQFBgcICQoL", Quality: &qDetail,
	}))
	if rep := recv2(); rep.OK || rep.Error == nil || rep.Error.Code != "unsupported" {
		t.Fatalf("unsupported SetQuality = %+v, want unsupported", rep)
	}

	// Verify desktop_set_quality audit events.
	events := readAuditEvents(t, auditPath)
	foundBoth := false
	for _, ev := range events {
		if ev["op"] == "desktop_set_quality" && ev["device_id"] == "dev_qual" && ev["quality"] == "motion" && ev["audio"] == false {
			foundBoth = true
			break
		}
	}
	if !foundBoth {
		t.Fatalf("missing desktop_set_quality audit in %v", events)
	}
}

func TestDesktopRPCSchemaValidJSON(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "proto", "rpc.schema.json"))
	if err != nil {
		t.Fatalf("read schema: %v", err)
	}
	var schema struct {
		Defs struct {
			Request struct {
				Properties struct {
					Op struct {
						Enum []string `json:"enum"`
					} `json:"op"`
				} `json:"properties"`
				AllOf []struct {
					If struct {
						Properties struct {
							Op struct {
								Const string `json:"const"`
							} `json:"op"`
						} `json:"properties"`
					} `json:"if"`
					Then struct {
						Properties struct {
							Params json.RawMessage `json:"params"`
						} `json:"properties"`
					} `json:"then"`
				} `json:"allOf"`
			} `json:"request"`
		} `json:"$defs"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatalf("parse rpc.schema.json: %v", err)
	}
	wantOps := []string{
		"DesktopOpen", "DesktopInput", "DesktopPing", "DesktopClose",
		"DesktopRestart", "DesktopClipboardRead", "DesktopClipboardWrite",
		"DesktopSources", "DesktopSelectSource", "DesktopSetQuality",
	}
	for _, op := range wantOps {
		if !slices.Contains(schema.Defs.Request.Properties.Op.Enum, op) {
			t.Errorf("rpc.schema.json missing op %q", op)
		}
	}
	clauses := map[string]string{}
	for _, c := range schema.Defs.Request.AllOf {
		if c.If.Properties.Op.Const != "" {
			clauses[c.If.Properties.Op.Const] = string(c.Then.Properties.Params)
		}
	}
	for _, op := range wantOps {
		if clauses[op] == "" {
			t.Errorf("rpc.schema.json missing allOf params clause for %q", op)
		}
	}
	if !strings.Contains(clauses["DesktopOpen"], `"display"`) {
		t.Errorf("DesktopOpen params missing display property")
	}
	if !strings.Contains(clauses["DesktopInput"], `"keydown"`) || !strings.Contains(clauses["DesktopInput"], `"keyup"`) {
		t.Errorf("DesktopInput params missing keydown/keyup")
	}
}

package daemon

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"pairfob/internal/audit"
	"pairfob/internal/crypto/aead"
	"pairfob/internal/remotedesktop"
	"pairfob/internal/runtime"
)

type restartClipboardStream struct {
	*scriptedStream
	mu        sync.Mutex
	answer    string
	restartCh chan struct{}
	waitCh    chan struct{}
	events    []remotedesktop.Event
}

func (s *restartClipboardStream) Input(ev remotedesktop.Event) error {
	s.mu.Lock()
	s.events = append(s.events, ev)
	s.mu.Unlock()
	return nil
}

func (s *restartClipboardStream) Restart(ctx context.Context, _ string) (string, error) {
	if s.restartCh != nil {
		close(s.restartCh)
	}
	if s.waitCh != nil {
		select {
		case <-s.waitCh:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	return s.answer, nil
}

type clipboardDesktopHost struct {
	scriptedDesktopHost
	mu      sync.Mutex
	text    string
	readErr error
	control bool
}

func (h *clipboardDesktopHost) Policy() remotedesktop.Policy {
	h.mu.Lock()
	defer h.mu.Unlock()
	return remotedesktop.Policy{Supported: true, View: true, Control: h.control, GrantID: "g1"}
}

func (h *clipboardDesktopHost) ReadClipboard() (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.text, h.readErr
}

func (h *clipboardDesktopHost) WriteClipboard(text string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.text = text
	return nil
}

func TestDesktopRestartAndKeyHoldAndClipboardRPCs(t *testing.T) {
	auditPath := filepath.Join(t.TempDir(), "audit.log")
	logger, err := audit.Open(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	st := &restartClipboardStream{scriptedStream: &scriptedStream{done: make(chan struct{})}, answer: "restart-answer-sdp", restartCh: make(chan struct{}), waitCh: make(chan struct{})}
	host := &clipboardDesktopHost{
		control: true, text: "secret-mac-clip",
		scriptedDesktopHost: scriptedDesktopHost{onOpen: func(ctx context.Context, r remotedesktop.Request) (remotedesktop.Stream, remotedesktop.Result, error) {
			cur := st
			if !r.Control {
				cur = &restartClipboardStream{scriptedStream: &scriptedStream{done: make(chan struct{})}}
			}
			go func() { <-ctx.Done(); close(cur.done) }()
			return cur, remotedesktop.Result{SDP: "answer", Display: "screen", Control: r.Control}, nil
		}},
	}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop, e.Direct, e.Audit = host, &blockingDirectAcceptor{}, logger
	s, recv := newDirectDesktopSession(t, e, "dev_clip")
	other, recvOther := newDirectDesktopSession(t, e, "dev_other")
	const id = "op_AAECAwQFBgcICQoL"

	e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{OperationID: id, SDP: "offer", Quality: "balanced", Control: true}))
	if rep := recv(); !rep.OK {
		t.Fatalf("open: %+v", rep.Error)
	}
	e.rpcDesktopRestart(other, "r_other", mustMarshalRaw(t, desktopRestartParams{Desktop: id, SDP: "offer2"}))
	if rep := recvOther(); rep.OK || rep.Error.Code != "forbidden" {
		t.Fatalf("other restart = %+v", rep)
	}
	s.transport = "relay"
	e.rpcDesktopClipboardRead(s, "c_relay", mustMarshalRaw(t, desktopClipboardReadParams{Desktop: id}))
	if rep := recv(); rep.OK || rep.Error.Code != "forbidden" {
		t.Fatalf("relay clipboard read = %+v", rep)
	}
	s.transport = "p2p"

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		e.rpcDesktopRestart(s, "r1", mustMarshalRaw(t, desktopRestartParams{Desktop: id, SDP: "offer2"}))
	}()
	<-st.restartCh
	e.rpcDesktopRestart(s, "r2", mustMarshalRaw(t, desktopRestartParams{Desktop: id, SDP: "offer3"}))
	if rep := recv(); rep.OK || rep.Error.Code != "conflict" {
		t.Fatalf("concurrent restart = %+v", rep)
	}
	close(st.waitCh)
	wg.Wait()
	if rep := recv(); !rep.OK || !strings.Contains(string(rep.Result), `"restart-answer-sdp"`) {
		t.Fatalf("first restart = %+v (%s)", rep.Error, rep.Result)
	}

	for seq, ev := range []remotedesktop.Event{{Kind: "keydown", Code: "ShiftLeft", Modifiers: 1}, {Kind: "keyup", Code: "ShiftLeft", Modifiers: 0}} {
		n := uint64(seq + 1)
		e.rpcDesktopCommand(s, "k", "DesktopInput", mustMarshalRaw(t, desktopCommand{Desktop: id, Sequence: n, Operation: fmt.Sprintf("%s_%d", id, n), Event: &ev}))
		if rep := recv(); !rep.OK {
			t.Fatalf("keydown/keyup seq %d: %+v", n, rep.Error)
		}
	}
	if len(st.events) != 2 || st.events[0].Kind != "keydown" || st.events[1].Kind != "keyup" {
		t.Fatalf("unexpected input events: %+v", st.events)
	}

	e.rpcDesktopClipboardRead(s, "cr1", mustMarshalRaw(t, desktopClipboardReadParams{Desktop: id}))
	if rep := recv(); !rep.OK || !strings.Contains(string(rep.Result), `"secret-mac-clip"`) {
		t.Fatalf("clipboard read = %+v (%s)", rep.Error, rep.Result)
	}
	const writeOp = "op_BBECAwQFBgcICQoL"
	written := "secret-pwa-paste"
	e.rpcDesktopClipboardWrite(s, "cw1", mustMarshalRaw(t, desktopClipboardWriteParams{Desktop: id, OperationID: writeOp, Text: &written}))
	if rep := recv(); !rep.OK {
		t.Fatalf("clipboard write: %+v", rep.Error)
	}
	e.rpcDesktopClipboardWrite(s, "cw_dup", mustMarshalRaw(t, desktopClipboardWriteParams{Desktop: id, OperationID: writeOp, Text: &written}))
	if rep := recv(); rep.OK || rep.Error.Code != "conflict" {
		t.Fatalf("duplicate clipboard write = %+v", rep)
	}
	tooBig := strings.Repeat("x", remotedesktop.MaxClipboardBytes+1)
	e.rpcDesktopClipboardWrite(s, "cw_big", mustMarshalRaw(t, desktopClipboardWriteParams{Desktop: id, OperationID: "op_CCECAwQFBgcICQoL", Text: &tooBig}))
	if rep := recv(); rep.OK || rep.Error.Code != "too_large" {
		t.Fatalf("oversize clipboard write = %+v", rep)
	}
	host.mu.Lock()
	host.readErr = remotedesktop.ErrClipboardTooLarge
	host.mu.Unlock()
	e.rpcDesktopClipboardRead(s, "cr_big", mustMarshalRaw(t, desktopClipboardReadParams{Desktop: id}))
	if rep := recv(); rep.OK || rep.Error.Code != "too_large" {
		t.Fatalf("oversize clipboard read = %+v", rep)
	}
	host.mu.Lock()
	host.readErr = remotedesktop.ErrLocked
	host.mu.Unlock()
	e.rpcDesktopClipboardRead(s, "cr_locked", mustMarshalRaw(t, desktopClipboardReadParams{Desktop: id}))
	if rep := recv(); rep.OK || rep.Error.Code != "forbidden" || !strings.Contains(rep.Error.Message, "[reason:locked]") {
		t.Fatalf("locked clipboard read = %+v", rep)
	}

	e.rpcDesktopCommand(s, "close", "DesktopClose", mustMarshalRaw(t, desktopCommand{Desktop: id, Operation: "op_DDECAwQFBgcICQoL"}))
	_ = recv()
	host.mu.Lock()
	host.readErr, host.control = nil, false
	host.mu.Unlock()
	const viewID = "op_EEECAwQFBgcICQoL"
	e.rpcDesktopOpen(s, "open_view", mustMarshalRaw(t, remotedesktop.Request{OperationID: viewID, SDP: "offer", Quality: "balanced", Control: false}))
	if rep := recv(); !rep.OK {
		t.Fatalf("open view: %+v", rep.Error)
	}
	// View-only sessions MUST reject BOTH DesktopClipboardRead and DesktopClipboardWrite with forbidden.
	e.rpcDesktopClipboardRead(s, "cr_view", mustMarshalRaw(t, desktopClipboardReadParams{Desktop: viewID}))
	if rep := recv(); rep.OK || rep.Error.Code != "forbidden" {
		t.Fatalf("view clipboard read = %+v, want forbidden", rep)
	}
	e.rpcDesktopClipboardWrite(s, "cw_view", mustMarshalRaw(t, desktopClipboardWriteParams{Desktop: viewID, OperationID: "op_FFECAwQFBgcICQoL", Text: &written}))
	if rep := recv(); rep.OK || rep.Error.Code != "forbidden" {
		t.Fatalf("view clipboard write = %+v, want forbidden", rep)
	}
	if rawAudit, err := os.ReadFile(auditPath); err != nil || strings.Contains(string(rawAudit), "secret-mac-clip") || strings.Contains(string(rawAudit), "secret-pwa-paste") {
		t.Fatalf("audit check failed (err=%v): %s", err, rawAudit)
	}
}

func TestDesktopClipboardAEADBoundaryAndJSONEscaping(t *testing.T) {
	host := &clipboardDesktopHost{
		control: true,
		scriptedDesktopHost: scriptedDesktopHost{onOpen: func(ctx context.Context, r remotedesktop.Request) (remotedesktop.Stream, remotedesktop.Result, error) {
			st := &scriptedStream{done: make(chan struct{})}
			go func() { <-ctx.Done(); close(st.done) }()
			return st, remotedesktop.Result{SDP: "answer", Display: "screen", Control: r.Control}, nil
		}},
	}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop, e.Direct = host, &blockingDirectAcceptor{}
	s, recv := newDirectDesktopSession(t, e, "dev_aead_clip")
	const id = "op_AAECAwQFBgcICQoL"
	e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{OperationID: id, SDP: "offer", Quality: "balanced", Control: true}))
	if rep := recv(); !rep.OK {
		t.Fatalf("open: %+v", rep.Error)
	}

	// Exact MaxClipboardBytes (192 KiB) fits inside aead.MaxPlaintext cleanly.
	exactASCII := strings.Repeat("a", remotedesktop.MaxClipboardBytes)
	e.rpcDesktopClipboardWrite(s, "cw_exact", mustMarshalRaw(t, desktopClipboardWriteParams{
		Desktop: id, OperationID: "op_BBECAwQFBgcICQoL", Text: &exactASCII,
	}))
	if rep := recv(); !rep.OK {
		t.Fatalf("192 KiB ASCII write failed: %+v", rep.Error)
	}
	e.rpcDesktopClipboardRead(s, "cr_exact", mustMarshalRaw(t, desktopClipboardReadParams{Desktop: id}))
	if rep := recv(); !rep.OK || len(rep.Result) <= remotedesktop.MaxClipboardBytes {
		t.Fatalf("192 KiB ASCII read failed: %+v", rep.Error)
	}

	// Heavy JSON escaping (quotes + newlines): raw bytes <= 192 KiB, but escaped JSON > aead.MaxPlaintext (262,116 B).
	// Read must return too_large instead of dropping the session or failing AEAD sealing.
	heavyEscapes := strings.Repeat("\"\n", remotedesktop.MaxClipboardBytes/2)
	if len(heavyEscapes) != remotedesktop.MaxClipboardBytes {
		t.Fatalf("unexpected heavyEscapes length %d", len(heavyEscapes))
	}
	host.mu.Lock()
	host.text = heavyEscapes
	host.mu.Unlock()
	e.rpcDesktopClipboardRead(s, "cr_escape_overflow", mustMarshalRaw(t, desktopClipboardReadParams{Desktop: id}))
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "too_large" {
		t.Fatalf("escaped JSON overflow read = %+v, want too_large", rep)
	}

	// Raw marshaled request > aead.MaxPlaintext on write is also rejected with too_large.
	oversizeRaw := mustMarshalRaw(t, desktopClipboardWriteParams{
		Desktop: id, OperationID: "op_CCECAwQFBgcICQoL", Text: &heavyEscapes,
	})
	if len(oversizeRaw) <= aead.MaxPlaintext {
		t.Fatalf("expected escaped write params > aead.MaxPlaintext (%d), got %d", aead.MaxPlaintext, len(oversizeRaw))
	}
	e.rpcDesktopClipboardWrite(s, "cw_escape_overflow", oversizeRaw)
	if rep := recv(); rep.OK || rep.Error == nil || rep.Error.Code != "too_large" {
		t.Fatalf("escaped JSON overflow write = %+v, want too_large", rep)
	}
}

func TestDesktopCommandErrorClassificationAndRevocationPreservedOnPreempt(t *testing.T) {
	host := &scriptedDesktopHost{}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop, e.Direct = host, &blockingDirectAcceptor{}
	s1, recv1 := newDirectDesktopSession(t, e, "dev_cls")
	s2, recv2 := newDirectDesktopSession(t, e, "dev_cls")
	const id = "op_AAECAwQFBgcICQoL"
	e.rpcDesktopOpen(s1, "open", mustMarshalRaw(t, remotedesktop.Request{OperationID: id, SDP: "offer", Quality: "balanced", Control: true}))
	if rep := recv1(); !rep.OK {
		t.Fatalf("open: %+v", rep.Error)
	}

	// Malformed command params must return invalid_argument, not forbidden.
	e.rpcDesktopCommand(s1, "bad_ping", "DesktopPing", mustMarshalRaw(t, map[string]any{"desktop_id": id, "sequence": 1}))
	if rep := recv1(); rep.OK || rep.Error.Code != "invalid_argument" {
		t.Fatalf("malformed ping = %+v, want invalid_argument", rep)
	}
	e.rpcDesktopCommand(s1, "bad_close", "DesktopClose", mustMarshalRaw(t, map[string]any{"desktop_id": id, "operation_id": "bad"}))
	if rep := recv1(); rep.OK || rep.Error.Code != "invalid_argument" {
		t.Fatalf("malformed close = %+v, want invalid_argument", rep)
	}
	e.rpcDesktopCommand(s1, "bad_in_seq", "DesktopInput", mustMarshalRaw(t, map[string]any{
		"desktop_id": id, "operation_id": id + "_0", "sequence": 0, "event": map[string]any{"kind": "release"},
	}))
	if rep := recv1(); rep.OK || rep.Error.Code != "invalid_argument" {
		t.Fatalf("zero sequence input = %+v, want invalid_argument", rep)
	}
	e.rpcDesktopCommand(s1, "bad_in_op", "DesktopInput", mustMarshalRaw(t, map[string]any{
		"desktop_id": id, "operation_id": id + "_99", "sequence": 1, "event": map[string]any{"kind": "release"},
	}))
	if rep := recv1(); rep.OK || rep.Error.Code != "invalid_argument" {
		t.Fatalf("mismatched operation_id input = %+v, want invalid_argument", rep)
	}

	// Revoking prev slot must NOT have its closeReason overwritten by preempted.
	e.mu.Lock()
	prev := e.desktop
	prev.revoke()
	e.mu.Unlock()
	e.rpcDesktopOpen(s2, "preempt", mustMarshalRaw(t, remotedesktop.Request{OperationID: "op_BBECAwQFBgcICQoL", SDP: "offer", Quality: "balanced", Control: true}))
	if rep := recv2(); !rep.OK {
		t.Fatalf("s2 open = %+v", rep.Error)
	}
	e.rpcDesktopCommand(s1, "after", "DesktopPing", mustMarshalRaw(t, map[string]any{"desktop_id": id}))
	if rep := recv1(); rep.OK || rep.Error.Code != "forbidden" {
		t.Fatalf("revoked slot after preempt = %+v, want forbidden (not kicked)", rep)
	}
}

func TestDesktopRestartExtendsLeaseEvenWithConcurrentPing(t *testing.T) {
	st := &restartClipboardStream{
		scriptedStream: &scriptedStream{done: make(chan struct{})},
		answer:         "restart-answer",
		restartCh:      make(chan struct{}),
		waitCh:         make(chan struct{}),
	}
	host := &clipboardDesktopHost{
		control: true,
		scriptedDesktopHost: scriptedDesktopHost{onOpen: func(ctx context.Context, r remotedesktop.Request) (remotedesktop.Stream, remotedesktop.Result, error) {
			go func() { <-ctx.Done(); close(st.done) }()
			return st, remotedesktop.Result{SDP: "answer", Display: "screen", Control: r.Control}, nil
		}},
	}
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop, e.Direct = host, &blockingDirectAcceptor{}
	s, recv := newDirectDesktopSession(t, e, "dev_lease_restart")
	const id = "op_AAECAwQFBgcICQoL"
	e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{OperationID: id, SDP: "offer", Quality: "balanced", Control: true}))
	if rep := recv(); !rep.OK {
		t.Fatalf("open: %+v", rep.Error)
	}

	e.mu.Lock()
	slot := e.desktop
	slot.lease.Reset(30 * time.Millisecond)
	e.mu.Unlock()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		e.rpcDesktopRestart(s, "r1", mustMarshalRaw(t, desktopRestartParams{Desktop: id, SDP: "offer2"}))
	}()
	<-st.restartCh
	// Concurrent DesktopPing while restarting must not shrink the extended lease back down.
	e.rpcDesktopCommand(s, "p1", "DesktopPing", mustMarshalRaw(t, map[string]any{"desktop_id": id}))
	if rep := recv(); !rep.OK {
		t.Fatalf("ping during restart: %+v", rep.Error)
	}
	time.Sleep(60 * time.Millisecond)
	if slot.ctx.Err() != nil {
		t.Fatal("slot lease expired while DesktopRestart was in flight")
	}
	close(st.waitCh)
	wg.Wait()
	if rep := recv(); !rep.OK {
		t.Fatalf("restart failed: %+v", rep.Error)
	}
}

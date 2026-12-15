package daemon

import (
	"fmt"
	"testing"
	"time"

	"pairfob/internal/remotedesktop"
	"pairfob/internal/runtime"
)

func TestDesktopLongLivedDirectEpoch(t *testing.T) {
	for _, prefix := range []string{"op_rd1_AAECAwQFBgcICQoL_", "op_legacy_client__"} {
		t.Run(prefix, func(t *testing.T) {
			e := NewEngine(nil, nil, runtime.NewFake())
			e.Desktop = &scriptedDesktopHost{}
			e.Direct = &blockingDirectAcceptor{}
			s, recv := newDirectDesktopSession(t, e, "long-lived")
			open := func(id string) rpcReply {
				e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{
					OperationID: id, SDP: "offer", Quality: "balanced",
				}))
				return recv()
			}
			closeDesktop := func(id string) {
				e.rpcDesktopCommand(s, "close", "DesktopClose", mustMarshalRaw(t,
					desktopCommand{Desktop: id, Operation: "op_close_request_1234"}))
				if r := recv(); !r.OK {
					t.Fatalf("close %s: %+v", id, r.Error)
				}
			}
			for n := 1; n <= 160; n++ {
				id := fmt.Sprintf("%s%d", prefix, n)
				if r := open(id); !r.OK {
					t.Fatalf("open #%d: %+v", n, r.Error)
				}
				if n == 160 {
					if r := open(prefix + "1"); r.OK || r.Error.Code != "conflict" {
						t.Fatalf("old request preempted active capture: %+v", r)
					}
					closeDesktop(prefix + "159")
					e.rpcDesktopCommand(s, "ping", "DesktopPing", mustMarshalRaw(t, desktopCommand{Desktop: id}))
					if r := recv(); !r.OK {
						t.Fatalf("old close affected active capture: %+v", r)
					}
				}
				closeDesktop(id)
			}
			if prefix == "op_rd1_AAECAwQFBgcICQoL_" && (s.desktopOpens.last != 160 || len(s.desktopOpens.legacy) != 0) {
				t.Fatal("ordered opens accumulated per-operation history")
			}
		})
	}
}

func TestDesktopHistoryKeepsNamespacesAndLegacyIDsSeparate(t *testing.T) {
	var h desktopOpenHistory
	const prefix = "op_rd1_AAECAwQFBgcICQoL_"
	h.record(prefix + "2")
	for _, id := range []string{prefix + "01", prefix + "0", prefix + "18446744073709551616", "op_rd1_BBECAwQFBgcICQoL_2"} {
		if h.stale(id) {
			t.Fatalf("unseen opaque ID %q", id)
		}
		h.record(id)
		if !h.stale(id) {
			t.Fatalf("forgot opaque ID %q", id)
		}
	}
	if !h.stale(prefix+"1") || !h.stale(prefix+"2") || h.stale(prefix+"3") {
		t.Fatal("incorrect high-water mark")
	}
	for len(h.legacy) < legacyDesktopOpenLimit {
		h.record(fmt.Sprintf("op_legacy_%016d", len(h.legacy)))
	}
	if !h.legacyFull("op_legacy_session_123") || h.legacyFull(prefix+"3") {
		t.Fatal("legacy capacity blocked the ordered viewer")
	}
}

func TestDesktopUnknownAndEvictedCountersCannotConfirmEnd(t *testing.T) {
	e := NewEngine(nil, nil, runtime.NewFake())
	e.Desktop = &scriptedDesktopHost{}
	e.Direct = &blockingDirectAcceptor{}
	s, recv := newDirectDesktopSession(t, e, "receipts")
	const prefix = "op_rd1_AAECAwQFBgcICQoL_"
	s.desktopOpens.record(prefix + "40")
	for n := 2; n <= 40; n++ {
		s.desktopEnded.record(fmt.Sprintf("%s%d", prefix, n), "")
	}
	e.rpcDesktopCommand(s, "check", "DesktopPing", mustMarshalRaw(t, desktopCommand{Desktop: prefix + "40"}))
	if r := recv(); r.OK || r.Error.Code != "forbidden" || r.Error.Message != "desktop session closed normally" {
		t.Fatalf("missing normal end receipt: %+v", r)
	}
	for _, id := range []string{prefix + "1", prefix + "2", prefix + "41"} {
		for op, want := range map[string]string{"DesktopClose": "forbidden", "DesktopPing": "unknown_outcome"} {
			p := desktopCommand{Desktop: id}
			if op == "DesktopClose" {
				p.Operation = "op_close_request_1234"
			}
			e.rpcDesktopCommand(s, "check", op, mustMarshalRaw(t, p))
			if r := recv(); r.OK || r.Error.Code != want {
				t.Fatalf("%s %s: %+v", op, id, r)
			}
		}
	}
}

func TestDesktopGrantChangeSurvivesCloseReceipt(t *testing.T) {
	for _, trigger := range []string{"ping", "policy ticker"} {
		t.Run(trigger, func(t *testing.T) {
			h := &reconnectDesktopHost{}
			h.grant.Store("original")
			e := NewEngine(nil, nil, runtime.NewFake())
			e.Desktop, e.Direct = h, &blockingDirectAcceptor{}
			s, recv := newDirectDesktopSession(t, e, "grant")
			const id = "op_original_desktop1"
			e.rpcDesktopOpen(s, "open", mustMarshalRaw(t, remotedesktop.Request{OperationID: id, SDP: "offer", Quality: "balanced"}))
			if r := recv(); !r.OK {
				t.Fatalf("open: %+v", r)
			}
			e.mu.Lock()
			released := e.desktop.released
			e.mu.Unlock()
			h.grant.Store("replacement")
			checkRevoked := func() {
				t.Helper()
				e.rpcDesktopCommand(s, "ping", "DesktopPing", mustMarshalRaw(t, desktopCommand{Desktop: id}))
				if r := recv(); r.OK || r.Error.Message != "desktop permission revoked" {
					t.Fatalf("grant change: %+v", r)
				}
			}
			if trigger == "ping" {
				checkRevoked()
			}
			select {
			case <-released:
			case <-time.After(5 * time.Second):
				t.Fatal("grant change did not release the session")
			}
			checkRevoked()
		})
	}
}

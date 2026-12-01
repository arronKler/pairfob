package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"pairfob/internal/daemon"
	"pairfob/internal/envelope"
	"pairfob/internal/wsnet"
)

// The test drives a single daemon and supplies the relay's normal wire replies.
func relayTestSocket(t *testing.T) (string, <-chan *websocket.Conn) {
	t.Helper()
	connections := make(chan *websocket.Conn, 2)
	up := wsnet.UpgraderFor(wsnet.SubprotocolV2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := up.Upgrade(w, r, nil)
		if err == nil {
			connections <- ws
		}
	}))
	t.Cleanup(srv.Close)
	return "ws" + strings.TrimPrefix(srv.URL, "http"), connections
}

func receiveRegistration(t *testing.T, connections <-chan *websocket.Conn, acknowledge bool) *websocket.Conn {
	t.Helper()
	select {
	case ws := <-connections:
		t.Cleanup(func() { ws.Close() })
		peer := wsnet.Wrap(ws)
		f, err := peer.RecvWithin(3 * time.Second)
		if err != nil || f.Typ != envelope.TypHELLO_DAEMON {
			t.Fatalf("registration frame %v, error %v", f.Typ, err)
		}
		if acknowledge {
			err = peer.Send(envelope.JSON(envelope.TypHELLO_DAEMON, [16]byte{}, map[string]any{"ok": true, "daemon_id": "d_0123456789abcdef0123", "reconnect_token": "rt_" + strings.Repeat("ab", 16)}))
			if err != nil {
				t.Fatal(err)
			}
		}
		return ws
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for registration")
	}
	return nil
}

func TestRelayReplacedPausesAndExplainsRecovery(t *testing.T) {
	for _, tc := range []struct {
		name       string
		registered bool
	}{{"registering", false}, {"registered", true}} {
		t.Run(tc.name, func(t *testing.T) {
			url, connections := relayTestSocket(t)
			eng, link := testRelayEngine(t)
			ready := make(chan error, 1)
			retries := 0
			done := make(chan struct{})
			go func() {
				defer close(done)
				runRelayWith(link, eng, url, "", ready, nil, relayRetry{wait: func(time.Duration, <-chan struct{}) bool { retries++; return false }})
			}()
			ws := receiveRegistration(t, connections, tc.registered)
			if err := ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "replaced"), time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("displaced relay did not stop")
			}
			select {
			case err := <-ready:
				if err != nil {
					t.Fatal(err)
				}
			default:
				t.Fatal("local admin startup blocked")
			}
			if retries != 0 {
				t.Fatalf("unexpected retry count %d", retries)
			}
			sock := startAdminService(t, liveAdmin{eng: eng})
			status, err := loadDaemonStatus(sock)
			if err != nil || !status.RelayReplaced || status.Code != "" {
				t.Fatal("missing displaced status or stale offer", err)
			}
			if err := pairCommand(nil, sock); err == nil || err.Error() != daemon.ErrRelayReplaced.Error() {
				t.Fatalf("pair error = %v", err)
			}
			h := health{Running: true, RuntimeOK: true, RelayReplaced: true}
			var out bytes.Buffer
			writeDoctor(&out, h)
			if !strings.Contains(out.String(), daemon.ErrRelayReplaced.Error()) {
				t.Fatal("doctor omitted recovery")
			}
			report := newDoctorReport(h, 1, time.Now())
			if report.OK || !report.RelayReplaced || report.Recovery.Advice != daemon.ErrRelayReplaced.Error() {
				t.Fatal("doctor JSON omitted conflict")
			}
		})
	}
}

func TestRelayReplacementPairingReceivesAck(t *testing.T) {
	url, connections := relayTestSocket(t)
	eng, link := testRelayEngine(t)
	go eng.RecvLoop(nil)
	go link.sendLoop()
	ready := make(chan error, 1)
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		runRelayWith(link, eng, url, "", ready, stop, relayRetry{wait: func(time.Duration, <-chan struct{}) bool { return true }})
	}()
	t.Cleanup(func() {
		stopRelay(stop, link)
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("relay did not stop")
		}
	})
	first := receiveRegistration(t, connections, true)
	<-ready
	opened := make(chan error, 1)
	go func() { _, err := eng.OpenPairing(""); opened <- err }()
	acknowledgeOffer := func(ws *websocket.Conn, loc string) string {
		t.Helper()
		peer := wsnet.Wrap(ws)
		f, err := peer.RecvWithin(12 * time.Second)
		var body struct {
			Ref string `json:"pair_ref"`
		}
		if err != nil || f.Typ != envelope.TypPAIR_OPEN || json.Unmarshal(f.Payload, &body) != nil || body.Ref == "" {
			t.Fatalf("missing PAIR_OPEN: %v", err)
		}
		if err := peer.Send(envelope.JSON(envelope.TypPAIR_OPEN, [16]byte{}, map[string]any{"v": 2, "ok": true, "pair_ref": body.Ref, "pair_loc": loc})); err != nil {
			t.Fatal(err)
		}
		return body.Ref
	}
	firstRef := acknowledgeOffer(first, "ABC123")
	if err := <-opened; err != nil {
		t.Fatal(err)
	}
	if err := eng.Admit(firstRef); err != nil {
		t.Fatal(err)
	}
	first.Close()
	second := receiveRegistration(t, connections, true)
	defer stopRelay(stop, link)
	secondRef := acknowledgeOffer(second, "ABC456")
	if secondRef == firstRef {
		t.Fatal("pairing reference reused")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st := eng.PairingStatus(); st.Ref == secondRef && st.Loc == "ABC456" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("daemon failed to read the replacement offer acknowledgement")
}

func TestRelayReplacementRequiresExactClose(t *testing.T) {
	for _, err := range []error{errors.New("replaced"), &websocket.CloseError{Code: 1000, Text: "closed"}, &websocket.CloseError{Code: 1001, Text: "replaced"}} {
		if isReplacedClose(err) {
			t.Errorf("ordinary close classified as displacement: %v", err)
		}
	}
}

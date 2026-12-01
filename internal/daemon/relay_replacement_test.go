package daemon

import (
	"errors"
	"testing"
	"time"

	"pairfob/internal/envelope"
	"pairfob/internal/mux"
	"pairfob/internal/runtime"
)

func TestRelayReplacementWakesPairingWaiters(t *testing.T) {
	local, peer := mux.NewPipePair(8)
	defer local.Close()
	defer peer.Close()
	eng := NewEngine(nil, local, runtime.NewFake())
	eng.MuxProtocol = 2
	eng.DaemonID = "d_0123456789abcdef0123"
	opening := make(chan error, 1)
	go func() { _, err := eng.OpenPairing(""); opening <- err }()
	frame, ok := peer.Recv()
	if !ok || frame.Typ != envelope.TypPAIR_OPEN {
		t.Fatal("missing pairing request")
	}
	ref := eng.PairingStatus().Ref
	proof := make(chan error, 1)
	go func() { _, err := eng.WaitPairingReady(ref); proof <- err }()
	eng.PauseReplacedRelay()
	for _, waiter := range []<-chan error{opening, proof} {
		select {
		case err := <-waiter:
			if !errors.Is(err, ErrRelayReplaced) {
				t.Fatalf("unexpected pairing failure %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("pairing waiter still blocked")
		}
	}
	status := eng.PairingStatus()
	if !status.RelayReplaced || status.Ref != "" || status.Code != "" {
		t.Fatal("displaced offer remained active")
	}
	if err := eng.Admit(ref); !errors.Is(err, ErrRelayReplaced) {
		t.Fatalf("admit: %v", err)
	}
}

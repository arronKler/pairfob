package directice

import (
	"reflect"
	"testing"

	"github.com/pion/webrtc/v4"
)

func TestICEServersDefaultsToZeroTurnWithPrimaryAndBackupSTUN(t *testing.T) {
	t.Setenv("PAIRFOB_STUN_SERVERS", "")
	t.Setenv("PAIRFOB_TURN_URL", "")
	t.Setenv("PAIRFOB_TURN_USERNAME", "")
	t.Setenv("PAIRFOB_TURN_CREDENTIAL", "")

	got := ICEServers()
	want := []webrtc.ICEServer{{
		URLs: []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ICEServers() = %+v, want %+v", got, want)
	}
	if AllowRelayCandidates() {
		t.Fatal("AllowRelayCandidates() = true, want false by default")
	}
}

func TestICEServersSTUNOverrideAndRejectsNonSTUNSchemes(t *testing.T) {
	t.Setenv("PAIRFOB_TURN_URL", "")
	t.Setenv("PAIRFOB_STUN_SERVERS", " stun:stun.example.org:3478 , turn:sneaky.example.org:3478 , stuns:stun2.example.org:5349 , ")

	got := ICEServers()
	want := []webrtc.ICEServer{{
		URLs: []string{"stun:stun.example.org:3478", "stuns:stun2.example.org:5349"},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ICEServers() = %+v, want %+v", got, want)
	}
	if AllowRelayCandidates() {
		t.Fatal("AllowRelayCandidates() = true without PAIRFOB_TURN_URL")
	}

	t.Setenv("PAIRFOB_STUN_SERVERS", "http://bad.example.org, turn:nope.example.org")
	got = ICEServers()
	if !reflect.DeepEqual(got[0].URLs, []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"}) {
		t.Fatalf("invalid override did not fall back to default STUN list: %+v", got)
	}
}

func TestICEServersOptInTURNEnablesRelayCandidates(t *testing.T) {
	t.Setenv("PAIRFOB_STUN_SERVERS", "")
	t.Setenv("PAIRFOB_TURN_URL", "turn:turn.example.com:3478?transport=tcp")
	t.Setenv("PAIRFOB_TURN_USERNAME", "pairfob-user")
	t.Setenv("PAIRFOB_TURN_CREDENTIAL", "secret-pass")

	got := ICEServers()
	want := []webrtc.ICEServer{
		{URLs: []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"}},
		{
			URLs:       []string{"turn:turn.example.com:3478?transport=tcp"},
			Username:   "pairfob-user",
			Credential: "secret-pass",
		},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ICEServers() = %+v, want %+v", got, want)
	}
	if !AllowRelayCandidates() {
		t.Fatal("AllowRelayCandidates() = false with PAIRFOB_TURN_URL set")
	}

	t.Setenv("PAIRFOB_TURN_URL", "stun:not-a-turn-server:3478")
	if AllowRelayCandidates() {
		t.Fatal("AllowRelayCandidates() = true for non-TURN URL")
	}
	if len(ICEServers()) != 1 {
		t.Fatalf("non-TURN PAIRFOB_TURN_URL should not add TURN server: %+v", ICEServers())
	}
}

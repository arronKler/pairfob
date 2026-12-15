package directice

import (
	"os"
	"strings"

	"github.com/pion/webrtc/v4"
)

const (
	defaultPrimarySTUN = "stun:stun.cloudflare.com:3478"
	defaultBackupSTUN  = "stun:stun.l.google.com:19302"
)

func defaultSTUNServers() []string {
	return []string{defaultPrimarySTUN, defaultBackupSTUN}
}

func isValidICEURL(raw string, schemes ...string) bool {
	if raw == "" || strings.ContainsAny(raw, " \t\r\n") {
		return false
	}
	lower := strings.ToLower(raw)
	for _, scheme := range schemes {
		prefix := scheme + ":"
		if strings.HasPrefix(lower, prefix) && len(raw) > len(prefix) {
			return true
		}
	}
	return false
}

func stunURLsFromEnv() []string {
	raw := strings.TrimSpace(os.Getenv("PAIRFOB_STUN_SERVERS"))
	if raw == "" {
		return defaultSTUNServers()
	}
	var urls []string
	for _, part := range strings.Split(raw, ",") {
		url := strings.TrimSpace(part)
		if isValidICEURL(url, "stun", "stuns") {
			urls = append(urls, url)
		}
	}
	if len(urls) == 0 {
		return defaultSTUNServers()
	}
	return urls
}

func turnServerFromEnv() (webrtc.ICEServer, bool) {
	url := strings.TrimSpace(os.Getenv("PAIRFOB_TURN_URL"))
	if !isValidICEURL(url, "turn", "turns") {
		return webrtc.ICEServer{}, false
	}
	server := webrtc.ICEServer{URLs: []string{url}}
	if username := strings.TrimSpace(os.Getenv("PAIRFOB_TURN_USERNAME")); username != "" {
		server.Username = username
	}
	if credential := os.Getenv("PAIRFOB_TURN_CREDENTIAL"); credential != "" {
		server.Credential = credential
	}
	return server, true
}

// ICEServers returns the shared STUN list and any opt-in self-hosted TURN server.
func ICEServers() []webrtc.ICEServer {
	servers := []webrtc.ICEServer{{URLs: stunURLsFromEnv()}}
	if turn, ok := turnServerFromEnv(); ok {
		servers = append(servers, turn)
	}
	return servers
}

// AllowRelayCandidates reports whether opt-in self-hosted TURN relay candidates are permitted.
func AllowRelayCandidates() bool {
	_, ok := turnServerFromEnv()
	return ok
}

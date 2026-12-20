package remotedesktop

import (
	"context"

	"github.com/pion/webrtc/v4"

	"pairfob/internal/directice"
)

// Restart renegotiates ICE on the existing PeerConnection so the capture
// subprocess and media tracks stay alive across network handoffs.
func (p *mediaPeer) Restart(ctx context.Context, offerSDP string) (string, error) {
	if p == nil || p.pc == nil || p.pc.ConnectionState() == webrtc.PeerConnectionStateClosed {
		return "", ErrUnavailable
	}
	sanitized, err := sanitizeOffer(Request{SDP: offerSDP, Audio: p.audio != nil})
	if err != nil {
		return "", err
	}
	gatherer := directice.PrepareAnswer(p.pc)
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sanitized}); err != nil {
		return "", err
	}
	return p.answerWith(ctx, gatherer)
}

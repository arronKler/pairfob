package remotedesktop

import (
	"context"

	"github.com/pion/webrtc/v4"
)

// Restart renegotiates ICE on the existing PeerConnection so the capture
// subprocess and media tracks stay alive across network handoffs.
func (p *mediaPeer) Restart(ctx context.Context, offerSDP string) (string, error) {
	if p == nil || p.pc == nil || p.pc.ConnectionState() == webrtc.PeerConnectionStateClosed {
		return "", ErrUnavailable
	}
	if err := validateOffer(Request{SDP: offerSDP, Audio: p.audio != nil}); err != nil {
		return "", err
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offerSDP}); err != nil {
		return "", err
	}
	return p.answer(ctx)
}

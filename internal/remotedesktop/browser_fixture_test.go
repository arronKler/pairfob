package remotedesktop

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

var qaFixtureDisplays = []DisplaySource{
	{ID: "qa-display-1", Name: "QA Primary", Width: 1920, Height: 1080, Primary: true},
	{ID: "qa-display-2", Name: "QA Studio Display", Width: 2560, Height: 1440, Primary: false},
}

func findQADisplay(id string) (DisplaySource, bool) {
	if id == "" || id == "primary" || id == "all" {
		return qaFixtureDisplays[0], true
	}
	for _, d := range qaFixtureDisplays {
		if d.ID == id {
			return d, true
		}
	}
	return DisplaySource{}, false
}

// The optional loss scenarios model a changed host frame missing at the viewer.
// Only the test card goes through the real H.264 sender.
type desktopFixtureSession struct {
	mu                        sync.Mutex
	end                       context.CancelFunc
	peer                      *mediaPeer
	mode                      string
	sourceID                  string
	display                   string
	quality                   string
	audio                     bool
	audioNegotiated           bool
	control                   bool
	observe, missing, refresh bool
	since                     time.Time
	stamp                     uint32
	sent                      bool
}

func (s *desktopFixtureSession) ping(observe, keyframe bool) StreamObservation {
	s.mu.Lock()
	defer s.mu.Unlock()
	if observe && s.sent && !s.observe {
		s.observe = true
		s.since = time.Now()
	}
	if s.observe && s.mode != "idle" && time.Since(s.since) > 3*time.Second {
		s.missing = true
	}
	if keyframe && s.mode == "recover" && s.missing {
		s.refresh = true
		s.mode = "idle"
	}
	stamp := s.stamp
	if s.missing {
		stamp++
	}
	return StreamObservation{RTPTime: stamp, Healthy: s.sent}
}

func (s *desktopFixtureSession) video(peer *mediaPeer, frame []byte, pts uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.observe && !s.refresh {
		return nil
	}
	stamp, sent, err := peer.writeFrame(frame, pts)
	if sent {
		s.stamp, s.sent, s.refresh, s.missing = stamp, true, false, false
	}
	return err
}

func (s *desktopFixtureSession) audioEnabled() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.audio
}

func (s *desktopFixtureSession) activeSource() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sourceID
}

func (s *desktopFixtureSession) selectSource(d DisplaySource) SelectSourceResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sourceID = d.ID
	s.display = d.Name
	return SelectSourceResult{SourceID: d.ID, Display: d.Name, Width: d.Width, Height: d.Height}
}

func (s *desktopFixtureSession) setQuality(quality string, audio *bool) (QualityResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if audio != nil && *audio && !s.audioNegotiated {
		return QualityResult{}, ErrAudioNotNegotiated
	}
	if quality != "" {
		s.quality = quality
	}
	if audio != nil {
		s.audio = *audio
	}
	return QualityResult{Quality: s.quality, Audio: s.audio}, nil
}

func newDesktopFixtureHandler(frame []byte) http.Handler {
	var mu sync.Mutex
	sessions := map[string]*desktopFixtureSession{}
	clipboard := ""

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		u, err := url.Parse(origin)
		if err != nil || !(u.Scheme == "http" || u.Scheme == "https") || !(u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost") {
			http.Error(w, "local QA origin required", http.StatusForbidden)
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "POST")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "POST required", http.StatusMethodNotAllowed)
			return
		}
		if r.URL.Path == "/sources" {
			mu.Lock()
			session := sessions[r.URL.Query().Get("id")]
			mu.Unlock()
			activeID := qaFixtureDisplays[0].ID
			if session != nil {
				activeID = session.activeSource()
			}
			list := make([]DisplaySource, len(qaFixtureDisplays))
			copy(list, qaFixtureDisplays)
			for i := range list {
				list[i].Active = list[i].ID == activeID
			}
			json.NewEncoder(w).Encode(SourcesResult{Sources: list, Switchable: true})
			return
		}
		switch r.URL.Path {
		case "/close", "/ping", "/restart", "/select-source", "/set-quality", "/clipboard-read", "/clipboard-write":
			mu.Lock()
			session := sessions[r.URL.Query().Get("id")]
			mu.Unlock()
			if session == nil {
				http.Error(w, "session closed", http.StatusNotFound)
				return
			}
			switch r.URL.Path {
			case "/close":
				session.end()
				w.Write([]byte("{}"))
			case "/restart":
				var offer struct{ SDP string }
				if json.NewDecoder(http.MaxBytesReader(w, r.Body, 80<<10)).Decode(&offer) != nil {
					http.Error(w, "invalid restart", http.StatusBadRequest)
					return
				}
				ctx, cancel := context.WithTimeout(r.Context(), 3500*time.Millisecond)
				defer cancel()
				answer, err := session.peer.Restart(ctx, offer.SDP)
				if err != nil {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				json.NewEncoder(w).Encode(map[string]string{"sdp": answer})
			case "/ping":
				var args struct{ Observe, Keyframe bool }
				if json.NewDecoder(http.MaxBytesReader(w, r.Body, 256)).Decode(&args) != nil {
					http.Error(w, "invalid ping", http.StatusBadRequest)
					return
				}
				json.NewEncoder(w).Encode(session.ping(args.Observe, args.Keyframe))
			case "/select-source":
				var args struct {
					SourceID string `json:"source_id"`
					Display  string `json:"display"`
				}
				if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&args) != nil {
					http.Error(w, "invalid source selection", http.StatusBadRequest)
					return
				}
				target := args.SourceID
				if target == "" {
					target = args.Display
				}
				if target == "" {
					http.Error(w, "missing source_id", http.StatusBadRequest)
					return
				}
				chosen, ok := findQADisplay(target)
				if !ok {
					http.Error(w, ErrDisplayForbidden.Error(), http.StatusForbidden)
					return
				}
				json.NewEncoder(w).Encode(session.selectSource(chosen))
			case "/set-quality":
				var args struct {
					Quality string `json:"quality"`
					Audio   *bool  `json:"audio"`
				}
				if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&args) != nil {
					http.Error(w, "invalid quality update", http.StatusBadRequest)
					return
				}
				if args.Quality != "" && args.Quality != "balanced" && args.Quality != "detail" && args.Quality != "motion" {
					http.Error(w, "invalid quality preset", http.StatusBadRequest)
					return
				}
				res, err := session.setQuality(args.Quality, args.Audio)
				if err != nil {
					http.Error(w, err.Error(), http.StatusConflict)
					return
				}
				json.NewEncoder(w).Encode(res)
			case "/clipboard-read":
				mu.Lock()
				text := clipboard
				mu.Unlock()
				json.NewEncoder(w).Encode(map[string]string{"text": text})
			case "/clipboard-write":
				if !session.control {
					http.Error(w, "desktop control is not enabled", http.StatusForbidden)
					return
				}
				var args struct {
					Text *string `json:"text"`
				}
				if json.NewDecoder(http.MaxBytesReader(w, r.Body, MaxClipboardBytes+4096)).Decode(&args) != nil || args.Text == nil || !utf8.ValidString(*args.Text) {
					http.Error(w, "invalid clipboard write", http.StatusBadRequest)
					return
				}
				if len(*args.Text) > MaxClipboardBytes {
					http.Error(w, ErrClipboardTooLarge.Error(), http.StatusRequestEntityTooLarge)
					return
				}
				mu.Lock()
				clipboard = *args.Text
				mu.Unlock()
				w.Write([]byte("{}"))
			}
			return
		}
		if r.URL.Path != "/open" {
			http.NotFound(w, r)
			return
		}
		var request Request
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 80<<10)).Decode(&request) != nil {
			http.Error(w, "invalid offer", http.StatusBadRequest)
			return
		}
		chosen, ok := findQADisplay(request.Display)
		if !ok {
			http.Error(w, ErrDisplayForbidden.Error(), http.StatusForbidden)
			return
		}
		quality := normalizeQuality(request.Quality)
		request.Quality = quality
		peer, err := createMedia(request)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		ctx, end := context.WithTimeout(context.Background(), 2*time.Minute)
		answer, err := peer.answer(ctx)
		if err != nil {
			end()
			peer.close()
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		var nonce [16]byte
		rand.Read(nonce[:])
		id := hex.EncodeToString(nonce[:])
		mu.Lock()
		session := &desktopFixtureSession{
			end:             end,
			peer:            peer,
			mode:            r.URL.Query().Get("mode"),
			sourceID:        chosen.ID,
			display:         chosen.Name,
			quality:         quality,
			audio:           request.Audio,
			audioNegotiated: request.Audio,
			control:         request.Control,
		}
		sessions[id] = session
		mu.Unlock()
		go func() {
			defer end()
			defer peer.close()
			defer func() { mu.Lock(); delete(sessions, id); mu.Unlock() }()
			ticker := time.NewTicker(20 * time.Millisecond)
			defer ticker.Stop()
			var ticks uint64
			silence := []byte{0xf8, 0xff, 0xfe}
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					ticks++
					if ticks%5 == 0 && session.video(peer, frame, ticks*20000) != nil {
						return
					}
					if peer.audio != nil && session.audioEnabled() {
						if peer.audio.WriteSample(media.Sample{Data: silence, Duration: 20 * time.Millisecond}) != nil {
							return
						}
					}
				}
			}
		}()
		json.NewEncoder(w).Encode(map[string]any{
			"id":        id,
			"display":   chosen.Name,
			"source_id": chosen.ID,
			"sdp":       answer,
			"control":   request.Control,
			"audio":     request.Audio,
			"quality":   quality,
		})
	})
}

// Run explicitly for the PWA QA scenes. Only a generated test card is ever sent.
func TestDesktopBrowserFixture(t *testing.T) {
	if os.Getenv("PAIRFOB_DESKTOP_BROWSER_QA") != "1" {
		t.Skip("interactive browser fixture")
	}
	frame, err := os.ReadFile("testdata/display.h264")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Addr: "127.0.0.1:18846", Handler: newDesktopFixtureHandler(frame), ReadHeaderTimeout: 5 * time.Second}
	t.Fatal(server.ListenAndServe())
}

func TestDesktopBrowserFixtureEndpoints(t *testing.T) {
	frame, err := os.ReadFile("testdata/display.h264")
	if err != nil {
		t.Fatal(err)
	}
	h := newDesktopFixtureHandler(frame)
	post := func(path string, body any) *httptest.ResponseRecorder {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
		req.Header.Set("Origin", "http://127.0.0.1:5173")
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr
	}

	// /sources before open lists both synthetic displays with switchable=true.
	rr := post("/sources", map[string]any{})
	if rr.Code != http.StatusOK {
		t.Fatalf("/sources status=%d body=%s", rr.Code, rr.Body.String())
	}
	var sources SourcesResult
	if err := json.Unmarshal(rr.Body.Bytes(), &sources); err != nil {
		t.Fatal(err)
	}
	if !sources.Switchable || len(sources.Sources) != 2 ||
		sources.Sources[0].ID != "qa-display-1" || !sources.Sources[0].Primary || !sources.Sources[0].Active ||
		sources.Sources[1].ID != "qa-display-2" || sources.Sources[1].Width != 2560 || sources.Sources[1].Height != 1440 {
		t.Fatalf("unexpected sources: %+v", sources)
	}

	// Open a WebRTC fixture session (video only, control enabled).
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	done := webrtc.GatheringCompletePromise(pc)
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-done

	rr = post("/open", Request{SDP: pc.LocalDescription().SDP, Control: true, Audio: false, Quality: "balanced"})
	if rr.Code != http.StatusOK {
		t.Fatalf("/open status=%d body=%s", rr.Code, rr.Body.String())
	}
	var opened struct {
		ID       string `json:"id"`
		Display  string `json:"display"`
		SourceID string `json:"source_id"`
		Quality  string `json:"quality"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &opened); err != nil {
		t.Fatal(err)
	}
	if opened.ID == "" || opened.SourceID != "qa-display-1" || opened.Display != "QA Primary" || opened.Quality != "balanced" {
		t.Fatalf("unexpected open response: %+v", opened)
	}
	defer post("/close?id="+opened.ID, map[string]any{})

	// /select-source switches to qa-display-2 and /sources reflects Active=true on display 2.
	rr = post("/select-source?id="+opened.ID, map[string]string{"source_id": "qa-display-2"})
	if rr.Code != http.StatusOK {
		t.Fatalf("/select-source status=%d body=%s", rr.Code, rr.Body.String())
	}
	var sel SelectSourceResult
	if err := json.Unmarshal(rr.Body.Bytes(), &sel); err != nil {
		t.Fatal(err)
	}
	if sel.SourceID != "qa-display-2" || sel.Display != "QA Studio Display" || sel.Width != 2560 || sel.Height != 1440 {
		t.Fatalf("unexpected select-source: %+v", sel)
	}
	rr = post("/sources?id="+opened.ID, map[string]any{})
	if err := json.Unmarshal(rr.Body.Bytes(), &sources); err != nil {
		t.Fatal(err)
	}
	if sources.Sources[0].Active || !sources.Sources[1].Active {
		t.Fatalf("expected display 2 active after switch: %+v", sources.Sources)
	}

	// /set-quality updates quality and rejects enabling unnegotiated audio.
	rr = post("/set-quality?id="+opened.ID, map[string]any{"quality": "detail"})
	if rr.Code != http.StatusOK {
		t.Fatalf("/set-quality status=%d body=%s", rr.Code, rr.Body.String())
	}
	var qr QualityResult
	if err := json.Unmarshal(rr.Body.Bytes(), &qr); err != nil {
		t.Fatal(err)
	}
	if qr.Quality != "detail" || qr.Audio {
		t.Fatalf("unexpected quality result: %+v", qr)
	}
	rr = post("/set-quality?id="+opened.ID, map[string]any{"audio": true})
	if rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "audio track not negotiated") {
		t.Fatalf("expected ErrAudioNotNegotiated conflict, got %d %q", rr.Code, rr.Body.String())
	}

	// /clipboard-write and /clipboard-read round-trip.
	rr = post("/clipboard-write?id="+opened.ID, map[string]string{"text": "hello qa clipboard"})
	if rr.Code != http.StatusOK {
		t.Fatalf("/clipboard-write status=%d body=%s", rr.Code, rr.Body.String())
	}
	rr = post("/clipboard-read?id="+opened.ID, map[string]any{})
	if rr.Code != http.StatusOK {
		t.Fatalf("/clipboard-read status=%d body=%s", rr.Code, rr.Body.String())
	}
	var clip struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &clip); err != nil {
		t.Fatal(err)
	}
	if clip.Text != "hello qa clipboard" {
		t.Fatalf("clipboard = %q, want hello qa clipboard", clip.Text)
	}
}

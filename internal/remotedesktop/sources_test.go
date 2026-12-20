package remotedesktop

import (
	"errors"
	"testing"
)

func TestLocalHostSourcesPolicyAndActiveSelection(t *testing.T) {
	if !Supported() {
		h := LocalHost{Dir: t.TempDir()}
		if _, err := h.Sources(""); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("Sources on unsupported host = %v, want ErrUnavailable", err)
		}
		return
	}

	// Disabled desktop access returns ErrUnavailable.
	h := LocalHost{Dir: t.TempDir()}
	if _, err := h.sourcesWith("", func(string) ([]DisplaySource, error) {
		t.Fatal("list should not run when view is disabled")
		return nil, nil
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("disabled Sources = %v, want ErrUnavailable", err)
	}

	displays := []DisplaySource{
		{ID: "uuid-1", Name: "Built-in", Width: 3024, Height: 1964, Primary: true},
		{ID: "uuid-2", Name: "Studio Display", Width: 5120, Height: 2880, Primary: false},
	}

	// "all" with 2 displays is switchable; empty activeSourceID marks primary active.
	if err := h.save(nil, true, "view", "all"); err != nil {
		t.Fatal(err)
	}
	res, err := h.sourcesWith("", func(sel string) ([]DisplaySource, error) {
		if sel != "all" {
			t.Fatalf("selection = %q, want all", sel)
		}
		return displays, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Switchable || len(res.Sources) != 2 || !res.Sources[0].Active || res.Sources[1].Active {
		t.Fatalf("unexpected all sources (empty active): %+v", res)
	}

	// Explicit activeSourceID marks the matching display.
	res, err = h.sourcesWith("uuid-2", func(sel string) ([]DisplaySource, error) {
		return displays, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Switchable || res.Sources[0].Active || !res.Sources[1].Active {
		t.Fatalf("unexpected all sources (uuid-2 active): %+v", res)
	}

	// "all" with only 1 display is not switchable; without Primary flag, first entry becomes active.
	res, err = h.sourcesWith("", func(string) ([]DisplaySource, error) {
		return []DisplaySource{{ID: "uuid-only", Name: "External", Width: 1920, Height: 1080}}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Switchable || len(res.Sources) != 1 || !res.Sources[0].Active {
		t.Fatalf("unexpected single display result: %+v", res)
	}

	// "primary" policy is never switchable even if list returns >1 entry.
	if err := h.save(nil, true, "control", "primary"); err != nil {
		t.Fatal(err)
	}
	res, err = h.sourcesWith("", func(sel string) ([]DisplaySource, error) {
		if sel != "primary" {
			t.Fatalf("selection = %q, want primary", sel)
		}
		return displays[:1], nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Switchable || len(res.Sources) != 1 || !res.Sources[0].Active {
		t.Fatalf("unexpected primary sources: %+v", res)
	}

	// Specific UUID policy passes exact UUID to list and is not switchable.
	if err := h.save(nil, true, "view", "uuid-2"); err != nil {
		t.Fatal(err)
	}
	res, err = h.sourcesWith("uuid-2", func(sel string) ([]DisplaySource, error) {
		if sel != "uuid-2" {
			t.Fatalf("selection = %q, want uuid-2", sel)
		}
		return displays[1:], nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Switchable || len(res.Sources) != 1 || !res.Sources[0].Active {
		t.Fatalf("unexpected uuid-2 sources: %+v", res)
	}
}

func TestLocalHostSourcesNativeSubprocess(t *testing.T) {
	if !Supported() {
		t.Skip("macOS native desktop required")
	}
	h := LocalHost{Dir: t.TempDir()}
	if err := h.save(nil, true, "view", "all"); err != nil {
		t.Fatal(err)
	}
	// Invokes the real __desktop_sources subprocess on macOS (may return 0 screens on headless CI,
	// or >=1 screens on a logged-in Mac; must succeed and return valid JSON).
	res, err := h.Sources("")
	if err != nil {
		t.Fatalf("native Sources(all) failed: %v", err)
	}
	if len(res.Sources) > 1 && !res.Switchable {
		t.Fatalf("expected Switchable=true for %d displays", len(res.Sources))
	}
	if len(res.Sources) <= 1 && res.Switchable {
		t.Fatalf("expected Switchable=false for %d displays", len(res.Sources))
	}
	for _, s := range res.Sources {
		if s.ID == "" || s.Name == "" {
			t.Fatalf("malformed native display source: %+v", s)
		}
	}
	// Unknown UUID selection must return 0 sources (strictly filtered).
	if err := h.save(nil, true, "view", "nonexistent-display-uuid"); err != nil {
		t.Fatal(err)
	}
	filtered, err := h.Sources("")
	if err != nil {
		t.Fatalf("native Sources(unknown) failed: %v", err)
	}
	if len(filtered.Sources) != 0 || filtered.Switchable {
		t.Fatalf("expected empty filtered sources for unknown UUID, got %+v", filtered)
	}
}

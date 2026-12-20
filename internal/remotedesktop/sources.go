package remotedesktop

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"time"
)

func listNativeSources(selection string) ([]DisplaySource, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	data, err := exec.CommandContext(ctx, exe, "__desktop_sources", selection).Output()
	if err != nil {
		return nil, fmt.Errorf("desktop sources: %w", err)
	}
	var payload struct {
		Sources []DisplaySource `json:"sources"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	return payload.Sources, nil
}

// Sources enumerates displays authorized by the current desktop policy and
// marks the active display source.
func (h LocalHost) Sources(activeSourceID string) (SourcesResult, error) {
	return h.sourcesWith(activeSourceID, listNativeSources)
}

func (h LocalHost) sourcesWith(activeSourceID string, list func(string) ([]DisplaySource, error)) (SourcesResult, error) {
	p := h.Policy()
	if !p.View {
		return SourcesResult{}, ErrUnavailable
	}
	raw, err := list(p.Display)
	if err != nil {
		return SourcesResult{}, err
	}
	sources := make([]DisplaySource, len(raw))
	copy(sources, raw)
	for i := range sources {
		sources[i].Active = false
	}
	if len(sources) > 0 {
		matched := false
		if activeSourceID != "" {
			for i := range sources {
				if sources[i].ID == activeSourceID {
					sources[i].Active = true
					matched = true
					break
				}
			}
			if !matched && activeSourceID == "primary" {
				for i := range sources {
					if sources[i].Primary {
						sources[i].Active = true
						matched = true
						break
					}
				}
			}
		} else {
			for i := range sources {
				if sources[i].Primary {
					sources[i].Active = true
					matched = true
					break
				}
			}
			if !matched {
				sources[0].Active = true
			}
		}
	}
	return SourcesResult{
		Sources:    sources,
		Switchable: p.Display == "all" && len(sources) > 1,
	}, nil
}

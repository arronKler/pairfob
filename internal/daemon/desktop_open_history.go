package daemon

import (
	"strconv"
	"strings"
)

// The authenticated sess owns one viewer's counter and any legacy opaque IDs.
// Engine.mu guards both. The high-water mark rejects old opens, including
// unused counters skipped by the viewer. Close receipts require an exact ID.
type desktopOpenHistory struct {
	namespace string
	last      uint64
	legacy    map[string]struct{}
}

const legacyDesktopOpenLimit = 1024

func desktopCounter(id string) (namespace string, n uint64) {
	const prefix = "op_rd1_"
	const cut = len(prefix) + 16 // 96-bit base64url nonce
	if !strings.HasPrefix(id, prefix) || len(id) <= cut+1 || id[cut] != '_' || id[cut+1] < '1' || id[cut+1] > '9' {
		return "", 0
	}
	n, err := strconv.ParseUint(id[cut+1:], 10, 64)
	if err != nil {
		return "", 0
	}
	return id[:cut], n
}

func (h *desktopOpenHistory) stale(id string) bool {
	namespace, n := desktopCounter(id)
	if namespace != "" && namespace == h.namespace {
		return n <= h.last
	}
	_, used := h.legacy[id]
	return used
}

func (h *desktopOpenHistory) legacyFull(id string) bool {
	if len(h.legacy) < legacyDesktopOpenLimit {
		return false
	}
	namespace, _ := desktopCounter(id)
	return namespace == "" || (h.namespace != "" && h.namespace != namespace)
}

func (h *desktopOpenHistory) record(id string) {
	namespace, n := desktopCounter(id)
	if namespace != "" && (h.namespace == "" || h.namespace == namespace) {
		h.namespace, h.last = namespace, n
		return
	}
	if h.legacy == nil {
		h.legacy = make(map[string]struct{})
	}
	h.legacy[id] = struct{}{}
}

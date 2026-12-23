package daemon

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"pairfob/internal/runtime"
)

// Read only. Supply a local hc terminal with an existing Claude conversation
// and a known phrase in its last turn. Never print the transcript on failure.
func TestCoreClaudeLiveChat(t *testing.T) {
	paneID, phrase := os.Getenv("PAIRFOB_CORE_CLAUDE_PANE"), os.Getenv("PAIRFOB_CORE_CLAUDE_TEXT")
	if os.Getenv("PAIRFOB_CORE_LIVE") != "1" || paneID == "" || phrase == "" {
		t.Skip("set PAIRFOB_CORE_LIVE=1, PAIRFOB_CORE_CLAUDE_PANE and PAIRFOB_CORE_CLAUDE_TEXT")
	}
	core := runtime.NewCore("")
	t.Cleanup(func() { _ = core.Close() })
	_, client := runtimeRPCClient(t, core)
	config, err := client.RPC("GetConfig", map[string]any{})
	if err != nil || !containsJSONText(config, `"history":true`) {
		t.Fatalf("history capability missing: %v", err)
	}
	data, err := client.RPC("Snapshot", map[string]any{})
	var snap runtime.Snapshot
	if err != nil || json.Unmarshal(data, &snap) != nil {
		t.Fatalf("snapshot unavailable: %v", err)
	}
	found := false
	for _, pane := range snap.Panes {
		if pane.PaneID == paneID {
			found = pane.Agent == "claude" && pane.HistoryAvailable && pane.AgentInstanceID != ""
		}
	}
	if !found || strings.Contains(string(data), "agent_session") || strings.Contains(string(data), "transcript_path") {
		t.Fatal("missing or exposed Claude binding")
	}
	for _, method := range []string{"History", "AgentTrace", "AgentTraceSummary"} {
		raw, err := client.RPC(method, map[string]any{"pane_id": paneID, "limit": 20})
		if err != nil || !containsJSONText(raw, phrase) {
			t.Fatalf("%s did not return expected conversation: %v", method, err)
		}
	}
}

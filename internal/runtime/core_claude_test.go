//go:build darwin || linux

package runtime

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestCoreClaudeBinding(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	ctx := context.Background()
	fake := newFakeCoreTransport()
	terminal := coreTerminal{
		Address: "t7", State: "live", CreatedMS: 123,
		Foreground: &coreForeground{PID: os.Getpid(), Name: "2.1.355", Argv: []string{"claude"}},
		Status:     &coreStatus{App: "claude-code", State: "idle"},
		Labels:     map[string]string{"session_id": "private-label", "transcript_path": "/other/session.jsonl"},
	}
	fake.handler = func(method string, params json.RawMessage) (any, error) {
		switch method {
		case "terminal.get":
			if string(params) != `{"terminal":"t7"}` {
				t.Fatalf("unexpected terminal: %s", params)
			}
			if len(fake.callsOf(method)) == 1 {
				pending := terminal
				pending.Foreground = nil
				return pending, nil
			}
			return terminal, nil
		case "terminal.list":
			remote := terminal
			remote.Address = "box/t7"
			return map[string]any{"terminals": []coreTerminal{terminal, remote}}, nil
		}
		return coreFakeDefault(method, params)
	}
	core := newTestCore(t, fake)
	desc, err := core.Describe(ctx, DefaultSession())
	if err != nil || !desc.Supports(FeatureTranscript) || desc.Supports(FeatureHistory) {
		t.Fatalf("capabilities: %v %v", desc.Capabilities, err)
	}
	report := func(id string, seq int64, clear bool) {
		t.Helper()
		err := core.ReportClaudeBinding(ctx, "t7", AgentBindingReport{Agent: "claude", SessionID: id, Sequence: seq, Clear: clear})
		if err != nil {
			t.Fatal(err)
		}
	}
	check := func(want string) string {
		t.Helper()
		view, err := core.Observe(ctx, DefaultSession(), SnapshotQuery{})
		if err != nil {
			t.Fatal(err)
		}
		snap := view.(SnapshotView).Snapshot
		if len(snap.Panes) != 2 || snap.Panes[1].AgentSession != nil || snap.Panes[1].HistoryAvailable {
			t.Fatal("remote terminal acquired local binding")
		}
		pane := snap.Panes[0]
		if want == "" {
			if pane.AgentSession != nil || pane.HistoryAvailable || pane.AgentInstanceID != "" {
				t.Fatal("unexpected chat binding")
			}
		} else if pane.Agent != "claude" || pane.AgentSession == nil || pane.AgentSession.Source != "pairfob:claude" || pane.AgentSession.Kind != "id" || pane.AgentSession.Value != want || !pane.HistoryAvailable || pane.AgentInstanceID == "" {
			t.Fatalf("missing Claude session %q", want)
		}
		wire, err := json.Marshal(snap)
		if err != nil || strings.Contains(string(wire), "private-") || strings.Contains(string(wire), "process_id") || strings.Contains(string(wire), "transcript_path") {
			t.Fatalf("private binding on wire: %s", wire)
		}
		return pane.AgentInstanceID
	}
	check("")
	report("private-first", 1, false)
	if len(fake.callsOf("terminal.get")) != 2 {
		t.Fatal("did not wait for foreground")
	}
	first := check("private-first")
	core = newTestCore(t, fake)
	if first != check("private-first") {
		t.Fatal("restart lost session identity")
	}
	report("private-second", 2, false)
	report("private-first", 3, true)
	report("private-first", 1, false)
	if first == check("private-second") {
		t.Fatal("session switch reused identity")
	}
	terminal.CreatedMS++
	check("")
	terminal.CreatedMS--
	fake.hello.CoreID = "another"
	core = newTestCore(t, fake)
	check("")
	fake.hello.CoreID = "core-1"
	core = newTestCore(t, fake)
	terminal.Foreground.PID++
	check("")
	terminal.Foreground.PID--
	terminal.Status.App = "codex"
	check("")
	terminal.Status = nil
	check("private-second")
	report("private-second", 4, true)
	check("")
	report("private-third", 5, false)
	path, err := coreClaudePath(fake.hello.CoreID, terminal)
	if err != nil {
		t.Fatal(err)
	}
	record, err := readLocalAgentBinding(path)
	if err != nil {
		t.Fatal(err)
	}
	record.Birth = "reused process id"
	if err := saveLocalAgentBinding(path, record); err != nil {
		t.Fatal(err)
	}
	check("")
}

func TestCoreClaudeRejectsUntrustedReports(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	fake := newFakeCoreTransport()
	core := newTestCore(t, fake)
	report := AgentBindingReport{Agent: "claude", Sequence: 1, SessionID: "private-first"}
	for _, address := range []string{"box/t7", "box:t7", ""} {
		if err := core.ReportClaudeBinding(context.Background(), address, report); err == nil {
			t.Fatal("accepted remote or invalid terminal")
		}
	}
	bad := report
	bad.SessionID = "../../private"
	if err := core.ReportClaudeBinding(context.Background(), "t7", bad); err == nil || len(fake.callLog()) != 0 {
		t.Fatal("untrusted report reached hc")
	}
	terminal := coreTerminal{Address: "t7", CreatedMS: 3, State: "live", Foreground: &coreForeground{PID: 2147483647, Name: "claude"}}
	fake.handler = func(method string, params json.RawMessage) (any, error) { return terminal, nil }
	if err := core.ReportClaudeBinding(context.Background(), "t7", report); err == nil {
		t.Fatal("bound unrelated process")
	}
	terminal.Address = "t9"
	terminal.Foreground.PID = os.Getpid()
	if err := core.ReportClaudeBinding(context.Background(), "t7", report); err == nil {
		t.Fatal("bound mismatched terminal")
	}
	terminal.State = "finished"
	if leader, _ := coreClaudeJob(terminal); leader != 0 {
		t.Fatal("bound finished terminal")
	}
	terminal.State = "live"
	terminal.Foreground.Name = "bash"
	terminal.Foreground.Argv = []string{"bash", "-c", "claude"}
	if leader, _ := coreClaudeJob(terminal); leader != 0 {
		t.Fatal("bound shell by command text")
	}
	terminal.Foreground.Argv = []string{"sh", "-c", "claude"}
	if leader, shell := coreClaudeJob(terminal); !shell || leader != os.Getpid() {
		t.Fatal("missed shell leader")
	}
	if _, err := coreProcessBirth(os.Getpid(), os.Getpid()); err == nil {
		t.Fatal("shell was accepted as its own direct child")
	}
	terminal.Foreground.Argv = []string{"node", "/lib/node_modules/@anthropic-ai/claude-code/cli.js"}
	if leader, _ := coreClaudeJob(terminal); leader == 0 || !nestedObservationAgent(terminal.Foreground.Argv, "claude") {
		t.Fatal("missed Node CLI")
	}
}

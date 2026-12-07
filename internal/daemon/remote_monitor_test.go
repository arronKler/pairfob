package daemon

import (
	"context"
	"strings"
	"testing"
	"time"

	"pairfob/internal/runtime"
)

func TestIsRemoteCorePane(t *testing.T) {
	cases := []struct {
		name string
		pane runtime.Pane
		want bool
	}{
		{"remote peer workspace", runtime.Pane{WorkspaceID: "machine:mini", TerminalID: "mini/t1"}, true},
		{"remote peer hyphenated", runtime.Pane{WorkspaceID: "machine:dev-box", TerminalID: "dev-box/t2"}, true},
		{"local fallback", runtime.Pane{WorkspaceID: "core", TerminalID: "t10"}, false},
		{"legacy workspace with slash terminal", runtime.Pane{WorkspaceID: "w1", TerminalID: "mini/t1"}, false},
		{"mismatched terminal prefix", runtime.Pane{WorkspaceID: "machine:mini", TerminalID: "t1"}, false},
		{"other machine terminal prefix", runtime.Pane{WorkspaceID: "machine:mini", TerminalID: "other/t1"}, false},
		{"extra colon segment", runtime.Pane{WorkspaceID: "machine:mini:extra", TerminalID: "mini/t1"}, false},
	}
	for _, tc := range cases {
		if got := isRemoteCorePane(tc.pane); got != tc.want {
			t.Errorf("%s: isRemoteCorePane(%+v)=%v want %v", tc.name, tc.pane, got, tc.want)
		}
	}
}

func TestLocalOnlyMonitorSkipsRemoteChoiceAndPushWhileKeepingSnapshot(t *testing.T) {
	rt := &screenRuntime{
		monitorTestRuntime: newMonitorTestRuntime(),
		text: map[string]string{
			"local-plan":  codexPlanPickerScreen,
			"remote-plan": codexPlanPickerScreen,
		},
	}
	engine := NewEngine(nil, nil, rt)
	engine.ConfigureRuntime(RuntimeConfig{PushEnabled: true, LocalOnlyMonitor: true})
	engine.Devices[attentionTestDevice] = &Device{ID: attentionTestDevice, PushSubscriptions: attentionTestSubscription()}

	panes := []runtime.Pane{
		{PaneID: "local-plan", WorkspaceID: "core", TerminalID: "t10", Agent: "codex", AgentStatus: "idle", AgentInstanceID: "loc-1"},
		{PaneID: "remote-plan", WorkspaceID: "machine:mini", TerminalID: "mini/t1", Agent: "codex", AgentStatus: "idle", AgentInstanceID: "rem-1"},
		{PaneID: "remote-blocked", WorkspaceID: "machine:devbox", TerminalID: "devbox/t3", Agent: "claude", AgentStatus: "blocked", AgentInstanceID: "rem-2"},
	}
	rt.setSnapshot(runtime.Snapshot{Panes: panes})

	snapshot, err := engine.snapshot(nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Panes) != 3 {
		t.Fatalf("snapshot dropped panes: got %d want 3", len(snapshot.Panes))
	}
	if strings.Join(rt.readIDs(), ",") != "local-plan" {
		t.Fatalf("promoteCodexChoice reads=%v want only local-plan", rt.readIDs())
	}
	byID := map[string]runtime.Pane{}
	for _, p := range snapshot.Panes {
		byID[p.PaneID] = p
	}
	if byID["local-plan"].AgentStatus != "blocked" {
		t.Fatalf("local codex choice was not promoted: %+v", byID["local-plan"])
	}
	if byID["remote-plan"].AgentStatus != "idle" {
		t.Fatalf("remote codex choice should remain untouched: %+v", byID["remote-plan"])
	}

	state := sessionMonitorState{panes: map[string]monitoredPane{}}
	var pushes []HerdPush
	emit := func(push HerdPush) { pushes = append(pushes, push) }
	engine.reconcileRuntimeSession(context.Background(), runtime.DefaultSession(), true, &state, func(string, string) {}, emit)
	if len(pushes) != 1 || pushes[0].HerdID != "local-plan" || pushes[0].Kind != PushNeedsYou {
		t.Fatalf("unexpected pushes=%+v want only local-plan needs_you", pushes)
	}
}

func TestLocalOnlyMonitorResolvesStaleRemoteAttention(t *testing.T) {
	rt := &screenRuntime{monitorTestRuntime: newMonitorTestRuntime()}
	engine := NewEngine(nil, nil, rt)
	engine.ConfigureRuntime(RuntimeConfig{PushEnabled: true, LocalOnlyMonitor: false})
	engine.Devices[attentionTestDevice] = &Device{ID: attentionTestDevice, PushSubscriptions: attentionTestSubscription()}

	state := sessionMonitorState{panes: map[string]monitoredPane{}}
	var pushes []HerdPush
	emit := func(push HerdPush) { pushes = append(pushes, push) }

	rt.setSnapshot(runtime.Snapshot{Panes: []runtime.Pane{
		{PaneID: "remote-blocked", WorkspaceID: "machine:mini", TerminalID: "mini/t1", Agent: "codex", AgentStatus: "blocked", AgentInstanceID: "rem-1"},
	}})
	engine.reconcileRuntimeSession(context.Background(), runtime.DefaultSession(), true, &state, func(string, string) {}, emit)
	if len(pushes) != 1 || pushes[0].Kind != PushNeedsYou || pushes[0].HerdID != "remote-blocked" {
		t.Fatalf("default mode should push remote blocked: %+v", pushes)
	}

	pushes = nil
	engine.LocalOnlyMonitor = true
	engine.reconcileRuntimeSession(context.Background(), runtime.DefaultSession(), true, &state, func(string, string) {}, emit)
	if len(pushes) != 1 || pushes[0].Kind != PushRetract || pushes[0].HerdID != "remote-blocked" {
		t.Fatalf("expected retract for stale remote episode, got %+v", pushes)
	}
}

func TestLocalOnlyMonitorSkipsRemoteDonePushAndFastPoll(t *testing.T) {
	rt := newMonitorTestRuntime()
	engine := NewEngine(nil, nil, rt)
	engine.ConfigureRuntime(RuntimeConfig{PushEnabled: true, LocalOnlyMonitor: true})
	engine.Devices[attentionTestDevice] = &Device{ID: attentionTestDevice, PushSubscriptions: attentionTestSubscription()}
	engine.sessions[[16]byte{1}] = &sess{state: "established"}

	ref, appendEvent := taskActivityFixture(t, engine)
	state := sessionMonitorState{panes: map[string]monitoredPane{}}
	sequence := uint64(1)
	localPane := runtime.Pane{
		PaneID: "local-done", WorkspaceID: "core", TerminalID: "t10",
		Agent: "codex", AgentInstanceID: "loc-1", AgentSession: ref, StateChangeSeq: &sequence,
	}
	remotePane := runtime.Pane{
		PaneID: "remote-done", WorkspaceID: "machine:mini", TerminalID: "mini/t1",
		Agent: "codex", AgentInstanceID: "rem-1", AgentSession: ref, StateChangeSeq: &sequence,
	}
	var pushes []HerdPush
	observe := func(status string) {
		localPane.AgentStatus = status
		remotePane.AgentStatus = status
		rt.setSnapshot(runtime.Snapshot{Panes: []runtime.Pane{localPane, remotePane}})
		engine.reconcileRuntimeSession(context.Background(), runtime.DefaultSession(), true, &state, func(string, string) {}, func(push HerdPush) {
			pushes = append(pushes, push)
		})
	}

	appendEvent(`{"type":"event_msg","payload":{"type":"task_started"}}`)
	observe("working")
	appendEvent(`{"type":"event_msg","payload":{"type":"task_complete"}}`)
	sequence++
	observe("done")

	if len(pushes) != 1 || pushes[0].Kind != PushDone || pushes[0].HerdID != "local-done" {
		t.Fatalf("pushes=%+v want only local-done PushDone", pushes)
	}

	remoteOnly := &sessionMonitorState{panes: map[string]monitoredPane{
		"remote-work": {
			status: "working",
			pane: runtime.Pane{
				PaneID: "remote-work", WorkspaceID: "machine:mini", TerminalID: "mini/t2",
				Activity: &runtime.PaneActivity{Type: "tool", Name: "read"},
			},
		},
	}}
	if got := engine.monitorRefreshEvery(remoteOnly, 2*time.Second, 10*time.Second); got != 10*time.Second {
		t.Fatalf("monitorRefreshEvery(remote-only)=%v want 10s", got)
	}
}

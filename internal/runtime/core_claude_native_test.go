//go:build darwin || linux

package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
)

func nativeClaudeFixture(t *testing.T, pid int) nativeClaudeRecord {
	t.Helper()
	birth, err := coreProcessBirth(pid, 0)
	if err != nil {
		t.Fatal(err)
	}
	domain := nativeClaudePIDDomain()
	if domain == "" {
		t.Skip("local PID domain unavailable")
	}
	return nativeClaudeRecord{
		PID: pid, SessionID: "native-claude-session", StartedAt: 456,
		ProcStart: nativeClaudeProcStart(birth), PIDDomain: domain,
		Kind: "interactive", Entrypoint: "cli",
	}
}

func writeClaudeRecord(t *testing.T, path string, record nativeClaudeRecord) {
	t.Helper()
	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0644); err != nil {
		t.Fatal(err)
	}
}

func TestCoreNativeClaudeWithoutHooks(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", root)
	pid := os.Getpid()
	terminal := coreTerminal{Address: "t1", CreatedMS: 123, State: "live",
		Foreground: &coreForeground{PID: pid, Argv: []string{"claude"}}}
	check := func(want string) {
		t.Helper()
		list := []coreTerminal{terminal, terminal}
		list[1].Address = "other/t1"
		bindCoreClaudeSessions(context.Background(), "core", list)
		if list[1].session != nil {
			t.Fatal("remote terminal bound to a local process")
		}
		if want == "" {
			if list[0].session != nil {
				t.Fatal("unexpected native session")
			}
			return
		}
		pane := corePaneProjection(list[0], "w1")
		if pane.AgentSession == nil || *pane.AgentSession != *claudeSessionRef(want) || pane.AgentInstanceID == "" || !pane.HistoryAvailable {
			t.Fatal("missing native Claude history")
		}
	}
	check("")
	dir := filepath.Join(root, "sessions")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, strconv.Itoa(pid)+".json")
	record := nativeClaudeFixture(t, pid)
	writeClaudeRecord(t, path, record)
	check(record.SessionID)
	for _, name := range []string{"settings.json", "pairfob-agent-bindings"} {
		if _, err := os.Stat(filepath.Join(root, name)); !os.IsNotExist(err) {
			t.Fatalf("unexpected hook artifact %s", name)
		}
	}
	record.SessionID = "another-session-after-clear"
	writeClaudeRecord(t, path, record)
	check(record.SessionID)
	for _, change := range []func(*nativeClaudeRecord){
		func(r *nativeClaudeRecord) { r.PID++ },
		func(r *nativeClaudeRecord) { r.ProcStart += "1" },
		func(r *nativeClaudeRecord) { r.PIDDomain += "-other" },
		func(r *nativeClaudeRecord) { r.StartedAt = terminal.CreatedMS - 1 },
		func(r *nativeClaudeRecord) { r.Kind = "background" },
		func(r *nativeClaudeRecord) { r.Entrypoint = "sdk-cli" },
		func(r *nativeClaudeRecord) { r.SessionID = "../../path" },
	} {
		bad := record
		change(&bad)
		writeClaudeRecord(t, path, bad)
		check("")
	}
	writeClaudeRecord(t, path, record)
	if err := os.Chmod(path, 0666); err != nil {
		t.Fatal(err)
	}
	check("")
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(root, "other")
	if err := os.Rename(path, other); err != nil {
		t.Fatal(err)
	}
	check("")
	if err := os.Symlink(other, path); err != nil {
		t.Fatal(err)
	}
	check("")
}

func TestCoreNativeClaudeTakesPrecedenceOverEarlierHook(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", root)
	pid := os.Getpid()
	terminal := coreTerminal{Address: "t5", State: "live", CreatedMS: 123,
		Foreground: &coreForeground{PID: pid, Name: "claude"}}
	path, err := coreClaudePath("core", terminal)
	if err != nil {
		t.Fatal(err)
	}
	birth, err := coreProcessBirth(pid, 0)
	if err != nil {
		t.Fatal(err)
	}
	err = saveLocalAgentBinding(path, localAgentBinding{
		Version: 1, Agent: "claude", TerminalID: "t5", ProcessID: pid, Birth: birth,
		SessionID: "old-hook-session", Sequence: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "sessions")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	lookup := func() *AgentSessionRef {
		list := []coreTerminal{terminal}
		bindCoreClaudeSessions(context.Background(), "core", list)
		return list[0].session
	}
	if got := lookup(); got == nil || got.Value != "old-hook-session" {
		t.Fatal("lost compatibility with hook-only sessions")
	}
	record := nativeClaudeFixture(t, pid)
	writeClaudeRecord(t, filepath.Join(dir, strconv.Itoa(pid)+".json"), record)
	if got := lookup(); got == nil || got.Value != record.SessionID {
		t.Fatal("old hook overrode live session ID")
	}
}

func TestCoreNativeClaudeShellRequiresUniqueChild(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", root)
	dir := filepath.Join(root, "sessions")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	// Both processes inherit the shell's group, as with a non-execing hc template.
	cmd := exec.Command("/bin/sh", "-c", "sleep 60 & a=$!; sleep 60 & b=$!; echo $a $b; wait")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
	}()
	var first, second int
	if _, err := fmt.Fscan(bufio.NewReader(out), &first, &second); err != nil {
		t.Fatal(err)
	}
	terminal := coreTerminal{Address: "t1", State: "live", CreatedMS: 1, Foreground: &coreForeground{
		PID: cmd.Process.Pid, Argv: []string{"sh", "-c", "claude"},
	}}
	check := func(want bool) {
		t.Helper()
		list := []coreTerminal{terminal}
		bindCoreClaudeSessions(context.Background(), "core", list)
		if (list[0].session != nil) != want {
			t.Fatalf("expected shell binding %v", want)
		}
	}
	for _, pid := range []int{os.Getpid(), first, second} {
		r := nativeClaudeFixture(t, pid)
		r.SessionID = fmt.Sprintf("child-session-%d", pid)
		writeClaudeRecord(t, filepath.Join(dir, strconv.Itoa(pid)+".json"), r)
		check(pid == first)
	}
}

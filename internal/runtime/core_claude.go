package runtime

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"time"
)

func coreClaudeSupported(hello coreHello) bool {
	return (goruntime.GOOS == "linux" || goruntime.GOOS == "darwin") && hello.CoreID != "" &&
		hello.has("terminal.get") && hello.has("terminal.list")
}

// The hook and the daemon use the same core identity and Claude profile.
// A terminal address can be reused after restarting or switching cores.
func coreClaudePath(coreID string, t coreTerminal) (string, error) {
	root, err := claudeConfigDir()
	if err != nil || !filepath.IsAbs(root) || coreID == "" || t.CreatedMS == 0 || !coreAddressPartPattern.MatchString(t.Address) {
		return "", errors.New("invalid local Claude terminal")
	}
	sum := sha256.Sum256([]byte(coreID + "\x00" + t.Address + "\x00" + strconv.FormatUint(t.CreatedMS, 10)))
	return filepath.Join(root, "pairfob-agent-bindings", hex.EncodeToString(sum[:])+".json"), nil
}

// OSC status can arrive after SessionStart, or be missing altogether. It
// cannot substitute for a Claude process in the foreground of this terminal.
func coreClaudeJob(t coreTerminal) (leader int, wrapped bool) {
	fg := t.Foreground
	if t.State != "live" || fg == nil || fg.PID <= 1 || !coreAddressPartPattern.MatchString(t.Address) {
		return 0, false
	}
	if agent, _, _ := coreAgent(t.Status); agent != "" && agent != "claude" && agent != "claude-code" {
		return 0, false
	}
	if fg.Name == "claude" || claudeCommand(fg.Argv) {
		return fg.PID, false
	}
	// clauth supervises Claude rather than exec'ing it. Like a non-execing
	// template shell, it remains the terminal's foreground group leader.
	if fg.Name == "clauth" || (len(fg.Argv) > 0 && filepath.Base(fg.Argv[0]) == "clauth") {
		return fg.PID, true
	}
	if len(fg.Argv) >= 3 && filepath.Base(fg.Argv[0]) == "sh" && fg.Argv[1] == "-c" {
		return fg.PID, true
	}
	return 0, false
}

func claudeCommand(argv []string) bool {
	if len(argv) == 0 {
		return false
	}
	exe := filepath.Base(argv[0])
	if exe == "claude" || strings.HasSuffix(filepath.Dir(argv[0]), "/claude/versions") {
		return true
	}
	return (exe == "node" || exe == "bun") && len(argv) > 1 && (filepath.Base(argv[1]) == "claude" || strings.HasSuffix(argv[1], "/@anthropic-ai/claude-code/cli.js"))
}

func coreClaudeReporter(ctx context.Context, t coreTerminal) (int, int, error) {
	leader, wrapped := coreClaudeJob(t)
	if wrapped {
		pid := os.Getppid()
		data, err := exec.CommandContext(ctx, "/bin/ps", "-p", strconv.Itoa(pid), "-o", "args=").Output()
		if err == nil && claudeCommand(strings.Fields(string(data))) {
			return pid, leader, nil
		}
	} else if leader > 1 && localHookDescendsFrom(ctx, leader, "claude") {
		return leader, 0, nil
	}
	return 0, 0, errors.New("Claude hook is outside the foreground process")
}

// ReportClaudeBinding runs only in the local CLI hook. Never use a label,
// a hook-supplied path or terminal output to select the session.
func (c *Core) ReportClaudeBinding(ctx context.Context, terminal string, report AgentBindingReport) error {
	if !coreAddressPartPattern.MatchString(terminal) || report.Agent != "claude" || !localSessionID.MatchString(report.SessionID) || report.Sequence <= 0 {
		return errors.New("invalid Claude binding report")
	}
	c.opMu.Lock()
	defer c.opMu.Unlock()
	conn, hello, err := c.connection(ctx)
	if err != nil {
		return err
	}
	if !coreClaudeSupported(hello) {
		return errors.New("Claude binding unavailable")
	}
	t, err := coreClaudeForeground(ctx, conn, terminal, report.Clear)
	if err != nil {
		return err
	}
	pid, wrapper, err := coreClaudeReporter(ctx, t)
	if err != nil {
		return err
	}
	birth, err := coreProcessBirth(pid, wrapper)
	if err != nil {
		return err
	}
	path, err := coreClaudePath(hello.CoreID, t)
	if err != nil {
		return err
	}
	return saveLocalAgentBinding(path, localAgentBinding{
		Version: 1, Agent: "claude", TerminalID: terminal, ProcessID: pid, Birth: birth,
		SessionID: report.SessionID, Sequence: report.Sequence, Cleared: report.Clear,
	})
}

// hc can publish the foreground job a few hundred milliseconds after
// SessionStart. Only retry the read, never across a terminal replacement.
func coreClaudeForeground(ctx context.Context, conn coreTransport, terminal string, ending bool) (coreTerminal, error) {
	var created uint64
	for attempt := 0; ; attempt++ {
		var t coreTerminal
		if err := conn.Call(ctx, "terminal.get", map[string]any{"terminal": terminal}, &t); err != nil {
			return t, err
		}
		if t.Address != terminal || t.State != "live" || t.CreatedMS == 0 || (attempt > 0 && t.CreatedMS != created) {
			return t, errors.New("Claude terminal unavailable")
		}
		if leader, _ := coreClaudeJob(t); ending || leader != 0 || attempt == 5 {
			return t, nil
		}
		created = t.CreatedMS
		select {
		case <-ctx.Done():
			return t, ctx.Err()
		case <-time.After((40 << attempt) * time.Millisecond):
		}
	}
}

// Revalidate against terminal.list on every snapshot, including after a
// daemon restart. An exited or replaced process invalidates even a missed end.
func hookClaudeSession(ctx context.Context, coreID string, t coreTerminal, leader int, wrapped bool) *AgentSessionRef {
	if ctx.Err() != nil {
		return nil
	}
	path, err := coreClaudePath(coreID, t)
	if err != nil {
		return nil
	}
	record, err := readLocalAgentBinding(path)
	if err != nil || record.Version != 1 || record.Agent != "claude" || record.Cleared ||
		record.TerminalID != t.Address || (!wrapped && record.ProcessID != leader) || record.Sequence <= 0 || !localSessionID.MatchString(record.SessionID) {
		return nil
	}
	if !wrapped {
		leader = 0
	}
	birth, err := coreProcessBirth(record.ProcessID, leader)
	if err != nil || record.Birth != birth {
		return nil
	}
	return claudeSessionRef(record.SessionID)
}

func claudeSessionRef(id string) *AgentSessionRef {
	return &AgentSessionRef{Source: "pairfob:claude", Agent: "claude", Kind: "id", Value: id}
}

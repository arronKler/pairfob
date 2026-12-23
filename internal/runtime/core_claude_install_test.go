//go:build darwin || linux

package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestClaudeHookPreservesExistingSettings(t *testing.T) {
	home := hookTestHome(t)
	root := filepath.Join(home, "custom profile")
	t.Setenv("CLAUDE_CONFIG_DIR", root)
	t.Setenv("PAIRFOB_HC", "/bin/sh")
	path := filepath.Join(root, "settings.json")
	writeHookTestFile(t, path, `{"counter":9007199254740993,"hooks":{"SessionStart":[{"matcher":"resume","hooks":[{"type":"command","command":"echo keep"}]}],"Stop":[{"hooks":[]}]}}`)
	binary := filepath.Join(home, "quoted ' dir", "pairfob")
	writeHookTestFile(t, binary, "#!/bin/sh\n[ \"$1\" = agent-hook ] && [ \"$2\" = claude ] && [ \"$3\" = /bin/sh ] && [ \"$HC_SOCKET\" = /tmp/demo.sock ] && echo installed\n")
	if err := os.Chmod(binary, 0700); err != nil {
		t.Fatal(err)
	}
	install := func() []byte {
		t.Helper()
		if err := InstallAgentObservation("claude", binary); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	data := install()
	if !bytes.Equal(data, install()) || !bytes.Contains(data, []byte("9007199254740993")) || !bytes.Contains(data, []byte("echo keep")) {
		t.Fatal("lost settings or duplicated Claude hooks")
	}
	var settings struct {
		Hooks map[string][]struct{ Hooks []struct{ Command string } }
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		t.Fatal(err)
	}
	if len(settings.Hooks["Stop"]) != 1 || len(settings.Hooks["SessionStart"]) != 2 || len(settings.Hooks["SessionEnd"]) != 1 {
		t.Fatal("unexpected installed groups")
	}
	command := settings.Hooks["SessionStart"][1].Hooks[0].Command
	for _, inside := range []bool{false, true} {
		cmd := exec.Command("/bin/sh", "-c", command)
		cmd.Env = []string{"HC_SOCKET=/tmp/other.sock"}
		if inside {
			cmd.Env = append(cmd.Env, "HC_TERMINAL_ID=t1", "HC_TERMINAL_SOCKET=/tmp/demo.sock")
		}
		out, err := cmd.CombinedOutput()
		if err != nil || (inside && string(out) != "installed\n") || (!inside && len(out) != 0) {
			t.Fatalf("hook in hc=%v: %s %v", inside, out, err)
		}
	}
	for _, original := range []string{"[]", "invalid", `{"disableAllHooks":true}`, `{"hooks":{"SessionStart":{}}}`, `{"hooks":false}`, `{}{}`} {
		writeHookTestFile(t, path, original)
		if err := InstallAgentObservation("claude", binary); err == nil {
			t.Fatalf("accepted invalid or disabled config %s", original)
		}
		got, _ := os.ReadFile(path)
		if string(got) != original {
			t.Fatal("overwrote user settings")
		}
	}
}

func TestCoreCreateInstallsClaudeHooksBeforeRun(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	fake := newFakeCoreTransport()
	core := newTestCore(t, fake)
	core.command = "/bin/sh"
	core.hookBinary = "/opt/pairfob"
	path := filepath.Join(dir, "settings.json")
	disabled := false
	fake.handler = func(method string, params json.RawMessage) (any, error) {
		switch method {
		case "templates.list":
			return coreTemplatesResult{Templates: []coreTemplate{{Name: "claude"}}}, nil
		case "terminal.run":
			data, err := os.ReadFile(path)
			if err != nil || strings.Contains(string(data), claudeHookMarker) == disabled {
				t.Fatal("unexpected hook settings at launch")
			}
			return coreRunResult{Address: "t1"}, nil
		}
		return coreFakeDefault(method, params)
	}
	if _, err := core.Execute(context.Background(), DefaultSession(), "create-claude", CreateConversationCommand{AgentKind: "claude"}); err != nil {
		t.Fatal(err)
	}
	disabled = true
	writeHookTestFile(t, path, `{"disableAllHooks":true}`)
	if _, err := core.Execute(context.Background(), DefaultSession(), "create-without-hooks", CreateConversationCommand{AgentKind: "claude"}); err != nil {
		t.Fatal(err)
	}
	if len(fake.callsOf("terminal.run")) != 2 {
		t.Fatal("disabled observation prevented terminal launch")
	}
}

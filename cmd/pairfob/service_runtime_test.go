package main

import (
	"encoding/xml"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestServiceRetainsCheckedHerdrEnvironment(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "herdr & test")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HERDR_BIN", binary)
	t.Setenv("HERDR_SOCKET_PATH", "relative/herdr.sock")
	t.Setenv("HERDR_CONFIG_PATH", "/tmp/herdr & test/config.toml")
	t.Setenv("PAIRFOB_HERDR_AUTOSTART", "0")
	t.Setenv("PAIRFOB_MULTI_SESSION", "1")
	t.Setenv("HERDR_ENV", "1")
	t.Setenv("HERDR_PANE_ID", "forbidden-pane-identity")
	t.Setenv("PAIRFOB_RECONNECT_TOKEN", "forbidden-credential")
	env := map[string]string{}
	for _, entry := range serviceRuntimeEnvironment() {
		env[entry[0]] = entry[1]
	}
	absolute, _ := filepath.Abs("relative/herdr.sock")
	if env["HERDR_BIN"] != binary || env["HERDR_SOCKET_PATH"] != absolute || env["PAIRFOB_HERDR_AUTOSTART"] != "0" || env["PAIRFOB_MULTI_SESSION"] != "1" {
		t.Fatalf("env=%v", env)
	}
	plist := launchdPlist("/tmp/pairfob", "/tmp/log", "/tmp")
	var parsed any
	if err := xml.Unmarshal([]byte(plist), &parsed); err != nil {
		t.Fatal(err)
	}
	unit := systemdUnitFile("/tmp/pairfob", "/tmp/log", "/tmp")
	for _, body := range []string{plist, unit} {
		for _, forbidden := range []string{"HERDR_ENV", "forbidden-pane-identity", "forbidden-credential"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("leaked %s", forbidden)
			}
		}
	}
	if !strings.Contains(plist, xmlEscape(binary)) || !strings.Contains(unit, "Environment=HERDR_BIN="+systemdEnvironmentValue(binary)) {
		t.Fatal("service omitted checked executable")
	}
	if !strings.Contains(unit, "Environment=HERDR_SOCKET_PATH="+systemdEnvironmentValue(absolute)) {
		t.Fatal("service changed socket")
	}
}

func TestServiceRuntimeEscapesSystemdSpecifiersAndNewlines(t *testing.T) {
	t.Setenv("HERDR_CONFIG_PATH", "/tmp/%h/config\nInjected=value")
	body := systemdRuntimeEnvironment()
	if strings.Contains(body, "\nInjected=value") || !strings.Contains(body, `/tmp/%%h/config\nInjected=value`) {
		t.Fatalf("unsafe environment: %s", body)
	}
}

func TestServiceKeepsInvalidExplicitHerdrOverrideForDiagnosis(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("HERDR_BIN", "missing/herdr")
	for _, entry := range serviceRuntimeEnvironment() {
		if entry[0] == "HERDR_BIN" {
			if entry[1] != "missing/herdr" {
				t.Fatalf("invalid override changed: %v", entry)
			}
			return
		}
	}
	t.Fatal("explicit invalid override silently removed")
}

func TestServicePreservesCursorStoreWithoutPersistingCredentials(t *testing.T) {
	t.Setenv("CURSOR_AUTH_TOKEN", "forbidden-cursor-token")
	t.Setenv("CURSOR_API_KEY", "forbidden-cursor-api-key")
	for _, mode := range []string{"file", "memory", "default"} {
		t.Setenv("AGENT_CLI_CREDENTIAL_STORE", mode)
		plist := launchdRuntimeEnvironment()
		unit := systemdRuntimeEnvironment()
		if !strings.Contains(plist, "<key>AGENT_CLI_CREDENTIAL_STORE</key>\n    <string>"+mode+"</string>") || !strings.Contains(unit, "Environment=AGENT_CLI_CREDENTIAL_STORE="+systemdEnvironmentValue(mode)+"\n") {
			t.Fatal("service lost or changed the CLI credential-store selector")
		}
		for _, forbidden := range []string{"CURSOR_AUTH_TOKEN", "CURSOR_API_KEY", "forbidden-cursor"} {
			if strings.Contains(plist, forbidden) || strings.Contains(unit, forbidden) {
				t.Fatal("service persisted a Cursor credential")
			}
		}
	}
}

func TestServiceDoesNotChangeCursorAccountWhenDroppingExplicitAuth(t *testing.T) {
	for _, name := range []string{"CURSOR_AUTH_TOKEN", "CURSOR_API_KEY", "CURSOR_API_ENDPOINT", "PAIRFOB_CURSOR_QUOTA_NO_STORED_LOGIN"} {
		t.Setenv(name, "")
	}
	for _, tc := range []struct{ name, value string }{
		{"CURSOR_AUTH_TOKEN", "transient-token"}, {"CURSOR_API_KEY", "transient-key"},
		{"CURSOR_API_ENDPOINT", "https://custom.example"}, {"PAIRFOB_CURSOR_QUOTA_NO_STORED_LOGIN", "1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(tc.name, tc.value)
			env := map[string]string{}
			for _, entry := range serviceRuntimeEnvironment() {
				env[entry[0]] = entry[1]
			}
			if env["PAIRFOB_CURSOR_QUOTA_NO_STORED_LOGIN"] != "1" {
				t.Fatal("service may fall back to another saved Cursor account")
			}
			if env["CURSOR_AUTH_TOKEN"] != "" || env["CURSOR_API_KEY"] != "" || env["CURSOR_API_ENDPOINT"] != "" {
				t.Fatal("service persisted explicit credentials or endpoint")
			}
		})
	}
	t.Setenv("CURSOR_API_ENDPOINT", "https://api2.cursor.sh/")
	for _, entry := range serviceRuntimeEnvironment() {
		if entry[0] == "PAIRFOB_CURSOR_QUOTA_NO_STORED_LOGIN" {
			t.Fatal("official endpoint prevented use of the saved CLI login")
		}
	}
}

func TestServicePreservesQuotaAccountDirectoriesWithoutCredentials(t *testing.T) {
	selectors := []string{"CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"}
	for _, key := range selectors {
		t.Setenv(key, "relative/"+key)
	}
	t.Setenv("PAIRFOB_CLAUDE_QUOTA_SOURCE", "statusline")
	for _, key := range []string{"ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "COPILOT_GITHUB_TOKEN", "XAI_API_KEY"} {
		t.Setenv(key, "forbidden-quota-secret")
	}
	env := map[string]string{}
	for _, entry := range serviceRuntimeEnvironment() {
		env[entry[0]] = entry[1]
	}
	for _, key := range selectors {
		absolute, _ := filepath.Abs("relative/" + key)
		if env[key] != absolute {
			t.Fatalf("service lost account directory %s", key)
		}
		if !strings.Contains(launchdRuntimeEnvironment(), xmlEscape(absolute)) || !strings.Contains(systemdRuntimeEnvironment(), systemdEnvironmentValue(absolute)) {
			t.Fatalf("service definition lost %s", key)
		}
	}
	if env["PAIRFOB_CLAUDE_QUOTA_SOURCE"] != "statusline" {
		t.Fatal("service lost explicit statusline source")
	}
	for _, body := range []string{launchdRuntimeEnvironment(), systemdRuntimeEnvironment()} {
		if strings.Contains(body, "forbidden-quota-secret") {
			t.Fatal("service persisted quota credentials")
		}
	}
	t.Setenv("PAIRFOB_CLAUDE_QUOTA_SOURCE", "unrecognized")
	for _, entry := range serviceRuntimeEnvironment() {
		if entry[0] == "PAIRFOB_CLAUDE_QUOTA_SOURCE" {
			t.Fatal("service persisted invalid source")
		}
	}
}

func TestServicePersistsCoreRuntimeFromExplicitSelection(t *testing.T) {
	hc := filepath.Join(t.TempDir(), "hc")
	if err := os.WriteFile(hc, []byte("#!/bin/sh\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PAIRFOB_RUNTIME", "core")
	t.Setenv("PAIRFOB_HC", hc)
	t.Setenv("HERDR_BIN", "/opt/herdr")
	env := map[string]string{}
	for _, entry := range serviceRuntimeEnvironment() {
		env[entry[0]] = entry[1]
	}
	if env["PAIRFOB_RUNTIME"] != "core" || env["PAIRFOB_HC"] != hc {
		t.Fatalf("service env=%v", env)
	}
	if _, ok := env["HERDR_BIN"]; ok {
		t.Fatal("core service retained HERDR_BIN")
	}
}

func TestServicePersistsAllowedRootsIncludingAnExplicitEmptyLockdown(t *testing.T) {
	roots := t.TempDir() + string(os.PathListSeparator) + filepath.Join(t.TempDir(), "more")
	t.Setenv("PAIRFOB_ALLOWED_ROOTS", roots)
	env := map[string]string{}
	for _, entry := range serviceRuntimeEnvironment() {
		env[entry[0]] = entry[1]
	}
	if env["PAIRFOB_ALLOWED_ROOTS"] != roots {
		t.Fatalf("service changed the allowed roots: %v", env["PAIRFOB_ALLOWED_ROOTS"])
	}
	// Unset falls back to the user's home; explicitly empty allows no web path.
	// Losing the empty value would silently widen the daemon's reach.
	t.Setenv("PAIRFOB_ALLOWED_ROOTS", "")
	found := false
	for _, entry := range serviceRuntimeEnvironment() {
		if entry[0] == "PAIRFOB_ALLOWED_ROOTS" {
			found = entry[1] == ""
		}
	}
	if !found {
		t.Fatal("an explicit empty allowed-root list must survive service install")
	}
}

func TestServicePersistsCoreRuntimeFromAutoDetection(t *testing.T) {
	for _, path := range []string{"/usr/local/bin/herdr", "/opt/homebrew/bin/herdr"} {
		if _, err := os.Stat(path); err == nil {
			t.Skipf("system Herdr at %s makes auto detection choose Herdr", path)
		}
	}
	commandDir := t.TempDir()
	hc := filepath.Join(commandDir, "hc")
	if err := os.WriteFile(hc, []byte("#!/bin/sh\n"), 0700); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", commandDir)
	t.Setenv("HERDR_BIN", "")
	t.Setenv("HERDR_SOCKET_PATH", filepath.Join(home, "herdr.sock"))
	t.Setenv("PAIRFOB_RUNTIME", "")
	t.Setenv("PAIRFOB_HC", "hc")
	env := map[string]string{}
	for _, entry := range serviceRuntimeEnvironment() {
		env[entry[0]] = entry[1]
	}
	if env["PAIRFOB_RUNTIME"] != "core" || env["PAIRFOB_HC"] != hc {
		t.Fatalf("service env=%v", env)
	}
	if _, ok := env["HERDR_BIN"]; ok {
		t.Fatal("core service retained HERDR_BIN")
	}
}

func TestServicePreservesMonitorRemoteSetting(t *testing.T) {
	t.Setenv("PAIRFOB_MONITOR_REMOTE", "0")
	plist := launchdPlist("/tmp/pairfob", "/tmp/pairfob.log", "/tmp")
	unit := systemdUnitFile("/tmp/pairfob", "/tmp/pairfob.log", "/tmp")
	if !strings.Contains(plist, "<key>PAIRFOB_MONITOR_REMOTE</key>\n    <string>0</string>") {
		t.Fatalf("launchd plist lost PAIRFOB_MONITOR_REMOTE=0:\n%s", plist)
	}
	if !strings.Contains(unit, "Environment=PAIRFOB_MONITOR_REMOTE="+systemdEnvironmentValue("0")+"\n") {
		t.Fatalf("systemd unit lost PAIRFOB_MONITOR_REMOTE=0:\n%s", unit)
	}
}

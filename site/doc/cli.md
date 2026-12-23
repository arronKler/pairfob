---
title: Computer commands
description: pair, list, forget, doctor, update. After install it runs in the background; type pairfob for status.
---

# Computer commands

After install, Pairfob runs in the background. Typing `pairfob` with no subcommand in a terminal prints status and exits: running or not, how many devices, whether Herdr is open. If it is not running, the command prints recovery advice and exits non-zero.

```
Pairfob is running.
1 device paired.
Herdr is on.

  pairfob pair     pair a device
  pairfob list     what's paired
  pairfob doctor   full check
```

If it is not running, follow the suggested service command, or use `pairfob run` for foreground use. Sleep and logout stop the login service until you are back in that session.

## Daily commands

```sh
pairfob pair      # pair a phone, tablet, or another computer
pairfob list      # paired devices
pairfob forget 1  # unpair #1 (index from list)
pairfob doctor    # local checklist
pairfob runtime   # selected terminal runtime (herdr or herdr-core)
pairfob run       # foreground daemon
pairfob update    # latest binary and restart the user service
pairfob version
pairfob help
```

`forget` also accepts a device name; collisions require the index. `unpair` is an alias of `forget`.

`pairfob machine list` shows the SSH machines Herdr has saved on this computer, and `pairfob machine link NAME [--install]` pairs a device with one of them (`--install` installs Pairfob on the remote machine over SSH without prompting if missing). See [Machines Herdr reaches over SSH](/devices).

`pairfob runtime [--json]` prints the selected terminal runtime (`herdr` or `herdr-core`), its source, command, version, and protocol.

On macOS 13 or later, `pairfob desktop setup|enable|enable-control|standby-on|standby-off|disable|status` manages local opt-in P2P remote desktop permission (view-only or view plus mouse/keyboard control, optional system audio, clipboard sync, and AC-power idle sleep prevention). See [Access your Mac desktop while away](/install#access-your-mac-desktop-while-away).

`pairfob agent-observation gemini|cline|amp|maki|cmd` installs local session title and progress hooks/mods so sessions started manually outside Pairfob also appear with live Chat observation.

Pairfob recognizes [local Claude Code sessions in herdr-core](/devices#terminal-runtime) automatically. Use `pairfob agent-observation claude` only for manually launched versions that lack live process records. Restart or resume Claude Code after installing these compatibility hooks.

## Quota and Keychain

`pairfob quota list` reads enabled subscription quotas once. On macOS,
`pairfob quota authorize cursor` explicitly allows a Keychain prompt; substitute
`claude`, `antigravity`, or `factory` for their stored logins. `pairfob quota retry cursor`
resumes silent reads after you change permissions. These actions never print
credentials. See [macOS privacy troubleshooting](/troubleshoot#macos-repeatedly-asks-for-file-access)
for source selection and permission guidance.

`pairfob quota-setup-claude` enables Claude Code subscription quota collection by configuring `statusLine` in Claude's `settings.json` (backing up the original file to `settings.json.pairfob-backup`).

## setup


`pairfob setup` installs the latest stable Herdr when missing, starts it when needed and verifies its API. `--no-install-herdr` disables downloads; `--non-interactive` does not disable dependency installation. Existing installations are reused. `doctor` remains diagnostic. Use `pairfob setup --update-herdr` for a Pairfob-managed runtime update; see [Herdr updates](/install#herdr-runtime).

## doctor

```
Pairfob <version>

  Installed   <version>
  Process     <version> (PID 1234)
  Running     yes
  Paired      1
  Herdr       ready (0.8.2, protocol 20)
  P2P         on
  Origin      pairfob.com
```

| Field | Healthy | When it is not |
| --- | --- | --- |
| Running | yes | `service not installed` → `pairfob service install`; `service stopped` → `pairfob service start`; `service running but not answering` → `pairfob service restart`; status unavailable → `pairfob service status` |
| Paired | ≥ 1 | Nothing paired yet. Run `pairfob pair` |
| Herdr | `ready` | `not installed` / `installed but not running` / `incompatible server` / `unavailable` |
| P2P | `on` | `off` means this computer is relay-only (`PAIRFOB_P2P=0`); `unknown` clears after a restart |
| Origin | `pairfob.com` | Not enrolled |

`doctor` exits non-zero when Running or Herdr is unhealthy, so scripts can branch on it.
`pairfob doctor --json` prints the same check as one JSON object and keeps that
exit code. `pairfob doctor --bundle [--out PATH]` writes a local zip with the
report, the last 300 lines of `pairfob.log` and `audit.log`, and a state
summary. It replaces the home directory and secret-looking values in every file
and never uploads anything.

`Installed` describes this command's version; `Process` describes the daemon answering local requests. A mismatch calls for `pairfob service restart`. Very old daemons cannot report their actual version; the phone shows it as unknown instead of treating the old `0.1.0` placeholder as a release.

## Service

The installer puts a user service in place. `doctor` and the not-running status suggest the matching install, start, restart, or status command without changing the service. For foreground use, run `pairfob run`. Typing `pairfob` in a terminal only shows status; login services still start the daemon the same way as before. When you need to touch the service:

```sh
pairfob service status
pairfob service restart
pairfob service stop
pairfob service start
pairfob service uninstall
pairfob service install
```

Push environment variables are not written into the service file automatically. See [Notifications](/push).

## Update

```sh
pairfob update
```

Replaces the binary and restarts an installed user service. Do not rerun `install.sh` to update. Hosted binaries use SemVer (`pairfob version`); the site build stamp is separate.

Even when the file is already current, the command verifies the responding daemon's version and image against the user service's PID. Install and restart also wait for the matching daemon to stay ready before reporting success. An independent old daemon is stopped only when its user, executable and state directory can be verified; otherwise the command identifies the conflict for manual resolution. Pairings are preserved.

Downloads report bytes received and retry once after a transient failure. Each attempt allows ten minutes total, with a 45-second limit without progress. SHA-256 verification still runs before replacement. If a proxy repeatedly stalls, inspect the terminal's proxy configuration; the updater does not change it.

The phone checks for new computer versions and shows an update reminder. In Settings, supported service-managed installations offer **Update to v…** with the new version in its name. Confirming briefly disconnects the phone while the verified binary starts; completion is shown only after the running version is confirmed. Failed startup can restore the previous binary. Older daemons require one manual `pairfob update` to enable this flow. Separately, the daemon installs patch releases within its own major.minor automatically: it reads `https://dl.pairfob.com/daemon/VERSION` every six hours, keeps a target only after it has stayed current for the soak window (`PAIRFOB_AUTO_UPDATE_SOAK`, default 12h), and installs it while no RPC has arrived for 60 seconds. Set `PAIRFOB_AUTO_UPDATE=0` to turn this off; `PAIRFOB_AUTO_UPDATE_CHECK` changes the check interval.


## Advanced (omitted from default help)

Still available for automation and debugging:

| Command | Use |
| --- | --- |
| `pairfob pair new` | Open pairing and print the code; no interactive confirm |
| `pairfob pair offer [--check]` | Stream a JSON pairing offer for a remote operator process; closing stdin cancels and denies the slot |
| `pairfob pair accept` / `deny` | Confirm or refuse without Enter |
| `pairfob quota-statusline [prev]` | Claude Code `statusLine` helper invoked to cache quota locally and forward to any previous command |
| `pairfob enroll` | Retry enroll. The installer already does this |
| `pairfob relay rekey` | Rotate the reconnect credential |
| `pairfob device revoke <id>` | Revoke by device id (`forget N` is the usual path) |

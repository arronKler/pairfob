# Remote desktop

The macOS 13+ host advertises optional `GetConfig` booleans `setup_desktop`, `view_desktop`, `control_desktop`, and `listen_desktop_audio`. A missing key means false. `setup_desktop` is true when the host OS supports local desktop setup (macOS 13+) and direct P2P transport is enabled, even before desktop access is granted (`view_desktop: false`), and false on unsupported hosts (such as Linux) or when P2P direct transport is disabled. Clients can use `(view_desktop, setup_desktop)` to distinguish unsupported hosts (`false, false`), unconfigured macOS 13+ hosts (`false, true`), and enabled hosts (`true, *`). On the Mac, run `pairfob desktop enable` for viewing or `pairfob desktop enable-control` for viewing and input. Use `pairfob desktop status` to inspect the setting and `pairfob desktop disable` to revoke it. The paired PWA's Computers page offers Remote desktop on an enabled host. Reconnect the paired PWA after changing the host setting to refresh capabilities. A live direct P2P application session is required for all desktop operations.

## Unattended grant, display scope, standby, and host stop

Interactive macOS installation offers one-time unattended access. Run `pairfob desktop setup` later after a non-interactive install, or `enable` / `enable-control` to change a saved decision. On the Mac, choose one of three display scopes and allow Screen Recording plus Accessibility for control:

- **`all`** — multi-display unattended grant authorizing any attached display. The viewer may pass an optional `display` ID on `DesktopOpen` and hot-switch displays during an active stream with `DesktopSelectSource`.
- **`primary`** — follows the current macOS main display. Explicit non-matching display targets fail closed with `forbidden`.
- **Pinned display UUID** — authorizes only that specific display UUID. Targeting any other display fails closed with `forbidden`.

All devices paired to this daemon, including devices paired later, can reconnect within that grant. Remote opens only check system permissions. If macOS still needs a grant, complete it locally in System Settings and use `pairfob desktop status` to check readiness. Older per-open approvals require one new unattended decision. Disabling desktop access or unpairing the device revokes future access and terminates any active stream (`permission_revoked`). The computer must remain awake and unlocked.

To stop an active stream locally on the Mac, the operator can use the menu bar status item (`Pairfob ●` → **Stop desktop sharing**) or press the host emergency stop hotkey **`⌃⌥⌘Esc`** (Control+Option+Command+Escape). Either action stops capture immediately, releases all held keys and mouse buttons, and ends the session with structured reason `stopped_on_host`.

Optional AC standby can be toggled locally with `pairfob desktop standby-on` and `pairfob desktop standby-off` (requiring an active desktop grant and enabled direct P2P). While standby is enabled and the Mac is on external AC power, the daemon holds an IOKit assertion preventing idle system sleep so remote opens can wake a sleeping display; screen lock remains active. Standby is preserved across `enable` / `enable-control` updates, cleared by `pairfob desktop disable`, and released automatically if the daemon exits.

## Direct transport and ICE configuration

All ten desktop RPCs run inside the existing v1 encrypted RPC envelope on one established P2P epoch (`DesktopOpen`, `DesktopPing`, `DesktopInput`, `DesktopClose`, `DesktopRestart`, `DesktopClipboardRead`, `DesktopClipboardWrite`, `DesktopSources`, `DesktopSelectSource`, `DesktopSetQuality`). Any desktop RPC sent over the relay transport fails with `forbidden`.

Desktop media uses a separate DTLS-SRTP WebRTC peer. By default, both endpoints use host and STUN-derived ICE candidates only (UDP or direct TCP), with no TURN relay candidates. The official origin's public `/api/config` stays STUN-only and never serves static TURN credentials; when daemon TURN is disabled, relay candidates in a browser offer are stripped if direct `host`/`srflx` candidates exist (and relay-only offers are rejected). Operators running their own infrastructure can opt into custom ICE servers:

- **Daemon**: set `PAIRFOB_STUN_SERVERS` (comma-separated `stun:`/`stuns:` URLs) to override the default STUN list, and optionally set `PAIRFOB_TURN_URL` (`turn:`/`turns:` URL) with `PAIRFOB_TURN_USERNAME` and `PAIRFOB_TURN_CREDENTIAL` to allow self-hosted TURN relay candidates.
- **Origin Worker**: set `ICE_SERVERS` to a JSON array of validated WebRTC `RTCIceServer` entries (`urls`, optional `username`, `credential`) served to the browser in origin config.

The Pairfob origin never forwards screen video, system audio, input events, clipboard contents, or desktop SDP.

## Session lifecycle: `DesktopOpen`, `DesktopPing`, `DesktopClose`, `DesktopRestart`

### `DesktopOpen`

Takes a fresh `operation_id`, a recvonly `sdp` offer (1..65536 bytes), `control` and `audio` booleans, `quality` (`balanced`, `detail`, or `motion`), and an optional `display` ID (`^[A-Za-z0-9._:-]{1,128}$`). If `display` is omitted, the host uses the policy default; if present, it is validated and checked against the grant (`Policy.AllowsDisplay`), returning `forbidden` if unauthorized.

The Mac reserves one pending or active slot:
- A `DesktopOpen` from a different `device_id` fails with `conflict`.
- A `DesktopOpen` from the same `device_id` preempts the prior pending or active slot, releases pressed keys and mouse buttons, logs `desktop_closed` with `reason: "preempted"` before the new slot logs `desktop_open` (preserving an earlier `permission_revoked` reason if already revoking), and returns error code `kicked` to any displaced `DesktopOpen`, `DesktopPing`, `DesktopRestart`, `DesktopClipboardRead`/`Write`, `DesktopInput`, or control RPC on that old slot.

Once capture starts, `DesktopOpen` returns `sdp` (answer), `display` (local display name), optional `source_id` (active display identifier), `control`, `audio`, and optional `quality`. The open `operation_id` becomes the `desktop_id`.

The PWA allocates desktop open IDs as `op_rd1_<nonce>_<counter>` within the existing operation ID field. The nonce is a random 16-character base64url value for one direct transport. The positive decimal counter increases across bindings and can skip unused values. The daemon remembers the high-water mark for the first such namespace in the authenticated epoch and rejects older opens, even after a clean close. Close acknowledgements use the exact active ID or a retained receipt, independently of the open high-water mark. Each direct session keeps the 32 most recent termination receipts. For sequenced IDs, an unknown or evicted ID cannot confirm a successful close. An evicted receipt cannot confirm the cause of termination for any viewer. Legacy opaque IDs are kept exactly, up to 1,024 per epoch. A legacy viewer that fills this history must reconnect its paired application session before opening another desktop. Current viewers keep constant-sized open replay state.

### `DesktopPing` and frame observations

`DesktopPing` takes `desktop_id` and optional `observe` and `keyframe` booleans (`keyframe: true` requires `observe: true`). Once activated the browser renews every second. The host allows twelve seconds for the first renewal and four seconds thereafter.

A desktop host can return optional frame observations on `DesktopPing`. A viewer first sends the plain ping. If the reply includes an unsigned 32-bit `rtp_time` and the browser reports RTP timestamps on presented video frames, subsequent pings include `observe: true`. Such a host can stop repeating idle video. The timestamp identifies the last completely written video frame, including the RTP packetizer offset. A `healthy` observation requires fresh capture evidence and delivery of the corresponding screen revision. Both conditions and an exact match with the browser's last presented RTP timestamp let a static desktop stay interactive. For a viewer without this exchange, the host repeats static video only after receiving fresh capture evidence. If the primary stream goes silent, an independent capture can verify that the screen is still unchanged.

When the picture stops advancing without matching proof, the viewer pauses input after 1.8 seconds, discards queued input, releases held buttons and keys, and can request a keyframe with `keyframe: true` on the same ping, at most once every two seconds. Six and a half seconds without presentation or matching proof ends an established stream. A first frame has a separate 15-second timeout. A recent `encode_ms` sample measures native hardware encoder submission to its output callback. The connection details panel uses receiver counters for mean jitter-buffer and decode times, and browser frame metadata for compositor submission to expected display. These clocks and the ICE round-trip measurement are independent.

### `DesktopRestart`

`DesktopRestart` performs an in-place WebRTC ICE restart on an active media peer without tearing down capture or losing the slot. It takes `desktop_id` and a fresh ICE-restart `sdp` offer (1..65536 bytes), is serialized per slot (a concurrent restart fails with `conflict`), runs with the direct restart timeout, resets the control lease to twelve seconds on success, audits `desktop_restart` (or `desktop_restart_failed`), and returns `{"sdp": "<answer>"}`. On a media-only disconnect, both endpoints suspend ordinary input and allow 3.5 seconds for recovery, pausing/extending that disconnect grace and control lease while a `DesktopRestart` is in flight.

### `DesktopClose` and stop reasons

`DesktopClose` takes `desktop_id` and a fresh `operation_id` and can cancel a pending start. Its successful reply (`{}`) means the capture process has exited and the host can accept the next desktop session. On a media-only disconnect, both endpoints suspend ordinary input and allow 3.5 seconds for recovery (unless paused by an in-flight `DesktopRestart`). The host discards queued input and releases pressed keys and buttons. The control lease deadline still applies. A recovered viewer needs fresh frame evidence before sending new input. Closing, logout, screen lock, route teardown, and lease loss terminate capture and release pressed keys and mouse buttons.

When capture fails to start or stops due to a host condition, `DesktopOpen` (`conflict`) or subsequent active-slot RPCs (`forbidden`) may prefix the error message with `[reason:<code>]` where `code` is one of `locked`, `sleeping`, `perm_screen`, `perm_accessibility`, `stopped_on_host`, or `display_unavailable`. `desktop_closed` and `desktop_open_failed` audit records include `reason` when available. Local policy is rechecked continuously during the session. Local audit records contain the device ID and approved mode/metadata; input contents, clipboard text, and display pixels are excluded.

When media ends ahead of its control heartbeat, the viewer stops input and checks the original desktop ID for the host's stop reason. A close receipt is a cleanup barrier for a final status read. Only an exact archived normal end returns `forbidden` with `desktop session closed normally`. The older generic `desktop session is closed` can also mean the host lost the reason, so a current viewer requires manual reconnection to an older daemon after this response. A host stop, takeover, or unconfirmed termination requires an explicit new open. Transient failures allow up to four automatic opens. The budget resets after ten seconds of healthy playback or an explicit user restart.

## Input: `DesktopInput`

`DesktopInput` requires an active control session (`control: true`). It takes `desktop_id`, `sequence` (starts at one, strictly consecutive), `operation_id` (`<desktop_id>_<sequence>`), and `event`. Mouse coordinates `x` and `y` are normalized to `[0, 1]` within the currently captured display.

Event kinds (see `proto/rpc.schema.json` for exact wire bounds):
- `move`: pointer move (`x`, `y`).
- `down`, `up`: mouse button edge (`x`, `y`, `button`: `left`, `right`, or `middle`).
- `scroll`: pixel scroll wheel (`x`, `y`, `dx`, `dy` in `[-1500, 1500]`).
- `text`: Unicode text insertion (`text`, 1..4096 UTF-8 bytes).
- `key`: complete key press and release (`code`, `modifiers`, optional `text` up to 4096 bytes).
- `keydown`, `keyup`: split key edge events (`code`, `modifiers`, optional `text` up to 4096 bytes).
- `release`: releases all currently held mouse buttons and held keys on the host.

Key modifiers are a bitmask: Shift=1, Control=2, Option=4, Command=8 (`0..15`). For `keydown` and `keyup`, the host tracks held keycodes in a 256-bit mask and posts individual `CGEvent` down/up edges and modifier `kCGEventFlagsChanged` state (applied to subsequent keyboard, mouse, and scroll events) until `keyup` or `release`. Unicode text events are chunked in `<= 20` UTF-16 code units without splitting surrogate pairs. Holding a key emits repeated `keydown` events while held so macOS applications receive natural autorepeat without synthesizing premature `keyup` events; `keyup` clears the held bit and posts the release edge. Any `release` event, media pause, input-queue saturation, disconnect, or stream exit automatically releases every held mouse button and every held key in the mask so no modifier or key stays stuck on the Mac.

Successful input acknowledges admission into the local input queue. An input refused while the host media path is paused returns `backpressure` and consumes its sequence. A saturated host input queue also returns `backpressure`, discards pending input, and releases held keys and buttons. The viewer discards rejected events and sends `release` before resuming control on a fresh picture. Outcomes are never replayed across a disconnect. The UI coalesces queued moves and retains ordered button edges.

## Clipboard: `DesktopClipboardRead`, `DesktopClipboardWrite`

Both clipboard RPCs require an active P2P desktop session on the owning `desktop_id` with `control` permission enabled (`slot.control && policy.Control`) and an unlocked Mac (`PFUnlocked()`). Clipboard payloads are UTF-8 plain text capped at 192 KiB (`196608` bytes, with marshaled RPC JSON payloads bounded by `aead.MaxPlaintext`); values exceeding the limit fail with `too_large`. Clipboard contents are never written to daemon audit logs (audit events record only `device_id` and `bytes`).

- **`DesktopClipboardRead`**: takes `desktop_id`. Reads the Mac general pasteboard and returns `{"text": "..."}`, auditing `desktop_clipboard_read`.
- **`DesktopClipboardWrite`**: takes `desktop_id`, a fresh `operation_id`, and `text`. Deduplicates `operation_id` per desktop slot (up to 1,024 recent IDs; duplicates fail with `conflict`), writes the Mac general pasteboard, audits `desktop_clipboard_write`, and returns `{}`.

## Live display, quality, and audio switching: `DesktopSources`, `DesktopSelectSource`, `DesktopSetQuality`

Capture uses ScreenCaptureKit and hardware H.264. Quality presets bound the long edge and frame rate to:
- `balanced`: 1920 px / 60 fps
- `detail`: 2560 px / 30 fps
- `motion`: 1280 px / 60 fps

The sender honors rate-limited PLI/FIR keyframe requests, reduces bitrate on receiver loss or REMB, and recovers toward the selected preset ceiling as delivery improves. Optional system audio uses stereo Opus at 48 kHz with 20 ms packets.

Display selection, quality preset, and negotiated audio mute/unmute can be changed live on an active stream without closing or renegotiating the WebRTC session (changing access scope between view-only and control, or enabling audio on a stream opened with `audio: false`, still requires opening a new session):

- **`DesktopSources`**: takes empty params `{}`. Requires `view_desktop` (`unsupported` otherwise) and a live P2P session (`forbidden` on relay). Lists attached displays authorized for viewing as `{"sources": [{"id", "name", "width", "height", "primary", "active"}], "switchable": <bool>}` (`sources` is always a JSON array, never `null`). When the caller owns an active desktop stream, the currently captured display has `active: true`. Returns `unsupported` on hosts that do not support display enumeration.
- **`DesktopSelectSource`**: takes `desktop_id`, a fresh `operation_id`, and `source_id` (`^[A-Za-z0-9._:-]{1,128}$`). Requires an active owned P2P slot and checks `Policy.AllowsDisplay(source_id)` (failing closed with `forbidden` if the grant does not authorize that display). Serialized per slot with `DesktopSetQuality` (concurrent reconfigure or duplicate `operation_id` fails with `conflict`) with a 6-second timeout. Switches ScreenCaptureKit capture and input coordinate bounds to the selected display in place, resets the lease timer to 4 seconds, audits `desktop_select_source` (`device_id`, `source_id`), and returns `{"source_id", "display", "width", "height"}`. Host errors are normalized with `[reason:<code>]` when applicable (`display_unavailable`, `locked`, etc.).
- **`DesktopSetQuality`**: takes `desktop_id`, a fresh `operation_id`, and at least one of optional `quality` (`balanced`, `detail`, or `motion`) or optional `audio` (`boolean`). Requires an active owned P2P slot and shares per-slot serialization and `operation_id` deduplication with `DesktopSelectSource` (6-second timeout). Updates the encoder preset and/or toggles host system audio capture in place, resets the lease timer to 4 seconds, audits `desktop_set_quality` (`device_id`, `quality`, `audio`), and returns `{"quality", "audio"}`. Requesting `audio: true` when the session was opened with `audio: false` fails with `conflict` (`audio track not negotiated; reopen desktop with audio`).

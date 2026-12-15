# Pairfob origin observability

Mux and product events live in two places:

1. **Workers Logs** — structured `console.log` JSON (`kind: "pairfob"`) for enroll, pair-intent, client WebSocket open/close, abnormal daemon closes, bind, errors, late alarms, page class, and first-party beacons. The hosted configuration disables invocation logs. Do not put secrets on the path. `pair_ticket` is a query parameter, so do not log `req.url`. Production currently stores funnel events here (`observability.logs.persist`). `fwd` stays off the log stream because of volume.
2. **Workers Analytics Engine** dataset `pairfob` (binding `METRICS`) — durable SQL counters. Isolate `counters` on `GET /v2/admin/stats` are a per-isolate snapshot only. If `wrangler deploy` still returns `10089` after the account-level enable, attach `METRICS` with a settings PATCH that `inherit`s existing bindings and adds `{ type: "analytics_engine", name: "METRICS", dataset: "pairfob" }`.

`pairfob` does not phone home. `PAIRFOB_TRACE=1` stays on the user machine.

## Schema (`pairfob`)

| Field | Meaning |
| --- | --- |
| `index1` | `daemon_id` when the Worker already knows it; empty for anonymous pageviews and PWA beacons |
| `blob1` | event name |
| `blob2` | result (`ok`, `unpaired`, `rate_limited`, error code) |
| `blob3` | dimension (`daemon` / `client`, bind kind, page class, `qr` / `manual`) |
| `blob4` | extra token (`pwa_boot` phase, copy kind) |
| `blob5` | Worker `BUILD` |
| `double1` | count |
| `double2` | FWD payload bytes (length only) |
| `double3` | `alarm_late_ms` |

Labels are fail-closed: only `[A-Za-z0-9._:-]{1,64}`. `jg_` / `rt_` / `it_` / `pair_ticket` / `join_grant` / `reconnect_token` become `redacted`. Raw paths, pairing `s`, and FWD payload never go in blobs.

### Server events

The Worker emits every upgrade and close to Analytics Engine. When
`writeDataPoint` returns without throwing, daemon opens and routine daemon
closes (1000/1001 with empty, normal or closed reasons) skip a second copy in
Workers Logs. Missing bindings or synchronous write failures retain the
console fallback. Keep using Analytics Engine for totals. A successful call
does not guarantee ingestion or an unsampled record.

`daemon_registered` carries the authenticated connection's reported release
in `blob3` and sets `blob4` to `replaced` when it displaced another registered
socket. A sustained high replacement rate can indicate overlapping daemon
instances. Check restarts and shared identities before changing retry behavior.

`enroll`, `pair_intent`, `ws_open`, `ws_close`, `bind`, `fwd`, `alarm_late`, `error`, `page`

`page` dimensions: `home`, `home_zh`, `pair`, `docs`, `install`, `download`. Asset files are not counted.

`fwd` is flushed every 64 KiB or on close/alarm, never per frame.

### First-party beacons (`POST /v2/events`)

Same-origin browser POST, 60 / minute / IP. Body `{ v: 2, events: [{ name, result?, extra? }] }`, at most 8 events. Allowed names only:

`pwa_boot`, `pwa_pairing_start`, `pwa_pairing_result`, `pwa_resume`, `pwa_live`, `pwa_disconnect`, `pwa_terminal`, `pwa_agent_trace`, `pwa_settings`, `pwa_p2p`, `pwa_add_computer`, `site_copy`

The PWA groups events for up to three seconds from the first queued event.
Eight events, a hidden document or pagehide flush the batch immediately.
These events are best effort. Abrupt process termination can lose a pending batch.

Clients cannot emit `enroll` / `ws_open` / `error`.

## Query

### Persistent conversion counts

Apply D1 migration `0007_conversion.sql` before deploying the corresponding
Worker (`bunx wrangler d1 migrations apply pairfob --remote` from the Worker
directory). Apply `0008_activity_writes.sql` in the same ordered migration
sequence to remove the unused last-active index. The funnel counts all rows in
a single scan and still uses the same five-minute checkpoint interval. Each
checkpoint saves one [indexed row write](https://developers.cloudflare.com/d1/platform/pricing/).
If an external report requires a last-active range index, it can be restored
with `CREATE INDEX daemons_last_active ON daemons(last_active_at)`. Local
verification uses only the isolated test database.

`GET /v2/admin/funnel`, with the same `Authorization: Bearer` operator token
as `/v2/admin/stats`, returns `installed`, `paired`, `active_7d`,
`tracking_started_at`, `as_of`, definitions and activity resolution. Responses
are `no-store`; missing migration/database failures return 503, never zeroes.

- Installed means enrolled daemon identities, including revoked ones, not
  installer downloads, people or physical computers. Reset identity means a
  new registration.
- Paired means at least one observed daemon-confirmed authenticated phone
  session. The relay does not inspect encrypted pairing or RPC payloads.
- Active means relay-observed authenticated phone connection activity in the last seven days,
  including keepalives and encrypted frame traffic, not a human action. A
  daemon's unattended connection alone does not count. Switching to P2P closes
  the phone's relay connection, so activity during that direct-only period is
  not observed. A direct session lasting more than seven days without another
  relay connection can therefore be absent from active_7d. This endpoint does
  not claim to measure all direct usage.

`daemons.first_session_at` is the earliest **observed** authenticated connection
since tracking began. Existing identities have unknown original pairing dates;
the migration deliberately leaves them NULL until observed. Never backdate them
to `created_at`, or treat an old machine's first post-upgrade reconnect as its
actual first pairing. `last_active_at` checkpoints are throttled to five minutes
per daemon, including across DO hibernation. D1 failures leave the first
observation pending in DO storage; subsequent connection activity retries after
a short backoff. Until that succeeds, totals can lag. Watch
`conversion_write_failed` logs.

These are overall counts, not an installation-cohort conversion rate. For a
cohort, filter `created_at` to the same interval on both numerator and
denominator; exclude pre-tracking identities when measuring time to first use.
Persistent registration/activity records have no automatic expiry. Analytics
Engine's three-month events are a separate, potentially sampled source and
cannot reconstruct complete historical pairing times. See the public
[privacy explanation](https://pairfob.com/doc/privacy).

### Event queries

Analytics Engine SQL API (`POST /accounts/{account_id}/analytics_engine/sql`). Always filter on time. Use `SUM(_sample_interval)` rather than `COUNT(*)`.

```sql
SELECT
  blob1 AS event,
  blob2 AS result,
  SUM(_sample_interval * double1) AS n
FROM pairfob
WHERE timestamp >= NOW() - INTERVAL '1' DAY
GROUP BY blob1, blob2
ORDER BY n DESC
```

Pairing funnel:

```sql
SELECT blob3 AS method, blob2 AS result, SUM(_sample_interval * double1) AS n
FROM pairfob
WHERE timestamp >= NOW() - INTERVAL '7' DAY
  AND blob1 IN ('pwa_pairing_start', 'pwa_pairing_result', 'pwa_live')
GROUP BY blob3, blob2
```

Late alarms:

```sql
SELECT quantile(0.5)(double3) AS p50_ms, quantile(0.99)(double3) AS p99_ms
FROM pairfob
WHERE timestamp >= NOW() - INTERVAL '1' DAY
  AND blob1 = 'alarm_late'
  AND double3 > 0
```

Live sockets are **not** AE gauges. Sample them with `GET /v2/admin/stats` (up to 32 rooms) or by Durable Object `getWebSockets().length`.

## Runbook

### Legacy daemon heartbeat cost

With `LEGACY_DAEMON_HEARTBEAT=1`, an authenticated daemon reporting the old
hard-coded version `0.1.0` must send a valid zero-route envelope PING before
the room records a boolean hint in its SQLite-backed KV. The version alone
is ambiguous. The daemon switched to free protocol pings before it began
reporting its real release. Each daemon upgrade reads one hint. The first
matching PING sets it once, even across hibernation. No extra lookup is
needed per heartbeat. Registration with another version clears the hint.

The first link stays on its original path. On the next natural reconnect,
the room signals the entry Worker via the internal upgrade response. The
Worker proxies only these daemon links and waits for the room's successful
registration reply before answering zero-route PINGs. The varying eight-byte
counter must be echoed exactly, so a single static auto-response cannot
answer them. Phone checkpoints, other control frames and opaque forwards
still reach the room. The bridge propagates closes and errors in both
directions. Like protocol pings, a local PONG confirms transport to the
edge. It cannot establish that the room is responsive. Monitor successful
binds, client round trips and reconnects separately.

To compare equivalent UTC windows, restrict GraphQL to the deployed
`DaemonRoom` and `PairingIndex` namespace IDs. Use
`durableObjectsInvocationsAdaptiveGroups` grouped by `type` for HTTP,
alarms and RPC. Compare `hibernation` to sampled room frames as a cross-check
only. It includes lifecycle events. Upgrades may appear when they close.
Use [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
to estimate request units as HTTP including upgrades, plus alarms and RPC
sessions, plus incoming room messages divided by 20. Count each upgrade
once. Never add sampled frames and hibernation events together.

```sql
SELECT blob2 AS source, blob3 AS frame, SUM(_sample_interval * double1) AS messages,
       SUM(_sample_interval * double2) AS wire_bytes
FROM pairfob
WHERE timestamp >= NOW() - INTERVAL '1' DAY AND blob1 = 'relay_frame'
GROUP BY blob2, blob3
```

Exclude `edge_daemon` from incoming room messages. Its PINGs use
[Worker CPU but no per-message Worker requests](https://developers.cloudflare.com/workers/platform/pricing/).
Sum `daemon` and `edge_daemon` PINGs for total authenticated daemon heartbeats.
Check Worker CPU, storage rows, room duration, upgrade churn, replacement
closes and authentication failures alongside request units. A rise in
`heartbeat_hint_failed` warrants checking storage. Set
`LEGACY_DAEMON_HEARTBEAT=0` and redeploy to bypass the hint on new upgrades.
No schema rollback or client update is required.

From `workers/pairfob-origin`, run `bun run e2e:wrangler daemon-heartbeat`.
The accelerated test replays 3,456 sequential PINGs per link (24 hours at
25 seconds), checks each PONG and counts room messages on the initial
and subsequent link. One upgrade and one registration per idle link give
173.85 versus 1.05 estimated DO request units, excluding a matched test-only
nonzero-route probe. At 24 reconnects per day, even with every heartbeat
offloaded the same calculation gives 198 versus 25.2 units. Keep the
connection count and traffic mix in any extrapolation. Actual cost depends
on all namespaces, billing period, included usage and rounding.

### Compare cost and slow events separately

- Use `durableObjectsPeriodicGroups.sum.duration` (GB-s) for DO duration
  consumption. `activeTime` and `cpuTime` are microseconds. Scope the query to
  the intended namespace; account totals can include unrelated Workers.
- Compare complete windows using both GB-s/hour and GB-s per 1,000
  `hibernation` invocations. The latter controls for event volume, not changes
  in connection churn or message mix. Resource reductions are not the same as
  reductions in the total invoice.
- Reconcile recent-window minute sums with an independent total and a coarser
  grouping. Repeating an unchanged query is not proof that ingestion has
  settled: fixed-window queries have returned different totals with only a
  non-binding result limit changed, including an immediate A/B/A repeat.
  Retain conflicting responses and their capture times. A limit variant is a
  cross-check, not a guaranteed freshness mechanism or proof of caching.
- GraphQL invocation `wallTime` is in microseconds; Workers Logs
  `$workers.wallTimeMs` is in milliseconds. GraphQL sums already account for
  adaptive sampling: do not multiply them by `sampleInterval` again. A
  group's request count is not the count of requests equal to its maximum.
  Sampled maxima can miss unsampled long events; retain each group's sampling
  metadata when interpreting the tail.
- Keep message, close, alarm, and fetch outcomes separate. A canceled upgrade
  or closed WebSocket is not by itself an application exception. Entry Worker
  and DO errors can describe the same failed operation; do not add them as
  independent user failures.
  In particular, a fetch marked `canceled` can have successfully delivered its
  101 and exchanged messages before the WebSocket closed. That outcome alone
  does not prove the upgrade handoff failed. Correlate client handshake/frame
  evidence or explicit handoff instrumentation before attributing a slow burst
  to an unclaimed endpoint.
- Check both GraphQL and invocation logs before declaring slow events absent.
  Split log queries until `abr_level` is 1 and results do not hit the row
  limit; also check account ingestion sampling and quota status. An empty
  result from an unverified field or event-type filter is not evidence.
- Correlate by object, deployed version, and a surrounding time window before
  narrowing to seconds. The two sources can assign corresponding invocations
  to different seconds. Invocation log timestamps can be near completion;
  subtract `wallTimeMs` to estimate the start before matching a GraphQL bucket.
  If GraphQL wall time is long while logs are short, check the object's
  surrounding active time and a controlled client RTT. Do not treat either
  source alone as proof of user latency or billable time.

### Check the idle boundary before attributing a long tail

Cloudflare currently documents a [10-second idle wait before hibernation](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/).
An idle object eligible for hibernation does not incur duration charges during
that wait ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)).
This is a runtime policy, not a Pairfob timeout to tune.

For a long GraphQL event with a short invocation log, estimate its start from
the log, then add GraphQL wall time. Compare this endpoint with the last
activity before an idle gap, plus the documented hibernation delay. Include
intervening messages, fetches, alarms, and close events; a later activity can
extend the idle boundary. Keep sampling and unmatched events visible.

In the October 10 investigation, 19 of 20 consecutive long-tail buckets from
one room matched that boundary within 4 ms; the remaining residual was 65 ms.
A separate 60-second maximum matched a candidate invocation within 5 ms.
This strongly supports a lifecycle boundary in those metrics, but does not
prove the private metrics implementation or establish client latency. Check
subrequest response-body ownership as well as handler completion, and validate
any proposed cleanup with an isolated control before changing production.

The isolated PairingIndex response-body control reproduced this effect in two
runs: all eight pairing operations with unused bodies produced 19–20 second
GraphQL times, while consuming or canceling the bodies brought all sixteen
corresponding operations into agreement with invocation logs. All 114 WS
invocations were present with sampling interval 1 and no errors. This identifies
the unused body as the application trigger for this class of long tail; it
does not establish the internals of Cloudflare's private metrics observer.
The experiment did not show a comparable increase in billed active time.

`NamespaceIndexClient` cancels bodies it does not use, including unsuccessful
lookups. HTTP status remains authoritative: a cleanup error cannot turn an
already successful index mutation into a failure or trigger a retry. The
`index_response_cleanup_failed` warning exposes cleanup failures using only
the operation name and status. Successful lookups still consume their JSON.

### Validate canceled upgrade cleanup

Canceled upgrades close both local endpoints. Close calls returning does not
prove that the close handshake or hibernation has completed; check native
exceptions and active duration too. An endpoint already handed off in a
response must not be reclaimed by the DO's abort listener, since that can
close a healthy connection.

For a cancellation regression, use an isolated namespace and test both sides
of the handoff: cancellation before the DO returns its 101, and cancellation
after the outer Worker receives that 101 but before it delivers it to the
client. Include normal connections and successful delayed delivery as controls.
Record PONG correctness/RTT, execution logs, and periodic duration together.
Remove the isolated Worker and namespace after collecting their metrics.

### Abandoned alarm queues

For the five-second hello and fifteen-second DeviceHello deadlines, the
persisted WebSocket attachment holds the start time. The platform alarm
covers the earliest live socket or SQL deadline. Hibernation preserves the
attachment, and the handler sweeps all expired sockets even with zero SQL
rows. Old hello and resume rows drain in bounded batches. The SQL minimum is
cached within one room instance until the next queue mutation.

The platform still charges for alarm scheduling and invocations. The
`connection-cost.e2e.ts` test counts SQL cursor reads, writes and statements
after the schema upgrade. It excludes platform alarms, D1 and the optional
legacy heartbeat hint. Compare like-for-like registration and traffic mixes.

Compare SQL `alarms` row counts and oldest deadlines with actual alarm
invocations. A past timestamp returned by `getAlarm()` is not evidence that
the scheduler will still deliver it: platform retries are bounded. The store
only skips an unchanged alarm while its deadline is in the future; overdue
work is rearmed after the current time.

The queue has indexes on `at` and `(kind, ref)`. Each invocation drains at most
128 rows; socket-wide hello/resume sweeps run once per batch. Future rows and
established sockets survive historical backlog recovery. Do not delete the
queue directly. Pairing and unconsumed ticket expiry still depend on it.
Deletion matches the complete harvested row, since SQLite can reuse a row ID
while a TTL handler waits for a concurrent pairing refresh. An unchanged
deadline avoids SQL writes; a refreshed deadline updates the existing row
instead of deleting and rebuilding both indexes. Duplicate legacy references
still use the original replacement path to retain deduplication.

For remaining lifecycle failures, inspect native invocation exceptions. The
close handler replies even if cleanup fails and preserves the original cleanup
exception if the reply also fails. Production has no temporary per-object,
message or lifecycle tracing configuration.

### Operational actions

1. GB-s / connection jump: `rg "acceptWebSocket|server\\.accept\\(|setTimeout" workers/` and confirm `server.accept(` is absent from the bundle.
2. Emergency cost stop: kick daemons (`POST /v2/admin/daemons/:id/kick`).
3. Kick: `POST /v2/admin/daemons/:id/kick`.
4. Pair-intent `unpaired` vs `ok` is occupancy-safe: miss and slot mismatch share the same 404, and unpaired points must not leak `pair_loc`.
5. If invocation logs ever include a `pair_ticket` query, turn on query-string redaction in the dashboard (Workers Observability cannot redact path segments).

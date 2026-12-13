/// <reference types="@cloudflare/vitest-pool-workers" />
import { applyD1Migrations, env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, expect, inject, it } from "vitest";
import { ZERO_ROUTE, routeHex } from "../../src/crypto.ts";
import { HEARTBEAT_HEADER } from "../../src/constants.ts";
import { LIVE_DAEMON_SQL, SELECT_DAEMON_SQL, KICK_DAEMON_SQL, isLiveDaemon } from "../../src/d1.ts";
import { decode, Typ } from "../../src/envelope.ts";
import { encodeJSON, encodeRaw } from "../../src/frames.ts";
import type { DaemonRoom } from "../../src/room/room.ts";

beforeAll(() => applyD1Migrations(env.DB, inject("migrations")));

const origin = "https://pairfob.com";

async function fixture() {
  const daemon_id = "d_" + crypto.randomUUID().replaceAll("-", "").slice(0, 20);
  const reconnect_token = "rt_" + crypto.randomUUID().replaceAll("-", "");
  const response = await SELF.fetch(origin + "/v2/enroll", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ v: 2, daemon_id, reconnect_token }),
  });
  expect((await response.json() as { ok: boolean }).ok).toBe(true);
  const stub = env.DAEMON_ROOM.get(env.DAEMON_ROOM.idFromName(daemon_id));
  async function open(role = "daemon") {
    const res = await SELF.fetch(origin + "/v2/ws?role=" + role + "&daemon_id=" + daemon_id, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "pairfob.v2", [HEARTBEAT_HEADER]: "1" },
    });
    expect(res.status).toBe(101);
    expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("pairfob.v2");
    expect(res.headers.has(HEARTBEAT_HEADER)).toBe(false);
    const ws = res.webSocket!;
    ws.binaryType = "arraybuffer";
    ws.accept();
    return ws;
  }
  async function register(version = "0.1.0") {
    const ws = await open();
    const result = next(ws);
    ws.send(encodeJSON(Typ.HELLO_DAEMON, ZERO_ROUTE, { v: 2, op: "RegisterDaemon", daemon_id, reconnect_token, version }));
    expect((await result).typ).toBe(Typ.HELLO_DAEMON);
    return ws;
  }
  // Count actual inbound frames in the object, independently of sampled telemetry.
  async function countFrames() {
    const frames: number[] = [];
    await runInDurableObject(stub, (instance) => {
      (instance as DaemonRoom).core.deps.metrics!.frame = (_, typ) => { frames.push(typ); };
    });
    return frames;
  }
  return { daemon_id, open, register, countFrames, stub };
}

function next(ws: WebSocket) {
  return new Promise<ReturnType<typeof decode>>((resolve) => {
    ws.addEventListener("message", e => resolve(decode(new Uint8Array(e.data))), { once: true });
  });
}

function closed(ws: WebSocket) {
  return new Promise<CloseEvent>(resolve => ws.addEventListener("close", resolve, { once: true }));
}

async function heartbeats(ws: WebSocket, count: number) {
  const payload = new Uint8Array(8);
  for (let i = 1; i <= count; i++) {
    new DataView(payload.buffer).setBigUint64(0, BigInt(i));
    const reply = next(ws);
    ws.send(encodeRaw(Typ.PING, ZERO_ROUTE, payload));
    const pong = await reply;
    if (pong.typ !== Typ.PONG || routeHex(pong.routeId) !== routeHex(ZERO_ROUTE) ||
        pong.payload.length !== 8 || new DataView(pong.payload.buffer, pong.payload.byteOffset).getBigUint64(0) !== BigInt(i)) {
      throw new Error("bad heartbeat " + i);
    }
  }
}

it("replays a day of counter heartbeats through the room and then through a learned daemon bridge", async () => {
  const f = await fixture();
  const n = 86400 / 25;
  for (const expected of [n, 0]) {
    const frames = await f.countFrames();
    const ws = await f.register();
    await heartbeats(ws, n);
    // Nonzero routes always reach the room. The final PONG also fences the count.
    const reply = next(ws);
    ws.send(encodeRaw(Typ.PING, new Uint8Array(16).fill(1), new Uint8Array(8)));
    expect((await reply).routeId[0]).toBe(1);
    expect(frames.filter(t => t === Typ.PING)).toHaveLength(expected + 1);
    expect(frames[0]).toBe(Typ.HELLO_DAEMON);
    const close = closed(ws);
    ws.close(1000, "done");
    expect((await close).code).toBe(1000);
  }
}, 30_000);

async function disconnect(ws: WebSocket) {
  const done = closed(ws);
  ws.close(1000, "done");
  expect((await done).wasClean).toBe(true);
}

async function learnedRoom() {
  const f = await fixture();
  const initial = await f.register();
  await evictDurableObject(f.stub);
  await heartbeats(initial, 1);
  await disconnect(initial);
  await evictDurableObject(f.stub);
  return f;
}

it("survives hibernation, routes opaque traffic both ways, and keeps phone heartbeats in the DO", async () => {
  const f = await learnedRoom();
  const daemon = await f.register();
  await evictDurableObject(f.stub);
  const frames = await f.countFrames();
  await heartbeats(daemon, 2);
  const phone = await f.open("client");
  const bound = next(daemon);
  const attached = next(phone);
  phone.send(encodeJSON(Typ.HELLO_CLIENT, ZERO_ROUTE, { v: 2, protocol: 2 }));
  phone.send(encodeJSON(Typ.SESSION_ATTACH, ZERO_ROUTE, { v: 2, daemon_id: f.daemon_id }));
  const { routeId } = await bound;
  expect((await attached).routeId).toEqual(routeId);
  const established = next(phone);
  daemon.send(encodeJSON(Typ.SESSION_ESTABLISHED, routeId, { v: 2, route_id: routeHex(routeId) }));
  expect((await established).typ).toBe(Typ.SESSION_ESTABLISHED);
  await heartbeats(phone, 1);
  expect(frames.filter(t => t === Typ.PING)).toHaveLength(1);
  for (const [from, to] of [[phone, daemon], [daemon, phone]]) {
    const body = encodeRaw(Typ.PING, ZERO_ROUTE, new Uint8Array(8));
    const receipt = next(to);
    from.send(encodeRaw(Typ.FWD, routeId, body));
    expect(await receipt).toMatchObject({ typ: Typ.FWD, routeId, payload: body });
  }
  const gone = next(daemon);
  await disconnect(phone);
  expect(await gone).toMatchObject({ typ: Typ.ERROR, routeId });
  await disconnect(daemon);
});

it("preserves daemon replacement close reason and returns upgraded builds to pass-through", async () => {
  const f = await learnedRoom();
  const old = await f.register();
  const replaced = closed(old);
  const current = await f.register("v1.4.19");
  expect(await replaced).toMatchObject({ code: 1000, reason: "replaced" });
  await disconnect(current);
  const frames = await f.countFrames();
  const modern = await f.register("v1.4.19");
  await heartbeats(modern, 1);
  expect(frames).toEqual([Typ.HELLO_DAEMON, Typ.PING]);
  await disconnect(modern);
});

it("sends pre-auth pings, bad credentials and malformed heartbeats to the DO for validation", async () => {
  const f = await learnedRoom();
  const frames = await f.countFrames();
  const pending = await f.open();
  await heartbeats(pending, 1);
  const error = next(pending);
  const refused = closed(pending);
  pending.send(encodeJSON(Typ.HELLO_DAEMON, ZERO_ROUTE, {
    v: 2, op: "RegisterDaemon", daemon_id: f.daemon_id, reconnect_token: "rt_" + "00".repeat(16),
  }));
  expect((await error).typ).toBe(Typ.ERROR);
  expect((await refused).reason).toBe("bad_token");
  expect(frames).toEqual([Typ.PING, Typ.HELLO_DAEMON]);

  const daemon = await f.register();
  const bad = next(daemon);
  const ended = closed(daemon);
  const invalid = encodeRaw(Typ.PING, ZERO_ROUTE, new Uint8Array(8));
  invalid[3] = 1;
  daemon.send(invalid);
  expect((await bad).typ).toBe(Typ.ERROR);
  expect((await ended).reason).toBe("bad_frame");
});

it("keeps pairing over a learned link and never interprets a forwarded payload as PING", async () => {
  const f = await learnedRoom();
  const daemon = await f.register();
  const ref = crypto.randomUUID().replaceAll("-", "");
  const ack = next(daemon);
  daemon.send(encodeJSON(Typ.PAIR_OPEN, ZERO_ROUTE, {
    v: 2, op: "CreatePairing", daemon_id: f.daemon_id, pair_ref: ref, ttl_s: 180,
  }));
  expect((await ack).typ).toBe(Typ.PAIR_OPEN);
  const phone = await f.open("client");
  const paired = next(daemon);
  const accepted = next(phone);
  phone.send(encodeJSON(Typ.HELLO_CLIENT, ZERO_ROUTE, { v: 2, protocol: 2 }));
  phone.send(encodeJSON(Typ.PAIR_ATTACH, ZERO_ROUTE, { v: 2, pair_ref: ref }));
  const { routeId } = await paired;
  expect(await accepted).toMatchObject({ typ: Typ.PAIR_ATTACHED, routeId });
  await heartbeats(daemon, 1);
  const body = encodeRaw(Typ.PING, ZERO_ROUTE, new Uint8Array(8));
  const forwarded = next(daemon);
  phone.send(encodeRaw(Typ.FWD, ZERO_ROUTE, body));
  expect(await forwarded).toMatchObject({ typ: Typ.FWD, routeId, payload: body });
  const response = next(phone);
  daemon.send(encodeRaw(Typ.FWD, routeId, body));
  expect(await response).toMatchObject({ typ: Typ.FWD, routeId, payload: body });
  await disconnect(phone);
  await disconnect(daemon);
});

it("does not learn from the version alone or a pending socket's heartbeat", async () => {
  const f = await fixture();
  const pending = await f.open();
  await heartbeats(pending, 1);
  await disconnect(pending);
  await disconnect(await f.register());
  const frames = await f.countFrames();
  const daemon = await f.register();
  await heartbeats(daemon, 2);
  expect(frames).toEqual([Typ.HELLO_DAEMON, Typ.PING, Typ.PING]);
  await disconnect(daemon);
});

it("expires an unbound upgrade after eviction with only the persisted attachment and platform alarm", async () => {
  const f = await fixture();
  const ws = await f.open();
  const refused = closed(ws);
  const error = next(ws);
  await runInDurableObject(f.stub, async (_, ctx) => {
    const [pending] = ctx.getWebSockets();
    const att = pending.deserializeAttachment();
    expect(await ctx.storage.getAlarm()).toBe(att.created_ms + 5000);
    expect(ctx.storage.sql.exec("SELECT * FROM alarms WHERE kind='hello_5s'").toArray()).toEqual([]);
    pending.serializeAttachment({ ...att, created_ms: Date.now() - 6000 });
  });
  await evictDurableObject(f.stub);
  expect(await runDurableObjectAlarm(f.stub)).toBe(true);
  expect((await error).typ).toBe(Typ.ERROR);
  expect(await refused).toMatchObject({ code: 1000, reason: "unbound" });
});

it("checks revocation on each upgrade and returns only liveness from D1", async () => {
  const { daemon_id } = await fixture();
  const before = await env.DB.prepare(SELECT_DAEMON_SQL).bind(daemon_id).first();
  const live = await env.DB.prepare(LIVE_DAEMON_SQL).bind(daemon_id).first();
  expect(live).toEqual({ live: 1 });
  expect(JSON.stringify(live).length).toBeLessThan(JSON.stringify(before).length / 10);
  expect(await isLiveDaemon(env.DB, daemon_id)).toBe(true);
  await env.DB.prepare(KICK_DAEMON_SQL).bind(Date.now(), daemon_id).run();
  expect(await isLiveDaemon(env.DB, daemon_id)).toBe(false);
});

it("expires only the unfinished session after eviction at its DeviceHello deadline", async () => {
  const f = await fixture();
  const daemon = await f.register();
  const phone = await f.open("client");
  const bound = next(daemon);
  const attached = next(phone);
  phone.send(encodeJSON(Typ.HELLO_CLIENT, ZERO_ROUTE, { v: 2, protocol: 2 }));
  phone.send(encodeJSON(Typ.SESSION_ATTACH, ZERO_ROUTE, { v: 2, daemon_id: f.daemon_id }));
  const { routeId } = await bound;
  expect((await attached).routeId).toEqual(routeId);
  const refused = closed(phone);
  const error = next(daemon);
  await runInDurableObject(f.stub, async (_, ctx) => {
    const [pending] = ctx.getWebSockets("phone");
    const att = pending.deserializeAttachment();
    expect(await ctx.storage.getAlarm()).toBe(att.created_ms + 15000);
    expect(ctx.storage.sql.exec("SELECT * FROM alarms").toArray()).toEqual([]);
    pending.serializeAttachment({ ...att, created_ms: Date.now() - 16000 });
  });
  await evictDurableObject(f.stub);
  expect(await runDurableObjectAlarm(f.stub)).toBe(true);
  expect(await error).toMatchObject({ typ: Typ.ERROR, routeId });
  expect(await refused).toMatchObject({ code: 1000, reason: "timeout" });
  await heartbeats(daemon, 1);
  await disconnect(daemon);
});

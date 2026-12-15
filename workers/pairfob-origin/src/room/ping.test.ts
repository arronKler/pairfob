import { describe, expect, test } from "bun:test";
import { Typ } from "../envelope.ts";
import { encodeJSON, encodeRaw } from "../frames.ts";
import { ZERO_ROUTE } from "../crypto.ts";
import { onMessage } from "./ws.ts";
import { enrollDaemon, makeRoom } from "../testutil/make-room.ts";

describe("PING storage", () => {
  test("PING/PONG on an unattached phone does not touch SQL or platform alarms", async () => {
    const h = makeRoom();
    const acc = h.accept("phone");
    expect(acc.ok).toBe(true);
    const sql0 = h.store.stats.sql;
    const get0 = h.store.stats.getAlarm;
    const set0 = h.store.stats.setAlarm;
    const del0 = h.store.stats.deleteAlarm;
    await onMessage(h.core, acc.ws!, encodeRaw(Typ.PING, ZERO_ROUTE, new Uint8Array(8).fill(9)));
    expect(h.store.stats.sql).toBe(sql0);
    expect(h.store.stats.getAlarm).toBe(get0);
    expect(h.store.stats.setAlarm).toBe(set0);
    expect(h.store.stats.deleteAlarm).toBe(del0);
    expect(acc.ws!.sent.length).toBe(1);
    const pong = acc.ws!.sent[0];
    expect(pong[1]).toBe(Typ.PONG);
  });
});

test("learns once from the registered legacy socket, never from a routed heartbeat or version alone", async () => {
  const h = makeRoom();
  const changes: boolean[] = [];
  h.core.deps.legacyHeartbeat = value => changes.push(value);
  const { ws, token } = await enrollDaemon(h);
  const ping = encodeRaw(Typ.PING, ZERO_ROUTE, new Uint8Array(8));
  await onMessage(h.core, ws, ping);
  await onMessage(h.core, ws, encodeJSON(Typ.HELLO_DAEMON, ZERO_ROUTE, {
    v: 2, op: "RegisterDaemon", version: "0.1.0", daemon_id: h.core.daemonId, reconnect_token: token,
  }));
  await onMessage(h.core, ws, encodeRaw(Typ.PING, new Uint8Array(16).fill(1), new Uint8Array(8)));
  expect(changes).toEqual([]);
  const before = { ...h.store.stats };
  for (let i = 0; i < 3; i++) {
    h.core.rebuildMaps();
    await onMessage(h.core, ws, ping);
  }
  expect(changes).toEqual([true]);
  expect(h.store.stats).toEqual(before);
});

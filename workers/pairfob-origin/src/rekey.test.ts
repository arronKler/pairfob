import { beforeEach, describe, expect, test } from "bun:test";
import { sha256Hex } from "./crypto.ts";
import { LIMITS, resetLimits } from "./limits.ts";
import { handleRekey } from "./rekey.ts";
import { FakeD1 } from "./testutil/fake-d1.ts";
import { FakeRoomNamespace } from "./testutil/fake-ns.ts";
import { makeRoom, testEnv } from "./testutil/make-room.ts";

beforeEach(() => resetLimits());

describe("rekey", () => {
  test("Room is authoritative and D1 stores no reconnect hash", async () => {
    const daemonId = "d_" + "56".repeat(10);
    const grantId = "g_" + "56".repeat(8);
    const oldToken = "rt_" + "56".repeat(16);
    const newToken = "rt_" + "57".repeat(16);
    const oldHash = await sha256Hex(oldToken);
    const d1 = new FakeD1();
    d1.daemons.set(daemonId, {
      daemon_id: daemonId,
      grant_id: grantId,
      created_at: 1,
      kicked_at: null,
      enroll_ip_hash: null,
      quota_released_at: null,
    });
    const room = makeRoom(daemonId);
    room.core.enroll({ reconnect_hash: oldHash, grant_id: grantId });
    const rooms = new FakeRoomNamespace(() => room);
    const env = testEnv({ d1, rooms });
    const request = new Request("https://pairfob.com/v2/rekey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        v: 2,
        daemon_id: daemonId,
        reconnect_token: oldToken,
        new_reconnect_token: newToken,
      }),
    });
    const retryRequest = request.clone();

    const first = await handleRekey(request, env);
    expect(first.status).toBe(200);
    const body = await first.json() as { reconnect_token: string };
    expect(body.reconnect_token).toBe(newToken);
    expect(room.store.loadMeta()?.reconnect_hash).toBe(await sha256Hex(body.reconnect_token));
    expect("reconnect_hash" in (d1.daemons.get(daemonId) as unknown as Record<string, unknown>)).toBe(false);

    const retry = await handleRekey(retryRequest, env);
    expect(retry.status).toBe(200);
    expect((await retry.json() as { reconnect_token: string }).reconnect_token).toBe(newToken);
  });

  test("wrong active token is rejected by the Room", async () => {
    const daemonId = "d_" + "90".repeat(10);
    const grantId = "g_" + "90".repeat(8);
    const active = "rt_" + "90".repeat(16);
    const d1 = new FakeD1();
    d1.daemons.set(daemonId, {
      daemon_id: daemonId,
      grant_id: grantId,
      created_at: 1,
      kicked_at: null,
      enroll_ip_hash: null,
      quota_released_at: null,
    });
    const room = makeRoom(daemonId);
    room.core.enroll({ reconnect_hash: await sha256Hex(active), grant_id: grantId });
    const env = testEnv({ d1, rooms: new FakeRoomNamespace(() => room) });

    const res = await handleRekey(new Request("https://pairfob.com/v2/rekey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        v: 2,
        daemon_id: daemonId,
        reconnect_token: "rt_" + "aa".repeat(16),
        new_reconnect_token: "rt_" + "bb".repeat(16),
      }),
    }), env);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: { code: "bad_token" } });
  });

  test("per-IP rate limits rekey before touching D1 or DO", async () => {
    const d1 = new FakeD1();
    let d1Reads = 0;
    const origPrepare = d1.prepare.bind(d1);
    d1.prepare = (q: string) => {
      d1Reads++;
      return origPrepare(q);
    };
    const rooms = new FakeRoomNamespace((id) => makeRoom(id));
    const env = testEnv({ d1, rooms });
    const makeReq = () => new Request("https://pairfob.com/v2/rekey", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
      body: JSON.stringify({ v: 2, daemon_id: "bad" }),
    });

    for (let i = 0; i < LIMITS.rekeyIP.n; i++) {
      expect((await handleRekey(makeReq(), env, 1_000)).status).toBe(400);
    }
    const limited = await handleRekey(makeReq(), env, 1_000);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ ok: false, error: { code: "rate_limited" } });
    expect(d1Reads).toBe(0);
    expect(rooms.fetchLog).toEqual([]);
  });
});

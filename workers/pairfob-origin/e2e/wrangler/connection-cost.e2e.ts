/// <reference types="@cloudflare/vitest-pool-workers" />
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ZERO_ROUTE } from "../../src/crypto.ts";
import { Typ } from "../../src/envelope.ts";
import { encodeJSON } from "../../src/frames.ts";
import { CfStore } from "../../src/room/cf-store.ts";
import { RoomCore } from "../../src/room/core.ts";
import { armHello } from "../../src/room/alarms.ts";
import { onMessage } from "../../src/room/ws.ts";
import { enrollDaemon, makeRoom } from "../../src/testutil/make-room.ts";

it("keeps daemon hello deadlines on hibernating attachments without indexed SQL writes", async () => {
  const stub = env.DAEMON_ROOM.get(env.DAEMON_ROOM.idFromName(crypto.randomUUID()));
  const result = await runInDurableObject(stub, async (_, ctx) => {
    let writes = 0, reads = 0, queries = 0;
    const storage = {
      sql: { exec(query: string, ...args: (string | number | null)[]) {
        const cursor = ctx.storage.sql.exec(query, ...args);
        const rows = cursor.toArray();
        writes += cursor.rowsWritten;
        reads += cursor.rowsRead;
        queries++;
        return { toArray: () => rows };
      } },
      getAlarm: () => ctx.storage.getAlarm(),
      setAlarm: (at: number) => ctx.storage.setAlarm(at),
      deleteAlarm: () => ctx.storage.deleteAlarm(),
    } as unknown as DurableObjectStorage;
    new CfStore(storage).ensureSchema();
    writes = reads = queries = 0;
    for (let i = 0; i < 100; i++) {
      const h = makeRoom();
      const { ws, token } = await enrollDaemon(h);
      const store = new CfStore(storage);
      const room = new RoomCore({ ...h.core.deps, store, now: Date.now });
      const at = Date.now();
      ws.serializeAttachment({ ...room.att(ws)!, created_ms: at });
      room.reconnectHash = h.core.reconnectHash;
      await armHello(room, at);
      await armHello(room, at);
      if (await ctx.storage.getAlarm() !== at + 5000) throw new Error("missing deadline");
      await onMessage(room, ws, encodeJSON(Typ.HELLO_DAEMON, ZERO_ROUTE, {
        v: 2, op: "RegisterDaemon", daemon_id: room.daemonId, reconnect_token: token,
      }));
      if (room.daemon !== ws || await ctx.storage.getAlarm() !== null) throw new Error("registration");
      room.onClose(ws);
      await room.settleClosedSocket(ws);
    }
    return { writes, reads, queries };
  });
  expect(result.writes).toBe(0);
  expect(result.reads).toBeLessThanOrEqual(300);
  expect(result.queries).toBeLessThanOrEqual(400);
});

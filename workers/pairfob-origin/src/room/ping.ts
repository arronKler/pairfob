import { HELLO_GRACE_MS, RESUME_MS } from "../constants.ts";
import { hexToBytes, isZeroRoute } from "../crypto.ts";
import { Typ, type Frame } from "../envelope.ts";
import { encodeRaw, reject, sendErr } from "../frames.ts";
import type { RoomCore } from "./core.ts";
import type { RoomSocket } from "./types.ts";

/** PING does not renew ResumeHello. Authenticated phone activity is checkpointed separately. */
export function handlePing(room: RoomCore, ws: RoomSocket, frame: Frame): void {
  const att = room.att(ws);
  const now = room.now();
  if (att) {
    if (att.role === "phone" && att.mode === "hello" && att.kind === "none" && att.hello_at_ms && now - att.hello_at_ms >= HELLO_GRACE_MS) {
      sendErr(ws, "unbound", "5s attach timeout");
      ws.close(1000, "unbound");
      return;
    }
    if (att.kind === "resumehello" && now - att.created_ms >= RESUME_MS) {
      const rid = att.route_id ? hexToBytes(att.route_id) : undefined;
      sendErr(ws, "timeout", "15s DeviceHello timeout", rid ? { routeId: rid } : undefined);
      ws.close(1000, "timeout");
      return;
    }
  }
  if (frame.payload.length !== 8) {
    reject(ws, "unbound", "PING payload must be exactly 8 bytes");
    return;
  }
  ws.send(encodeRaw(Typ.PONG, frame.routeId, frame.payload));
  if (att?.heartbeat === "probe" && room.daemon === ws && isZeroRoute(frame.routeId) && room.deps.legacyHeartbeat) {
    room.deps.legacyHeartbeat(true);
    delete att.heartbeat;
    room.writeAtt(ws, att);
  }
  if (att?.role === "phone" && att.kind === "established" && room.daemon) room.deps.activity?.(now);
}

export function handlePong(ws: RoomSocket, frame: Frame): void {
  if (frame.payload.length !== 8) {
    reject(ws, "unbound", "PONG payload must be exactly 8 bytes");
  }
}

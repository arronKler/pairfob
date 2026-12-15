import { HELLO_GRACE_MS, PAIR_CONFIRM_MS, PAIR_FIRST_MS, RESUME_MS } from "../constants.ts";
import { TeardownNotifications } from "./teardown-notifications.ts";
import { isRegisteredDaemon } from "./attachment.ts";
import type { RoomCore } from "./core.ts";
import type { AlarmKind, RoomSocket } from "./types.ts";

// These deadlines belong to individual sockets. Attachments survive eviction,
// and retirement or a transition to Established cancels the corresponding work.
type SocketDeadline = { ws: RoomSocket; deadline: number; kind: "hello_5s" | "resume_15s" };

function socketDeadlines(room: RoomCore, closed?: RoomSocket): SocketDeadline[] {
  const pending: SocketDeadline[] = [];
  for (const ws of room.sockets()) {
    if (ws === closed) continue;
    const a = room.att(ws);
    if (!a || a.retired) continue;
    if (a.kind === "resumehello") {
      pending.push({ ws, deadline: a.created_ms + RESUME_MS, kind: "resume_15s" });
    } else if (a.mode === "hello" && a.kind === "none" && !isRegisteredDaemon(a)) {
      const started = a.hello_at_ms || a.created_ms;
      if (started) pending.push({ ws, deadline: started + HELLO_GRACE_MS, kind: "hello_5s" });
    }
  }
  return pending;
}

// Hibernating attachments already hold the authoritative handshake deadlines.
// The platform alarm must cover them even when an unrelated SQL task changes.
export async function syncHeapAlarm(room: RoomCore, candidate?: number, closed?: RoomSocket): Promise<void> {
  let next = room.store.minAlarmAt();
  if (candidate !== undefined && (next === null || candidate < next)) next = candidate;
  for (const { deadline } of socketDeadlines(room, closed)) {
    if (next === null || deadline < next) next = deadline;
  }
  await room.store.setAlarmIfChanged(next);
}

export async function schedule(room: RoomCore, kind: AlarmKind, ref: string, at: number): Promise<void> {
  room.store.upsertAlarm(kind, ref, at);
  await syncHeapAlarm(room);
}

export async function clearKindRef(room: RoomCore, kind: AlarmKind, ref: string): Promise<void> {
  room.store.deleteAlarmsByKindRef(kind, ref);
  await syncHeapAlarm(room);
}

export async function harvestDue(room: RoomCore): Promise<TeardownNotifications> {
  const notifications = new TeardownNotifications();
  const now = room.now();
  const due = room.store.dueAlarms(now);
  closeExpiredSockets(room, now, notifications);
  for (const row of due) {
    if (row.kind === "hello_5s" || row.kind === "resume_15s") {
      // Drain pre-upgrade rows in bounded batches. Live sockets were swept above.
      continue;
    }
    room.noteAlarmLate(Math.max(0, now - row.at));
    await applyAlarm(room, row.kind, row.ref, notifications);
  }
  if (due.length) room.store.deleteAlarmRows(due);
  room.store.expireTickets(now);
  return notifications;
}

async function applyAlarm(room: RoomCore, kind: AlarmKind, ref: string, notifications: TeardownNotifications): Promise<void> {
  switch (kind) {
    case "pair_first_15s":
    case "pair_confirm_30s":
      timeoutPairing(room, ref, "pair_timeout", kind === "pair_first_15s" ? "pairing handshake did not start" : "pairing proof did not arrive", notifications);
      return;
    case "pair_ttl":
      await room.withPairingLock(() => expireSlot(room, ref, notifications));
      return;
    case "ticket_15s":
      // Ticket expiry is swept once after the entire due-alarm batch.
      return;
  }
}

function closeExpiredSockets(room: RoomCore, now: number, notifications: TeardownNotifications): void {
  let firstHello: number | undefined;
  for (const { ws, deadline, kind } of socketDeadlines(room)) {
    if (deadline > now) continue;
    if (kind === "resume_15s") {
      room.noteAlarmLate(now - deadline);
      room.closeBind(ws, "timeout", "15s DeviceHello timeout", true, notifications);
    } else {
      firstHello = Math.min(firstHello ?? deadline, deadline);
      notifications.error(ws, "unbound", "5s attach timeout");
      notifications.close(ws, 1000, "unbound");
    }
  }
  if (firstHello !== undefined) room.noteAlarmLate(now - firstHello);
}

function timeoutPairing(room: RoomCore, routeHex: string, code: string, message: string, notifications: TeardownNotifications): void {
  const ws = room.findByRoute(routeHex);
  if (!ws) return;
  const a = room.att(ws);
  if (a?.kind !== "pairing") return;
  room.closeBind(ws, code, message, true, notifications);
}

async function expireSlot(room: RoomCore, pairRef: string, notifications: TeardownNotifications): Promise<void> {
  const slot = room.store.loadSlot();
  if (!slot || slot.pair_ref !== pairRef || slot.deadline > room.now()) return;
  for (const ws of room.sockets()) {
    const a = room.att(ws);
    if (a?.kind === "pairing" && a.pair_ref === pairRef) {
      room.closeBind(ws, "unpaired", "pairing slot expired", true, notifications);
    }
  }
  if (room.daemon) notifications.error(room.daemon, "pairing_expired", "pairing slot expired", { pairRef });
  const loc = slot.pair_loc;
  room.store.deleteSlot();
  await room.index()?.remove(loc, { daemon_id: room.daemonId, pair_ref: slot.pair_ref });
}

export async function armHello(room: RoomCore, helloAt: number): Promise<void> {
  // The caller's socket may not be accepted yet, so its deadline is part of the
  // candidate set alongside every socket already waiting in the room.
  await syncHeapAlarm(room, helloAt + HELLO_GRACE_MS);
}

export async function armPairFirst(room: RoomCore, routeHex: string, created: number): Promise<void> {
  await schedule(room, "pair_first_15s", routeHex, created + PAIR_FIRST_MS);
}

export async function advancePairFrames(room: RoomCore, routeHex: string, frames: number, slotDeadline: number): Promise<void> {
  if (frames === 1) {
    await schedule(room, "pair_confirm_30s", routeHex, room.now() + PAIR_CONFIRM_MS);
    room.store.deleteAlarmsByKindRef("pair_first_15s", routeHex);
    await syncHeapAlarm(room);
  } else if (frames === 2) {
    room.store.deleteAlarmsByKindRef("pair_first_15s", routeHex);
    room.store.deleteAlarmsByKindRef("pair_confirm_30s", routeHex);
    const remaining = Math.max(1000, slotDeadline - room.now());
    await schedule(room, "pair_confirm_30s", routeHex, room.now() + remaining);
  }
}

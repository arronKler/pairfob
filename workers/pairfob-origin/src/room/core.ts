import { DAEMON_ID_RE, FWD_FLUSH_BYTES, HELLO_GRACE_MS, RESUME_MS, TICKET_MS, TICKET_RE } from "../constants.ts";
import { bytesToHex, sha256Hex, timingSafeEqual } from "../crypto.ts";
import { Typ } from "../envelope.ts";
import { encodeJSON } from "../frames.ts";
import { harvestDue, syncHeapAlarm } from "./alarms.ts";
import { isRegisteredDaemon, needsConstructorSql, newAttachment, readAttachment, type Attachment } from "./attachment.ts";
import type { PairIndexClient, RoomDeps, RoomSocket, RoomStore } from "./types.ts";
import { TeardownNotifications } from "./teardown-notifications.ts";

export interface UpgradeOk {
  ok: true;
  attachment: Attachment;
  tags: string[];
}

export interface UpgradeFail {
  ok: false;
}

interface RouteTarget {
  socket: RoomSocket;
  routeId: Uint8Array;
  established: boolean;
}

export class RoomCore {
  readonly deps: RoomDeps;
  daemon: RoomSocket | null = null;
  reconnectHash = "";
  grantId = "";
  enrolled = false;
  fwdBytes = 0;
  fwdSinceWrite = 0;
  closeCount = 0;
  alarmLateMaxMs = 0;
  alarmLateCount = 0;
  private pairingTail: Promise<void> = Promise.resolve();
  /** Ephemeral hot-path index; WebSocket attachments remain the hibernation authority. */
  private readonly routes = new Map<string, RouteTarget>();

  constructor(deps: RoomDeps) {
    this.deps = deps;
  }

  get store(): RoomStore {
    return this.deps.store;
  }

  get daemonId(): string {
    return this.deps.daemonId;
  }

  now(): number {
    return this.deps.now();
  }

  random(n: number): Uint8Array {
    return this.deps.randomBytes(n);
  }

  async withPairingLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.pairingTail;
    let release!: () => void;
    this.pairingTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  sockets(): RoomSocket[] {
    return this.deps.sockets();
  }

  index(): PairIndexClient | undefined {
    return this.deps.index;
  }

  att(ws: RoomSocket): Attachment | null {
    return readAttachment(ws.deserializeAttachment());
  }

  writeAtt(ws: RoomSocket, att: Attachment): void {
    const previous = this.att(ws);
    if (previous?.route_id) this.routes.delete(previous.route_id);
    ws.serializeAttachment(att);
    if (att.route_id) this.rememberRoute(att.route_id, ws, att.kind);
  }

  deleteBind(routeId: string): void {
    this.routes.delete(routeId);
  }

  rebuildMaps(): void {
    this.routes.clear();
    const daemons: RoomSocket[] = [];
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (isRegisteredDaemon(a)) daemons.push(ws);
      if (a?.route_id) this.rememberRoute(a.route_id, ws, a.kind);
    }
    this.daemon = this.retainNewestDaemon(daemons);
  }

  /** Hibernation can leave more than one registered daemon socket. FWD must hit the newest. */
  retainNewestDaemon(daemons: RoomSocket[]): RoomSocket | null {
    if (daemons.length === 0) return null;
    let live = daemons[0];
    let liveHello = this.att(live)?.hello_at_ms ?? 0;
    for (let i = 1; i < daemons.length; i++) {
      const hello = this.att(daemons[i])?.hello_at_ms ?? 0;
      if (hello >= liveHello) {
        live = daemons[i];
        liveHello = hello;
      }
    }
    const notifications = new TeardownNotifications();
    for (const ws of daemons) {
      if (ws === live) continue;
      notifications.close(ws, 1000, "replaced");
    }
    notifications.finish();
    return live;
  }

  coldStart(): void {
    this.rebuildMaps();
    const atts: Attachment[] = [];
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (a) atts.push(a);
    }
    if (!needsConstructorSql(atts)) return;
    this.harvestControl();
  }

  harvestControl(): void {
    const meta = this.store.loadMeta();
    if (meta) {
      this.enrolled = true;
      this.reconnectHash = meta.reconnect_hash;
      this.grantId = meta.grant_id;
    }
  }

  enroll(body: { reconnect_hash: string; grant_id: string }): { ok: boolean } {
    const existing = this.store.loadMeta();
    if (existing) {
      if (timingSafeEqual(existing.reconnect_hash, body.reconnect_hash) && existing.grant_id === body.grant_id) {
        this.enrolled = true;
        this.reconnectHash = existing.reconnect_hash;
        this.grantId = existing.grant_id;
        return { ok: true };
      }
      return { ok: false };
    }
    this.store.putMeta({
      daemon_id: this.daemonId,
      reconnect_hash: body.reconnect_hash,
      grant_id: body.grant_id,
      created_at: this.now(),
    });
    this.enrolled = true;
    this.reconnectHash = body.reconnect_hash;
    this.grantId = body.grant_id;
    return { ok: true };
  }

  verifyEnroll(reconnectHash: string, grantId: string): { ok: boolean } {
    const meta = this.store.loadMeta();
    return {
      ok: meta != null && meta.grant_id === grantId && timingSafeEqual(meta.reconnect_hash, reconnectHash),
    };
  }

  abortEnroll(reconnectHash: string, grantId: string): { ok: boolean } {
    const meta = this.store.loadMeta();
    if (!meta || meta.grant_id !== grantId || !timingSafeEqual(meta.reconnect_hash, reconnectHash)) {
      return { ok: false };
    }
    this.kick();
    this.store.deleteMeta();
    this.enrolled = false;
    this.grantId = "";
    return { ok: true };
  }

  rekey(oldHash: string, newHash: string): { ok: boolean } {
    const meta = this.store.loadMeta();
    if (!meta || meta.reconnect_hash === "") return { ok: false };
    if (timingSafeEqual(meta.reconnect_hash, newHash)) return { ok: true };
    if (!timingSafeEqual(meta.reconnect_hash, oldHash)) return { ok: false };
    this.store.setReconnectHash(newHash);
    this.reconnectHash = newHash;
    return { ok: true };
  }

  kick(): void {
    this.store.clearReconnectHash();
    this.reconnectHash = "";
    const notifications = new TeardownNotifications();
    this.dropDaemon("kicked", notifications);
    for (const ws of this.sockets()) {
      notifications.close(ws, 1000, "kicked");
    }
    this.daemon = null;
    try {
      notifications.finish();
    } finally {
      this.runBackground(syncHeapAlarm(this));
    }
  }

  async issueTicket(pairLoc: string): Promise<{ ok: true; pair_ticket: string; pair_ref: string } | { ok: false }> {
    const slot = this.store.loadSlot();
    const now = this.now();
    if (!slot || slot.pair_loc !== pairLoc || slot.deadline <= now) return { ok: false };
    const pair_ticket = bytesToHex(this.random(16));
    this.store.insertTicket({ ticket: pair_ticket, pair_ref: slot.pair_ref, deadline: now + TICKET_MS });
    this.store.upsertAlarm("ticket_15s", pair_ticket, now + TICKET_MS);
    await syncHeapAlarm(this);
    return { ok: true, pair_ticket, pair_ref: slot.pair_ref };
  }

  consumeUpgrade(params: URLSearchParams, role: string): UpgradeOk | UpgradeFail {
    const ticket = params.get("pair_ticket");
    if (ticket !== null && ticket !== "") {
      if (!TICKET_RE.test(ticket) || role !== "client") return { ok: false };
      const row = this.store.consumeTicket(ticket, this.now());
      if (!row) return { ok: false };
      // The upgrade arms the next deadline after consuming the ticket. Its
      // old expiry would only wake the room to delete an absent ticket.
      this.store.deleteAlarmsByKindRef("ticket_15s", ticket);
    }
    const att = newAttachment(role === "daemon" ? "daemon" : "phone", this.now());
    return { ok: true, attachment: att, tags: [att.role, att.kind] };
  }

  attachSocket(_ws: RoomSocket): void {
    this.rebuildMaps();
  }

  dropDaemon(reason: string, pending?: TeardownNotifications): void {
    const daemon = this.daemon;
    const notifications = pending ?? new TeardownNotifications();
    this.daemon = null;
    if (daemon) {
      const att = this.att(daemon);
      if (att) this.writeAtt(daemon, { ...att, hello_at_ms: 0 });
    }
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (!a || a.role === "daemon") continue;
      notifications.error(ws, "daemon_offline", "daemon websocket gone");
      notifications.close(ws, 1000, "daemon_offline");
      this.releaseBind(ws, a);
    }
    this.discardPairSlot();
    this.daemon = null;
    if (daemon && reason === "replaced") {
      notifications.close(daemon, 1000, "replaced");
    }
    void reason;
    if (!pending) notifications.finish();
  }

  private runBackground(promise: Promise<unknown>): void {
    if (this.deps.waitUntil) {
      this.deps.waitUntil(promise);
    } else {
      void promise.catch(() => {});
    }
  }

  private discardPairSlot(): void {
    const slot = this.store.loadSlot();
    if (!slot) return;
    this.store.deleteSlot();
    this.store.deleteAlarmsByKindRef("pair_ttl", slot.pair_ref);
    const removal = this.index()?.remove(slot.pair_loc, { daemon_id: this.daemonId, pair_ref: slot.pair_ref });
    if (removal) this.runBackground(removal);
  }

  notifyReplaced(): void {
    const id = this.daemonId;
    const notifications = new TeardownNotifications();
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (!a || a.role === "daemon") continue;
      const rid = a.route_id ? hexToRoute(a.route_id) : new Uint8Array(16);
      notifications.send(ws, encodeJSON(Typ.DAEMON_REPLACED, rid, { v: 2, daemon_id: id }));
      notifications.close(ws, 1000, "replaced");
      this.releaseBind(ws, a);
    }
    this.discardPairSlot();
    notifications.finish();
  }

  noteFwd(bytes: number): void {
    if (bytes <= 0) return;
    this.fwdBytes += bytes;
    this.fwdSinceWrite += bytes;
    if (this.fwdSinceWrite >= FWD_FLUSH_BYTES) {
      this.deps.metrics?.fwd(this.fwdSinceWrite);
      this.fwdSinceWrite = 0;
    }
  }

  flushFwd(): void {
    if (this.fwdSinceWrite <= 0) return;
    this.deps.metrics?.fwd(this.fwdSinceWrite);
    this.fwdSinceWrite = 0;
  }

  noteBind(kind: string): void {
    this.deps.metrics?.bind(kind);
  }

  noteReject(code: string, role: string): void {
    this.deps.metrics?.reject(code, role);
  }

  closeBind(ws: RoomSocket, code: string, message: string, notifyDaemon = true, notifications?: TeardownNotifications): void {
    const sends = notifications ?? new TeardownNotifications();
    const a = this.att(ws);
    const rid = a?.route_id ? hexToRoute(a.route_id) : undefined;
    sends.error(ws, code, message, rid ? { routeId: rid, pairRef: a?.pair_ref || undefined } : undefined);
    if (notifyDaemon && this.daemon && rid) {
      sends.error(this.daemon, code, message, { routeId: rid, pairRef: a?.pair_ref || undefined });
    }
    if (a) this.releaseBind(ws, a);
    sends.close(ws, 1000, code);
    if (!notifications) sends.finish();
  }

  releaseBind(ws: RoomSocket, att: Attachment): void {
    if (!att.route_id) return;
    if (att.kind === "pairing") {
      this.store.deleteAlarmsByKindRef("pair_first_15s", att.route_id);
      this.store.deleteAlarmsByKindRef("pair_confirm_30s", att.route_id);
    }
    this.deleteBind(att.route_id);
    this.writeAtt(ws, { ...att, kind: "none", route_id: "" });
  }

  noteAlarmLate(ms: number): void {
    this.alarmLateCount++;
    if (ms > this.alarmLateMaxMs) this.alarmLateMaxMs = ms;
    this.deps.metrics?.alarmLate(ms);
  }

  countKinds(): { est: number; resume: number; pairing: number } {
    let est = 0;
    let resume = 0;
    let pairing = 0;
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (!a || a.role !== "phone") continue;
      if (a.kind === "established") est++;
      else if (a.kind === "resumehello") resume++;
      else if (a.kind === "pairing") pairing++;
    }
    return { est, resume, pairing };
  }

  countPendingHellos(): number {
    let pending = 0;
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (!a || a.mode !== "hello" || a.kind !== "none") continue;
      if (isRegisteredDaemon(a)) continue;
      pending++;
    }
    return pending;
  }

  lruResume(): RoomSocket | null {
    let best: RoomSocket | null = null;
    let bestMs = Infinity;
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (a?.kind !== "resumehello") continue;
      if (a.created_ms < bestMs) {
        bestMs = a.created_ms;
        best = ws;
      }
    }
    return best;
  }

  findByRoute(hex: string): RoomSocket | null {
    return this.routes.get(hex)?.socket ?? null;
  }

  routeBytes(hex: string): Uint8Array {
    return this.routes.get(hex)?.routeId ?? hexToRoute(hex);
  }

  routeIsEstablished(hex: string): boolean {
    return this.routes.get(hex)?.established === true;
  }

  private rememberRoute(hex: string, ws: RoomSocket, kind: Attachment["kind"]): void {
    this.routes.set(hex, { socket: ws, routeId: hexToRoute(hex), established: kind === "established" });
  }

  onClose(ws: RoomSocket, reason = "closed", wsCode?: number): void {
    this.closeCount++;
    const a = this.att(ws);
    if (a && !a.retired) ws.serializeAttachment({ ...a, retired: true });
    const kind = a?.kind && a.kind !== "none" ? a.kind : a?.role || "none";
    this.flushFwd();
    this.deps.metrics?.close(reason || "closed", kind,
      a ? Math.max(0, this.now() - a.created_ms) : undefined, wsCode);
    if (a?.role === "daemon" && this.daemon === ws) {
      this.dropDaemon("closed");
      return;
    }
    // A delayed close for a replaced daemon must never tear down its successor.
    if (a?.role === "daemon") return;
    const notifications = new TeardownNotifications();
    if (a?.route_id) {
      if (this.daemon) {
        notifications.error(this.daemon, "unpaired", "client websocket gone", { routeId: hexToRoute(a.route_id) });
      }
      this.releaseBind(ws, a);
    }
    if (a?.kind === "pairing") {
      /* slot remains until ttl; bind occupancy released via attachment gone */
    }
    this.rebuildMaps();
    notifications.finish();
  }

  /** A disconnected socket cannot owe a handshake timeout. Other deadlines stay armed. */
  settleClosedSocket(ws: RoomSocket): Promise<void> {
    this.store.ensureSchema();
    return syncHeapAlarm(this, undefined, ws);
  }

  async alarm(): Promise<void> {
    const notifications = await harvestDue(this);
    this.flushFwd();
    await syncHeapAlarm(this);
    notifications.finish();
  }

  loadReconnectHash(): string {
    if (this.reconnectHash) return this.reconnectHash;
    const meta = this.store.loadMeta();
    if (meta) {
      this.reconnectHash = meta.reconnect_hash;
      this.grantId = meta.grant_id;
      this.enrolled = true;
    }
    return this.reconnectHash;
  }
}

export function hexToRoute(hex: string): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function hashToken(token: string): Promise<string> {
  return sha256Hex(token);
}

export function assertDaemonId(id: string): boolean {
  return DAEMON_ID_RE.test(id);
}

export function helloDeadline(att: Attachment): number {
  return att.hello_at_ms + HELLO_GRACE_MS;
}

export function resumeDeadline(att: Attachment): number {
  return att.created_ms + RESUME_MS;
}

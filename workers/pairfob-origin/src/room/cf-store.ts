import { ROOM_DDL } from "./schema.ts";
import type { AlarmKind, AlarmRow, BindRow, MetaRow, PairSlot, RoomStore, StoreStats, TicketRow } from "./types.ts";

interface SqlExec {
  exec<T = Record<string, unknown>>(query: string, ...binds: unknown[]): {
    toArray(): T[];
    rowsWritten: number;
  };
}

export class CfStore implements RoomStore {
  readonly stats: StoreStats = { sql: 0, getAlarm: 0, setAlarm: 0, deleteAlarm: 0 };
  private schemed = false;
  // One store owns the room's SQL queue. Invalidate before every mutation,
  // including partial failures. Socket deadlines are always evaluated live.
  private earliest: number | null | undefined;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly now: () => number = Date.now,
  ) {}

  private get sql(): SqlExec {
    return this.storage.sql;
  }

  private exec<T = Record<string, unknown>>(query: string, ...binds: unknown[]): {
    toArray(): T[];
    rowsWritten: number;
  } {
    this.stats.sql++;
    return this.sql.exec<T>(query, ...binds);
  }

  async getAlarm(): Promise<number | null> {
    this.stats.getAlarm++;
    const v = await this.storage.getAlarm();
    return v ?? null;
  }

  async setAlarm(at: number): Promise<void> {
    this.stats.setAlarm++;
    await this.storage.setAlarm(at);
  }

  async deleteAlarm(): Promise<void> {
    this.stats.deleteAlarm++;
    await this.storage.deleteAlarm();
  }

  async setAlarmIfChanged(nextAt: number | null): Promise<void> {
    const cur = await this.getAlarm();
    if (nextAt === null) {
      if (cur != null) await this.deleteAlarm();
      return;
    }
    const now = this.now();
    // A past timestamp can survive exhausted platform retries. Equality is
    // only evidence of a useful alarm while it is still in the future.
    if (cur === nextAt && nextAt > now) return;
    const scheduled = Math.max(nextAt, now + 1);
    await this.setAlarm(scheduled);
  }

  ensureSchema(): void {
    if (this.schemed) return;
    // Version 1 predated the alarm indexes. Mark the complete schema only
    // after installing both, then avoid replaying DDL on each wake.
    this.exec(ROOM_DDL[0]);
    const ready = this.exec("SELECT id FROM _sql_schema_migrations WHERE id = 2").toArray();
    if (!ready.length) {
      for (const stmt of ROOM_DDL.slice(1)) this.exec(stmt);
      this.exec("INSERT INTO _sql_schema_migrations (id, applied_at) VALUES (2, ?)", this.now());
    }
    this.schemed = true;
  }

  loadMeta(): MetaRow | null {
    this.ensureSchema();
    const rows = this.exec<MetaRow>("SELECT daemon_id, reconnect_hash, grant_id, created_at FROM meta LIMIT 1").toArray();
    return rows[0] ?? null;
  }

  putMeta(row: MetaRow): void {
    this.ensureSchema();
    this.exec("DELETE FROM meta");
    this.exec(
      "INSERT INTO meta (daemon_id, reconnect_hash, grant_id, created_at) VALUES (?, ?, ?, ?)",
      row.daemon_id,
      row.reconnect_hash,
      row.grant_id,
      row.created_at,
    );
  }

  deleteMeta(): void {
    this.ensureSchema();
    this.exec("DELETE FROM meta");
  }

  setReconnectHash(hash: string): void {
    this.ensureSchema();
    this.exec("UPDATE meta SET reconnect_hash = ?", hash);
  }

  clearReconnectHash(): void {
    this.ensureSchema();
    this.exec("UPDATE meta SET reconnect_hash = ''");
  }

  loadSlot(): PairSlot | null {
    this.ensureSchema();
    const rows = this.exec<PairSlot>("SELECT pair_ref, pair_loc, deadline FROM pair_slot LIMIT 1").toArray();
    return rows[0] ?? null;
  }

  putSlot(slot: PairSlot): void {
    this.ensureSchema();
    this.exec("DELETE FROM pair_slot");
    this.exec(
      "INSERT INTO pair_slot (pair_ref, pair_loc, deadline) VALUES (?, ?, ?)",
      slot.pair_ref,
      slot.pair_loc,
      slot.deadline,
    );
  }

  deleteSlot(): void {
    this.ensureSchema();
    this.exec("DELETE FROM pair_slot");
  }

  insertTicket(row: TicketRow): void {
    this.ensureSchema();
    this.exec(
      "INSERT INTO pair_tickets (ticket, pair_ref, deadline) VALUES (?, ?, ?)",
      row.ticket,
      row.pair_ref,
      row.deadline,
    );
  }

  consumeTicket(ticket: string, now: number): TicketRow | null {
    this.ensureSchema();
    const rows = this.exec<TicketRow>(
      "SELECT ticket, pair_ref, deadline FROM pair_tickets WHERE ticket = ? AND deadline > ?",
      ticket,
      now,
    ).toArray();
    const row = rows[0];
    if (!row) return null;
    const del = this.exec("DELETE FROM pair_tickets WHERE ticket = ? AND deadline > ?", ticket, now);
    if (del.rowsWritten !== 1) return null;
    return row;
  }

  expireTickets(now: number): void {
    this.ensureSchema();
    this.exec("DELETE FROM pair_tickets WHERE deadline <= ?", now);
  }

  listAlarms(): AlarmRow[] {
    this.ensureSchema();
    return this.exec<AlarmRow>("SELECT id, at, kind, ref FROM alarms").toArray() as AlarmRow[];
  }

  upsertAlarm(kind: AlarmKind, ref: string, at: number): void {
    this.earliest = undefined;
    this.ensureSchema();
    const rows = this.exec<{ id: number; at: number }>(
      "SELECT id, at FROM alarms WHERE kind = ? AND ref = ? LIMIT 2", kind, ref,
    ).toArray();
    if (rows.length === 1) {
      if (rows[0].at !== at) this.exec("UPDATE alarms SET at = ? WHERE id = ?", at, rows[0].id);
      return;
    }
    // Preserve the old deduplication behavior for legacy queues. This entire
    // read/write sequence is synchronous and cannot interleave with a refresh.
    if (rows.length > 1) this.exec("DELETE FROM alarms WHERE kind = ? AND ref = ?", kind, ref);
    this.exec("INSERT INTO alarms (at, kind, ref) VALUES (?, ?, ?)", at, kind, ref);
  }

  deleteAlarmsByKindRef(kind: AlarmKind, ref: string): void {
    this.earliest = undefined;
    this.ensureSchema();
    this.exec("DELETE FROM alarms WHERE kind = ? AND ref = ?", kind, ref);
  }

  deleteAlarmRows(rows: AlarmRow[]): void {
    this.earliest = undefined;
    this.ensureSchema();
    // SQLite may reuse a deleted rowid while harvestDue awaits the pairing
    // lock. Delete only the original snapshot, never a refreshed task.
    // Four binds per row keeps each batch below the SQL parameter limit.
    const persisted = rows.filter((row) => row.id !== undefined);
    for (let i = 0; i < persisted.length; i += 16) {
      const batch = persisted.slice(i, i + 16);
      const where = batch.map(() => "(id = ? AND at = ? AND kind = ? AND ref IS ?)").join(" OR ");
      this.exec(`DELETE FROM alarms WHERE ${where}`, ...batch.flatMap((row) => [row.id, row.at, row.kind, row.ref]));
    }
  }

  minAlarmAt(): number | null {
    if (this.earliest !== undefined) return this.earliest;
    this.ensureSchema();
    const rows = this.exec<{ m: number | null }>("SELECT MIN(at) AS m FROM alarms").toArray();
    const m = rows[0]?.m;
    this.earliest = m ?? null;
    return this.earliest;
  }

  dueAlarms(now: number): AlarmRow[] {
    this.ensureSchema();
    return this.exec<AlarmRow>("SELECT id, at, kind, ref FROM alarms WHERE at <= ? ORDER BY at, id LIMIT 128", now).toArray() as AlarmRow[];
  }

  upsertBind(row: BindRow): void {
    this.ensureSchema();
    this.exec(
      "INSERT INTO binds (route_id, kind, created_at, pair_ref) VALUES (?, ?, ?, ?) ON CONFLICT(route_id) DO UPDATE SET kind = excluded.kind, created_at = excluded.created_at, pair_ref = excluded.pair_ref",
      row.route_id,
      row.kind,
      row.created_at,
      row.pair_ref,
    );
  }

  deleteBind(routeId: string): void {
    this.ensureSchema();
    this.exec("DELETE FROM binds WHERE route_id = ?", routeId);
  }

  listBinds(): BindRow[] {
    this.ensureSchema();
    return this.exec<BindRow>("SELECT route_id, kind, created_at, pair_ref FROM binds").toArray();
  }

  deleteGhostBinds(liveRouteIds: Set<string>): void {
    this.ensureSchema();
    const rows = this.listBinds();
    for (const r of rows) if (!liveRouteIds.has(r.route_id)) this.deleteBind(r.route_id);
  }
}

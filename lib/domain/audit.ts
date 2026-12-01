import type { Db } from "../db/driver";
import { newId } from "../ids";
import { rowToStateChange, type StateChangeRecord } from "./types";

export async function logAudit(
  db: Db,
  input: {
    eventPk: string | null;
    atMs: number;
    kind: string;
    summary: string;
    detail?: unknown;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO audit_log (id, event_pk, at_ms, kind, summary, detail_json) VALUES (?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      input.eventPk,
      input.atMs,
      input.kind,
      input.summary,
      input.detail === undefined ? null : JSON.stringify(input.detail),
    ],
  );
}

export interface AuditRow {
  pk: string;
  eventPk: string | null;
  atMs: number;
  kind: string;
  summary: string;
  detail: unknown;
}

export async function listAudit(db: Db, eventPk: string, limit = 200): Promise<AuditRow[]> {
  const rows = await db.all(
    `SELECT * FROM audit_log WHERE event_pk = ? ORDER BY at_ms DESC, id DESC LIMIT ?`,
    [eventPk, limit],
  );
  return rows.map((r) => ({
    pk: String(r.id),
    eventPk: r.event_pk === null ? null : String(r.event_pk),
    atMs: Number(r.at_ms),
    kind: String(r.kind),
    summary: String(r.summary),
    detail: r.detail_json ? safeParse(String(r.detail_json)) : null,
  }));
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Applied guest transitions. The guest drawer timeline reads these. */
export async function recordStateChange(
  db: Db,
  input: {
    eventPk: string;
    guestPk: string | null;
    inboundPk?: string | null;
    atMs: number;
    fromState: string | null;
    toState: string;
    reason: string;
    actor: string;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO state_changes (id, event_pk, guest_pk, inbound_pk, at_ms, from_state, to_state, reason, actor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      input.eventPk,
      input.guestPk,
      input.inboundPk ?? null,
      input.atMs,
      input.fromState,
      input.toState,
      input.reason,
      input.actor,
    ],
  );
}

export async function listStateChanges(
  db: Db,
  eventPk: string,
  guestPk?: string,
): Promise<StateChangeRecord[]> {
  const rows = guestPk
    ? await db.all(
        `SELECT * FROM state_changes WHERE event_pk = ? AND guest_pk = ? ORDER BY at_ms ASC, id ASC`,
        [eventPk, guestPk],
      )
    : await db.all(`SELECT * FROM state_changes WHERE event_pk = ? ORDER BY at_ms ASC, id ASC`, [
        eventPk,
      ]);
  return rows.map(rowToStateChange);
}

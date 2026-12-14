import type { Db } from "../db/driver";
import { newId, newReplyToken } from "../ids";
import type { ParsedEvent, ParsedGuest } from "../intake/contract";
import { rowToEvent, type EventRecord, type EventStatus } from "./types";

export interface CreateEventInput {
  parsed: ParsedEvent;
  guests: ParsedGuest[];
  fingerprint: string;
  filename: string;
  workbookB64: string;
  createdAtMs: number;
  demoMode: boolean;
  mailTransport: string;
}

export type CreateEventResult =
  | { ok: true; event: EventRecord }
  | { ok: false; reason: "DUPLICATE_WORKBOOK" | "EVENT_ID_IN_USE"; existing: EventRecord };

/**
 * Creates a DRAFT event and its roster inside one transaction.
 *
 * Duplicate-launch policy, enforced here rather than left to the UI:
 *  - the same (event id, workbook fingerprint) can only exist once, so
 *    re-uploading an identical file resumes the existing event instead of
 *    creating a second one that would double-send invitations;
 *  - a business event id that is already past DRAFT cannot be re-used with
 *    different content, because the report subject and all send claims are
 *    keyed on it.
 */
export async function createEvent(db: Db, input: CreateEventInput): Promise<CreateEventResult> {
  return db.tx(async (tx) => {
    const sameFingerprint = await tx.get(
      `SELECT * FROM events WHERE event_id = ? AND workbook_fingerprint = ?`,
      [input.parsed.eventId, input.fingerprint],
    );
    if (sameFingerprint) {
      return { ok: false, reason: "DUPLICATE_WORKBOOK", existing: rowToEvent(sameFingerprint) };
    }

    const liveSameId = await tx.get(
      `SELECT * FROM events WHERE event_id = ? AND status <> 'DRAFT' ORDER BY created_at_ms DESC`,
      [input.parsed.eventId],
    );
    if (liveSameId) {
      return { ok: false, reason: "EVENT_ID_IN_USE", existing: rowToEvent(liveSameId) };
    }

    const pk = newId();
    await tx.run(
      `INSERT INTO events (
         id, event_id, event_name, venue_capacity, host_email,
         reminder_gap_minutes, rsvp_window_minutes,
         workbook_fingerprint, workbook_filename, workbook_b64,
         status, created_at_ms, demo_mode, mail_transport
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)`,
      [
        pk,
        input.parsed.eventId,
        input.parsed.eventName,
        input.parsed.venueCapacity,
        input.parsed.hostEmail,
        input.parsed.reminderGapMinutes,
        input.parsed.rsvpWindowMinutes,
        input.fingerprint,
        input.filename,
        input.workbookB64,
        input.createdAtMs,
        input.demoMode,
        input.mailTransport,
      ],
    );

    // One statement for the whole roster. A row per round trip is invisible
    // on local SQLite and costs a network hop each on a remote Postgres,
    // which a 120-guest upload feels immediately.
    const CHUNK = 100;
    for (let i = 0; i < input.guests.length; i += CHUNK) {
      const chunk = input.guests.slice(i, i + CHUNK);
      const values = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, 'NO_REPLY')").join(", ");
      const params = chunk.flatMap((g) => [
        newId(),
        pk,
        g.guestId,
        g.name,
        g.email,
        g.vip,
        g.rowIndex,
        g.sourceRowNumber,
        newReplyToken(),
      ]);
      await tx.run(
        `INSERT INTO guests (
           id, event_pk, guest_id, name, email, vip, row_index, source_row_number,
           reply_token, rsvp_state
         ) VALUES ${values}`,
        params,
      );
    }

    const row = await tx.get(`SELECT * FROM events WHERE id = ?`, [pk]);
    return { ok: true, event: rowToEvent(row!) };
  });
}

export async function getEvent(db: Db, pk: string): Promise<EventRecord | null> {
  const row = await db.get(`SELECT * FROM events WHERE id = ?`, [pk]);
  return row ? rowToEvent(row) : null;
}

export async function getEventByBusinessId(db: Db, eventId: string): Promise<EventRecord | null> {
  const row = await db.get(
    `SELECT * FROM events WHERE event_id = ? ORDER BY created_at_ms DESC LIMIT 1`,
    [eventId],
  );
  return row ? rowToEvent(row) : null;
}

export async function listEvents(db: Db, limit = 50): Promise<EventRecord[]> {
  const rows = await db.all(`SELECT * FROM events ORDER BY created_at_ms DESC LIMIT ?`, [limit]);
  return rows.map(rowToEvent);
}

export async function getWorkbookBytes(db: Db, pk: string): Promise<Buffer | null> {
  const row = await db.get<{ workbook_b64: string }>(
    `SELECT workbook_b64 FROM events WHERE id = ?`,
    [pk],
  );
  return row ? Buffer.from(row.workbook_b64, "base64") : null;
}

/**
 * Marks the event launched and fixes the deadline.
 *
 * The cutoff is computed from the first invite dispatch, not from the upload,
 * and once written it is never recomputed — the brief requires the configured
 * guest deadline to be preserved once invitations start.
 */
/**
 * Brings an event's deadline forward to `cutoffAtMs`.
 *
 * Only used when a host closes early on a live deployment, where real time
 * cannot be fast-forwarded the way the virtual clock can. The deadline moves
 * to the moment the host decided, so the snapshot is still taken at or after
 * its own cutoff and release check 2 passes on its own terms rather than
 * being waived.
 */
export async function setCutoff(db: Db, pk: string, cutoffAtMs: number): Promise<void> {
  await db.run(`UPDATE events SET cutoff_at_ms = ? WHERE pk = ?`, [cutoffAtMs, pk]);
}

export async function markLaunched(
  db: Db,
  pk: string,
  opts: {
    launchedAtMs: number;
    firstDispatchAtMs: number;
    cutoffAtMs: number;
    /** Measured by the caller, which already holds the upload time. */
    uploadToLaunchMs: number;
    launchToDispatchMs: number;
  },
): Promise<void> {
  // The SLA durations are computed in JS rather than as `? - ?` in SQL.
  // Postgres cannot infer a type for arithmetic between two untyped
  // parameters and rejects it with "operator is not unique: unknown -
  // unknown"; SQLite infers silently. Doing the subtraction here keeps one
  // statement working on both engines.
  await db.run(
    `UPDATE events
       SET status = 'LAUNCHED',
           launched_at_ms = ?,
           first_dispatch_at_ms = ?,
           cutoff_at_ms = ?,
           upload_to_launch_ms = ?,
           launch_to_dispatch_ms = ?
     WHERE id = ? AND status = 'DRAFT'`,
    [
      opts.launchedAtMs,
      opts.firstDispatchAtMs,
      opts.cutoffAtMs,
      opts.uploadToLaunchMs,
      opts.launchToDispatchMs,
      pk,
    ],
  );
}

export async function setEventStatus(db: Db, pk: string, status: EventStatus): Promise<void> {
  await db.run(`UPDATE events SET status = ? WHERE id = ?`, [status, pk]);
}

/**
 * Compare-and-swap into CLOSING so two concurrent closers cannot both run the
 * allocator. Returns true only for the caller that won.
 *
 * A CLOSE_FAILED event is claimable ONLY with `allowRerun`. The scheduler
 * never passes it, so a blocked release stays blocked and does not re-attempt
 * itself on every tick, churning out snapshots and host notices. Recovery is
 * a deliberate act by the host.
 */
export async function claimForClose(
  db: Db,
  pk: string,
  opts: { allowRerun?: boolean } = {},
): Promise<boolean> {
  const r = opts.allowRerun
    ? await db.run(
        `UPDATE events SET status = 'CLOSING' WHERE id = ? AND status IN ('LAUNCHED', 'CLOSE_FAILED')`,
        [pk],
      )
    : await db.run(`UPDATE events SET status = 'CLOSING' WHERE id = ? AND status = 'LAUNCHED'`, [
        pk,
      ]);
  return r.changes === 1;
}

export async function markClosed(
  db: Db,
  pk: string,
  closedAtMs: number,
  status: "CLOSED" | "CLOSE_FAILED",
): Promise<void> {
  await db.run(`UPDATE events SET status = ?, closed_at_ms = ? WHERE id = ?`, [
    status,
    closedAtMs,
    pk,
  ]);
}

/** Terminal for guest mail: nothing may be dispatched to guests after this. */
export function isEventClosedForGuests(e: EventRecord): boolean {
  return e.status === "CLOSED" || e.status === "CLOSING" || e.status === "CLOSE_FAILED";
}

/**
 * Removes an event and everything hanging off it.
 *
 * Demo-only housekeeping: it lets the guided scenario be re-run, and stops a
 * seed that was cut short (a serverless timeout, say) from leaving a
 * half-built event that blocks the next attempt. Ordinary operation never
 * deletes an event — a closed one is the record of what happened.
 */
export async function deleteEventCascade(db: Db, eventPk: string): Promise<void> {
  await db.tx(async (tx) => {
    for (const table of [
      "dietary_claims",
      "interpretations",
      "state_changes",
      "inbound_messages",
      "snapshots",
      "outbox",
      "jobs",
      "guests",
      "audit_log",
    ]) {
      await tx.run(`DELETE FROM ${table} WHERE event_pk = ?`, [eventPk]);
    }
    await tx.run(`DELETE FROM events WHERE id = ?`, [eventPk]);
  });
}

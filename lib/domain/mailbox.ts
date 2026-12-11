import type { Db } from "../db/driver";
import { newId } from "../ids";
import {
  rowToInbound,
  rowToOutbox,
  type InboundRecord,
  type OutboxKind,
  type OutboxRecord,
} from "./types";

export const MAX_SEND_ATTEMPTS = 4;

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

export interface EnqueueMessageInput {
  /** Null only for a validation-error notice raised before an event exists. */
  eventPk: string | null;
  rejectedEventId?: string | null;
  guestPk: string | null;
  kind: OutboxKind;
  idempotencyKey: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  transport: string;
  createdAtMs: number;
  snapshotPk?: string | null;
}

/**
 * Takes the send claim for one logical message.
 *
 * The unique index on idempotency_key is the claim. A duplicate call returns
 * `inserted: false` and the existing row, which is how a replayed tick, a
 * re-delivered job or a concurrent close all converge on exactly one message.
 */
export async function enqueueMessage(
  db: Db,
  input: EnqueueMessageInput,
): Promise<{ inserted: boolean; record: OutboxRecord }> {
  const pk = newId();
  const r = await db.run(
    `INSERT INTO outbox
       (id, event_pk, rejected_event_id, guest_pk, kind, idempotency_key, to_email, subject, body_text,
        status, attempts, transport, created_at_ms, next_attempt_at_ms, snapshot_pk)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?, ?, ?)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      pk,
      input.eventPk,
      input.rejectedEventId ?? null,
      input.guestPk,
      input.kind,
      input.idempotencyKey,
      input.toEmail,
      input.subject,
      input.bodyText,
      input.transport,
      input.createdAtMs,
      input.createdAtMs,
      input.snapshotPk ?? null,
    ],
  );
  const row = await db.get(`SELECT * FROM outbox WHERE idempotency_key = ?`, [
    input.idempotencyKey,
  ]);
  return { inserted: r.changes > 0, record: rowToOutbox(row!) };
}

/** CAS QUEUED -> SENDING so two ticks cannot dispatch the same message. */
export async function claimQueuedMessages(
  db: Db,
  nowMs: number,
  limit = 25,
): Promise<OutboxRecord[]> {
  const candidates = await db.all(
    `SELECT * FROM outbox
      WHERE status = 'QUEUED' AND (next_attempt_at_ms IS NULL OR next_attempt_at_ms <= ?)
      ORDER BY created_at_ms ASC, id ASC
      LIMIT ?`,
    [nowMs, limit],
  );
  if (candidates.length === 0) return [];

  // Same reasoning as the job claim: one statement, and RETURNING says which
  // rows this caller won, so two concurrent dispatchers still cannot both
  // send the same message.
  const ids = candidates.map((r) => String((r as { id: unknown }).id));
  const placeholders = ids.map(() => "?").join(", ");

  const won = await db.all<{ id: string }>(
    `UPDATE outbox SET status = 'SENDING', attempts = attempts + 1
      WHERE id IN (${placeholders}) AND status = 'QUEUED'
      RETURNING id`,
    ids,
  );

  const wonIds = new Set(won.map((r) => String(r.id)));
  return candidates
    .filter((r) => wonIds.has(String((r as { id: unknown }).id)))
    .map((row) => {
      const rec = rowToOutbox(row);
      return { ...rec, status: "SENDING" as const, attempts: rec.attempts + 1 };
    });
}

export async function markSent(
  db: Db,
  pk: string,
  providerMessageId: string | null,
  atMs: number,
): Promise<void> {
  await db.run(
    `UPDATE outbox SET status = 'SENT', provider_message_id = ?, sent_at_ms = ?, error = NULL WHERE id = ?`,
    [providerMessageId, atMs, pk],
  );
}

export async function markFailed(
  db: Db,
  rec: OutboxRecord,
  error: string,
  retryAtMs: number | null,
): Promise<void> {
  const giveUp = retryAtMs === null || rec.attempts >= MAX_SEND_ATTEMPTS;
  await db.run(
    `UPDATE outbox SET status = ?, error = ?, next_attempt_at_ms = ? WHERE id = ?`,
    [giveUp ? "FAILED" : "QUEUED", error.slice(0, 500), retryAtMs ?? rec.nextAttemptAtMs, rec.pk],
  );
}

/** Policy refusal (suppressed recipient, allowlist, closed event). Never retried. */
export async function markBlocked(db: Db, pk: string, reason: string): Promise<void> {
  await db.run(`UPDATE outbox SET status = 'BLOCKED', error = ?, next_attempt_at_ms = NULL WHERE id = ?`, [
    reason.slice(0, 500),
    pk,
  ]);
}

/**
 * The provider may or may not have accepted the message.
 *
 * Used when a send times out past the window in which the provider's
 * idempotency key is honoured. The brief forbids blind resending here: the
 * row is parked for reconciliation and surfaced to the host instead.
 */
export async function markAmbiguous(db: Db, pk: string, reason: string): Promise<void> {
  await db.run(
    `UPDATE outbox SET status = 'AMBIGUOUS', error = ?, next_attempt_at_ms = NULL WHERE id = ?`,
    [reason.slice(0, 500), pk],
  );
}

export async function cancelQueuedForGuest(
  db: Db,
  eventPk: string,
  guestPk: string,
  reason: string,
): Promise<number> {
  const r = await db.run(
    `UPDATE outbox SET status = 'CANCELLED', error = ?
      WHERE event_pk = ? AND guest_pk = ? AND status = 'QUEUED'`,
    [reason, eventPk, guestPk],
  );
  return r.changes;
}

export async function listOutbox(db: Db, eventPk: string): Promise<OutboxRecord[]> {
  const rows = await db.all(
    `SELECT * FROM outbox WHERE event_pk = ? ORDER BY created_at_ms ASC, id ASC`,
    [eventPk],
  );
  return rows.map(rowToOutbox);
}

export async function listOutboxForGuest(db: Db, guestPk: string): Promise<OutboxRecord[]> {
  const rows = await db.all(
    `SELECT * FROM outbox WHERE guest_pk = ? ORDER BY created_at_ms ASC, id ASC`,
    [guestPk],
  );
  return rows.map(rowToOutbox);
}

export async function getOutboxByKey(db: Db, key: string): Promise<OutboxRecord | null> {
  const row = await db.get(`SELECT * FROM outbox WHERE idempotency_key = ?`, [key]);
  return row ? rowToOutbox(row) : null;
}

export async function countOutboxByStatus(
  db: Db,
  eventPk: string,
): Promise<Record<string, number>> {
  const rows = await db.all<{ status: string; n: number }>(
    `SELECT status, COUNT(*) AS n FROM outbox WHERE event_pk = ? GROUP BY status`,
    [eventPk],
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.status] = Number(r.n);
  return out;
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

export interface InsertInboundInput {
  eventPk: string | null;
  guestPk: string | null;
  providerMessageId: string;
  receivedAtMs: number;
  fromEmail: string;
  toEmail: string;
  subject: string;
  rawBody: string;
  cleanedBody: string;
  token: string | null;
  isAutomated: boolean;
  signatureVerified: boolean;
  accepted: boolean;
  rejectionReason: string | null;
  late: boolean;
}

/**
 * Persists an inbound receipt before anything is interpreted.
 *
 * `provider_message_id` is unique, so a webhook re-delivery is recorded once
 * and returns `inserted: false`. The caller must treat that as "already
 * handled" and apply no second state change.
 */
export async function insertInbound(
  db: Db,
  input: InsertInboundInput,
): Promise<{ inserted: boolean; record: InboundRecord }> {
  const r = await db.run(
    `INSERT INTO inbound_messages
       (id, event_pk, guest_pk, provider_message_id, received_at_ms, from_email, to_email,
        subject, raw_body, cleaned_body, token, is_automated, signature_verified,
        accepted, rejection_reason, late)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider_message_id) DO NOTHING`,
    [
      newId(),
      input.eventPk,
      input.guestPk,
      input.providerMessageId,
      input.receivedAtMs,
      input.fromEmail,
      input.toEmail,
      input.subject,
      input.rawBody,
      input.cleanedBody,
      input.token,
      input.isAutomated,
      input.signatureVerified,
      input.accepted,
      input.rejectionReason,
      input.late,
    ],
  );
  const row = await db.get(`SELECT * FROM inbound_messages WHERE provider_message_id = ?`, [
    input.providerMessageId,
  ]);
  return { inserted: r.changes > 0, record: rowToInbound(row!) };
}

export async function listInbound(db: Db, eventPk: string): Promise<InboundRecord[]> {
  const rows = await db.all(
    `SELECT * FROM inbound_messages WHERE event_pk = ? ORDER BY received_at_ms ASC, id ASC`,
    [eventPk],
  );
  return rows.map(rowToInbound);
}

export async function listInboundForGuest(db: Db, guestPk: string): Promise<InboundRecord[]> {
  const rows = await db.all(
    `SELECT * FROM inbound_messages WHERE guest_pk = ? ORDER BY received_at_ms ASC, id ASC`,
    [guestPk],
  );
  return rows.map(rowToInbound);
}

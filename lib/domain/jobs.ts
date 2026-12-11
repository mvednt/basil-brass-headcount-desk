import type { Db } from "../db/driver";
import { newId } from "../ids";
import { rowToJob, type JobKind, type JobRecord } from "./types";

/** How long a claim is honoured before another tick may take the job back. */
export const CLAIM_TTL_MS = 60_000;
export const MAX_JOB_ATTEMPTS = 5;

export interface EnqueueJobInput {
  eventPk: string;
  kind: JobKind;
  payload: unknown;
  dueAtMs: number;
  idempotencyKey: string;
  createdAtMs: number;
}

/**
 * Enqueues a job, ignoring a duplicate idempotency key.
 *
 * Returns false when the job already existed. Callers use that to stay
 * re-entrant: replaying a launch or a tick must not schedule a second
 * reminder for the same guest.
 */
export async function enqueueJob(db: Db, input: EnqueueJobInput): Promise<boolean> {
  const r = await db.run(
    `INSERT INTO jobs (id, event_pk, kind, payload_json, due_at_ms, status, idempotency_key, attempts, created_at_ms)
     VALUES (?, ?, ?, ?, ?, 'PENDING', ?, 0, ?)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      newId(),
      input.eventPk,
      input.kind,
      JSON.stringify(input.payload ?? {}),
      input.dueAtMs,
      input.idempotencyKey,
      input.createdAtMs,
    ],
  );
  return r.changes > 0;
}

/**
 * Atomically claims up to `limit` due jobs.
 *
 * Portable compare-and-swap instead of `FOR UPDATE SKIP LOCKED`, which SQLite
 * does not have: candidates are listed, then each is claimed with a
 * conditional UPDATE that only succeeds for one caller. A claim that is never
 * completed (crash, timeout, a serverless instance frozen mid-tick) expires
 * after CLAIM_TTL_MS and becomes claimable again, which is what makes the
 * loop restart-safe.
 */
export async function claimDueJobs(
  db: Db,
  nowMs: number,
  limit = 25,
): Promise<{ job: JobRecord; claimToken: string }[]> {
  const candidates = await db.all(
    `SELECT * FROM jobs
      WHERE (status = 'PENDING' AND due_at_ms <= ?)
         OR (status = 'CLAIMED' AND claim_expires_ms IS NOT NULL AND claim_expires_ms < ?)
      ORDER BY due_at_ms ASC, id ASC
      LIMIT ?`,
    [nowMs, nowMs, limit],
  );

  if (candidates.length === 0) return [];

  // One statement claims the whole batch. The compare-and-swap guarantee is
  // unchanged: the WHERE clause still re-checks each row's state, and
  // RETURNING reports exactly which rows this caller actually won, so a
  // competing tick that claimed one first simply does not get it back.
  // Previously this was an UPDATE per row, which is a network round trip each
  // on a remote Postgres.
  const claimToken = newId();
  const ids = candidates.map((r) => String((r as { id: unknown }).id));
  const placeholders = ids.map(() => "?").join(", ");

  const won = await db.all<{ id: string }>(
    `UPDATE jobs
        SET status = 'CLAIMED',
            claim_token = ?,
            claimed_at_ms = ?,
            claim_expires_ms = ?,
            attempts = attempts + 1
      WHERE id IN (${placeholders})
        AND (
          status = 'PENDING'
          OR (status = 'CLAIMED' AND claim_expires_ms IS NOT NULL AND claim_expires_ms < ?)
        )
      RETURNING id`,
    [claimToken, nowMs, nowMs + CLAIM_TTL_MS, ...ids, nowMs],
  );

  const wonIds = new Set(won.map((r) => String(r.id)));
  return candidates
    .filter((r) => wonIds.has(String((r as { id: unknown }).id)))
    .map((row) => {
      const job = rowToJob(row);
      return { job: { ...job, attempts: job.attempts + 1, claimToken }, claimToken };
    });
}

export async function completeJob(
  db: Db,
  pk: string,
  claimToken: string,
  atMs: number,
): Promise<boolean> {
  const r = await db.run(
    `UPDATE jobs SET status = 'DONE', completed_at_ms = ?, claim_token = NULL, claim_expires_ms = NULL
      WHERE id = ? AND claim_token = ?`,
    [atMs, pk, claimToken],
  );
  return r.changes === 1;
}

/** Bounded retry. Past MAX_JOB_ATTEMPTS the job is parked as FAILED. */
export async function failJob(
  db: Db,
  job: JobRecord,
  claimToken: string,
  error: string,
  retryAtMs: number | null,
): Promise<void> {
  const giveUp = retryAtMs === null || job.attempts >= MAX_JOB_ATTEMPTS;
  await db.run(
    `UPDATE jobs
        SET status = ?,
            last_error = ?,
            due_at_ms = ?,
            claim_token = NULL,
            claim_expires_ms = NULL
      WHERE id = ? AND claim_token = ?`,
    [giveUp ? "FAILED" : "PENDING", error.slice(0, 500), retryAtMs ?? job.dueAtMs, job.pk, claimToken],
  );
}

/**
 * Cancels pending jobs for a guest.
 *
 * Called the moment suppression commits. It is a best-effort optimisation,
 * not the safety mechanism: the dispatcher re-reads suppression immediately
 * before every send, so a job that slips through this still cannot deliver.
 */
export async function cancelJobsForGuest(
  db: Db,
  eventPk: string,
  guestPk: string,
  kinds: JobKind[],
): Promise<number> {
  let cancelled = 0;
  for (const kind of kinds) {
    const r = await db.run(
      `UPDATE jobs SET status = 'CANCELLED'
        WHERE event_pk = ? AND kind = ? AND status = 'PENDING'
          AND payload_json LIKE ?`,
      [eventPk, kind, `%"guestPk":"${guestPk}"%`],
    );
    cancelled += r.changes;
  }
  return cancelled;
}

export async function listJobs(db: Db, eventPk: string): Promise<JobRecord[]> {
  const rows = await db.all(`SELECT * FROM jobs WHERE event_pk = ? ORDER BY due_at_ms ASC`, [
    eventPk,
  ]);
  return rows.map(rowToJob);
}

export async function countPendingJobs(db: Db, eventPk: string): Promise<number> {
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM jobs WHERE event_pk = ? AND status IN ('PENDING','CLAIMED')`,
    [eventPk],
  );
  return Number(row?.n ?? 0);
}

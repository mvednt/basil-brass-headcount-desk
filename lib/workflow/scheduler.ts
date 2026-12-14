import { now } from "../clock";
import type { Db } from "../db/driver";
import { logAudit } from "../domain/audit";
import { getEvent } from "../domain/events";
import { getGuest, incrementReminders } from "../domain/guests";
import { claimDueJobs, completeJob, failJob } from "../domain/jobs";
import { enqueueMessage } from "../domain/mailbox";
import type { JobRecord } from "../domain/types";
import { sendClaim } from "../ids";
import { dispatchOutbox, type DispatchSummary } from "../mail/dispatch";
import type { MailTransport } from "../mail/transport";
import { renderReminder } from "../mail/render";
import { closeEvent } from "./close";
import { MAX_REMINDERS } from "./launch";
import { pollGmailReplies, type PollSummary } from "../gmail/poll";

export interface TickSummary {
  ranAt: number;
  jobsClaimed: number;
  jobsCompleted: number;
  jobsFailed: number;
  jobsSkipped: number;
  dispatch: DispatchSummary;
  closed: string[];
  skippedBecauseBusy?: boolean;
  /** Present when the Gmail transport is active: what polling the mailbox found. */
  inbound?: PollSummary;
}

/**
 * In-process overlap guard.
 *
 * Not the safety mechanism — the database claim is. This only avoids wasted
 * work when a cron tick, a client heartbeat and an API request all arrive at
 * once in the same instance.
 */
type TickGlobal = { __bbTickRunning?: boolean };

/**
 * One scheduler pass.
 *
 * Restart-safe by construction: due work lives in the `jobs` table, claims
 * expire, and every effect is keyed. Running this twice concurrently, or
 * re-running it after a crash mid-pass, cannot produce a duplicate message.
 *
 * Deliberately NOT a long-lived loop, because the deployment target is
 * serverless. The same function is driven by a local worker loop in
 * development, by a Vercel cron, and opportunistically by API requests.
 */
export async function tick(
  db: Db,
  opts: { limit?: number; transport?: MailTransport; force?: boolean } = {},
): Promise<TickSummary> {
  const g = globalThis as TickGlobal;
  if (g.__bbTickRunning && !opts.force) {
    return {
      ranAt: await now(db),
      jobsClaimed: 0,
      jobsCompleted: 0,
      jobsFailed: 0,
      jobsSkipped: 0,
      dispatch: { claimed: 0, sent: 0, blocked: 0, failed: 0, ambiguous: 0 },
      closed: [],
      skippedBecauseBusy: true,
    };
  }
  g.__bbTickRunning = true;

  try {
    // Replies first. A guest who answered a moment ago should be counted
    // before this tick decides whether to chase them or close the event.
    // A mailbox that is unreachable must not stop reminders and closes, so
    // the failure is recorded and the tick continues.
    let inbound: PollSummary | undefined;
    try {
      inbound = await pollGmailReplies(db);
    } catch (err) {
      inbound = {
        scanned: 0,
        applied: 0,
        ignored: 0,
        duplicate: 0,
        unmatched: 0,
        skipped: err instanceof Error ? err.message : String(err),
      };
    }

    const nowMs = await now(db);
    const claimed = await claimDueJobs(db, nowMs, opts.limit ?? 50);

    let completed = 0;
    let failed = 0;
    let skipped = 0;
    const closed: string[] = [];

    for (const { job, claimToken } of claimed) {
      try {
        const outcome = await runJob(db, job, nowMs);
        if (outcome.closedEventId) closed.push(outcome.closedEventId);
        if (outcome.skipped) skipped += 1;
        await completeJob(db, job.pk, claimToken, nowMs);
        completed += 1;
      } catch (err) {
        failed += 1;
        const message = err instanceof Error ? err.message : "unknown error";
        // Bounded retry with backoff; failJob parks it after MAX_JOB_ATTEMPTS.
        await failJob(db, job, claimToken, message, nowMs + 30_000 * job.attempts);
        await logAudit(db, {
          eventPk: job.eventPk,
          atMs: nowMs,
          kind: "job_failed",
          summary: `${job.kind} job failed: ${message}`,
          detail: { jobPk: job.pk, attempts: job.attempts },
        });
      }
    }

    // Always flush the outbox, even when no jobs were due: a retryable send
    // from an earlier pass may now be ready.
    const dispatch = await dispatchOutbox(db, { transport: opts.transport });

    return {
      ranAt: nowMs,
      jobsClaimed: claimed.length,
      jobsCompleted: completed,
      jobsFailed: failed,
      jobsSkipped: skipped,
      dispatch,
      closed,
      inbound,
    };
  } finally {
    g.__bbTickRunning = false;
  }
}

interface JobOutcome {
  skipped: boolean;
  closedEventId?: string;
}

async function runJob(db: Db, job: JobRecord, nowMs: number): Promise<JobOutcome> {
  switch (job.kind) {
    case "REMINDER":
      return runReminder(db, job, nowMs);
    case "CUTOFF_CLOSE": {
      const result = await closeEvent(db, job.eventPk);
      const event = await getEvent(db, job.eventPk);
      return {
        skipped: result.status === "SKIPPED",
        closedEventId: result.status === "SKIPPED" ? undefined : (event?.eventId ?? undefined),
      };
    }
    case "CLARIFY_TIMEOUT":
    case "FLUSH_OUTBOX":
      return { skipped: true };
  }
}

/**
 * Sends one reminder, re-checking every precondition at dispatch time.
 *
 * This is where "catch up overdue work without sending stale reminders"
 * lives: after a restart a reminder job may become due long after its
 * intended moment, and if the window has closed in the meantime it is
 * dropped rather than delivered.
 */
async function runReminder(db: Db, job: JobRecord, nowMs: number): Promise<JobOutcome> {
  const payload = JSON.parse(job.payloadJson) as {
    guestPk: string;
    guestId: string;
    reminderNumber: number;
  };

  const event = await getEvent(db, job.eventPk);
  if (!event) return { skipped: true };

  if (event.cutoffAtMs !== null && nowMs >= event.cutoffAtMs) {
    await logAudit(db, {
      eventPk: job.eventPk,
      atMs: nowMs,
      kind: "reminder_skipped",
      summary: `Reminder ${payload.reminderNumber} for ${payload.guestId} skipped: window already closed.`,
    });
    return { skipped: true };
  }
  if (event.status !== "LAUNCHED") return { skipped: true };

  const guest = await getGuest(db, payload.guestPk);
  if (!guest) return { skipped: true };

  // Re-read suppression and reply state immediately before queueing.
  if (guest.suppressed) {
    await logAudit(db, {
      eventPk: job.eventPk,
      atMs: nowMs,
      kind: "reminder_skipped",
      summary: `Reminder ${payload.reminderNumber} for ${guest.guestId} skipped: guest is suppressed (${guest.suppressionReason}).`,
    });
    return { skipped: true };
  }
  if (guest.rsvpState !== "NO_REPLY") return { skipped: true };
  if (guest.remindersSent >= MAX_REMINDERS) return { skipped: true };

  const rendered = renderReminder(event, guest, payload.reminderNumber, event.cutoffAtMs!);
  const { inserted } = await enqueueMessage(db, {
    eventPk: job.eventPk,
    guestPk: guest.pk,
    kind: "REMINDER",
    idempotencyKey: sendClaim.reminder(event.eventId, guest.guestId, payload.reminderNumber),
    toEmail: guest.email,
    subject: rendered.subject,
    bodyText: rendered.body,
    transport: event.mailTransport,
    createdAtMs: nowMs,
  });
  if (inserted) await incrementReminders(db, guest.pk);

  return { skipped: !inserted };
}

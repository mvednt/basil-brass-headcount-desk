import { now } from "../clock";
import type { Db } from "../db/driver";
import { logAudit, recordStateChange } from "../domain/audit";
import { getEvent, markLaunched } from "../domain/events";
import { listGuests } from "../domain/guests";
import { enqueueJob } from "../domain/jobs";
import { enqueueMessage } from "../domain/mailbox";
import { jobKey, sendClaim } from "../ids";
import { renderInvite } from "../mail/render";

export const MAX_REMINDERS = 2;

export interface LaunchResult {
  ok: boolean;
  reason?: string;
  invitesQueued: number;
  remindersScheduled: number;
  cutoffAtMs: number | null;
  firstDispatchAtMs: number | null;
}

/**
 * Launches a validated event.
 *
 * Everything here is idempotent, so a double-clicked launch button, a retried
 * request or a replayed job converges on one invitation per guest:
 *  - invites take a per-guest send claim;
 *  - reminder and cutoff jobs take idempotency keys;
 *  - the event row only moves out of DRAFT once.
 *
 * Timing contract: the cutoff is measured from the first invite dispatch, not
 * from the upload, and is written once. Reminders are scheduled at multiples
 * of the configured gap and only when they land STRICTLY before the cutoff —
 * a reminder at or after the deadline would be pointless and is never queued.
 */
export async function launchEvent(db: Db, eventPk: string): Promise<LaunchResult> {
  const event = await getEvent(db, eventPk);
  if (!event) {
    return { ok: false, reason: "Event not found.", invitesQueued: 0, remindersScheduled: 0, cutoffAtMs: null, firstDispatchAtMs: null };
  }
  if (event.status !== "DRAFT") {
    return {
      ok: false,
      reason: `Event is already ${event.status}. Launching twice would re-invite every guest.`,
      invitesQueued: 0,
      remindersScheduled: 0,
      cutoffAtMs: event.cutoffAtMs,
      firstDispatchAtMs: event.firstDispatchAtMs,
    };
  }

  const guests = await listGuests(db, eventPk);
  if (guests.length === 0) {
    return { ok: false, reason: "Roster is empty.", invitesQueued: 0, remindersScheduled: 0, cutoffAtMs: null, firstDispatchAtMs: null };
  }

  const launchedAtMs = await now(db);
  // The demo dispatches inside the same virtual instant as the launch, so a
  // configured window demonstrates the operating target exactly.
  const firstDispatchAtMs = launchedAtMs;
  const cutoffAtMs = firstDispatchAtMs + event.rsvpWindowMinutes * 60_000;
  const gapMs = event.reminderGapMinutes * 60_000;

  let invitesQueued = 0;
  let remindersScheduled = 0;

  await db.tx(async (tx) => {
    for (const guest of guests) {
      const invite = renderInvite(event, guest, cutoffAtMs);
      const { inserted } = await enqueueMessage(tx, {
        eventPk,
        guestPk: guest.pk,
        kind: "INVITE",
        idempotencyKey: sendClaim.invite(event.eventId, guest.guestId),
        toEmail: guest.email,
        subject: invite.subject,
        bodyText: invite.body,
        transport: event.mailTransport,
        createdAtMs: launchedAtMs,
      });
      if (inserted) invitesQueued += 1;

      for (let n = 1; n <= MAX_REMINDERS; n++) {
        const dueAtMs = firstDispatchAtMs + gapMs * n;
        // Strictly before the exclusive cutoff.
        if (dueAtMs >= cutoffAtMs) break;
        const scheduled = await enqueueJob(tx, {
          eventPk,
          kind: "REMINDER",
          payload: { guestPk: guest.pk, guestId: guest.guestId, reminderNumber: n },
          dueAtMs,
          idempotencyKey: jobKey.reminder(event.eventId, guest.guestId, n),
          createdAtMs: launchedAtMs,
        });
        if (scheduled) remindersScheduled += 1;
      }

      await recordStateChange(tx, {
        eventPk,
        guestPk: guest.pk,
        atMs: launchedAtMs,
        fromState: null,
        toState: "INVITED",
        reason: "Invitation queued at launch.",
        actor: "scheduler",
      });
    }

    await enqueueJob(tx, {
      eventPk,
      kind: "CUTOFF_CLOSE",
      payload: {},
      dueAtMs: cutoffAtMs,
      idempotencyKey: jobKey.cutoffClose(event.eventId),
      createdAtMs: launchedAtMs,
    });

    await markLaunched(tx, eventPk, {
      launchedAtMs,
      firstDispatchAtMs,
      cutoffAtMs,
      uploadToLaunchMs: launchedAtMs - event.createdAtMs,
      launchToDispatchMs: firstDispatchAtMs - launchedAtMs,
    });

    await logAudit(tx, {
      eventPk,
      atMs: launchedAtMs,
      kind: "event_launched",
      summary: `Launched ${event.eventId} with ${guests.length} guests. Window closes ${new Date(
        cutoffAtMs,
      ).toISOString()}.`,
      detail: {
        invitesQueued,
        remindersScheduled,
        cutoffAtMs,
        rsvpWindowMinutes: event.rsvpWindowMinutes,
        reminderGapMinutes: event.reminderGapMinutes,
        uploadToLaunchMs: launchedAtMs - event.createdAtMs,
      },
    });
  });

  return { ok: true, invitesQueued, remindersScheduled, cutoffAtMs, firstDispatchAtMs };
}

/**
 * Upload-to-close SLA assessment.
 *
 * The owner expects a headcount within two hours of the upload. Real-world
 * delay between upload and launch eats into the configured window, so this
 * reports when the two no longer fit together.
 */
export function assessSla(input: {
  createdAtMs: number;
  launchedAtMs: number | null;
  firstDispatchAtMs: number | null;
  cutoffAtMs: number | null;
  slaMinutes: number;
}): { atRisk: boolean; projectedTotalMinutes: number | null; message: string | null } {
  if (input.cutoffAtMs === null) {
    return { atRisk: false, projectedTotalMinutes: null, message: null };
  }
  const totalMs = input.cutoffAtMs - input.createdAtMs;
  const totalMinutes = Math.round(totalMs / 60_000);
  const slaMs = input.slaMinutes * 60_000;

  if (totalMs > slaMs) {
    const overBy = Math.round((totalMs - slaMs) / 60_000);
    const launchDelay = Math.round(((input.launchedAtMs ?? input.createdAtMs) - input.createdAtMs) / 60_000);
    return {
      atRisk: true,
      projectedTotalMinutes: totalMinutes,
      message: `Upload to close is projected at ${totalMinutes} minutes, ${overBy} over the ${input.slaMinutes}-minute target${
        launchDelay > 0 ? ` (${launchDelay} min of that was spent between upload and launch)` : ""
      }.`,
    };
  }
  return { atRisk: false, projectedTotalMinutes: totalMinutes, message: null };
}

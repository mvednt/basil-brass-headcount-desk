import { getConfig } from "../config";
import { now } from "../clock";
import type { Db } from "../db/driver";
import { logAudit } from "../domain/audit";
import { getEvent } from "../domain/events";
import { getGuest, markBounced } from "../domain/guests";
import {
  claimQueuedMessages,
  markAmbiguous,
  markBlocked,
  markFailed,
  markSent,
} from "../domain/mailbox";
import { GUEST_MESSAGE_KINDS, type GuestRecord, type OutboxRecord } from "../domain/types";
import { getTransport, type MailTransport } from "./transport";

/**
 * Outbox dispatcher.
 *
 * The single place where a message actually leaves. Two properties matter:
 *
 *  1. Policy is re-read from the database immediately before every send. A
 *     reminder that was queued an hour ago and a guest who opted out thirty
 *     seconds ago must not collide — so suppression, event state and the
 *     recipient allowlist are all checked here, not only at enqueue time.
 *
 *  2. Nothing is resent blindly. A transient failure backs off; a timeout
 *     whose outcome is genuinely unknown is parked as AMBIGUOUS for
 *     reconciliation. Exactly-once delivery is not promised anywhere.
 */

const BASE_BACKOFF_MS = 15_000;
const MAX_BACKOFF_MS = 10 * 60_000;

function backoffFor(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
}

export interface DispatchSummary {
  claimed: number;
  sent: number;
  blocked: number;
  failed: number;
  ambiguous: number;
}

export async function dispatchOutbox(
  db: Db,
  opts: { limit?: number; transport?: MailTransport } = {},
): Promise<DispatchSummary> {
  const transport = opts.transport ?? getTransport();
  const config = getConfig();
  const nowMs = await now(db);
  const claimed = await claimQueuedMessages(db, nowMs, opts.limit ?? 25);

  const summary: DispatchSummary = {
    claimed: claimed.length,
    sent: 0,
    blocked: 0,
    failed: 0,
    ambiguous: 0,
  };

  // The guest is loaded once per message and handed to both the policy check
  // and the reply-address builder, which used to fetch the same row twice.
  for (const msg of claimed) {
    const guest = msg.guestPk ? await getGuest(db, msg.guestPk) : null;
    const block = await policyBlockReason(db, msg, nowMs, guest);
    if (block) {
      await markBlocked(db, msg.pk, block);
      await logAudit(db, {
        eventPk: msg.eventPk,
        atMs: nowMs,
        kind: "send_blocked",
        summary: `${msg.kind} to ${msg.toEmail} blocked: ${block}`,
        detail: { outboxPk: msg.pk, idempotencyKey: msg.idempotencyKey },
      });
      summary.blocked += 1;
      continue;
    }

    const result = await transport.send({
      from: config.mailFrom,
      to: msg.toEmail,
      subject: msg.subject,
      body: msg.bodyText,
      idempotencyKey: msg.idempotencyKey,
      replyTo: guest ? `rsvp+${guest.replyToken}@${config.replyDomain}` : undefined,
    });

    // One clock read for the batch. Re-reading per message cost four round
    // trips each before the clock was batched, and still costs one, to record
    // instants that differ by milliseconds.
    const after = nowMs;

    if (result.ok) {
      await markSent(db, msg.pk, result.providerMessageId ?? null, after);
      summary.sent += 1;
      continue;
    }

    if (result.ambiguous) {
      await markAmbiguous(db, msg.pk, result.error ?? "Delivery state unknown");
      await logAudit(db, {
        eventPk: msg.eventPk,
        atMs: after,
        kind: "send_ambiguous",
        summary: `${msg.kind} to ${msg.toEmail} may or may not have been delivered. Reconcile before resending.`,
        detail: { outboxPk: msg.pk, error: result.error },
      });
      summary.ambiguous += 1;
      continue;
    }

    if (result.hardBounce && msg.guestPk) {
      // A permanently undeliverable address is suppressed so the scheduler
      // stops trying, and stays visible to the host on the exceptions tab.
      const guest = await getGuest(db, msg.guestPk);
      if (guest) {
        await markBounced(db, guest, {
          atMs: after,
          reason: result.error ?? "Permanent delivery failure",
        });
      }
      await markFailed(db, msg, result.error ?? "Hard bounce", null);
      summary.failed += 1;
      continue;
    }

    const retryAt = result.retryable ? after + backoffFor(msg.attempts) : null;
    await markFailed(db, msg, result.error ?? "Send failed", retryAt);
    if (retryAt === null) summary.failed += 1;
  }

  return summary;
}

/**
 * Re-checks every reason this message must not go out, right now.
 *
 * Returns the reason, or null to proceed.
 */
async function policyBlockReason(
  db: Db,
  msg: OutboxRecord,
  nowMs: number,
  guest: GuestRecord | null,
): Promise<string | null> {
  const config = getConfig();

  // Recipient allowlist. Applies to every non-simulated transport, so a
  // misconfigured real run cannot mail a synthetic fixture address.
  if (config.mailTransport !== "simulated" && config.allowedTestRecipients) {
    if (!config.allowedTestRecipients.includes(msg.toEmail.toLowerCase())) {
      return `Recipient is not in BB_ALLOWED_TEST_RECIPIENTS (${config.mailTransport} transport).`;
    }
  }

  const event = msg.eventPk ? await getEvent(db, msg.eventPk) : null;
  if (msg.eventPk && !event) return "Event no longer exists.";

  const isGuestMessage = GUEST_MESSAGE_KINDS.includes(msg.kind);

  // A rejected-workbook notice has no event row. It is host-addressed by
  // construction and has already cleared the allowlist above.
  if (!event) {
    return isGuestMessage ? "Guest message with no event." : null;
  }

  if (isGuestMessage) {
    if (!msg.guestPk) return "Guest message with no guest.";
    if (!guest) return "Guest no longer exists.";

    // The latched suppression check. This is the guarantee that a reminder
    // queued before an opt-out cannot still be delivered after it.
    if (guest.suppressed) {
      return `Guest is suppressed (${guest.suppressionReason ?? "unknown reason"}).`;
    }
    if (guest.bounced) return "Guest address previously bounced.";

    // Recipient mapping must still agree with the roster.
    if (guest.email.toLowerCase() !== msg.toEmail.toLowerCase()) {
      return "Recipient address no longer matches the roster entry.";
    }

    // Invites, reminders and clarifications are pointless or wrong after the
    // window shuts. Waitlist notices are part of the closeout and allowed.
    if (msg.kind !== "WAITLIST") {
      if (event.cutoffAtMs !== null && nowMs >= event.cutoffAtMs) {
        return "RSVP window has closed; a stale reminder must not be sent.";
      }
      if (event.status === "CLOSED" || event.status === "CLOSING" || event.status === "CLOSE_FAILED") {
        return `Event is ${event.status}.`;
      }
    }

    if (msg.kind === "REMINDER" && guest.rsvpState !== "NO_REPLY") {
      return `Guest has already replied (${guest.rsvpState}).`;
    }
  } else {
    // Host messages may only ever go to the host address on the event row.
    if (msg.toEmail.toLowerCase() !== event.hostEmail.toLowerCase()) {
      return "Host message addressed to something other than the event host.";
    }
  }

  return null;
}


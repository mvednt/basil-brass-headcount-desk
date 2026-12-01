import { DIETARY_LABELS, type DietaryRequirement } from "../interpret/schema";
import { formatIst } from "../time";
import type { EventRecord, FinalStatus, GuestRecord } from "../domain/types";
import type { ImportIssue } from "../intake/contract";

/**
 * Message rendering.
 *
 * One rule governs every subject: it begins with the event id in brackets, so
 * the host and the guests can find the thread. The two subjects the brief
 * fixes exactly are "[EV-01] Final headcount" and "[EV-01] ESCALATION [G004]".
 */

export interface RenderedMessage {
  subject: string;
  body: string;
}

export function subjectPrefix(eventId: string | null | undefined): string {
  return eventId ? `[${eventId}] ` : "";
}

function signOff(event: EventRecord): string {
  return `\n\nBasil & Brass Events\n${event.eventName}`;
}

/** How a guest replies. Plain reply works; the address carries the token. */
function replyInstruction(): string {
  return "Just reply to this email in your own words — there is no form to fill in.";
}

export function renderInvite(
  event: EventRecord,
  guest: GuestRecord,
  deadlineMs: number,
): RenderedMessage {
  return {
    subject: `${subjectPrefix(event.eventId)}You're invited: ${event.eventName}`,
    body: `Hello ${guest.name},

You're invited to ${event.eventName}.

Could you let us know three things?
  1. Are you able to come?
  2. Are you bringing anyone with you, and how many?
  3. Do you or your guests have any dietary requirements?

${replyInstruction()}

Please reply by ${formatIst(deadlineMs)}. We need a final headcount for the caterer by then.${signOff(event)}`,
  };
}

export function renderReminder(
  event: EventRecord,
  guest: GuestRecord,
  reminderNumber: number,
  deadlineMs: number,
): RenderedMessage {
  const nudge =
    reminderNumber >= 2
      ? "This is our last reminder before we close the list."
      : "We haven't heard back from you yet.";
  return {
    subject: `${subjectPrefix(event.eventId)}Reminder: ${event.eventName}`,
    body: `Hello ${guest.name},

${nudge}

Are you able to come to ${event.eventName}? If you are, please tell us how many of you there will be in total and whether anyone has dietary requirements.

${replyInstruction()}

The list closes at ${formatIst(deadlineMs)}.${signOff(event)}`,
  };
}

export function renderClarification(
  event: EventRecord,
  guest: GuestRecord,
  topic: "attendance" | "party_size" | "dietary",
  deadlineMs: number,
): RenderedMessage {
  const question = {
    attendance:
      "We weren't sure from your reply whether you're able to join us. Could you confirm with a simple yes or no?",
    party_size:
      "Thanks for confirming you can come. How many seats should we hold in total, including yourself?",
    dietary:
      "Thanks for confirming. You mentioned a dietary requirement — could you tell us exactly what it is, and who in your party it's for?",
  }[topic];

  return {
    subject: `${subjectPrefix(event.eventId)}Quick question about ${event.eventName}`,
    body: `Hello ${guest.name},

${question}

${replyInstruction()}

We need to close the list at ${formatIst(deadlineMs)}. If we don't hear back by then we'll have to leave your seat out of the final count.${signOff(event)}`,
  };
}

export function renderWaitlist(event: EventRecord, guest: GuestRecord): RenderedMessage {
  return {
    subject: `${subjectPrefix(event.eventId)}Waitlist for ${event.eventName}`,
    body: `Hello ${guest.name},

Thank you for replying about ${event.eventName}.

We're sorry — the venue reached its capacity before we could fit your party, so you are on the waitlist and we have NOT been able to confirm any seats for you. Please do not plan to attend on the basis of this message.

If a space opens up, someone from Basil & Brass will contact you directly.${signOff(event)}`,
  };
}

// ---------------------------------------------------------------------------
// Host messages
// ---------------------------------------------------------------------------

export interface ReportLine {
  guestId: string;
  status: FinalStatus;
  seats: number;
}

export interface DietaryCount {
  requirement: string;
  label: string;
  count: number;
  isAllergy: boolean;
}

export interface HostReportData {
  lines: ReportLine[];
  totalSeats: number;
  capacity: number;
  dietary: DietaryCount[];
  unknownDietaryCount: number;
  escalatedVipIds: string[];
  waitlistedIds: string[];
  frozenAtMs: number;
}

/**
 * The final headcount email.
 *
 * Format is fixed by the brief: one line per original roster guest as
 * `G001 | ATTENDING | 2`, then the total including plus-ones, then a count of
 * each dietary requirement. Only ATTENDING rows may carry seats.
 */
export function renderHostReport(event: EventRecord, data: HostReportData): RenderedMessage {
  const lines = data.lines.map((l) => `${l.guestId} | ${l.status} | ${l.seats}`).join("\n");

  const dietLines =
    data.dietary.length === 0
      ? "  (none recorded)"
      : data.dietary
          .map((d) => `  ${d.label}: ${d.count}${d.isAllergy ? "   ** allergy **" : ""}`)
          .join("\n");

  const unknownLine =
    data.unknownDietaryCount > 0
      ? `\n  Unconfirmed or unidentified dietary details: ${data.unknownDietaryCount}`
      : "";

  const escalations =
    data.escalatedVipIds.length > 0
      ? `\n\nVIPs with no reply (excluded from the total, escalated separately): ${data.escalatedVipIds.join(
          ", ",
        )}`
      : "";

  const waitlist =
    data.waitlistedIds.length > 0
      ? `\n\nWaitlisted parties (no seats confirmed): ${data.waitlistedIds.join(", ")}`
      : "";

  return {
    subject: `${subjectPrefix(event.eventId)}Final headcount`,
    body: `Final headcount for ${event.eventName}
Event ID: ${event.eventId}
List closed: ${formatIst(data.frozenAtMs)}

${lines}

Total headcount including plus-ones: ${data.totalSeats}
Venue capacity: ${data.capacity}

Dietary requirements (attending people only):
${dietLines}${unknownLine}${escalations}${waitlist}

This count covers confirmed attending parties only. Waitlisted and declined parties are excluded.`,
  };
}

/** One per unanswered VIP. Subject format is fixed by the brief. */
export function renderHostEscalation(event: EventRecord, guest: GuestRecord): RenderedMessage {
  return {
    subject: `${subjectPrefix(event.eventId)}ESCALATION [${guest.guestId}]`,
    body: `${guest.name} (${guest.guestId}) is a VIP and has not replied by the time the RSVP window closed for ${event.eventName}.

They are NOT counted in the final headcount. This one is your call.

Guest:    ${guest.name}
Guest ID: ${guest.guestId}
Email:    ${guest.email}
Invited:  ${formatIst(event.firstDispatchAtMs)}
Reminders sent: ${guest.remindersSent}
Window closed:  ${formatIst(event.cutoffAtMs)}

If you want them included, contact them directly and adjust the catering order yourself.${signOff(
      event,
    )}`,
  };
}

/** Sent when a workbook is rejected and a valid host address was resolvable. */
export function renderHostValidationError(
  eventId: string | null,
  eventName: string | null,
  filename: string,
  issues: ImportIssue[],
): RenderedMessage {
  const list = issues
    .map((i) => {
      const where = [
        i.sheet ? `sheet "${i.sheet}"` : null,
        i.row ? `row ${i.row}` : null,
        i.column ? `column ${i.column}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      return `  - ${where ? `${where}: ` : ""}${i.message}`;
    })
    .join("\n");

  return {
    subject: `${subjectPrefix(eventId)}Guest list could not be processed`,
    body: `The guest list you uploaded could not be processed, so nothing has been sent to any guest.

File: ${filename}
${eventName ? `Event: ${eventName}\n` : ""}
What needs fixing:
${list}

Correct the file and upload it again. No guest has been contacted.

Basil & Brass Events`,
  };
}

/**
 * Sent when the release checks block a final report.
 *
 * Deliberately never labelled as the final headcount: the host must be able to
 * tell at a glance that this is not the report they were waiting for.
 */
export function renderHostException(
  event: EventRecord,
  reason: string,
  failedChecks: { name: string; detail: string }[],
): RenderedMessage {
  const list = failedChecks.map((c) => `  - ${c.name}: ${c.detail}`).join("\n");
  return {
    subject: `${subjectPrefix(event.eventId)}ACTION NEEDED: final headcount could not be released`,
    body: `This is NOT the final headcount.

The RSVP window for ${event.eventName} closed, but the final report failed its release checks and has been held back. No headcount and no waitlist notices have gone out.

Reason: ${reason}

Checks that failed:
${list}

Any VIP escalations for this event have been sent separately and are unaffected.

Open the Headcount Desk to review the held report and rerun the close once the problem is understood.${signOff(
      event,
    )}`,
  };
}

export function dietaryLabel(requirement: string): string {
  return DIETARY_LABELS[requirement as DietaryRequirement] ?? requirement;
}

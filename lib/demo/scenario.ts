import { readFileSync } from "node:fs";
import { join } from "node:path";
import { advanceClock, now, setClockTo } from "../clock";
import { guidedWorkbook } from "./workbook-builder";
import type { Db } from "../db/driver";
import { createEvent } from "../domain/events";
import { listGuests } from "../domain/guests";
import { getConfig } from "../config";
import { parseWorkbook } from "../intake/workbook";
import { launchEvent } from "../workflow/launch";
import { tick } from "../workflow/scheduler";
import { ingestInbound } from "../workflow/inbound";
import type { MailTransport } from "../mail/transport";

/**
 * The guided demo scenario from the brief, as a replayable script.
 *
 * Deliberately expressed as timed inputs rather than direct state writes:
 * every reply goes through the real inbound path — token matching, dedupe,
 * cleaning, interpretation, the five checks — so running this exercises the
 * system rather than narrating it.
 */

export interface ScriptedReply {
  /** Minutes after the first invite dispatch. */
  atMinutes: number;
  guestId: string;
  body: string;
  /** Overrides for the awkward cases: wrong sender, bots, duplicates. */
  fromOverride?: string;
  headers?: Record<string, string>;
  subjectOverride?: string;
  providerMessageId?: string;
  note?: string;
}

export const GUIDED_REPLIES: ScriptedReply[] = [
  {
    atMinutes: 5,
    guestId: "G001",
    body: "Yes, I will be there with my wife. She is vegetarian.",
    note: "Early non-VIP party of two with one confirmed vegetarian.",
  },
  {
    atMinutes: 8,
    guestId: "G002",
    body: "Sorry, I cannot make it this time. Have a lovely evening.",
    note: "Explicit decline. Suppression latches; no further mail.",
  },
  {
    atMinutes: 12,
    guestId: "G003",
    body: "Maybe, let me check my calendar and get back to you.",
    note: "Ambiguous: triggers exactly one clarification.",
  },
  {
    atMinutes: 40,
    guestId: "G003",
    body: "Yes, 2 of us will come. No dietary requirements.",
    note: "Clarification answered. Acceptance time starts here, after G001.",
  },
  {
    atMinutes: 50,
    guestId: "G005",
    body: "Yes, just me. I have a nut allergy.",
    note: "Later-responding VIP: still allocated ahead of earlier non-VIPs.",
  },
];

/** Extra cases the brief asks to be demonstrated alongside the happy path. */
export const EDGE_REPLIES: ScriptedReply[] = [
  {
    atMinutes: 20,
    guestId: "G004",
    body: "I am currently out of the office and will return next week.",
    headers: { "auto-submitted": "auto-replied" },
    note: "Out-of-office is not an RSVP; G004 stays NO_REPLY and is escalated.",
  },
  {
    atMinutes: 22,
    guestId: "G001",
    body: "Yes, I will be there with my wife. She is vegetarian.",
    providerMessageId: "duplicate-of-g001-first-reply",
    note: "Webhook re-delivery: recorded once, no second state change.",
  },
  {
    atMinutes: 24,
    guestId: "G002",
    fromOverride: "someone.else@example.com",
    body: "Actually put me down for four people.",
    note: "Sender does not match the roster address: recorded, never applied.",
  },
];

export interface ScenarioOptions {
  fixturePath?: string;
  transport?: MailTransport;
  /** Include the out-of-office, duplicate and wrong-sender cases. */
  includeEdgeCases?: boolean;
  /** Pin the virtual clock so timings are reproducible. */
  startAtMs?: number;
  onStep?: (label: string, detail?: unknown) => void;
}

export interface ScenarioResult {
  eventPk: string;
  eventId: string;
  firstDispatchAtMs: number;
  cutoffAtMs: number;
  steps: { atMs: number; label: string }[];
}

export const DEFAULT_FIXTURE = join(process.cwd(), "fixtures", "generated", "guided-scenario.xlsx");

/**
 * Sets up and plays the scenario up to (but not including) the close.
 *
 * The caller advances to the cutoff and ticks, so a test can inspect the
 * pre-close state or inject a fault first.
 */
export async function runGuidedScenario(
  db: Db,
  opts: ScenarioOptions = {},
): Promise<ScenarioResult> {
  const config = getConfig();
  const log = opts.onStep ?? (() => {});
  const steps: { atMs: number; label: string }[] = [];

  // A pinned, frozen clock keeps the whole run deterministic.
  const startAtMs = opts.startAtMs ?? Date.parse("2026-12-01T09:00:00.000Z");
  await setClockTo(db, startAtMs, 0);

  // Built in memory unless a specific fixture file was requested, so the
  // seeded demo works in a serverless bundle with no fixtures directory.
  const bytes = opts.fixturePath ? readFileSync(opts.fixturePath) : await guidedWorkbook();
  const filename = opts.fixturePath ? (opts.fixturePath.split("/").pop() ?? "upload.xlsx") : "guided-scenario.xlsx";
  const parsed = await parseWorkbook(bytes, {
    maxBytes: config.maxUploadBytes,
    maxRosterRows: config.maxRosterRows,
    maxIntervalMinutes: config.maxIntervalMinutes,
  });
  if (!parsed.ok) {
    throw new Error(
      `Scenario fixture did not validate: ${parsed.errors.map((e) => e.message).join("; ")}`,
    );
  }

  const created = await createEvent(db, {
    parsed: parsed.event,
    guests: parsed.guests,
    fingerprint: parsed.fingerprint,
    filename,
    workbookB64: bytes.toString("base64"),
    createdAtMs: startAtMs,
    demoMode: true,
    mailTransport: config.mailTransport,
  });
  if (!created.ok) {
    throw new Error(`Scenario event could not be created: ${created.reason}`);
  }
  const eventPk = created.event.pk;
  log("event_created", { eventId: created.event.eventId, guests: parsed.guests.length });
  steps.push({ atMs: startAtMs, label: `Workbook validated and accepted (${parsed.guests.length} guests)` });

  const launch = await launchEvent(db, eventPk);
  if (!launch.ok) throw new Error(`Launch failed: ${launch.reason}`);
  log("launched", launch);
  steps.push({
    atMs: startAtMs,
    label: `Launched: ${launch.invitesQueued} invites queued, ${launch.remindersScheduled} reminders scheduled`,
  });

  // Dispatch the invitations in the same virtual instant as the launch.
  await tick(db, { transport: opts.transport, force: true });
  steps.push({ atMs: startAtMs, label: "Invitations dispatched" });

  const firstDispatchAtMs = launch.firstDispatchAtMs!;
  const cutoffAtMs = launch.cutoffAtMs!;

  const guests = await listGuests(db, eventPk);
  const byId = new Map(guests.map((g) => [g.guestId, g]));

  const replies = [...GUIDED_REPLIES, ...(opts.includeEdgeCases ? EDGE_REPLIES : [])].sort(
    (a, b) => a.atMinutes - b.atMinutes,
  );

  let currentMinutes = 0;
  for (const reply of replies) {
    if (reply.atMinutes > currentMinutes) {
      await advanceClock(db, (reply.atMinutes - currentMinutes) * 60_000);
      currentMinutes = reply.atMinutes;
      // Let any reminders that fell due actually go out before the next reply.
      await tick(db, { transport: opts.transport, force: true });
    }

    const guest = byId.get(reply.guestId);
    if (!guest) throw new Error(`Scenario references unknown guest ${reply.guestId}`);

    const result = await ingestInbound(
      db,
      {
        from: reply.fromOverride ?? guest.email,
        to: `rsvp+${guest.replyToken}@${config.replyDomain}`,
        subject: reply.subjectOverride ?? `Re: [${created.event.eventId}] You're invited`,
        text: reply.body,
        headers: reply.headers,
        providerMessageId: reply.providerMessageId,
        // The simulated transport is authenticated by construction.
        signatureVerified: true,
      },
      { eventPkHint: eventPk },
    );

    log("reply", { guestId: reply.guestId, status: result.status, action: result.action?.kind });
    steps.push({
      atMs: firstDispatchAtMs + reply.atMinutes * 60_000,
      label: `${reply.guestId} replied → ${result.status}${
        result.action ? ` (${result.action.kind})` : ""
      }`,
    });

    // Deliver any clarification the checker queued.
    await tick(db, { transport: opts.transport, force: true });
  }

  return {
    eventPk,
    eventId: created.event.eventId,
    firstDispatchAtMs,
    cutoffAtMs,
    steps,
  };
}

/**
 * Advances past the exclusive cutoff and runs the close.
 *
 * Steps forward in intervals, ticking at each one, rather than jumping
 * straight to the cutoff. A single jump would leave every reminder scheduled
 * in the skipped span overdue, and the scheduler would then correctly refuse
 * to send them as stale — which is right behaviour but a misleading demo. A
 * real deployment ticks continuously, so the demo does too.
 */
export async function advanceToClose(
  db: Db,
  scenario: ScenarioResult,
  opts: { transport?: MailTransport; stepMinutes?: number } = {},
): Promise<void> {
  // Jump to the next moment something is actually due, rather than stepping
  // through fixed intervals. A 120-minute window used to cost 12 ticks of
  // mostly-empty work; with two reminder slots it now costs two or three.
  // Nothing observes the instants in between, and skipping them cannot skip a
  // job: every due job is still claimed by the tick that follows the jump.
  let current = await now(db);

  for (let guard = 0; guard < 50; guard += 1) {
    if (current >= scenario.cutoffAtMs) break;
    const next = await db.get<{ due: unknown }>(
      `SELECT MIN(due_at_ms) AS due FROM jobs
        WHERE event_pk = ? AND status = 'PENDING'
          AND due_at_ms > ? AND due_at_ms < ?`,
      [scenario.eventPk, current, scenario.cutoffAtMs],
    );
    if (next?.due === null || next?.due === undefined) break;
    await advanceClock(db, Number(next.due) - current);
    await tick(db, { transport: opts.transport, force: true });
    current = await now(db);
  }

  if (current < scenario.cutoffAtMs) {
    await advanceClock(db, scenario.cutoffAtMs - current);
  }

  // One millisecond past the exclusive cutoff, then close.
  await advanceClock(db, 1);
  await tick(db, { transport: opts.transport, force: true });
}

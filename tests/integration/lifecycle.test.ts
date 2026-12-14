import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteDb } from "@/lib/db/sqlite-driver";
import { migrate, type Db } from "@/lib/db";
import { advanceClock, minutes, now, setClockTo } from "@/lib/clock";
import { createEvent, getEvent, setCutoff } from "@/lib/domain/events";
import { listGuests } from "@/lib/domain/guests";
import { listJobs } from "@/lib/domain/jobs";
import { listOutbox } from "@/lib/domain/mailbox";
import { parseWorkbook } from "@/lib/intake/workbook";
import { launchEvent } from "@/lib/workflow/launch";
import { tick } from "@/lib/workflow/scheduler";
import { ingestInbound } from "@/lib/workflow/inbound";
import { closeEvent } from "@/lib/workflow/close";
import { advanceToClose, runGuidedScenario } from "@/lib/demo/scenario";
import { guidedWorkbook } from "@/lib/demo/workbook-builder";

const OPTS = { maxBytes: 2 * 1024 * 1024, maxRosterRows: 1000, maxIntervalMinutes: 120 };
const T0 = Date.parse("2026-12-01T09:00:00.000Z");

const tmpDirs: string[] = [];

/** A file-backed store, so "restart" can mean a genuinely new handle. */
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-test-"));
  tmpDirs.push(dir);
  return join(dir, "headcount.db");
}

async function openDb(path: string): Promise<Db> {
  const db = createSqliteDb(path);
  await migrate(db);
  return db;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function seedEvent(db: Db) {
  await setClockTo(db, T0, 0);
  const bytes = await guidedWorkbook();
  const parsed = await parseWorkbook(bytes, OPTS);
  if (!parsed.ok) throw new Error("fixture did not parse");
  const created = await createEvent(db, {
    parsed: parsed.event,
    guests: parsed.guests,
    fingerprint: parsed.fingerprint,
    filename: "guided.xlsx",
    workbookB64: bytes.toString("base64"),
    createdAtMs: T0,
    demoMode: true,
    mailTransport: "simulated",
  });
  if (!created.ok) throw new Error(`createEvent failed: ${created.reason}`);
  return created.event;
}

async function replyAs(db: Db, eventPk: string, guestId: string, text: string, messageId?: string) {
  const guests = await listGuests(db, eventPk);
  const guest = guests.find((g) => g.guestId === guestId)!;
  return ingestInbound(
    db,
    {
      from: guest.email,
      to: `rsvp+${guest.replyToken}@reply.basilandbrass.example`,
      subject: "Re: [EV-01] You're invited",
      text,
      providerMessageId: messageId,
      signatureVerified: true,
    },
    { eventPkHint: eventPk },
  );
}

// ---------------------------------------------------------------------------

describe("end-to-end guided scenario", () => {
  it("produces the outcome the brief specifies", async () => {
    const db = await openDb(tempDbPath());
    const scenario = await runGuidedScenario(db, { includeEdgeCases: true });
    await advanceToClose(db, scenario);

    const event = await getEvent(db, scenario.eventPk);
    expect(event!.status).toBe("CLOSED");

    const guests = await listGuests(db, scenario.eventPk);
    const byId = Object.fromEntries(guests.map((g) => [g.guestId, g]));

    expect(byId.G001.finalStatus).toBe("ATTENDING");
    expect(byId.G001.finalSeats).toBe(2);
    expect(byId.G002.finalStatus).toBe("DECLINED");
    expect(byId.G003.finalStatus).toBe("WAITLISTED");
    expect(byId.G003.finalSeats).toBe(0);
    expect(byId.G004.finalStatus).toBe("NO_REPLY");
    expect(byId.G005.finalStatus).toBe("ATTENDING");
    expect(byId.G005.finalSeats).toBe(1);

    const snapshot = await db.get<{ report_body: string; checks_json: string; released: number }>(
      `SELECT report_body, checks_json, released FROM snapshots WHERE event_pk = ? ORDER BY seq DESC LIMIT 1`,
      [scenario.eventPk],
    );
    const checks = JSON.parse(snapshot!.checks_json) as { name: string; passed: boolean }[];
    expect(checks.filter((c) => !c.passed)).toEqual([]);
    expect(snapshot!.released).toBe(1);

    // The exact contract lines from the brief.
    const body = snapshot!.report_body;
    expect(body).toContain("G001 | ATTENDING | 2");
    expect(body).toContain("G002 | DECLINED | 0");
    expect(body).toContain("G003 | WAITLISTED | 0");
    expect(body).toContain("G004 | NO_REPLY | 0");
    expect(body).toContain("G005 | ATTENDING | 1");
    expect(body).toContain("Total headcount including plus-ones: 3");
    expect(body).toMatch(/Nut allergy: 1/);
    expect(body).toMatch(/Vegetarian: 1/);

    const outbox = await listOutbox(db, scenario.eventPk);
    const report = outbox.filter((m) => m.kind === "HOST_REPORT");
    expect(report).toHaveLength(1);
    expect(report[0].subject).toBe("[EV-01] Final headcount");
    expect(report[0].toEmail).toBe("host@basilandbrass.example");

    const escalations = outbox.filter((m) => m.kind === "HOST_ESCALATION");
    expect(escalations).toHaveLength(1);
    expect(escalations[0].subject).toBe("[EV-01] ESCALATION [G004]");
    expect(escalations[0].toEmail).toBe("host@basilandbrass.example");

    // Every guest-facing message went to a roster address and nowhere else.
    const rosterAddresses = new Set(guests.map((g) => g.email));
    for (const m of outbox.filter((x) => !x.kind.startsWith("HOST_"))) {
      expect(rosterAddresses.has(m.toEmail)).toBe(true);
    }
    // Nothing anywhere addressed to a caterer or third party.
    for (const m of outbox) {
      expect(m.subject.startsWith("[EV-01]")).toBe(true);
      expect(m.toEmail === "host@basilandbrass.example" || rosterAddresses.has(m.toEmail)).toBe(true);
    }

    await db.close();
  });

  it("gives a VIP two reminders and stops there", async () => {
    const db = await openDb(tempDbPath());
    const scenario = await runGuidedScenario(db);
    await advanceToClose(db, scenario);

    const guests = await listGuests(db, scenario.eventPk);
    const g004 = guests.find((g) => g.guestId === "G004")!;
    expect(g004.remindersSent).toBe(2);

    const reminders = (await listOutbox(db, scenario.eventPk)).filter(
      (m) => m.kind === "REMINDER" && m.guestPk === g004.pk,
    );
    expect(reminders).toHaveLength(2);
    await db.close();
  });
});

// ---------------------------------------------------------------------------

describe("invitations and reminders", () => {
  it("sends exactly one invite per guest", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await tick(db, { force: true });

    const invites = (await listOutbox(db, event.pk)).filter((m) => m.kind === "INVITE");
    expect(invites).toHaveLength(5);
    expect(new Set(invites.map((m) => m.toEmail)).size).toBe(5);
    expect(invites.every((m) => m.status === "SENT")).toBe(true);
    await db.close();
  });

  it("refuses a second launch rather than re-inviting everyone", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    const first = await launchEvent(db, event.pk);
    const second = await launchEvent(db, event.pk);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(second.reason).toMatch(/already/i);

    const invites = (await listOutbox(db, event.pk)).filter((m) => m.kind === "INVITE");
    expect(invites).toHaveLength(5);
    await db.close();
  });

  it("schedules no reminder at or after the cutoff", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    const launch = await launchEvent(db, event.pk);

    const jobs = await listJobs(db, event.pk);
    const reminders = jobs.filter((j) => j.kind === "REMINDER");
    // 5 guests x 2 reminders, all strictly inside a 120-minute window.
    expect(reminders).toHaveLength(10);
    for (const j of reminders) expect(j.dueAtMs).toBeLessThan(launch.cutoffAtMs!);
    await db.close();
  });

  it("stops reminding a guest the moment they reply", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await tick(db, { force: true });

    await advanceClock(db, minutes(5));
    await replyAs(db, event.pk, "G001", "Yes, just me.");

    // Push past both reminder slots.
    await advanceClock(db, minutes(70));
    await tick(db, { force: true });

    const guests = await listGuests(db, event.pk);
    const g001 = guests.find((g) => g.guestId === "G001")!;
    expect(g001.remindersSent).toBe(0);
    await db.close();
  });

  it("never dispatches a queued reminder after suppression commits", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await tick(db, { force: true });

    // Reach the first reminder slot but do NOT dispatch yet.
    await advanceClock(db, minutes(31));

    // The guest opts out in the same instant the reminder is due.
    await replyAs(db, event.pk, "G002", "Please unsubscribe me.");

    await tick(db, { force: true });

    const guests = await listGuests(db, event.pk);
    const g002 = guests.find((g) => g.guestId === "G002")!;
    expect(g002.suppressed).toBe(true);

    const toG002 = (await listOutbox(db, event.pk)).filter((m) => m.guestPk === g002.pk);
    const delivered = toG002.filter((m) => m.status === "SENT" && m.kind !== "INVITE");
    expect(delivered).toEqual([]);
    await db.close();
  });

  it("drops an overdue reminder rather than sending it after the cutoff", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await tick(db, { force: true });

    // Simulate the process being down across both reminder slots.
    await advanceClock(db, minutes(121));
    await tick(db, { force: true });

    const reminders = (await listOutbox(db, event.pk)).filter((m) => m.kind === "REMINDER");
    expect(reminders).toEqual([]);
    await db.close();
  });
});

// ---------------------------------------------------------------------------

describe("inbound handling", () => {
  it("records a duplicate webhook once and applies no second change", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await advanceClock(db, minutes(5));

    const first = await replyAs(db, event.pk, "G001", "Yes, just me.", "dup-1");
    const second = await replyAs(db, event.pk, "G001", "Yes, 4 of us.", "dup-1");

    expect(first.status).toBe("applied");
    expect(second.status).toBe("duplicate");

    const g001 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G001")!;
    expect(g001.partySize).toBe(1);
    await db.close();
  });

  it("records a wrong-sender message without applying it", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await advanceClock(db, minutes(5));

    const guests = await listGuests(db, event.pk);
    const g001 = guests.find((g) => g.guestId === "G001")!;
    const r = await ingestInbound(
      db,
      {
        from: "impostor@example.com",
        to: `rsvp+${g001.replyToken}@reply.basilandbrass.example`,
        subject: "Re: [EV-01] You're invited",
        text: "Yes, put me down for 4.",
        signatureVerified: true,
      },
      { eventPkHint: event.pk },
    );

    expect(r.status).toBe("ignored");
    const after = (await listGuests(db, event.pk)).find((g) => g.guestId === "G001")!;
    expect(after.rsvpState).toBe("NO_REPLY");
    await db.close();
  });

  it("treats a reply exactly at the cutoff as late and audit-only", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    const launch = await launchEvent(db, event.pk);

    const current = await now(db);
    await advanceClock(db, launch.cutoffAtMs! - current);
    expect(await now(db)).toBe(launch.cutoffAtMs);

    const r = await replyAs(db, event.pk, "G001", "Yes, just me.");
    expect(r.status).toBe("ignored");

    const g001 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G001")!;
    expect(g001.rsvpState).toBe("NO_REPLY");
    await db.close();
  });

  it("accepts a reply one millisecond before the cutoff", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    const launch = await launchEvent(db, event.pk);

    const current = await now(db);
    await advanceClock(db, launch.cutoffAtMs! - current - 1);

    const r = await replyAs(db, event.pk, "G001", "Yes, just me.");
    expect(r.status).toBe("applied");
    await db.close();
  });

  it("runs maybe -> clarification -> acceptance", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await tick(db, { force: true });

    await advanceClock(db, minutes(5));
    const first = await replyAs(db, event.pk, "G003", "Maybe, let me check.", "m1");
    expect(first.action?.kind).toBe("CLARIFY");
    await tick(db, { force: true });

    const clar = (await listOutbox(db, event.pk)).filter((m) => m.kind === "CLARIFICATION");
    expect(clar).toHaveLength(1);

    await advanceClock(db, minutes(10));
    const second = await replyAs(db, event.pk, "G003", "Yes, 2 of us.", "m2");
    expect(second.action?.kind).toBe("ACCEPT");

    const g003 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G003")!;
    expect(g003.rsvpState).toBe("ACCEPTED");
    expect(g003.partySize).toBe(2);
    expect(g003.clarificationsSent).toBe(1);
    await db.close();
  });

  it("gives zero seats when a second reply is still unclear, and only asks once", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);

    await advanceClock(db, minutes(5));
    await replyAs(db, event.pk, "G003", "Maybe, let me check.", "u1");
    await advanceClock(db, minutes(5));
    await replyAs(db, event.pk, "G003", "Still not sure sorry.", "u2");

    const g003 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G003")!;
    expect(g003.rsvpState).toBe("DECLINED");
    expect(g003.unresolvedReason).toBe("SECOND_REPLY_STILL_UNCLEAR");
    expect(g003.clarificationsSent).toBe(1);
    await db.close();
  });

  it("lets a declined guest change their mind but keeps suppression latched", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);

    await advanceClock(db, minutes(5));
    await replyAs(db, event.pk, "G002", "Sorry, I cannot make it.", "d1");
    let g002 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G002")!;
    expect(g002.suppressed).toBe(true);

    await advanceClock(db, minutes(10));
    await replyAs(db, event.pk, "G002", "Actually my plans changed, I'll be there, just me.", "d2");

    g002 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G002")!;
    expect(g002.rsvpState).toBe("ACCEPTED");
    expect(g002.partySize).toBe(1);
    // Latched: the seat is honoured, the mailbox stays closed.
    expect(g002.suppressed).toBe(true);
    await db.close();
  });
});

// ---------------------------------------------------------------------------

describe("matching an inbound reply", () => {
  /**
   * The route a real reply takes when the plus-addressed token does not
   * survive: match the event from the subject, then the guest from the
   * sender. Every other inbound test passes an eventPkHint, which skips this
   * lookup entirely — which is how a broken subject regex went unnoticed.
   */
  it("matches on subject and sender when there is no token and no hint", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await advanceClock(db, minutes(5));

    const r = await ingestInbound(db, {
      from: "neha.joshi@example.com",
      to: "rsvp@reply.basilandbrass.example", // no +token
      subject: "Re: [EV-01] You're invited: Annual Client Dinner",
      text: "Yes, I will be there with my wife. She is vegetarian.",
      signatureVerified: true,
    });

    expect(r.status).toBe("applied");
    expect(r.guestId).toBe("G001");

    const g001 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G001")!;
    expect(g001.rsvpState).toBe("ACCEPTED");
    expect(g001.partySize).toBe(2);
    await db.close();
  });

  it("still does not match a sender who is not on the roster", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);
    await advanceClock(db, minutes(5));

    const r = await ingestInbound(db, {
      from: "stranger@example.com",
      to: "rsvp@reply.basilandbrass.example",
      subject: "Re: [EV-01] You're invited",
      text: "Yes, put me down for four.",
      signatureVerified: true,
    });

    expect(r.status).toBe("unmatched");
    await db.close();
  });
});

describe("persistence and recovery", () => {
  it("resumes from disk in a fresh instance", async () => {
    const path = tempDbPath();

    const db1 = await openDb(path);
    const event = await seedEvent(db1);
    await launchEvent(db1, event.pk);
    await tick(db1, { force: true });
    await advanceClock(db1, minutes(5));
    await replyAs(db1, event.pk, "G001", "Yes, I'll be there with my wife. She is vegetarian.");
    await db1.close();

    // A genuinely new handle, as after a restart.
    const db2 = await openDb(path);
    const guests = await listGuests(db2, event.pk);
    const g001 = guests.find((g) => g.guestId === "G001")!;
    expect(g001.rsvpState).toBe("ACCEPTED");
    expect(g001.partySize).toBe(2);

    const scenarioLike = {
      eventPk: event.pk,
      eventId: "EV-01",
      firstDispatchAtMs: (await getEvent(db2, event.pk))!.firstDispatchAtMs!,
      cutoffAtMs: (await getEvent(db2, event.pk))!.cutoffAtMs!,
      steps: [],
    };
    await advanceToClose(db2, scenarioLike);

    const after = await getEvent(db2, event.pk);
    expect(after!.status).toBe("CLOSED");
    const report = (await listOutbox(db2, event.pk)).filter((m) => m.kind === "HOST_REPORT");
    expect(report).toHaveLength(1);
    await db2.close();
  });

  it("produces one report even when the tick runs repeatedly", async () => {
    const db = await openDb(tempDbPath());
    const scenario = await runGuidedScenario(db);
    await advanceToClose(db, scenario);

    for (let i = 0; i < 5; i++) await tick(db, { force: true });

    const reports = (await listOutbox(db, scenario.eventPk)).filter((m) => m.kind === "HOST_REPORT");
    expect(reports).toHaveLength(1);

    const snapshots = await db.all(`SELECT * FROM snapshots WHERE event_pk = ?`, [scenario.eventPk]);
    expect(snapshots).toHaveLength(1);
    await db.close();
  });

  it("only lets one of two concurrent closes proceed", async () => {
    const db = await openDb(tempDbPath());
    const scenario = await runGuidedScenario(db);
    const current = await now(db);
    await advanceClock(db, scenario.cutoffAtMs - current + 1);

    const [a, b] = await Promise.all([
      closeEvent(db, scenario.eventPk),
      closeEvent(db, scenario.eventPk),
    ]);

    const outcomes = [a.status, b.status].sort();
    expect(outcomes).toEqual(["CLOSED", "SKIPPED"]);

    const snapshots = await db.all(`SELECT * FROM snapshots WHERE event_pk = ?`, [scenario.eventPk]);
    expect(snapshots).toHaveLength(1);
    await db.close();
  });
});

/**
 * The live close path has no virtual clock to fast-forward, so it brings the
 * event's own deadline forward instead. That SQL ran nowhere else and shipped
 * with the wrong key column — it referenced `pk`, which the events table does
 * not have — and every close on the live deployment failed with
 * `column "pk" does not exist`. The whole suite stayed green because every
 * other test closes through the virtual clock.
 */
describe("bringing a deadline forward", () => {
  it("writes the new cutoff and lets the event close at it", async () => {
    const db = await openDb(tempDbPath());
    const event = await seedEvent(db);
    await launchEvent(db, event.pk);

    const launched = await getEvent(db, event.pk);
    const original = launched?.cutoffAtMs ?? 0;
    expect(original).toBeGreaterThan(T0);

    const early = T0 + minutes(1);
    await setCutoff(db, event.pk, early);

    const moved = await getEvent(db, event.pk);
    expect(moved?.cutoffAtMs).toBe(early);
    expect(moved?.cutoffAtMs).toBeLessThan(original);

    // A snapshot taken after the new cutoff is at or after its own deadline,
    // so release check 2 passes on its own terms rather than being waived.
    await advanceClock(db, minutes(2));
    const result = await closeEvent(db, event.pk);
    expect(result.status).not.toBe("CLOSE_FAILED");
  });
});

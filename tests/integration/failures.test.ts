import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteDb } from "@/lib/db/sqlite-driver";
import { migrate, type Db } from "@/lib/db";
import { advanceClock, minutes, now, setClockTo } from "@/lib/clock";
import { createEvent, getEvent } from "@/lib/domain/events";
import { listGuests } from "@/lib/domain/guests";
import { listOutbox } from "@/lib/domain/mailbox";
import { parseWorkbook } from "@/lib/intake/workbook";
import { launchEvent } from "@/lib/workflow/launch";
import { tick } from "@/lib/workflow/scheduler";
import { ingestInbound } from "@/lib/workflow/inbound";
import { closeEvent } from "@/lib/workflow/close";
import { runGuidedScenario } from "@/lib/demo/scenario";
import { buildWorkbookBuffer, guidedWorkbook, largeRoster } from "@/lib/demo/workbook-builder";
import { SimulatedTransport } from "@/lib/mail/transport/simulated";
import { StubInterpreter } from "@/lib/interpret/model";
import { allocate } from "@/lib/workflow/allocate";

const OPTS = { maxBytes: 4 * 1024 * 1024, maxRosterRows: 1000, maxIntervalMinutes: 120 };
const T0 = Date.parse("2026-12-01T09:00:00.000Z");
const tmpDirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-fail-"));
  tmpDirs.push(dir);
  return join(dir, "headcount.db");
}

async function openDb(path = tempDbPath()): Promise<Db> {
  const db = createSqliteDb(path);
  await migrate(db);
  return db;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function seed(db: Db, bytes: Buffer, filename = "wb.xlsx") {
  await setClockTo(db, T0, 0);
  const parsed = await parseWorkbook(bytes, OPTS);
  if (!parsed.ok) throw new Error(`fixture invalid: ${parsed.errors.map((e) => e.code).join()}`);
  const created = await createEvent(db, {
    parsed: parsed.event,
    guests: parsed.guests,
    fingerprint: parsed.fingerprint,
    filename,
    workbookB64: bytes.toString("base64"),
    createdAtMs: T0,
    demoMode: true,
    mailTransport: "simulated",
  });
  if (!created.ok) throw new Error("createEvent failed");
  return created.event;
}

// ---------------------------------------------------------------------------

describe("a blocked release", () => {
  /**
   * Injects a bad snapshot by corrupting the stored source workbook, which
   * makes release check 1 (Input) fail. The properties under test are the
   * ones the brief insists on: the report is held, the host hears about it in
   * something that is NOT labelled a final headcount, and VIP escalations
   * survive the failure.
   */
  async function blockedRun() {
    const db = await openDb();
    const scenario = await runGuidedScenario(db);

    // Corrupt the immutable input so the Input check cannot reconcile.
    await db.run(`UPDATE events SET workbook_b64 = ? WHERE id = ?`, [
      Buffer.from("not a workbook").toString("base64"),
      scenario.eventPk,
    ]);

    const current = await now(db);
    await advanceClock(db, scenario.cutoffAtMs - current + 1);
    const result = await closeEvent(db, scenario.eventPk);
    await tick(db, { force: true });
    return { db, scenario, result };
  }

  it("blocks the release and records why", async () => {
    const { db, result } = await blockedRun();
    expect(result.ok).toBe(false);
    expect(result.status).toBe("CLOSE_FAILED");
    expect(result.reportQueued).toBe(false);
    expect(result.checks.find((c) => c.name === "Input")!.passed).toBe(false);
    await db.close();
  });

  it("sends no final headcount and no waitlist notice", async () => {
    const { db, scenario } = await blockedRun();
    const outbox = await listOutbox(db, scenario.eventPk);
    expect(outbox.filter((m) => m.kind === "HOST_REPORT")).toEqual([]);
    expect(outbox.filter((m) => m.kind === "WAITLIST")).toEqual([]);
    await db.close();
  });

  it("still delivers the VIP escalation", async () => {
    const { db, scenario } = await blockedRun();
    const escalations = (await listOutbox(db, scenario.eventPk)).filter(
      (m) => m.kind === "HOST_ESCALATION",
    );
    expect(escalations).toHaveLength(1);
    expect(escalations[0].subject).toBe("[EV-01] ESCALATION [G004]");
    expect(escalations[0].status).toBe("SENT");
    await db.close();
  });

  it("sends a host exception that is never labelled the final report", async () => {
    const { db, scenario } = await blockedRun();
    const exception = (await listOutbox(db, scenario.eventPk)).find(
      (m) => m.kind === "HOST_EXCEPTION",
    );
    expect(exception).toBeDefined();
    expect(exception!.toEmail).toBe("host@basilandbrass.example");
    expect(exception!.subject).toContain("[EV-01]");
    expect(exception!.subject).not.toContain("Final headcount");
    expect(exception!.bodyText).toContain("This is NOT the final headcount");
    await db.close();
  });

  it("allows a controlled rerun on the same input once the cause is fixed", async () => {
    const { db, scenario } = await blockedRun();

    // Restore the original immutable input and rerun.
    const good = await guidedWorkbook();
    await db.run(`UPDATE events SET workbook_b64 = ? WHERE id = ?`, [
      good.toString("base64"),
      scenario.eventPk,
    ]);

    const rerun = await closeEvent(db, scenario.eventPk, { force: true });
    await tick(db, { force: true });

    expect(rerun.ok).toBe(true);
    expect(rerun.snapshotSeq).toBe(2);

    const reports = (await listOutbox(db, scenario.eventPk)).filter((m) => m.kind === "HOST_REPORT");
    expect(reports).toHaveLength(1);

    // The escalation is not duplicated by the rerun.
    const escalations = (await listOutbox(db, scenario.eventPk)).filter(
      (m) => m.kind === "HOST_ESCALATION",
    );
    expect(escalations).toHaveLength(1);

    const event = await getEvent(db, scenario.eventPk);
    expect(event!.status).toBe("CLOSED");
    await db.close();
  });
});

// ---------------------------------------------------------------------------

describe("mail provider outage", () => {
  it("keeps accepted replies and the count intact while sending fails", async () => {
    const db = await openDb();
    const event = await seed(db, await guidedWorkbook());
    await launchEvent(db, event.pk);

    const downTransport = new SimulatedTransport({
      failFor: () => ({ ok: false, error: "provider unavailable", retryable: true }),
    });
    await tick(db, { force: true, transport: downTransport });

    // Nothing delivered.
    let outbox = await listOutbox(db, event.pk);
    expect(outbox.filter((m) => m.status === "SENT")).toEqual([]);
    expect(outbox.every((m) => m.status === "QUEUED" || m.status === "FAILED")).toBe(true);

    // Replies still land and are still interpreted correctly.
    await advanceClock(db, minutes(5));
    const r = await ingestInbound(
      db,
      {
        from: "neha.joshi@example.com",
        to: "rsvp+x@reply.basilandbrass.example",
        subject: "Re: [EV-01] You're invited",
        text: "Yes, I will be there with my wife. She is vegetarian.",
        signatureVerified: true,
      },
      { eventPkHint: event.pk },
    );
    expect(r.status).toBe("applied");

    const g001 = (await listGuests(db, event.pk)).find((g) => g.guestId === "G001")!;
    expect(g001.rsvpState).toBe("ACCEPTED");
    expect(g001.partySize).toBe(2);

    // Provider recovers; the backlog drains with no duplicates.
    await advanceClock(db, minutes(10));
    await tick(db, { force: true });
    outbox = await listOutbox(db, event.pk);
    const invites = outbox.filter((m) => m.kind === "INVITE");
    expect(invites).toHaveLength(5);
    expect(invites.filter((m) => m.status === "SENT").length).toBeGreaterThan(0);
    await db.close();
  });

  it("parks an ambiguous send for reconciliation instead of resending it", async () => {
    const db = await openDb();
    const event = await seed(db, await guidedWorkbook());
    await launchEvent(db, event.pk);

    const flaky = new SimulatedTransport({
      failFor: () => ({
        ok: false,
        error: "no response within the idempotency window",
        retryable: false,
        ambiguous: true,
      }),
    });
    await tick(db, { force: true, transport: flaky });

    const outbox = await listOutbox(db, event.pk);
    const ambiguous = outbox.filter((m) => m.status === "AMBIGUOUS");
    expect(ambiguous).toHaveLength(5);
    // Parked, not retried: attempts stays at one and no retry is scheduled.
    for (const m of ambiguous) {
      expect(m.attempts).toBe(1);
      expect(m.nextAttemptAtMs).toBeNull();
    }

    // A later healthy tick must not resend them.
    await tick(db, { force: true });
    const after = await listOutbox(db, event.pk);
    expect(after.filter((m) => m.status === "AMBIGUOUS")).toHaveLength(5);
    expect(after.filter((m) => m.status === "SENT")).toEqual([]);
    await db.close();
  });

  it("blocks the release while a send is of unknown state", async () => {
    const db = await openDb();
    const scenario = await runGuidedScenario(db);
    // Force one message into the ambiguous state.
    const outbox = await listOutbox(db, scenario.eventPk);
    await db.run(`UPDATE outbox SET status = 'AMBIGUOUS', error = 'unknown' WHERE id = ?`, [
      outbox[0].pk,
    ]);

    const current = await now(db);
    await advanceClock(db, scenario.cutoffAtMs - current + 1);
    const result = await closeEvent(db, scenario.eventPk);

    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.name === "Delivery integrity")!.passed).toBe(false);
    await db.close();
  });
});

// ---------------------------------------------------------------------------

describe("model failures", () => {
  it("falls back to the deterministic reading when the model returns nothing usable", async () => {
    const db = await openDb();
    const event = await seed(db, await guidedWorkbook());
    await launchEvent(db, event.pk);
    await advanceClock(db, minutes(5));

    const brokenModel = new StubInterpreter(() => ({
      proposal: null,
      source: "stub",
      supported: false,
      fallbackReason: "model_invalid_json",
    }));

    const guests = await listGuests(db, event.pk);
    const g003 = guests.find((g) => g.guestId === "G003")!;
    const r = await ingestInbound(
      db,
      {
        from: g003.email,
        to: `rsvp+${g003.replyToken}@reply.basilandbrass.example`,
        subject: "Re: [EV-01] You're invited",
        // Deterministic cannot resolve this one, so the model is consulted.
        text: "There will be 2 of us, actually I am bringing 3 friends.",
        signatureVerified: true,
      },
      { eventPkHint: event.pk, interpreter: brokenModel },
    );

    // No crash, no invented number: it degrades to one clarification.
    expect(r.status).toBe("applied");
    expect(r.action?.kind).toBe("CLARIFY");

    const after = (await listGuests(db, event.pk)).find((g) => g.guestId === "G003")!;
    expect(after.partySizeKnown).toBe(false);
    await db.close();
  });

  it("records the fallback reason without storing the reply text in telemetry", async () => {
    const db = await openDb();
    const event = await seed(db, await guidedWorkbook());
    await launchEvent(db, event.pk);
    await advanceClock(db, minutes(5));

    const timingOut = new StubInterpreter(() => ({
      proposal: null,
      source: "stub",
      supported: false,
      fallbackReason: "model_timeout",
      latencyMs: 8000,
      modelName: "test-model",
    }));

    const guests = await listGuests(db, event.pk);
    const g003 = guests.find((g) => g.guestId === "G003")!;
    await ingestInbound(
      db,
      {
        from: g003.email,
        to: `rsvp+${g003.replyToken}@reply.basilandbrass.example`,
        subject: "Re: [EV-01] You're invited",
        text: "There will be 2 of us, actually I am bringing 3 friends.",
        signatureVerified: true,
      },
      { eventPkHint: event.pk, interpreter: timingOut },
    );

    const row = await db.get<{ fallback_reason: string; latency_ms: number; model_name: string }>(
      `SELECT fallback_reason, latency_ms, model_name FROM interpretations WHERE event_pk = ? ORDER BY created_at_ms DESC LIMIT 1`,
      [event.pk],
    );
    expect(row!.fallback_reason).toBe("model_timeout");
    expect(row!.latency_ms).toBe(8000);
    expect(row!.model_name).toBe("test-model");
    await db.close();
  });
});

// ---------------------------------------------------------------------------

describe("120-guest run", () => {
  it("reconciles exactly at scale", async () => {
    const db = await openDb();
    const roster = largeRoster(120);
    const bytes = await buildWorkbookBuffer({
      guests: roster,
      event: {
        event_id: "EV-120",
        event_name: "Quarterly Partner Offsite",
        venue_capacity: 90,
        host_email: "host@basilandbrass.example",
        reminder_gap_minutes: 30,
        rsvp_window_minutes: 120,
      },
    });

    const started = Date.now();
    const event = await seed(db, bytes, "large-120.xlsx");
    await launchEvent(db, event.pk);
    await tick(db, { force: true });

    const guests = await listGuests(db, event.pk);
    expect(guests).toHaveLength(120);
    expect((await listOutbox(db, event.pk)).filter((m) => m.kind === "INVITE")).toHaveLength(120);

    // A deterministic spread of replies: accept, decline, party of two, silence.
    await advanceClock(db, minutes(5));
    for (let i = 0; i < guests.length; i++) {
      const g = guests[i];
      const mod = i % 4;
      if (mod === 3) continue; // no reply
      const text =
        mod === 0 ? "Yes, just me." : mod === 1 ? "Sorry, I cannot make it." : "Yes, 2 of us.";
      await ingestInbound(
        db,
        {
          from: g.email,
          to: `rsvp+${g.replyToken}@reply.basilandbrass.example`,
          subject: "Re: [EV-120] You're invited",
          text,
          providerMessageId: `large-${g.guestId}`,
          signatureVerified: true,
        },
        { eventPkHint: event.pk },
      );
    }

    const current = await now(db);
    await advanceClock(db, event.rsvpWindowMinutes * 60_000 - (current - T0) + 1);
    const result = await closeEvent(db, event.pk);
    await tick(db, { force: true });
    const elapsedMs = Date.now() - started;

    expect(result.ok, JSON.stringify(result.checks.filter((c) => !c.passed))).toBe(true);
    expect(result.checks.filter((c) => !c.passed)).toEqual([]);

    const after = await listGuests(db, event.pk);
    // Exactly one allowed status per original guest, no extras.
    expect(after).toHaveLength(120);
    for (const g of after) {
      expect(["ATTENDING", "DECLINED", "WAITLISTED", "NO_REPLY"]).toContain(g.finalStatus);
      if (g.finalStatus !== "ATTENDING") expect(g.finalSeats).toBe(0);
    }

    const totalSeats = after.reduce((n, g) => n + g.finalSeats, 0);
    expect(totalSeats).toBeLessThanOrEqual(90);

    // Independent recomputation of the expected allocation.
    const eligible = after
      .filter((g) => g.rsvpState === "ACCEPTED" && (g.partySize ?? 0) >= 1)
      .map((g) => ({
        guestPk: g.pk,
        guestId: g.guestId,
        vip: g.vip,
        partySize: g.partySize!,
        acceptanceAtMs: g.acceptanceAtMs!,
      }));
    expect(allocate(eligible, 90).totalSeats).toBe(totalSeats);

    const snapshot = await db.get<{ report_body: string }>(
      `SELECT report_body FROM snapshots WHERE event_pk = ? ORDER BY seq DESC LIMIT 1`,
      [event.pk],
    );
    const lines = snapshot!.report_body
      .split("\n")
      .filter((l) => /^G\d{3} \| (ATTENDING|DECLINED|WAITLISTED|NO_REPLY) \| \d+$/.test(l));
    expect(lines).toHaveLength(120);
    expect(snapshot!.report_body).toContain(`Total headcount including plus-ones: ${totalSeats}`);

    // Recorded rather than asserted as a guarantee: a measured local run.
    console.log(`120-guest run completed in ${elapsedMs}ms (local SQLite, in-process)`);
    expect(elapsedMs).toBeLessThan(120_000);
    await db.close();
  }, 120_000);
});

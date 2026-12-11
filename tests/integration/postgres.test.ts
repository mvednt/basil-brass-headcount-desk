import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresDb } from "@/lib/db/pg-driver";
import { migrate, type Db } from "@/lib/db";
import { now, advanceClock } from "@/lib/clock";
import { listGuests } from "@/lib/domain/guests";
import { listOutbox } from "@/lib/domain/mailbox";
import { getEvent } from "@/lib/domain/events";
import { advanceToClose, runGuidedScenario } from "@/lib/demo/scenario";
import { closeEvent } from "@/lib/workflow/close";

/**
 * The same workflow, on real Postgres.
 *
 * Everything else runs on SQLite, so without this the Postgres driver is only
 * verified by inspection. Skipped unless BB_TEST_POSTGRES_URL points at a
 * disposable database:
 *
 *   BB_TEST_POSTGRES_URL=postgresql://postgres@localhost:55432/headcount_test \
 *     npx vitest run tests/integration/postgres.test.ts
 */
const URL_ = process.env.BB_TEST_POSTGRES_URL;
const SCHEMA = process.env.BB_TEST_PG_SCHEMA ?? "headcount_test_run";

describe.skipIf(!URL_)("the workflow on Postgres", () => {
  let db: Db;

  beforeAll(async () => {
    db = await createPostgresDb(URL_!, SCHEMA);
    // Start from nothing so repeat runs are deterministic.
    await db.exec(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await db.exec(`CREATE SCHEMA ${SCHEMA}`);
    process.env.BB_PG_SCHEMA = SCHEMA;
    await migrate(db);
  }, 60_000);

  afterAll(async () => {
    if (db) {
      await db.exec(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await db.close();
    }
  });

  it("reports postgres as its dialect", () => {
    expect(db.dialect).toBe("postgres");
  });

  it("enforces the send claim and the compare-and-swap job claim", async () => {
    await db.run(
      `INSERT INTO jobs (id,event_pk,kind,payload_json,due_at_ms,status,idempotency_key,attempts,created_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (idempotency_key) DO NOTHING`,
      ["p1", "e", "REMINDER", "{}", 0, "PENDING", "pg-probe", 0, 0],
    );
    const dup = await db.run(
      `INSERT INTO jobs (id,event_pk,kind,payload_json,due_at_ms,status,idempotency_key,attempts,created_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (idempotency_key) DO NOTHING`,
      ["p2", "e", "REMINDER", "{}", 0, "PENDING", "pg-probe", 0, 0],
    );
    expect(dup.changes).toBe(0);

    const a = await db.run(`UPDATE jobs SET status='CLAIMED' WHERE id=? AND status='PENDING'`, ["p1"]);
    const b = await db.run(`UPDATE jobs SET status='CLAIMED' WHERE id=? AND status='PENDING'`, ["p1"]);
    expect([a.changes, b.changes]).toEqual([1, 0]);
    await db.run(`DELETE FROM jobs WHERE idempotency_key = ?`, ["pg-probe"]);
  });

  it("rolls a failed transaction back", async () => {
    await db.run(
      `INSERT INTO app_state (key,value,updated_at_ms) VALUES (?,?,?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ["tx-probe", "before", 0],
    );
    await expect(
      db.tx(async (tx) => {
        await tx.run(`UPDATE app_state SET value='after' WHERE key='tx-probe'`);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const row = await db.get<{ value: string }>(`SELECT value FROM app_state WHERE key='tx-probe'`);
    expect(row?.value).toBe("before");
  });

  /**
   * The batch claim replaced an UPDATE per row. That was the mechanism
   * stopping two ticks from running the same job, so it needs a test that
   * genuinely contends for the same rows on a real server.
   */
  it("gives each due job to exactly one of two concurrent claimers", async () => {
    const { claimDueJobs, enqueueJob } = await import("@/lib/domain/jobs");
    await db.exec(`DELETE FROM jobs`);

    for (let i = 0; i < 24; i += 1) {
      await enqueueJob(db, {
        eventPk: "race-event",
        kind: "REMINDER",
        payload: { n: i },
        dueAtMs: 1_000,
        idempotencyKey: `race-${i}`,
        createdAtMs: 0,
      });
    }

    const [a, b] = await Promise.all([
      claimDueJobs(db, 2_000, 50),
      claimDueJobs(db, 2_000, 50),
    ]);

    const idsA = a.map((c) => c.job.pk);
    const idsB = b.map((c) => c.job.pk);
    const overlap = idsA.filter((id) => idsB.includes(id));

    expect(overlap, "a job was handed to both claimers").toEqual([]);
    expect(new Set([...idsA, ...idsB]).size).toBe(24);

    const left = await db.get<{ n: string }>(
      `SELECT count(*)::text AS n FROM jobs WHERE status = 'PENDING'`,
    );
    expect(Number(left?.n)).toBe(0);

    await db.exec(`DELETE FROM jobs`);
  }, 60_000);

  it("runs the guided scenario to a released host report", async () => {
    const scenario = await runGuidedScenario(db);
    await advanceToClose(db, scenario);

    const event = await getEvent(db, scenario.eventPk);
    expect(event!.status).toBe("CLOSED");

    const guests = await listGuests(db, scenario.eventPk);
    const byId = Object.fromEntries(guests.map((g) => [g.guestId, g]));
    expect(byId.G001.finalStatus).toBe("ATTENDING");
    expect(byId.G001.finalSeats).toBe(2);
    expect(byId.G002.finalStatus).toBe("DECLINED");
    expect(byId.G003.finalStatus).toBe("WAITLISTED");
    expect(byId.G004.finalStatus).toBe("NO_REPLY");
    expect(byId.G005.finalStatus).toBe("ATTENDING");
    expect(byId.G005.finalSeats).toBe(1);

    const snap = await db.get<{ report_body: string; checks_json: string; released: number }>(
      `SELECT report_body, checks_json, released FROM snapshots WHERE event_pk = ? ORDER BY seq DESC LIMIT 1`,
      [scenario.eventPk],
    );
    const checks = JSON.parse(snap!.checks_json) as { name: string; passed: boolean }[];
    expect(checks.filter((c) => !c.passed)).toEqual([]);
    expect(snap!.report_body).toContain("G001 | ATTENDING | 2");
    expect(snap!.report_body).toContain("Total headcount including plus-ones: 3");

    const outbox = await listOutbox(db, scenario.eventPk);
    expect(outbox.filter((m) => m.kind === "HOST_REPORT")).toHaveLength(1);
    expect(outbox.find((m) => m.kind === "HOST_ESCALATION")!.subject).toBe("[EV-01] ESCALATION [G004]");
  }, 120_000);

  it("survives a reconnect, as a serverless cold start would", async () => {
    const reopened = await createPostgresDb(URL_!, SCHEMA);
    const events = await reopened.all<{ event_id: string; status: string }>(
      `SELECT event_id, status FROM events ORDER BY created_at_ms DESC`,
    );
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].status).toBe("CLOSED");
    await reopened.close();
  });

  it("only lets one of two concurrent closes proceed", async () => {
    // The duplicate-launch guard would reject a second EV-01, so start clean.
    // Safe here: this is the last test and the rows above have been asserted.
    await db.exec(
      `TRUNCATE events, guests, jobs, outbox, snapshots, inbound_messages,
                interpretations, state_changes, dietary_claims, audit_log, app_state`,
    );
    const scenario = await runGuidedScenario(db, { startAtMs: Date.parse("2026-12-02T09:00:00Z") });
    const current = await now(db);
    await advanceClock(db, scenario.cutoffAtMs - current + 1);
    const [a, b] = await Promise.all([
      closeEvent(db, scenario.eventPk),
      closeEvent(db, scenario.eventPk),
    ]);
    expect([a.status, b.status].sort()).toEqual(["CLOSED", "SKIPPED"]);
  }, 120_000);
});

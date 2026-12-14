import { afterEach, describe, expect, it } from "vitest";
import { createTestDb } from "@/lib/db";
import {
  advanceClock,
  clockIsAdjustable,
  computeNow,
  getClockState,
  minutes,
  now,
  setClockRate,
  setClockTo,
} from "@/lib/clock";
import { resetConfigCache } from "@/lib/config";
import { assessSla } from "@/lib/workflow/launch";

describe("virtual clock", () => {
  it("is frozen at rate 0", () => {
    const s = { mode: "virtual" as const, anchorRealMs: 1000, anchorVirtualMs: 5000, rate: 0 as const };
    expect(computeNow(s, 1000)).toBe(5000);
    expect(computeNow(s, 999_000)).toBe(5000);
  });

  it("tracks real time at rate 1", () => {
    const s = { mode: "virtual" as const, anchorRealMs: 1000, anchorVirtualMs: 5000, rate: 1 as const };
    expect(computeNow(s, 61_000)).toBe(65_000);
  });

  it("persists across reads", async () => {
    const db = await createTestDb();
    await setClockTo(db, 1_000_000, 0);
    expect(await now(db)).toBe(1_000_000);
    expect(await now(db)).toBe(1_000_000);
    await db.close();
  });

  it("advances by exactly the requested amount when frozen", async () => {
    const db = await createTestDb();
    await setClockTo(db, 1_000_000, 0);
    await advanceClock(db, minutes(45));
    expect(await now(db)).toBe(1_000_000 + 45 * 60_000);
    await advanceClock(db, minutes(75));
    expect(await now(db)).toBe(1_000_000 + 120 * 60_000);
    await db.close();
  });

  it("keeps the elapsed virtual time when the rate changes", async () => {
    const db = await createTestDb();
    await setClockTo(db, 2_000_000, 0);
    await setClockRate(db, 1);
    const t = await now(db);
    expect(t).toBeGreaterThanOrEqual(2_000_000);
    expect(t).toBeLessThan(2_000_000 + 5_000);
    await db.close();
  });
});

describe("two-hour SLA assessment", () => {
  const T = Date.parse("2026-12-01T09:00:00Z");

  it("is comfortable when launch is immediate and the window fits", () => {
    const r = assessSla({
      createdAtMs: T,
      launchedAtMs: T,
      firstDispatchAtMs: T,
      cutoffAtMs: T + 120 * 60_000,
      slaMinutes: 120,
    });
    expect(r.atRisk).toBe(false);
    expect(r.projectedTotalMinutes).toBe(120);
  });

  it("flags risk when a launch delay pushes the close past the target", () => {
    const launched = T + 20 * 60_000;
    const r = assessSla({
      createdAtMs: T,
      launchedAtMs: launched,
      firstDispatchAtMs: launched,
      cutoffAtMs: launched + 120 * 60_000,
      slaMinutes: 120,
    });
    expect(r.atRisk).toBe(true);
    expect(r.projectedTotalMinutes).toBe(140);
    expect(r.message).toContain("20 min");
  });

  it("says nothing before launch", () => {
    const r = assessSla({
      createdAtMs: T,
      launchedAtMs: null,
      firstDispatchAtMs: null,
      cutoffAtMs: null,
      slaMinutes: 120,
    });
    expect(r.atRisk).toBe(false);
    expect(r.message).toBeNull();
  });
});

/**
 * The failure this guards against actually shipped: a live deployment carried
 * a virtual-clock anchor left behind by an earlier demo, so every real
 * invitation quoted an RSVP deadline nearly a fortnight in the past.
 */
describe("the clock on a deployment that can send real email", () => {
  const saved = { ...process.env };

  function useRealTransport() {
    process.env.BB_MAIL_TRANSPORT = "gmail";
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
    resetConfigCache();
  }

  afterEach(() => {
    process.env = { ...saved };
    resetConfigCache();
  });

  it("reads real time even when a stale virtual anchor is stored", async () => {
    const db = await createTestDb();
    // Pin the stored clock a fortnight into the past, as a demo run would.
    const stale = Date.parse("2026-12-01T09:00:00.000Z");
    await setClockTo(db, stale, 1);
    expect(await now(db)).toBeLessThan(stale + 60_000);

    useRealTransport();
    const live = await now(db);
    expect(Math.abs(live - Date.now())).toBeLessThan(5_000);
    expect((await getClockState(db)).mode).toBe("real");
  });

  it("refuses to be moved by hand", async () => {
    const db = await createTestDb();
    useRealTransport();
    expect(clockIsAdjustable()).toBe(false);
    await expect(advanceClock(db, 60_000)).rejects.toThrow(/cannot be moved/i);
  });

  it("still allows the virtual clock in Simulation mode", async () => {
    const db = await createTestDb();
    expect(clockIsAdjustable()).toBe(true);
    const base = Date.parse("2026-12-01T09:00:00.000Z");
    await setClockTo(db, base, 0);
    await advanceClock(db, 30 * 60_000);
    expect(await now(db)).toBe(base + 30 * 60_000);
  });
});

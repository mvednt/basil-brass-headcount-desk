import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseWorkbook } from "@/lib/intake/workbook";
import { ISSUE } from "@/lib/intake/contract";

const OPTS = { maxBytes: 2 * 1024 * 1024, maxRosterRows: 1000, maxIntervalMinutes: 120 };

const supplied = (name: string) => readFileSync(join(process.cwd(), "fixtures", "supplied", name));
const generated = (name: string) =>
  readFileSync(join(process.cwd(), "fixtures", "generated", name));

async function parse(bytes: Buffer) {
  return parseWorkbook(bytes, OPTS);
}

function codes(result: Awaited<ReturnType<typeof parse>>): string[] {
  return result.ok ? [] : result.errors.map((e) => e.code);
}

describe("the supplied template", () => {
  /**
   * The real file shipped with the assignment, committed to the repo so this
   * is a tested claim rather than an assertion in a README.
   */
  it("parses against the import contract", async () => {
    const r = await parse(supplied("BasilBrass_Input_Template.xlsx"));
    expect(r.ok, r.ok ? "" : JSON.stringify(r.errors)).toBe(true);
    if (!r.ok) return;

    expect(r.event).toEqual({
      eventId: "EV-01",
      eventName: "Annual Client Dinner",
      venueCapacity: 60,
      hostEmail: "host@example.com",
      reminderGapMinutes: 15,
      rsvpWindowMinutes: 45,
    });
    expect(r.guests).toHaveLength(1);
    expect(r.guests[0]).toMatchObject({
      guestId: "G001",
      name: "Neha Joshi",
      email: "neha.joshi@example.com",
      vip: true,
      sourceRowNumber: 2,
    });
  });

  it("produces a stable fingerprint for the same bytes", async () => {
    const a = await parse(supplied("BasilBrass_Input_Template.xlsx"));
    const b = await parse(supplied("BasilBrass_Input_Template.xlsx"));
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).toHaveLength(64);
  });
});

describe("valid workbooks", () => {
  it("reads the guided scenario", async () => {
    const r = await parse(generated("guided-scenario.xlsx"));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.guests).toHaveLength(5);
    expect(r.event.venueCapacity).toBe(4);
    expect(r.guests.filter((g) => g.vip).map((g) => g.guestId)).toEqual(["G004", "G005"]);
    // Roster order is preserved; the report must echo it.
    expect(r.guests.map((g) => g.guestId)).toEqual(["G001", "G002", "G003", "G004", "G005"]);
  });

  it("accepts the documented header aliases", async () => {
    const r = await parse(generated("valid-alias-headers.xlsx"));
    expect(r.ok, r.ok ? "" : JSON.stringify(r.errors)).toBe(true);
    if (!r.ok) return;
    expect(r.guests).toHaveLength(5);
  });

  it("warns, but does not reject, when capacity is below the roster", async () => {
    const r = await parse(generated("guided-scenario.xlsx"));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warnings.map((w) => w.code)).toContain(ISSUE.CAPACITY_BELOW_ROSTER);
  });

  it("handles 120 guests", async () => {
    const r = await parse(generated("large-120.xlsx"));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.guests).toHaveLength(120);
    expect(new Set(r.guests.map((g) => g.guestId)).size).toBe(120);
    expect(new Set(r.guests.map((g) => g.email)).size).toBe(120);
  });
});

describe("rejected workbooks — each must yield zero guest sends", () => {
  /**
   * The strong guarantee is structural, not procedural: parseWorkbook never
   * touches the database, and no event, roster, send claim or job exists
   * until it has returned ok. So "zero guest emails" follows from a rejection
   * by construction. These cases check the host gets an actionable reason.
   */
  const cases: [string, string][] = [
    ["invalid-missing-event-sheet.xlsx", ISSUE.SHEET_MISSING],
    ["invalid-missing-guests-sheet.xlsx", ISSUE.SHEET_MISSING],
    ["invalid-empty-roster.xlsx", ISSUE.ROSTER_EMPTY],
    ["invalid-bad-guest-email.xlsx", ISSUE.EMAIL_INVALID],
    ["invalid-missing-host-email.xlsx", ISSUE.FIELD_REQUIRED],
    ["invalid-duplicate-guest-id.xlsx", ISSUE.DUPLICATE_GUEST_ID],
    ["invalid-duplicate-email.xlsx", ISSUE.DUPLICATE_EMAIL],
    ["invalid-bad-vip.xlsx", ISSUE.VIP_INVALID],
    ["invalid-capacity-zero.xlsx", ISSUE.FIELD_INVALID],
    ["invalid-non-numeric-timings.xlsx", ISSUE.FIELD_INVALID],
    ["invalid-two-event-rows.xlsx", ISSUE.EVENT_ROW_EXTRA],
    ["invalid-interval-too-large.xlsx", ISSUE.INTERVAL_TOO_LARGE],
  ];

  it.each(cases)("%s is rejected with %s", async (file, code) => {
    const r = await parse(generated(file));
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain(code);
  });

  it("rejects a file that is not a workbook at all", async () => {
    const r = await parse(Buffer.from("this is definitely not xlsx"));
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain(ISSUE.NOT_A_WORKBOOK);
  });

  it("rejects an empty file", async () => {
    const r = await parse(Buffer.alloc(0));
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain(ISSUE.FILE_EMPTY);
  });

  it("rejects an oversized upload without parsing it", async () => {
    const r = await parseWorkbook(Buffer.alloc(3 * 1024 * 1024), OPTS);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain(ISSUE.FILE_TOO_LARGE);
  });

  it("reports the sheet, row and column of every field error", async () => {
    const r = await parse(generated("invalid-bad-guest-email.xlsx"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    for (const e of r.errors.filter((x) => x.field === "email")) {
      expect(e.sheet).toBe("Guests");
      expect(e.row).toBeGreaterThan(1);
      expect(e.column).toBeTruthy();
      expect(e.message.length).toBeGreaterThan(10);
    }
  });

  it("recovers the host address so one error notice can be sent", async () => {
    const r = await parse(generated("invalid-bad-guest-email.xlsx"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.hostEmail).toBe("host@basilandbrass.example");
    expect(r.eventId).toBe("EV-01");
  });

  it("never guesses a host address when the file has none", async () => {
    const r = await parse(generated("invalid-missing-host-email.xlsx"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.hostEmail).toBeNull();
  });

  it("collects every problem in one pass rather than failing fast", async () => {
    const r = await parse(generated("invalid-bad-guest-email.xlsx"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    // Two bad rows in that fixture: one malformed address, one blank.
    expect(r.errors.length).toBeGreaterThanOrEqual(2);
  });
});

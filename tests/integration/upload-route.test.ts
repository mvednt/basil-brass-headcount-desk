/**
 * The upload endpoint as a reviewer meets it: POST a workbook, expect email.
 *
 * The rest of the integration suite drives the library directly, which is
 * where the interesting logic lives — but it cannot catch a route that
 * validates a file perfectly and then stops short of sending anything. That
 * is precisely the gap that made an external test of this deployment see no
 * mail at all, so it is worth a test at the HTTP boundary.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setClockTo } from "@/lib/clock";
import { migrate, type Db } from "@/lib/db";
import { createSqliteDb } from "@/lib/db/sqlite-driver";
import { guidedWorkbook } from "@/lib/demo/workbook-builder";
import { listEvents } from "@/lib/domain/events";
import { listOutbox } from "@/lib/domain/mailbox";

const T0 = Date.parse("2026-12-01T09:00:00.000Z");
const tmpDirs: string[] = [];
let testDb: Db;

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: async () => testDb };
});

beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), "bb-upload-"));
  tmpDirs.push(dir);
  testDb = createSqliteDb(join(dir, "headcount.db"));
  await migrate(testDb);
  await setClockTo(testDb, T0, 0);
});

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function post(bytes: Buffer, filename: string, review?: boolean) {
  const { POST } = await import("@/app/api/upload/route");
  const form = new FormData();
  form.append("workbook", new File([new Uint8Array(bytes)], filename));
  if (review !== undefined) form.append("review", review ? "true" : "false");
  const res = await POST(new Request("http://localhost/api/upload", { method: "POST", body: form }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("uploading a valid guest list", () => {
  it("emails every guest in the same request, with no second click", async () => {
    const { status, json } = await post(await guidedWorkbook(), "guests.xlsx");

    expect(status).toBe(200);
    expect(json.launched).toBe(true);
    expect(json.launchError).toBeNull();

    const guests = Number(json.guests);
    expect(guests).toBeGreaterThan(0);
    // The invitations are not merely queued — they left the outbox.
    expect(json.invitesSent).toBe(guests);

    const [event] = await listEvents(testDb, 5);
    expect(event.status).toBe("LAUNCHED");

    const outbox = await listOutbox(testDb, event.pk);
    const invites = outbox.filter((m) => m.kind === "INVITE");
    expect(invites).toHaveLength(guests);
    expect(invites.every((m) => m.status === "SENT")).toBe(true);
  });

  it("sets a deadline, so the run can reach a close without being nudged", async () => {
    const { json } = await post(await guidedWorkbook(), "guests.xlsx");
    const [event] = await listEvents(testDb, 5);
    expect(event.pk).toBe(json.eventPk);
    expect(event.cutoffAtMs).toBeGreaterThan(T0);
    expect(event.firstDispatchAtMs).toBe(T0);
  });

  it("holds everything back when the uploader asks to review first", async () => {
    const { json } = await post(await guidedWorkbook(), "guests.xlsx", true);

    expect(json.launched).toBe(false);
    expect(json.invitesSent).toBe(0);

    const [event] = await listEvents(testDb, 5);
    expect(event.status).toBe("DRAFT");
    expect(await listOutbox(testDb, event.pk)).toHaveLength(0);
  });
});

describe("uploading a broken file", () => {
  it("rejects it, creates no event and contacts no guest", async () => {
    const { status, json } = await post(Buffer.from("this is not a workbook"), "broken.xlsx");

    expect(status).toBe(422);
    expect(json.guestEmailsSent).toBe(0);
    expect(Array.isArray(json.errors)).toBe(true);
    expect((json.errors as unknown[]).length).toBeGreaterThan(0);
    expect(await listEvents(testDb, 5)).toHaveLength(0);
  });

  it("rejects a file that is not a workbook at all without throwing", async () => {
    const { status } = await post(Buffer.from([0x00, 0x01, 0x02, 0x03]), "junk.xlsx");
    expect(status).toBe(422);
  });

  it("refuses a second upload of the same workbook rather than inviting twice", async () => {
    const bytes = await guidedWorkbook();
    const first = await post(bytes, "guests.xlsx");
    expect(first.json.launched).toBe(true);

    const second = await post(bytes, "guests.xlsx");
    expect(second.status).toBe(409);
    expect(second.json.duplicate).toBe(true);

    const [event] = await listEvents(testDb, 5);
    const invites = (await listOutbox(testDb, event.pk)).filter((m) => m.kind === "INVITE");
    expect(invites).toHaveLength(Number(first.json.guests));
  });
});

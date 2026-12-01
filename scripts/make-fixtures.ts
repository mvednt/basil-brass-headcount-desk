/**
 * Writes the .xlsx fixtures used by the tests and by a manual demo upload.
 *
 * These are real workbooks, parsed by exactly the same importer as a host
 * upload — not hand-built objects that bypass the import contract. Every
 * address is synthetic so nothing here can reach a real mailbox.
 *
 *   npm run fixtures
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GUIDED_EVENT,
  GUIDED_GUESTS,
  buildWorkbookBuffer,
  largeRoster,
  type BuildOptions,
} from "../lib/demo/workbook-builder";

const OUT_DIR = join(process.cwd(), "fixtures", "generated");

async function write(file: string, opts: BuildOptions): Promise<void> {
  writeFileSync(join(OUT_DIR, file), await buildWorkbookBuffer(opts));
  console.log(`  wrote ${file}`);
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  console.log(`Writing fixtures to ${OUT_DIR}`);

  // --- valid ---------------------------------------------------------------
  await write("guided-scenario.xlsx", { guests: GUIDED_GUESTS, event: GUIDED_EVENT });

  await write("large-120.xlsx", {
    guests: largeRoster(120),
    event: {
      event_id: "EV-120",
      event_name: "Quarterly Partner Offsite",
      venue_capacity: 90,
      host_email: "host@basilandbrass.example",
      reminder_gap_minutes: 30,
      rsvp_window_minutes: 120,
    },
  });

  // Mirrors the supplied template exactly: 45-minute window, 15-minute gap.
  await write("template-shape.xlsx", {
    guests: [{ guest_id: "G001", name: "Neha Joshi", email: "neha.joshi@example.com", vip: "Yes" }],
    event: {
      event_id: "EV-TPL",
      event_name: "Annual Client Dinner",
      venue_capacity: 60,
      host_email: "host@example.com",
      reminder_gap_minutes: 15,
      rsvp_window_minutes: 45,
    },
  });

  // Alias headers, to prove the documented aliases actually work.
  await write("valid-alias-headers.xlsx", {
    guests: GUIDED_GUESTS,
    event: GUIDED_EVENT,
    guestHeaders: ["Guest ID", "Full Name", "Email Address", "VIP?"],
  });

  // --- rejected: each must produce zero guest emails -----------------------
  await write("invalid-missing-event-sheet.xlsx", { guests: GUIDED_GUESTS, omitEventSheet: true });
  await write("invalid-missing-guests-sheet.xlsx", { event: GUIDED_EVENT, omitGuestsSheet: true });
  await write("invalid-empty-roster.xlsx", { guests: [], event: GUIDED_EVENT });

  await write("invalid-bad-guest-email.xlsx", {
    guests: [
      GUIDED_GUESTS[0],
      { guest_id: "G002", name: "Arjun Mehta", email: "arjun.mehta.example.com", vip: "No" },
      { guest_id: "G003", name: "Priya Nair", email: "", vip: "No" },
    ],
    event: GUIDED_EVENT,
  });

  await write("invalid-missing-host-email.xlsx", {
    guests: GUIDED_GUESTS,
    event: { ...GUIDED_EVENT, host_email: "" },
  });

  await write("invalid-duplicate-guest-id.xlsx", {
    guests: [
      GUIDED_GUESTS[0],
      { guest_id: "G001", name: "Someone Else", email: "someone.else@example.com", vip: "No" },
    ],
    event: GUIDED_EVENT,
  });

  await write("invalid-duplicate-email.xlsx", {
    guests: [
      GUIDED_GUESTS[0],
      { guest_id: "G009", name: "Another Person", email: "neha.joshi@example.com", vip: "No" },
    ],
    event: GUIDED_EVENT,
  });

  await write("invalid-bad-vip.xlsx", {
    guests: [{ guest_id: "G001", name: "Neha Joshi", email: "neha.joshi@example.com", vip: "maybe" }],
    event: GUIDED_EVENT,
  });

  await write("invalid-capacity-zero.xlsx", {
    guests: GUIDED_GUESTS,
    event: { ...GUIDED_EVENT, venue_capacity: 0 },
  });

  await write("invalid-non-numeric-timings.xlsx", {
    guests: GUIDED_GUESTS,
    event: { ...GUIDED_EVENT, reminder_gap_minutes: "soon", rsvp_window_minutes: "-5" },
  });

  await write("invalid-two-event-rows.xlsx", {
    guests: GUIDED_GUESTS,
    event: GUIDED_EVENT,
    extraEventRow: { ...GUIDED_EVENT, event_id: "EV-02", event_name: "A Second Event" },
  });

  await write("invalid-interval-too-large.xlsx", {
    guests: GUIDED_GUESTS,
    event: { ...GUIDED_EVENT, rsvp_window_minutes: 240 },
  });

  console.log("Done.");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

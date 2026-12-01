/**
 * Seeds the guided demo scenario into the local store and prints the result.
 *
 * Plays every reply through the real inbound path, then advances the virtual
 * clock to the cutoff and closes, so the printed report is the one the engine
 * actually produced.
 *
 *   npm run seed            seed and run all the way to the host report
 *   npm run seed -- --open  seed but leave the window open for the UI
 */
import { getConfig } from "../lib/config";
import { getDb } from "../lib/db";
import { advanceToClose, runGuidedScenario } from "../lib/demo/scenario";
import { listGuests } from "../lib/domain/guests";
import { listOutbox } from "../lib/domain/mailbox";
import { getEvent } from "../lib/domain/events";

async function main(): Promise<void> {
  const config = getConfig();
  if (!config.isSimulation) {
    console.error(
      `Refusing to seed: the active mail transport is "${config.mailTransport}". The scenario uses synthetic addresses and must only run in Simulation mode.`,
    );
    process.exit(1);
  }

  const leaveOpen = process.argv.includes("--open");
  const db = await getDb();

  const scenario = await runGuidedScenario(db, { includeEdgeCases: true });
  console.log(`\nSeeded ${scenario.eventId} (${scenario.eventPk})`);
  for (const step of scenario.steps) console.log(`  · ${step.label}`);

  if (leaveOpen) {
    console.log(`\nWindow left open. Open http://localhost:3000/events/${scenario.eventPk}`);
    return;
  }

  await advanceToClose(db, scenario);

  const event = await getEvent(db, scenario.eventPk);
  const guests = await listGuests(db, scenario.eventPk);
  const outbox = await listOutbox(db, scenario.eventPk);
  const snapshot = await db.get<{ report_body: string; checks_json: string; released: number }>(
    `SELECT report_body, checks_json, released FROM snapshots WHERE event_pk = ? ORDER BY seq DESC LIMIT 1`,
    [scenario.eventPk],
  );

  console.log(`\nEvent status: ${event?.status}`);
  console.log("\nFinal statuses:");
  for (const g of guests) {
    console.log(
      `  ${g.guestId} ${g.vip ? "VIP" : "   "} ${String(g.finalStatus).padEnd(11)} seats=${g.finalSeats}`,
    );
  }

  if (snapshot) {
    const checks = JSON.parse(snapshot.checks_json) as { id: number; name: string; passed: boolean }[];
    console.log("\nRelease checks:");
    for (const c of checks) console.log(`  ${c.passed ? "PASS" : "FAIL"}  ${c.id}. ${c.name}`);
    console.log("\n--- host email ---");
    console.log(snapshot.report_body);
  }

  console.log("\nOutbox:");
  for (const m of outbox) {
    console.log(`  ${m.kind.padEnd(18)} ${m.status.padEnd(9)} ${m.toEmail.padEnd(32)} ${m.subject}`);
  }

  console.log(`\nOpen http://localhost:3000/events/${scenario.eventPk}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

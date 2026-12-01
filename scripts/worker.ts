/**
 * Standalone scheduler loop.
 *
 * Optional locally — the desk's heartbeat and opportunistic ticks on API
 * requests already drive the schedule while someone is using it. This exists
 * for the case the brief cares about: time passing with nobody watching.
 *
 * It runs the same `tick` as the Vercel cron route and the UI heartbeat, and
 * is safe to run alongside both: due work is claimed atomically in the
 * database and every effect is keyed.
 *
 *   npm run worker
 */
import { getDb } from "../lib/db";
import { tick } from "../lib/workflow/scheduler";

const INTERVAL_MS = Number(process.env.BB_WORKER_INTERVAL_MS ?? 5000);

let running = true;
let inFlight = false;

async function loop(): Promise<void> {
  const db = await getDb();
  console.log(`[worker] polling every ${INTERVAL_MS}ms (${db.dialect}). Ctrl-C to stop.`);

  while (running) {
    if (!inFlight) {
      inFlight = true;
      try {
        const result = await tick(db);
        if (result.jobsClaimed > 0 || result.dispatch.sent > 0 || result.closed.length > 0) {
          console.log(
            `[worker] jobs=${result.jobsCompleted}/${result.jobsClaimed} sent=${result.dispatch.sent} blocked=${result.dispatch.blocked}` +
              (result.closed.length ? ` closed=${result.closed.join(",")}` : ""),
          );
        }
      } catch (err) {
        console.error("[worker] tick failed:", err instanceof Error ? err.message : err);
      } finally {
        inFlight = false;
      }
    }
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`\n[worker] ${signal} received, stopping after the current pass.`);
    running = false;
    setTimeout(() => process.exit(0), 200);
  });
}

loop().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { advanceClock, clockIsAdjustable } from "@/lib/clock";
import { getDb } from "@/lib/db";
import { logAudit } from "@/lib/domain/audit";
import { getEvent, setCutoff } from "@/lib/domain/events";
import { fail, ok, serverError } from "@/lib/api";
import { launchEvent } from "@/lib/workflow/launch";
import { closeEvent } from "@/lib/workflow/close";
import { tick } from "@/lib/workflow/scheduler";
import { now } from "@/lib/clock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Host actions on one event.
 *
 * Grouped into a single route so every action shares the same guard rails:
 * the event must exist, and each action is individually idempotent at the
 * engine level rather than relying on the UI to prevent a double click.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ pk: string }> },
) {
  try {
    const { pk } = await params;
    const db = await getDb();
    const event = await getEvent(db, pk);
    if (!event) return fail("Event not found.", 404);

    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      minutes?: number;
    };

    switch (body.action) {
      case "launch": {
        const result = await launchEvent(db, pk);
        if (!result.ok) return fail(result.reason ?? "Launch failed.", 409);
        // Dispatch in the same instant so the window starts when it says it does.
        const t = await tick(db, { force: true });
        return ok({ launch: result, tick: t });
      }

      case "tick": {
        const t = await tick(db);
        return ok({ tick: t });
      }

      case "advance": {
        if (!clockIsAdjustable()) {
          return fail(
            "The clock cannot be moved while a real mail transport is active. Real deadlines pass in real time.",
            409,
          );
        }
        const minutes = Number(body.minutes ?? 0);
        if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 600) {
          return fail("Advance must be between 1 and 600 minutes.");
        }
        const to = await advanceClock(db, minutes * 60_000);
        await logAudit(db, {
          eventPk: pk,
          atMs: to,
          kind: "clock_advanced",
          summary: `Demo clock advanced by ${minutes} minutes.`,
        });
        const t = await tick(db, { force: true });
        return ok({ nowMs: to, tick: t });
      }

      case "close": {
        // "Close now" means "skip the waiting", never "skip the rule":
        // freezing a snapshot before its own cutoff would (correctly) fail
        // release check 2. How the waiting is skipped depends on the mode.
        if (event.cutoffAtMs !== null) {
          const current = await now(db);
          if (current < event.cutoffAtMs) {
            if (clockIsAdjustable()) {
              await advanceClock(db, event.cutoffAtMs - current + 1);
            } else {
              // Real time cannot be fast-forwarded. The host is deciding to
              // close early, so the deadline moves to this moment and is
              // recorded as a deliberate act rather than hidden.
              await setCutoff(db, pk, current);
              await logAudit(db, {
                eventPk: pk,
                atMs: current,
                kind: "cutoff_brought_forward",
                summary: `Host closed early: the deadline moved forward by ${Math.round(
                  (event.cutoffAtMs - current) / 60_000,
                )} minute(s) to this moment.`,
                detail: { previousCutoffAtMs: event.cutoffAtMs, cutoffAtMs: current },
              });
            }
          }
        }
        const result = await closeEvent(db, pk);
        await tick(db, { force: true });
        return ok({ close: result });
      }

      case "rerun": {
        if (event.status !== "CLOSE_FAILED") {
          return fail(
            `Rerun is only available after a blocked release. This event is ${event.status}.`,
            409,
          );
        }
        // Operates on the same immutable workbook input and produces a new
        // snapshot sequence rather than mutating the blocked one.
        const result = await closeEvent(db, pk, { force: true });
        await tick(db, { force: true });
        await logAudit(db, {
          eventPk: pk,
          atMs: await now(db),
          kind: "close_rerun",
          summary: `Controlled rerun produced snapshot #${result.snapshotSeq ?? "?"} (${result.status}).`,
        });
        return ok({ close: result });
      }

      default:
        return fail(`Unknown action "${body.action ?? ""}".`);
    }
  } catch (err) {
    return serverError(err);
  }
}

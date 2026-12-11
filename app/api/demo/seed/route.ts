import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { fail, ok, serverError } from "@/lib/api";
import { advanceToClose, runGuidedScenario } from "@/lib/demo/scenario";
import { deleteEventCascade, getEventByBusinessId } from "@/lib/domain/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The scenario plays a whole event through the engine; give it room.
export const maxDuration = 60;

/**
 * Seeds the guided demo scenario.
 *
 * Refuses to run against a live mail transport. The scenario addresses
 * synthetic guests, and replaying it with a real provider configured would
 * mean sending to addresses nobody authorised.
 */
export async function POST(request: Request) {
  try {
    const config = getConfig();
    if (!config.isSimulation) {
      return fail(
        `The demo scenario only runs in Simulation mode. The active transport is "${config.mailTransport}", which would send real email to synthetic addresses.`,
        409,
      );
    }

    const body = (await request.json().catch(() => ({}))) as {
      includeEdgeCases?: boolean;
      runToClose?: boolean;
      /** Clear the existing demo event first, so the scenario can replay. */
      reset?: boolean;
    };

    const db = await getDb();

    // Seeding twice must not fail. The duplicate-launch policy would reject a
    // second EV-01 anyway, and re-running the scenario on top of a live event
    // is not what anyone means by clicking the button again.
    const existing = await getEventByBusinessId(db, "EV-01");

    // Replaying the demo is a reasonable thing to want, and a seed that was
    // cut short leaves an event behind that would otherwise block every
    // later attempt.
    if (existing && body.reset) {
      await deleteEventCascade(db, existing.pk);
    } else if (existing) {
      return ok({
        eventPk: existing.pk,
        eventId: existing.eventId,
        steps: [],
        reused: true,
        ranToClose: false,
      });
    }

    const scenario = await runGuidedScenario(db, {
      includeEdgeCases: body.includeEdgeCases ?? true,
    });

    if (body.runToClose) {
      await advanceToClose(db, scenario);
    }

    return ok({
      eventPk: scenario.eventPk,
      eventId: scenario.eventId,
      steps: scenario.steps.map((s) => s.label),
      ranToClose: Boolean(body.runToClose),
    });
  } catch (err) {
    return serverError(err);
  }
}

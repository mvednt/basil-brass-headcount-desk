import { getDb } from "@/lib/db";
import { ok, serverError } from "@/lib/api";
import { tick } from "@/lib/workflow/scheduler";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Scheduler entry point for Vercel Cron (see vercel.json).
 *
 * The same `tick` is also driven by the local worker loop and opportunistically
 * by the desk while it is open. All three are safe to overlap: due work is
 * claimed atomically in the database and every effect is keyed.
 *
 * Worth being honest about the deployed cadence: Vercel's Hobby plan allows
 * only one cron invocation per day, which is far too coarse for a 15- or
 * 30-minute reminder gap. On Hobby, the desk's heartbeat is what actually
 * drives the schedule while someone has it open; on Pro, the cron entry in
 * vercel.json runs every minute and the system advances unattended.
 */
export async function GET(request: Request) {
  try {
    // Vercel signs cron invocations with this header when CRON_SECRET is set.
    const secret = process.env.CRON_SECRET;
    if (secret) {
      const auth = request.headers.get("authorization");
      if (auth !== `Bearer ${secret}`) {
        return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
    }

    const db = await getDb();
    const result = await tick(db);
    return ok({ tick: result });
  } catch (err) {
    return serverError(err);
  }
}

import Link from "next/link";
import { getConfig } from "@/lib/config";
import { getDb, isEphemeralStore } from "@/lib/db";
import { listEvents } from "@/lib/domain/events";
import { formatIst } from "@/lib/time";
import { UploadForm } from "./components/UploadForm";

export const dynamic = "force-dynamic";

const STATUS_PILL: Record<string, string> = {
  DRAFT: "bb-pill-noreply",
  LAUNCHED: "bb-pill-attending",
  CLOSING: "bb-pill-waitlisted",
  CLOSED: "bb-pill-declined",
  CLOSE_FAILED: "bb-pill-alert",
};

const STEPS: [string, string][] = [
  ["Upload", "One .xlsx per event. Every row is validated before anything is created."],
  ["Launch", "One invitation per guest. The deadline is fixed from the first dispatch."],
  ["Replies", "Guests answer in their own words. Reminders chase, once or twice, never after a reply."],
  ["Close", "Seats allocated VIP-first, nine checks run, one report to the host."],
];

export default async function HomePage() {
  const config = getConfig();
  const db = await getDb();
  const events = await listEvents(db, 25);
  const ephemeral = isEphemeralStore();

  return (
    <div className="space-y-8">
      <section className="max-w-3xl">
        <h1 className="bb-display">Get the headcount right</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-[var(--color-ink-soft)]">
          Excel in, natural-language email replies out, one verified report to the host. Guests
          answer however they like; the desk chases, interprets, checks the evidence and allocates
          seats VIP-first.
        </p>
      </section>

      {ephemeral && (
        <section className="bb-panel border-[var(--color-clay-edge)] bg-[var(--color-clay-wash)] p-4">
          <p className="bb-label text-[var(--color-clay)]">Storage is not durable</p>
          <p className="mt-1 text-[13px]">
            This deployment has no database configured, so it is writing to the serverless
            instance&rsquo;s temporary disk. Events will vanish without warning between requests.
            Set <span className="bb-mono font-semibold">BB_DATABASE_URL</span> to a Postgres
            connection string and redeploy.
          </p>
        </section>
      )}

      {config.problems.length > 0 && (
        <section className="bb-panel border-[var(--color-brass-edge)] bg-[var(--color-brass-wash)] p-4">
          <p className="bb-label text-[var(--color-brass-deep)]">Configuration needs attention</p>
          <ul className="mt-2 space-y-1 text-[13px]">
            {config.problems.map((p) => (
              <li key={p.field}>
                <span className="bb-mono font-semibold">{p.field}</span> — {p.message}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <UploadForm canSeedDemo={config.isSimulation} />

        <aside className="space-y-4">
          <section className="bb-panel">
            <div className="bb-panel-head">
              <p className="bb-label">How a run goes</p>
            </div>
            <ol className="divide-y divide-[var(--color-line)]">
              {STEPS.map(([title, detail], i) => (
                <li key={title} className="flex gap-3 p-3">
                  <span className="bb-mono mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--color-line-strong)] text-[11px] font-semibold text-[var(--color-ink-faint)]">
                    {i + 1}
                  </span>
                  <span>
                    <span className="text-[13px] font-semibold">{title}</span>
                    <p className="text-[12.5px] leading-snug text-[var(--color-ink-soft)]">
                      {detail}
                    </p>
                  </span>
                </li>
              ))}
            </ol>
          </section>

          <section className="bb-panel">
            <div className="bb-panel-head">
              <p className="bb-label">Expected workbook</p>
            </div>
            <div className="space-y-2.5 p-3 text-[12.5px]">
              <div>
                <p className="bb-mono font-semibold">Guests</p>
                <p className="bb-mono text-[11.5px] text-[var(--color-ink-soft)]">
                  guest_id · name · email · vip
                </p>
              </div>
              <div>
                <p className="bb-mono font-semibold">Event</p>
                <p className="bb-mono text-[11.5px] leading-relaxed text-[var(--color-ink-soft)]">
                  event_id · event_name · venue_capacity · host_email · reminder_gap_minutes ·
                  rsvp_window_minutes
                </p>
              </div>
              <p className="text-[var(--color-ink-faint)]">
                One event row. Common header spellings are accepted; anything unreadable is
                reported against its sheet, row and column.
              </p>
            </div>
          </section>
        </aside>
      </div>

      <section>
        <h2 className="bb-rule bb-label mb-2">Events</h2>
        {events.length === 0 ? (
          <div className="bb-panel p-8 text-center">
            <p className="text-[13px] text-[var(--color-ink-soft)]">
              No events yet. Upload a guest list above
              {config.isSimulation ? ", or run the guided demo to watch a full event play out." : "."}
            </p>
          </div>
        ) : (
          <div className="bb-panel overflow-hidden">
            <div className="overflow-x-auto">
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>Event</th>
                    <th>Status</th>
                    <th className="bb-num">Capacity</th>
                    <th>Window closes</th>
                    <th>Uploaded</th>
                    <th className="w-0"></th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((e) => (
                    <tr key={e.pk}>
                      <td>
                        <Link
                          href={`/events/${e.pk}`}
                          className="font-semibold text-[var(--color-basil-deep)] underline-offset-2 hover:underline"
                        >
                          {e.eventName}
                        </Link>
                        <div className="bb-mono text-[11.5px] text-[var(--color-ink-faint)]">
                          {e.eventId} · {e.workbookFingerprint.slice(0, 12)}
                        </div>
                      </td>
                      <td>
                        <span className={`bb-pill ${STATUS_PILL[e.status] ?? "bb-pill-declined"}`}>
                          {e.status.replace("_", " ").toLowerCase()}
                        </span>
                      </td>
                      <td className="bb-num bb-mono">{e.venueCapacity}</td>
                      <td className="text-[12.5px]">{formatIst(e.cutoffAtMs)}</td>
                      <td className="text-[12.5px] text-[var(--color-ink-soft)]">
                        {formatIst(e.createdAtMs)}
                      </td>
                      <td>
                        <Link href={`/events/${e.pk}`} className="bb-btn bb-btn-sm">
                          Open
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

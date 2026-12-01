"use client";

import type { EventView } from "@/lib/ui/view";
import { formatIst } from "@/lib/time";

/**
 * Final report tab.
 *
 * Shows the exact mail body the host receives, the nine release checks with
 * their reasons, and the delivery state of every message the close produced.
 * When a release is blocked, the held report is shown alongside the failures
 * and is clearly not presented as the final headcount.
 */
export function ReportPanel({ view }: { view: EventView }) {
  const snapshot = view.latestSnapshot;

  if (!snapshot) {
    return (
      <section className="bb-panel p-6 text-center">
        <p className="bb-serif text-[20px]">No final report yet</p>
        <p className="mx-auto mt-1 max-w-lg text-[13px] text-[var(--color-ink-soft)]">
          {view.event.status === "DRAFT"
            ? "Launch the event to start the RSVP window. The report is produced automatically when the window closes."
            : `The report is produced automatically at ${formatIst(view.event.cutoffAtMs)}. Seat assignments before then are provisional.`}
        </p>
      </section>
    );
  }

  const reportMail = view.outbox.find(
    (m) => m.kind === "HOST_REPORT" && m.snapshotPk === snapshot.pk,
  );
  const escalations = view.outbox.filter((m) => m.kind === "HOST_ESCALATION");
  const waitlistNotices = view.outbox.filter((m) => m.kind === "WAITLIST");
  const exceptionNotice = view.outbox.find((m) => m.kind === "HOST_EXCEPTION");

  function download() {
    const blob = new Blob([snapshot!.reportBody], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${view.event.eventId}-final-headcount.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-4">
      {!snapshot.released && (
        <div className="bb-panel border-[#e6c6bf] bg-[var(--color-clay-wash)] p-4">
          <p className="bb-serif text-[18px] text-[var(--color-clay)]">
            This is not the final headcount
          </p>
          <p className="mt-1 text-[13px]">
            The release checks failed, so the report below was held back and no headcount or
            waitlist notice went out. {snapshot.blockedReason}
          </p>
          <p className="mt-1 text-[13px]">
            VIP escalations were queued independently and are unaffected. Use{" "}
            <strong>Rerun the close</strong> once the cause is understood; it runs against the same
            stored workbook and produces a new snapshot rather than editing this one.
          </p>
        </div>
      )}

      {/* --------------------------- nine checks --------------------------- */}
      <section>
        <h3 className="bb-label">
          Release checks — snapshot #{snapshot.seq}, frozen {formatIst(snapshot.frozenAtMs)}
        </h3>
        <ol className="bb-panel mt-1 divide-y divide-[var(--color-line)]">
          {snapshot.checks.map((c) => (
            <li key={c.id} className="flex gap-3 p-3 text-[13px]">
              <span
                className={`mt-0.5 shrink-0 font-semibold ${
                  c.passed ? "text-[var(--color-basil)]" : "text-[var(--color-clay)]"
                }`}
                aria-label={c.passed ? "passed" : "failed"}
              >
                {c.passed ? "✓" : "✕"}
              </span>
              <span className="min-w-0">
                <span className="font-semibold">
                  {c.id}. {c.name}
                </span>
                <p className="text-[var(--color-ink-soft)]">{c.detail}</p>
              </span>
            </li>
          ))}
        </ol>
      </section>

      {/* ------------------------- the exact email ------------------------- */}
      <section>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h3 className="bb-label">
            Host email {snapshot.released ? "as sent" : "as held"}
          </h3>
          <button className="bb-btn" onClick={download}>
            Download plaintext
          </button>
        </div>
        <div className="bb-panel overflow-hidden">
          <div className="border-b border-[var(--color-line)] bg-[var(--color-paper-sunk)] p-3 text-[13px]">
            <p>
              <span className="text-[var(--color-ink-faint)]">To</span>{" "}
              <span className="bb-mono">{view.event.hostEmail}</span>
            </p>
            <p>
              <span className="text-[var(--color-ink-faint)]">Subject</span>{" "}
              <span className="bb-mono font-semibold">
                [{view.event.eventId}] Final headcount
              </span>
            </p>
            {reportMail && (
              <p>
                <span className="text-[var(--color-ink-faint)]">Delivery</span>{" "}
                <span className="bb-pill bb-pill-noreply">{reportMail.status}</span>
              </p>
            )}
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap p-4 text-[13px] leading-relaxed">
            {snapshot.reportBody}
          </pre>
        </div>
      </section>

      {/* --------------------------- other mail --------------------------- */}
      <section>
        <h3 className="bb-label">Messages this close produced</h3>
        <div className="bb-panel mt-1 divide-y divide-[var(--color-line)] text-[13px]">
          <Line
            label="Host report"
            detail={reportMail ? `${reportMail.toEmail} · ${reportMail.status}` : "not queued"}
            ok={Boolean(reportMail)}
          />
          <Line
            label={`VIP escalations (${escalations.length})`}
            detail={
              escalations.length === 0
                ? "none needed"
                : escalations.map((m) => `${m.subject.split("ESCALATION ")[1] ?? m.subject} · ${m.status}`).join(", ")
            }
            ok
          />
          <Line
            label={`Waitlist notices (${waitlistNotices.length})`}
            detail={
              waitlistNotices.length === 0
                ? "none needed"
                : waitlistNotices.map((m) => `${m.toEmail} · ${m.status}`).join(", ")
            }
            ok
          />
          {exceptionNotice && (
            <Line
              label="Host exception notice"
              detail={`${exceptionNotice.toEmail} · ${exceptionNotice.status}`}
              ok={false}
            />
          )}
        </div>
      </section>
    </div>
  );
}

function Line({ label, detail, ok }: { label: string; detail: string; ok: boolean }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 p-3">
      <span className="font-medium">
        <span className={ok ? "text-[var(--color-basil)]" : "text-[var(--color-clay)]"}>
          {ok ? "✓" : "!"}
        </span>{" "}
        {label}
      </span>
      <span className="bb-mono text-[12px] text-[var(--color-ink-soft)]">{detail}</span>
    </div>
  );
}

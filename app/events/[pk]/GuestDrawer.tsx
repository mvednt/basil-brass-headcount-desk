"use client";

import { useEffect } from "react";
import type { GuestView } from "@/lib/ui/view";
import { dietaryLabel } from "@/lib/mail/render";
import { formatIst } from "@/lib/time";
import { StatusPill } from "./StatusPill";

/**
 * Guest detail drawer.
 *
 * Shows the whole chain for one guest: what they wrote, which exact span the
 * interpreter used as evidence, what it proposed, what the five checks
 * decided, and every message in and out. The point is that a host can see
 * why a guest holds the status they hold without trusting the system's word
 * for it.
 */
export function GuestDrawer({
  guestView,
  onClose,
  isOpen,
}: {
  guestView: GuestView | null;
  onClose: () => void;
  isOpen: boolean;
}) {
  useEffect(() => {
    if (!guestView) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [guestView, onClose]);

  if (!guestView) return null;
  const g = guestView.guest;
  const latestInterp = guestView.interpretations.at(-1) ?? null;

  const timeline = [
    ...guestView.outbox.map((m) => ({
      atMs: m.createdAtMs,
      kind: "out" as const,
      title: m.kind,
      detail: `${m.subject} — ${m.status.toLowerCase()}${m.error ? ` (${m.error})` : ""}`,
    })),
    ...guestView.inbound.map((m) => ({
      atMs: m.receivedAtMs,
      kind: "in" as const,
      title: m.accepted ? "Reply accepted" : `Reply recorded (${m.rejectionReason ?? "no change"})`,
      detail: m.cleanedBody.slice(0, 220) || "(empty body)",
    })),
    ...guestView.stateChanges.map((c) => ({
      atMs: c.atMs,
      kind: "state" as const,
      title: `${c.fromState ?? "—"} → ${c.toState}`,
      detail: c.reason,
    })),
  ].sort((a, b) => a.atMs - b.atMs);

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/20"
      role="dialog"
      aria-modal="true"
      aria-label={`Details for ${g.guestId}`}
      onClick={onClose}
    >
      <div
        className="h-full w-full max-w-[560px] overflow-y-auto border-l border-[var(--color-line-strong)] bg-[var(--color-ivory)] p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="bb-mono text-[12px] text-[var(--color-ink-faint)]">{g.guestId}</p>
            <h2 className="bb-serif text-[24px] leading-tight">{g.name}</h2>
            <p className="bb-mono text-[12px] text-[var(--color-ink-soft)]">{g.email}</p>
          </div>
          <button className="bb-btn" onClick={onClose} aria-label="Close details">
            Close
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <StatusPill status={guestView.provisionalStatus} />
          {g.vip && <span className="bb-pill bb-pill-waitlisted">★ VIP</span>}
          {g.suppressed && (
            <span className="bb-pill bb-pill-alert">⊘ Suppressed · {g.suppressionReason}</span>
          )}
          {g.bounced && <span className="bb-pill bb-pill-alert">⚑ Bounced</span>}
          {isOpen && !g.finalStatus && (
            <span className="bb-pill bb-pill-noreply">Provisional until the window closes</span>
          )}
        </div>

        <dl className="bb-panel mt-4 grid grid-cols-2 gap-x-4 gap-y-2 p-3 text-[13px]">
          <Row label="Seats" value={guestView.provisionalSeats > 0 ? String(guestView.provisionalSeats) : "0"} />
          <Row label="Party size" value={g.partySizeKnown ? String(g.partySize) : "not established"} />
          <Row label="RSVP state" value={g.rsvpState} />
          <Row label="Acceptance time" value={formatIst(g.acceptanceAtMs)} />
          <Row label="Reminders sent" value={String(g.remindersSent)} />
          <Row label="Clarifications" value={String(g.clarificationsSent)} />
          {g.unresolvedReason && <Row label="Internal reason" value={g.unresolvedReason} />}
        </dl>

        {guestView.claims.length > 0 && (
          <section className="mt-4">
            <h3 className="bb-label">Dietary</h3>
            <ul className="bb-panel mt-1 divide-y divide-[var(--color-line)]">
              {guestView.claims.map((c) => (
                <li key={c.pk} className="p-3 text-[13px]">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{dietaryLabel(c.requirement)}</span>
                    {c.isAllergy && <span className="bb-pill bb-pill-alert">allergy</span>}
                    <span className="bb-pill bb-pill-declined">{c.status}</span>
                    <span className="text-[var(--color-ink-faint)]">· {c.personLabel}</span>
                  </div>
                  <p className="mt-1 border-l-2 border-[var(--color-line-strong)] pl-2 text-[12px] italic text-[var(--color-ink-soft)]">
                    “{c.evidenceSpan}”
                  </p>
                </li>
              ))}
            </ul>
          </section>
        )}

        {latestInterp && (
          <section className="mt-4">
            <h3 className="bb-label">Interpretation and checks</h3>
            <div className="bb-panel mt-1 p-3 text-[13px]">
              <p className="bb-mono text-[12px] text-[var(--color-ink-soft)]">
                source={latestInterp.source}
                {latestInterp.modelName ? ` · model=${latestInterp.modelName}` : ""}
                {latestInterp.latencyMs !== null ? ` · ${latestInterp.latencyMs}ms` : ""}
                {latestInterp.fallbackReason ? ` · fallback=${latestInterp.fallbackReason}` : ""}
              </p>
              <p className="mt-1">
                intent <strong>{latestInterp.intent}</strong>, party{" "}
                <strong>{latestInterp.partySizeKnown ? latestInterp.partySize : "unknown"}</strong>
                {latestInterp.optOut && ", opt-out requested"}
              </p>

              <ol className="mt-2 space-y-1">
                {latestInterp.checks.map((c) => (
                  <li key={c.id} className="flex gap-2 text-[12px]">
                    <span className={c.passed ? "text-[var(--color-basil)]" : "text-[var(--color-clay)]"}>
                      {c.passed ? "✓" : "✕"}
                    </span>
                    <span>
                      <strong>{c.name}.</strong> {c.detail}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          </section>
        )}

        <section className="mt-4">
          <h3 className="bb-label">Timeline</h3>
          <ol className="bb-panel mt-1 divide-y divide-[var(--color-line)]">
            {timeline.length === 0 && (
              <li className="p-3 text-[13px] text-[var(--color-ink-faint)]">Nothing yet.</li>
            )}
            {timeline.map((t, i) => (
              <li key={i} className="p-3 text-[13px]">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-medium">
                    {t.kind === "in" ? "← " : t.kind === "out" ? "→ " : "• "}
                    {t.title}
                  </span>
                  <span className="bb-mono shrink-0 text-[11px] text-[var(--color-ink-faint)]">
                    {formatIst(t.atMs)}
                  </span>
                </div>
                <p className="mt-0.5 whitespace-pre-wrap text-[12px] text-[var(--color-ink-soft)]">
                  {t.detail}
                </p>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-[var(--color-ink-faint)]">{label}</dt>
      <dd className="bb-mono">{value}</dd>
    </>
  );
}

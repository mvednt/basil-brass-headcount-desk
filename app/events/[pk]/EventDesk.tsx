"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { EventView, GuestView } from "@/lib/ui/view";
import { formatDuration, formatIst } from "@/lib/time";
import {
  CapacityMeter,
  StatusComposition,
  WindowTimeline,
  type CompositionDatum,
  type TimelineMark,
} from "@/app/components/charts";
import { DemoControls } from "./DemoControls";
import { GuestDrawer } from "./GuestDrawer";
import { ReportPanel } from "./ReportPanel";
import { StatusPill } from "./StatusPill";

type Tab = "roster" | "exceptions" | "mail" | "report";
type SortKey = "row" | "guest" | "status" | "seats" | "replied";

export function EventDesk({ view }: { view: EventView }) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("roster");
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "row", dir: 1 });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { event, stats } = view;
  const isDraft = event.status === "DRAFT";

  /**
   * Heartbeat.
   *
   * Drives the scheduler while someone is watching, which is what keeps the
   * deployed demo advancing on hosting where a minute-level cron is not
   * available. Harmless when a cron or local worker is also running: ticks
   * claim work atomically.
   */
  useEffect(() => {
    if (event.status !== "LAUNCHED") return;
    const id = setInterval(() => {
      void fetch(`/api/events/${event.pk}/actions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "tick" }),
      })
        .then(() => router.refresh())
        .catch(() => {});
    }, 5000);
    return () => clearInterval(id);
  }, [event.pk, event.status, router]);

  async function act(action: string) {
    setBusy(action);
    setNotice(null);
    try {
      const res = await fetch(`/api/events/${event.pk}/actions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok: boolean; error?: string };
      if (!json.ok) setNotice(json.error ?? "That action could not be completed.");
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const filtered = view.guests.filter((g) => {
      if (statusFilter !== "all" && g.provisionalStatus !== statusFilter) return false;
      if (!needle) return true;
      return (
        g.guest.guestId.toLowerCase().includes(needle) ||
        g.guest.name.toLowerCase().includes(needle) ||
        g.guest.email.toLowerCase().includes(needle)
      );
    });
    const dir = sort.dir;
    return [...filtered].sort((a, b) => {
      switch (sort.key) {
        case "guest":
          return dir * a.guest.name.localeCompare(b.guest.name);
        case "status":
          return dir * a.provisionalStatus.localeCompare(b.provisionalStatus);
        case "seats":
          return dir * (a.provisionalSeats - b.provisionalSeats);
        case "replied":
          return dir * ((a.guest.lastReplyAtMs ?? 0) - (b.guest.lastReplyAtMs ?? 0));
        default:
          return dir * (a.guest.rowIndex - b.guest.rowIndex);
      }
    });
  }, [view.guests, filter, statusFilter, sort]);

  const selectedGuest: GuestView | null =
    view.guests.find((g) => g.guest.pk === selected) ?? null;

  const waitlisted = useMemo(
    () => view.guests.filter((g) => g.provisionalStatus === "WAITLISTED"),
    [view.guests],
  );
  const waitlistedSeatsNeeded = waitlisted.reduce((n, g) => n + (g.guest.partySize ?? 0), 0);

  /**
   * Composition of the roster into the four statuses the report may contain.
   * A guest mid-clarification has no final status yet, so they are shown where
   * they would land if the window shut now — which is what "provisional" means.
   */
  const composition: CompositionDatum[] = useMemo(() => {
    const attending = view.guests.filter((g) => g.provisionalStatus === "ATTENDING").length;
    const wait = view.guests.filter((g) => g.provisionalStatus === "WAITLISTED").length;
    const noReply = view.guests.filter((g) => g.provisionalStatus === "NO_REPLY").length;
    const declined = view.guests.length - attending - wait - noReply;
    return [
      { key: "ATTENDING", label: "Attending", glyph: "✓", count: attending, segClass: "bb-seg-attending", swatchClass: "bg-[var(--color-basil)]" },
      { key: "WAITLISTED", label: "Waitlisted", glyph: "☰", count: wait, segClass: "bb-seg-waitlisted", swatchClass: "bg-[var(--color-brass)]" },
      { key: "DECLINED", label: "Declined", glyph: "–", count: declined, segClass: "bb-seg-declined", swatchClass: "bg-[#4a4a44]" },
      { key: "NO_REPLY", label: "No reply", glyph: "○", count: noReply, segClass: "bb-seg-noreply", swatchClass: "bb-seg-noreply" },
    ];
  }, [view.guests]);

  const timelineMarks: TimelineMark[] = useMemo(() => {
    const marks: TimelineMark[] = [];
    for (const m of view.inbound) {
      if (m.accepted) marks.push({ atMs: m.receivedAtMs, kind: "reply", label: "Reply accepted" });
    }
    for (const m of view.outbox) {
      if (m.kind === "REMINDER") marks.push({ atMs: m.createdAtMs, kind: "reminder", label: "Reminder" });
      if (m.kind === "CLARIFICATION") marks.push({ atMs: m.createdAtMs, kind: "clarify", label: "Clarification" });
    }
    return marks;
  }, [view.inbound, view.outbox]);

  function toggleSort(key: SortKey) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
  }

  return (
    <div className="space-y-5">
      {/* ------------------------------ header ------------------------------ */}
      <header>
        <Link
          href="/"
          className="text-[12px] text-[var(--color-ink-faint)] underline-offset-2 hover:underline"
        >
          ← All events
        </Link>

        <div className="mt-1 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <h1 className="bb-display">{event.eventName}</h1>
            <p className="bb-mono mt-1 text-[12px] text-[var(--color-ink-soft)]">
              {event.eventId}
              <span className="mx-1.5 text-[var(--color-line-strong)]">·</span>
              capacity {event.venueCapacity}
              <span className="mx-1.5 text-[var(--color-line-strong)]">·</span>
              host {event.hostEmail}
            </p>
          </div>

          {/* The one number a host looks for first. */}
          <div className="shrink-0 text-right">
            <span
              className={`bb-pill ${
                view.isOpen ? "bb-pill-attending" : isDraft ? "bb-pill-noreply" : "bb-pill-declined"
              }`}
            >
              {isDraft ? "Not launched" : view.isOpen ? "● Live" : "Window closed"}
            </span>
            <p
              className={`bb-display tnum leading-none ${
                view.isOpen && (view.remainingMs ?? 0) < 15 * 60_000
                  ? "text-[var(--color-clay)]"
                  : ""
              }`}
            >
              {isDraft
                ? "—"
                : view.isOpen && view.remainingMs !== null
                  ? formatDuration(view.remainingMs)
                  : "Closed"}
            </p>
            <p className="text-[12px] text-[var(--color-ink-soft)]">{formatIst(event.cutoffAtMs)}</p>
          </div>
        </div>
      </header>

      {/* ---------------------------- action bar ---------------------------- */}
      <div className="bb-panel flex flex-wrap items-center gap-3 p-3">
        <span className={`bb-pill ${isDraft ? "bb-pill-noreply" : event.status === "CLOSED" ? "bb-pill-attending" : event.status === "CLOSE_FAILED" ? "bb-pill-alert" : "bb-pill-waitlisted"}`}>
          {event.status.replace("_", " ")}
        </span>

        {isDraft && (
          <>
            <p className="text-[13px] text-[var(--color-ink-soft)]">
              {view.guests.length} guests ready. Nothing has been sent yet. Launching emails every
              guest once and starts the {event.rsvpWindowMinutes}-minute window.
            </p>
            <button
              className="bb-btn bb-btn-primary ml-auto"
              disabled={busy !== null}
              onClick={() => act("launch")}
            >
              {busy === "launch" ? "Launching…" : `Launch and invite ${view.guests.length} guests`}
            </button>
          </>
        )}

        {event.status === "CLOSE_FAILED" && (
          <>
            <p className="text-[13px] text-[var(--color-clay)]">
              The final report was held back by a failed release check. VIP escalations were still
              sent.
            </p>
            <button className="bb-btn ml-auto" disabled={busy !== null} onClick={() => act("rerun")}>
              {busy === "rerun" ? "Rerunning…" : "Rerun the close"}
            </button>
          </>
        )}

        {!isDraft && event.status !== "CLOSE_FAILED" && (
          <p className="text-[13px] text-[var(--color-ink-soft)]">
            {view.isOpen
              ? `Running automatically. ${stats.awaitingReply} awaiting reply, ${stats.pendingJobs} scheduled job${stats.pendingJobs === 1 ? "" : "s"}.`
              : "Closed. The host report and any escalations are in the email log."}
          </p>
        )}

        {/*
          On a live deployment the clock is real, so the demo panel's
          "skip the waiting" control is gone. The host still needs a way to
          say "I need the headcount now" — which moves the deadline to this
          moment and records that it moved, rather than releasing a snapshot
          before its own cutoff.
        */}
        {!view.config.isSimulation && view.isOpen && event.status === "LAUNCHED" && (
          <button
            className="bb-btn ml-auto"
            disabled={busy !== null}
            aria-label="Close the window now and send the final headcount"
            onClick={() => act("close")}
          >
            {busy === "close" ? "Closing…" : "Close now and send the report"}
          </button>
        )}
      </div>

      {view.sla.atRisk && view.sla.message && (
        <div className="bb-panel border-[#e0cfa4] bg-[var(--color-brass-wash)] p-3 text-[13px]">
          <strong>Two-hour target at risk.</strong> {view.sla.message}
        </div>
      )}

      {notice && (
        <div className="bb-panel border-[#e6c6bf] bg-[var(--color-clay-wash)] p-3 text-[13px]">
          {notice}
        </div>
      )}

      {/* ------------------------------ marks ------------------------------ */}
      {!isDraft && (
        <div className="grid gap-4 lg:grid-cols-3">
          <CapacityMeter
            seats={stats.provisionalSeats}
            capacity={stats.capacity}
            waitlistedParties={waitlisted.length}
            waitlistedSeatsNeeded={waitlistedSeatsNeeded}
            provisional={view.isOpen}
          />
          <StatusComposition
            data={composition}
            total={view.guests.length}
            provisional={view.isOpen}
          />
          {event.firstDispatchAtMs !== null && event.cutoffAtMs !== null ? (
            <WindowTimeline
              startMs={event.firstDispatchAtMs}
              cutoffMs={event.cutoffAtMs}
              nowMs={view.nowMs}
              marks={timelineMarks}
              closed={!view.isOpen}
            />
          ) : (
            <div className="bb-panel p-4" />
          )}
        </div>
      )}

      {/* Secondary counts: deliberately a thin rail, not a second row of cards. */}
      {!isDraft && (
        <div className="flex flex-wrap items-center gap-2">
          <Inline label="Replies" value={stats.repliesReceived} />
          <Inline label="Awaiting" value={stats.awaitingReply} />
          <Inline label="Clarifying" value={stats.clarifying} />
          <Inline label="Suppressed" value={stats.suppressed} />
          <Inline label="VIP exceptions" value={stats.vipNoReply} alert={stats.vipNoReply > 0} />
          <Inline label="Queued mail" value={stats.queuedMessages} />
          <Inline
            label="Delivery problems"
            value={stats.failedMessages + stats.ambiguousMessages}
            alert={stats.failedMessages + stats.ambiguousMessages > 0}
          />
          <span className="bb-mono ml-auto rounded-lg border border-dashed border-[var(--color-line-strong)] px-2.5 py-1.5 text-[11.5px] text-[var(--color-ink-faint)]">
            {stats.pendingJobs} scheduled
          </span>
        </div>
      )}

      {/* ------------------------------- tabs ------------------------------- */}
      <div className="flex flex-wrap gap-1 border-b border-[var(--color-line-strong)]">
        {([
          ["roster", `Roster (${view.guests.length})`],
          ["exceptions", `Exceptions (${exceptionCount(view)})`],
          ["mail", `Email log (${view.outbox.length + view.inbound.length})`],
          ["report", "Final report"],
        ] as [Tab, string][]).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            aria-current={tab === id}
            className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${
              tab === id
                ? "border-[var(--color-basil)] text-[var(--color-basil-deep)]"
                : "border-transparent text-[var(--color-ink-soft)] hover:text-[var(--color-ink)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* ------------------------------ roster ------------------------------ */}
      {tab === "roster" && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="bb-input max-w-xs"
              placeholder="Filter by name, ID or email"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Filter roster"
            />
            <select
              className="bb-input max-w-[180px]"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by status"
            >
              <option value="all">All statuses</option>
              <option value="ATTENDING">Attending</option>
              <option value="WAITLISTED">Waitlisted</option>
              <option value="DECLINED">Declined</option>
              <option value="NO_REPLY">No reply</option>
              <option value="CLARIFYING">Clarifying</option>
            </select>
            {view.isOpen && (
              <span className="bb-pill bb-pill-noreply">
                Assignments are provisional until the window closes
              </span>
            )}
          </div>

          <div className="bb-panel overflow-x-auto">
            <table className="bb-table">
              <thead>
                <tr>
                  <Th onClick={() => toggleSort("row")}>#</Th>
                  <Th onClick={() => toggleSort("guest")}>Guest</Th>
                  <Th onClick={() => toggleSort("status")}>Status</Th>
                  <Th onClick={() => toggleSort("seats")}>Seats</Th>
                  <th>Party</th>
                  <th>Dietary</th>
                  <Th onClick={() => toggleSort("replied")}>Last reply</Th>
                  <th>Sent</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((g) => (
                  <tr
                    key={g.guest.pk}
                    className="cursor-pointer"
                    tabIndex={0}
                    onClick={() => setSelected(g.guest.pk)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelected(g.guest.pk);
                      }
                    }}
                  >
                    <td className="bb-mono text-[var(--color-ink-faint)]">{g.guest.rowIndex + 1}</td>
                    <td>
                      <div className="flex items-center gap-1.5">
                        <span className="bb-mono font-semibold">{g.guest.guestId}</span>
                        {g.guest.vip && <span className="bb-pill bb-pill-waitlisted">★ VIP</span>}
                        {g.guest.suppressed && <span className="bb-pill bb-pill-alert">⊘</span>}
                      </div>
                      <div className="text-[12px] text-[var(--color-ink-soft)]">{g.guest.name}</div>
                    </td>
                    <td>
                      <StatusPill status={g.provisionalStatus} />
                    </td>
                    <td className="bb-mono">{g.provisionalSeats}</td>
                    <td className="bb-mono text-[var(--color-ink-soft)]">
                      {g.guest.partySizeKnown ? g.guest.partySize : "—"}
                    </td>
                    <td className="text-[12px]">
                      {g.claims.length === 0 ? (
                        <span className="text-[var(--color-ink-faint)]">—</span>
                      ) : (
                        g.claims.map((c) => c.requirement.replace(/_/g, " ")).join(", ")
                      )}
                    </td>
                    <td className="text-[12px] text-[var(--color-ink-soft)]">
                      {g.guest.lastReplyAtMs ? formatIst(g.guest.lastReplyAtMs) : "—"}
                    </td>
                    <td className="bb-mono text-[12px] text-[var(--color-ink-faint)]">
                      {g.outbox.length}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-[var(--color-ink-faint)]">
                      No guests match that filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {tab === "exceptions" && <ExceptionsPanel view={view} onSelect={setSelected} />}
      {tab === "mail" && <MailLog view={view} />}
      {tab === "report" && <ReportPanel view={view} />}

      {view.config.isSimulation && <DemoControls view={view} />}

      <GuestDrawer
        guestView={selectedGuest}
        isOpen={view.isOpen}
        onClose={() => setSelected(null)}
      />
    </div>
  );
}

function exceptionCount(view: EventView): number {
  return (
    view.stats.vipNoReply +
    view.stats.suppressed +
    view.stats.bounced +
    view.stats.failedMessages +
    view.stats.ambiguousMessages +
    view.stats.clarifying
  );
}

/** A count on the secondary rail. Label first, number emphasised. */
/**
 * A secondary count. Rendered as its own chip rather than a run of text in a
 * strip: at a glance the host should be able to land on one number, and a
 * flat comma-separated line makes every number equally hard to find.
 */
function Inline({ label, value, alert }: { label: string; value: number; alert?: boolean }) {
  const loud = alert && value > 0;
  return (
    <span
      className={`flex items-baseline gap-2 rounded-lg border px-2.5 py-1.5 text-[12.5px] ${
        loud
          ? "border-[var(--color-clay-edge)] bg-[var(--color-clay-wash)]"
          : "border-[var(--color-line)] bg-[var(--color-paper)]"
      }`}
    >
      <span className={loud ? "text-[var(--color-clay)]" : "text-[var(--color-ink-faint)]"}>
        {label}
      </span>
      <span
        className={`tnum text-[15px] font-semibold ${
          loud ? "text-[var(--color-clay)]" : "text-[var(--color-ink)]"
        }`}
      >
        {value}
      </span>
    </span>
  );
}

function Th({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <th>
      <button onClick={onClick} className="font-inherit cursor-pointer uppercase tracking-[0.08em]">
        {children} <span aria-hidden="true">⇅</span>
      </button>
    </th>
  );
}

function ExceptionsPanel({
  view,
  onSelect,
}: {
  view: EventView;
  onSelect: (pk: string) => void;
}) {
  const vipNoReply = view.guests.filter((g) => g.guest.vip && g.guest.rsvpState === "NO_REPLY");
  const suppressed = view.guests.filter((g) => g.guest.suppressed);
  const clarifying = view.guests.filter((g) => g.guest.rsvpState === "CLARIFYING");
  const problemMail = view.outbox.filter((m) =>
    ["BLOCKED", "FAILED", "AMBIGUOUS", "CANCELLED"].includes(m.status),
  );
  const rejectedInbound = view.inbound.filter((m) => !m.accepted);

  return (
    <div className="space-y-4">
      <Group
        title="VIPs with no reply"
        hint="Each gets one separate escalation to the host at cutoff and is excluded from the headcount."
        empty="No VIP is outstanding."
        count={vipNoReply.length}
      >
        {vipNoReply.map((g) => (
          <button
            key={g.guest.pk}
            onClick={() => onSelect(g.guest.pk)}
            className="flex w-full items-center justify-between gap-2 p-3 text-left hover:bg-[var(--color-paper-sunk)]"
          >
            <span>
              <span className="bb-mono font-semibold">{g.guest.guestId}</span> {g.guest.name}
            </span>
            <span className="text-[12px] text-[var(--color-ink-soft)]">
              {g.guest.remindersSent} reminder{g.guest.remindersSent === 1 ? "" : "s"} sent
            </span>
          </button>
        ))}
      </Group>

      <Group
        title="Suppressed contacts"
        hint="Declined, opted out or bounced. No further mail of any kind, including waitlist notices."
        empty="Nobody is suppressed."
        count={suppressed.length}
      >
        {suppressed.map((g) => (
          <button
            key={g.guest.pk}
            onClick={() => onSelect(g.guest.pk)}
            className="flex w-full items-center justify-between gap-2 p-3 text-left hover:bg-[var(--color-paper-sunk)]"
          >
            <span>
              <span className="bb-mono font-semibold">{g.guest.guestId}</span> {g.guest.name}
            </span>
            <span className="bb-pill bb-pill-alert">{g.guest.suppressionReason}</span>
          </button>
        ))}
      </Group>

      <Group
        title="Awaiting a clarification"
        hint="One targeted question has gone out. No answer by cutoff means zero seats."
        empty="No clarification is outstanding."
        count={clarifying.length}
      >
        {clarifying.map((g) => (
          <button
            key={g.guest.pk}
            onClick={() => onSelect(g.guest.pk)}
            className="flex w-full items-center justify-between gap-2 p-3 text-left hover:bg-[var(--color-paper-sunk)]"
          >
            <span>
              <span className="bb-mono font-semibold">{g.guest.guestId}</span> {g.guest.name}
            </span>
            <span className="text-[12px] text-[var(--color-ink-soft)]">
              {g.guest.clarificationsSent} sent
            </span>
          </button>
        ))}
      </Group>

      <Group
        title="Messages that did not send"
        hint="Blocked by policy, permanently failed, or of unknown delivery state and awaiting reconciliation."
        empty="Every message was delivered."
        count={problemMail.length}
      >
        {problemMail.map((m) => (
          <div key={m.pk} className="p-3 text-[13px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="bb-pill bb-pill-alert">{m.status}</span>
              <span className="bb-mono">{m.kind}</span>
              <span className="text-[var(--color-ink-soft)]">→ {m.toEmail}</span>
            </div>
            {m.error && <p className="mt-1 text-[12px] text-[var(--color-ink-soft)]">{m.error}</p>}
          </div>
        ))}
      </Group>

      <Group
        title="Inbound that changed nothing"
        hint="Recorded for audit: automated mail, wrong senders, duplicates and late replies."
        empty="Every inbound message was a usable reply."
        count={rejectedInbound.length}
      >
        {rejectedInbound.map((m) => (
          <div key={m.pk} className="p-3 text-[13px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="bb-pill bb-pill-declined">{m.rejectionReason ?? "no change"}</span>
              <span className="bb-mono text-[12px]">{m.fromEmail}</span>
              <span className="text-[12px] text-[var(--color-ink-faint)]">
                {formatIst(m.receivedAtMs)}
              </span>
            </div>
            <p className="mt-1 whitespace-pre-wrap text-[12px] text-[var(--color-ink-soft)]">
              {m.cleanedBody.slice(0, 200) || "(empty)"}
            </p>
          </div>
        ))}
      </Group>
    </div>
  );
}

function Group({
  title,
  hint,
  empty,
  count,
  children,
}: {
  title: string;
  hint: string;
  empty: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section>
      <h3 className="bb-label">
        {title} {count > 0 && <span className="text-[var(--color-clay)]">· {count}</span>}
      </h3>
      <p className="mb-1 text-[12px] text-[var(--color-ink-soft)]">{hint}</p>
      <div className="bb-panel divide-y divide-[var(--color-line)]">
        {count === 0 ? (
          <p className="p-3 text-[13px] text-[var(--color-ink-faint)]">{empty}</p>
        ) : (
          children
        )}
      </div>
    </section>
  );
}

function MailLog({ view }: { view: EventView }) {
  const entries = [
    ...view.outbox.map((m) => ({
      atMs: m.createdAtMs,
      dir: "out" as const,
      kind: m.kind,
      who: m.toEmail,
      subject: m.subject,
      status: m.status,
      body: m.bodyText,
      error: m.error,
    })),
    ...view.inbound.map((m) => ({
      atMs: m.receivedAtMs,
      dir: "in" as const,
      kind: m.accepted ? "REPLY" : `REPLY (${m.rejectionReason ?? "no change"})`,
      who: m.fromEmail,
      subject: m.subject,
      status: m.accepted ? "APPLIED" : "RECORDED",
      body: m.cleanedBody,
      error: null as string | null,
    })),
  ].sort((a, b) => a.atMs - b.atMs);

  return (
    <section>
      <p className="mb-2 text-[12px] text-[var(--color-ink-soft)]">
        Every message in and out, from the same records the engine acts on. In Simulation mode
        nothing leaves the process.
      </p>
      <div className="bb-panel divide-y divide-[var(--color-line)]">
        {entries.length === 0 && (
          <p className="p-4 text-[13px] text-[var(--color-ink-faint)]">Nothing sent yet.</p>
        )}
        {entries.map((e, i) => (
          <details key={i} className="group">
            <summary className="flex cursor-pointer flex-wrap items-center gap-2 p-3 text-[13px] hover:bg-[var(--color-paper-sunk)]">
              <span
                className={`bb-pill ${e.dir === "in" ? "bb-pill-attending" : "bb-pill-declined"}`}
              >
                {e.dir === "in" ? "← in" : "→ out"}
              </span>
              <span className="bb-mono text-[12px] font-semibold">{e.kind}</span>
              <span className="min-w-0 flex-1 truncate">{e.subject}</span>
              <span className="bb-mono text-[11px] text-[var(--color-ink-faint)]">{e.who}</span>
              <span className="bb-pill bb-pill-noreply">{e.status}</span>
              <span className="bb-mono text-[11px] text-[var(--color-ink-faint)]">
                {formatIst(e.atMs)}
              </span>
            </summary>
            <pre className="overflow-x-auto whitespace-pre-wrap border-t border-[var(--color-line)] bg-[var(--color-paper-sunk)] p-3 text-[12px] leading-relaxed">
              {e.body}
            </pre>
            {e.error && (
              <p className="border-t border-[var(--color-line)] p-2 text-[12px] text-[var(--color-clay)]">
                {e.error}
              </p>
            )}
          </details>
        ))}
      </div>
    </section>
  );
}

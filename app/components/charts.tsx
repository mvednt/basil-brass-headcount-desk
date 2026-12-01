import { formatIstTime } from "@/lib/time";

/**
 * Data marks for the desk.
 *
 * Hand-built rather than pulled from a chart library: every figure here is a
 * composition of a whole against a known maximum, which needs a meter, not a
 * plotting engine. Fewer dependencies, and the marks can follow the house
 * spec exactly — 2px surface gaps between segments, rounded outer ends, a
 * legend plus direct labels so identity never rests on colour alone.
 */

// ---------------------------------------------------------------------------
// Capacity
// ---------------------------------------------------------------------------

export function CapacityMeter({
  seats,
  capacity,
  waitlistedParties,
  waitlistedSeatsNeeded,
  provisional,
}: {
  seats: number;
  capacity: number;
  waitlistedParties: number;
  waitlistedSeatsNeeded: number;
  provisional: boolean;
}) {
  const unused = Math.max(0, capacity - seats);
  // Small venues get one pip per seat: at capacity 4 a proportional bar says
  // far less than four squares, three of them filled.
  const showPips = capacity <= 24;
  const pct = capacity > 0 ? Math.min(100, (seats / capacity) * 100) : 0;

  return (
    <div className="bb-panel group p-5 transition-shadow hover:shadow-[var(--shadow-lift)]">
      <div className="flex items-baseline justify-between gap-3">
        <p className="bb-label">Seats confirmed</p>
        {provisional && <span className="bb-pill bb-pill-noreply">Provisional</span>}
      </div>

      <p className="bb-stat mt-1.5 tnum">
        {seats}
        <span className="text-[var(--color-ink-faint)]"> / {capacity}</span>
      </p>

      {showPips ? (
        <div
          className="mt-4 flex flex-wrap gap-1.5"
          role="img"
          aria-label={`${seats} of ${capacity} seats confirmed`}
        >
          {Array.from({ length: capacity }, (_, i) => (
            <span
              key={i}
              className={`h-6 w-6 rounded-[5px] ${i < seats ? "bb-pip-on" : "bb-pip-off"}`}
            />
          ))}
        </div>
      ) : (
        <div
          className="mt-3 h-5 w-full overflow-hidden rounded-[4px] bg-[var(--color-sunk)] shadow-[inset_0_0_0_1px_var(--color-line)]"
          role="img"
          aria-label={`${seats} of ${capacity} seats confirmed`}
        >
          <div className="h-full rounded-[4px] bg-[var(--color-basil)]" style={{ width: `${pct}%` }} />
        </div>
      )}

      <p className="mt-3.5 text-[13px] leading-relaxed text-[var(--color-ink-soft)]">
        {unused === 0 ? (
          "Venue full."
        ) : (
          <>
            <strong className="tnum text-[var(--color-ink)]">{unused}</strong> seat
            {unused === 1 ? "" : "s"} unused.
          </>
        )}
        {waitlistedParties > 0 && (
          <>
            {" "}
            <span className="text-[var(--color-brass-deep)]">
              {waitlistedParties} part{waitlistedParties === 1 ? "y" : "ies"} waitlisted
              {waitlistedSeatsNeeded > 0 && ` needing ${waitlistedSeatsNeeded} seats`}
            </span>
            {unused > 0 && waitlistedSeatsNeeded > unused && (
              <> — the next party does not fit, so the queue stops there.</>
            )}
          </>
        )}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Roster composition
// ---------------------------------------------------------------------------

export interface CompositionDatum {
  key: "ATTENDING" | "WAITLISTED" | "DECLINED" | "NO_REPLY";
  label: string;
  glyph: string;
  count: number;
  segClass: string;
  swatchClass: string;
}

export function StatusComposition({
  data,
  total,
  provisional,
}: {
  data: CompositionDatum[];
  total: number;
  provisional: boolean;
}) {
  const present = data.filter((d) => d.count > 0);

  return (
    <div className="bb-panel group p-5 transition-shadow hover:shadow-[var(--shadow-lift)]">
      <div className="flex items-baseline justify-between gap-3">
        <p className="bb-label">Roster</p>
        {provisional && <span className="bb-pill bb-pill-noreply">Provisional</span>}
      </div>

      <p className="bb-stat mt-1.5 tnum">
        {total}
        <span className="ml-1.5 align-middle font-sans text-[12px] font-medium tracking-normal text-[var(--color-ink-faint)]">
          guests
        </span>
      </p>

      <div
        className="mt-4 flex h-6 w-full overflow-hidden rounded-[6px]"
        role="img"
        aria-label={present.map((d) => `${d.count} ${d.label}`).join(", ")}
      >
        {present.length === 0 ? (
          <span className="bb-seg bb-seg-empty w-full rounded-[4px]" />
        ) : (
          present.map((d, i) => (
            <span
              key={d.key}
              className={`bb-seg ${d.segClass}`}
              style={{
                width: `${(d.count / Math.max(1, total)) * 100}%`,
                borderTopLeftRadius: i === 0 ? 4 : 0,
                borderBottomLeftRadius: i === 0 ? 4 : 0,
                borderTopRightRadius: i === present.length - 1 ? 4 : 0,
                borderBottomRightRadius: i === present.length - 1 ? 4 : 0,
              }}
            />
          ))
        )}
      </div>

      {/* Legend: glyph + word + count, so no status is read by colour alone. */}
      <ul className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[13px]">
        {data.map((d) => (
          <li key={d.key} className="flex items-center gap-1.5">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-[2px] ${d.swatchClass}`} aria-hidden="true" />
            <span className={d.count === 0 ? "text-[var(--color-ink-faint)]" : "text-[var(--color-ink-soft)]"}>
              <span aria-hidden="true">{d.glyph}</span> {d.label}
            </span>
            <span
              className={`tnum ml-auto font-semibold ${
                d.count === 0 ? "text-[var(--color-ink-faint)]" : "text-[var(--color-ink)]"
              }`}
            >
              {d.count}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The RSVP window
// ---------------------------------------------------------------------------

export interface TimelineMark {
  atMs: number;
  kind: "invite" | "reminder" | "reply" | "clarify";
  label: string;
}

/**
 * The window as a single track: invites at the left edge, cutoff at the right,
 * everything that happened in between placed proportionally. This is where a
 * host looks to answer "is it moving, and how long have I got".
 */
export function WindowTimeline({
  startMs,
  cutoffMs,
  nowMs,
  marks,
  closed,
}: {
  startMs: number;
  cutoffMs: number;
  nowMs: number;
  marks: TimelineMark[];
  closed: boolean;
}) {
  const span = Math.max(1, cutoffMs - startMs);
  const pos = (ms: number) => Math.max(0, Math.min(100, ((ms - startMs) / span) * 100));
  const nowPct = pos(nowMs);

  const markStyle: Record<TimelineMark["kind"], string> = {
    invite: "bg-[var(--color-ink-faint)]",
    reminder: "bg-[var(--color-brass)]",
    reply: "bg-[var(--color-basil)]",
    clarify: "bg-[var(--color-brass-deep)]",
  };

  return (
    <div className="bb-panel group p-5 transition-shadow hover:shadow-[var(--shadow-lift)]">
      <div className="flex items-baseline justify-between gap-3">
        <p className="bb-label">RSVP window</p>
        <p className="bb-mono text-[11.5px] text-[var(--color-ink-faint)]">
          {Math.round(span / 60000)} min
        </p>
      </div>

      <div className="relative mt-5 h-6">
        {/* track */}
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-[var(--color-sunk)] shadow-[inset_0_0_0_1px_var(--color-line)]" />
        {/* elapsed */}
        <div
          className="absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-[var(--color-basil-edge)]"
          style={{ width: `${nowPct}%` }}
        />
        {/* marks, with a 2px surface ring so overlapping ones stay countable */}
        {marks.map((m, i) => (
          <span
            key={i}
            title={`${m.label} · ${formatIstTime(m.atMs)}`}
            className={`absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-[var(--color-paper)] ${markStyle[m.kind]}`}
            style={{ left: `${pos(m.atMs)}%` }}
          />
        ))}
        {/* now */}
        {!closed && (
          <span
            className="absolute top-0 h-5 w-[2px] -translate-x-1/2 rounded-full bg-[var(--color-ink)]"
            style={{ left: `${nowPct}%` }}
            title="Now"
          />
        )}
      </div>

      <div className="mt-1.5 flex justify-between text-[11.5px] text-[var(--color-ink-faint)]">
        <span>Invites {formatIstTime(startMs)}</span>
        <span className={closed ? "font-semibold text-[var(--color-ink)]" : ""}>
          {closed ? "Closed" : "Closes"} {formatIstTime(cutoffMs)}
        </span>
      </div>

      <ul className="mt-3.5 flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] text-[var(--color-ink-soft)]">
        {(
          [
            ["reply", "Replies"],
            ["reminder", "Reminders"],
            ["clarify", "Clarifications"],
          ] as [TimelineMark["kind"], string][]
        ).map(([kind, label]) => {
          const n = marks.filter((m) => m.kind === kind).length;
          return (
            <li key={kind} className="flex items-center gap-1.5">
              <span className={`h-2 w-2 rounded-full ${markStyle[kind]}`} aria-hidden="true" />
              {label}
              <span className="tnum font-semibold text-[var(--color-ink)]">{n}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

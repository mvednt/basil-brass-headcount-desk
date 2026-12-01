import { getConfig } from "../config";
import { now } from "../clock";
import type { Db } from "../db/driver";
import { listAudit, listStateChanges, type AuditRow } from "../domain/audit";
import { getEvent } from "../domain/events";
import { listDietaryClaims, listGuests } from "../domain/guests";
import { listJobs } from "../domain/jobs";
import { listInbound, listOutbox } from "../domain/mailbox";
import type {
  DietaryClaimRecord,
  EventRecord,
  GuestRecord,
  InboundRecord,
  JobRecord,
  OutboxRecord,
  StateChangeRecord,
} from "../domain/types";
import { dietaryLabel } from "../mail/render";
import { assessSla } from "../workflow/launch";
import type { CheckResult } from "../interpret/checker";
import type { ReleaseCheck } from "../workflow/close";
import type { HostReportData } from "../mail/render";

export interface InterpretationRow {
  pk: string;
  guestPk: string;
  inboundPk: string;
  source: string;
  modelName: string | null;
  latencyMs: number | null;
  fallbackReason: string | null;
  intent: string;
  partySize: number | null;
  partySizeKnown: boolean;
  optOut: boolean;
  checkerPassed: boolean;
  checks: CheckResult[];
  createdAtMs: number;
}

export interface GuestView {
  guest: GuestRecord;
  claims: DietaryClaimRecord[];
  inbound: InboundRecord[];
  outbox: OutboxRecord[];
  interpretations: InterpretationRow[];
  stateChanges: StateChangeRecord[];
  /** What this guest would get if the window closed right now. */
  provisionalStatus: string;
  provisionalSeats: number;
}

export interface SnapshotView {
  pk: string;
  seq: number;
  frozenAtMs: number;
  createdAtMs: number;
  released: boolean;
  checksPassed: boolean;
  blockedReason: string | null;
  checks: ReleaseCheck[];
  payload: HostReportData;
  reportBody: string;
}

export interface EventView {
  event: EventRecord;
  guests: GuestView[];
  outbox: OutboxRecord[];
  inbound: InboundRecord[];
  jobs: JobRecord[];
  audit: AuditRow[];
  snapshots: SnapshotView[];
  latestSnapshot: SnapshotView | null;
  nowMs: number;
  stats: {
    capacity: number;
    provisionalSeats: number;
    repliesReceived: number;
    awaitingReply: number;
    clarifying: number;
    declined: number;
    waitlistedProvisional: number;
    vipNoReply: number;
    suppressed: number;
    bounced: number;
    queuedMessages: number;
    failedMessages: number;
    ambiguousMessages: number;
    pendingJobs: number;
  };
  sla: ReturnType<typeof assessSla>;
  isOpen: boolean;
  remainingMs: number | null;
  config: {
    isSimulation: boolean;
    mailTransport: string;
    modelProvider: string;
    problems: { field: string; message: string }[];
  };
}

/**
 * Builds everything the desk renders, in one pass.
 *
 * Deliberately a single read of the authoritative tables rather than many
 * small queries from components: the desk shows provisional state, and a view
 * assembled from reads taken at different instants could show a guest as both
 * replied and awaiting reply.
 */
export async function buildEventView(db: Db, eventPk: string): Promise<EventView | null> {
  const event = await getEvent(db, eventPk);
  if (!event) return null;

  const [guests, claims, outbox, inbound, jobs, audit, nowMs] = await Promise.all([
    listGuests(db, eventPk),
    listDietaryClaims(db, eventPk),
    listOutbox(db, eventPk),
    listInbound(db, eventPk),
    listJobs(db, eventPk),
    listAudit(db, eventPk, 100),
    now(db),
  ]);

  const interpRows = await db.all(
    `SELECT * FROM interpretations WHERE event_pk = ? ORDER BY created_at_ms ASC`,
    [eventPk],
  );
  const snapRows = await db.all(`SELECT * FROM snapshots WHERE event_pk = ? ORDER BY seq ASC`, [
    eventPk,
  ]);

  const claimsByGuest = groupBy(claims, (c) => c.guestPk);
  const inboundByGuest = groupBy(
    inbound.filter((m) => m.guestPk),
    (m) => m.guestPk!,
  );
  const outboxByGuest = groupBy(
    outbox.filter((m) => m.guestPk),
    (m) => m.guestPk!,
  );
  const interpByGuest = groupBy(interpRows.map(toInterpretation), (r) => r.guestPk);

  const allStateChanges = await listStateChanges(db, eventPk);
  const changesByGuest = groupBy(
    allStateChanges.filter((c) => c.guestPk),
    (c) => c.guestPk!,
  );

  // Provisional allocation, so the desk can show what would happen right now.
  const { allocate } = await import("../workflow/allocate");
  const parties = guests
    .filter((g) => g.rsvpState === "ACCEPTED" && (g.partySize ?? 0) >= 1)
    .map((g) => ({
      guestPk: g.pk,
      guestId: g.guestId,
      vip: g.vip,
      partySize: g.partySize!,
      acceptanceAtMs: g.acceptanceAtMs ?? nowMs,
    }));
  const provisional = allocate(parties, event.venueCapacity);
  const provByPk = new Map(provisional.outcomes.map((o) => [o.guestPk, o]));

  const guestViews: GuestView[] = guests.map((g) => {
    const p = provByPk.get(g.pk);
    let provisionalStatus: string;
    let provisionalSeats = 0;
    if (g.finalStatus) {
      provisionalStatus = g.finalStatus;
      provisionalSeats = g.finalSeats;
    } else if (p?.seated) {
      provisionalStatus = "ATTENDING";
      provisionalSeats = p.seats;
    } else if (p) {
      provisionalStatus = "WAITLISTED";
    } else if (g.rsvpState === "DECLINED") {
      provisionalStatus = "DECLINED";
    } else if (g.rsvpState === "NO_REPLY") {
      provisionalStatus = "NO_REPLY";
    } else {
      provisionalStatus = g.rsvpState === "CLARIFYING" ? "CLARIFYING" : "UNRESOLVED";
    }

    return {
      guest: g,
      claims: claimsByGuest.get(g.pk) ?? [],
      inbound: inboundByGuest.get(g.pk) ?? [],
      outbox: outboxByGuest.get(g.pk) ?? [],
      interpretations: interpByGuest.get(g.pk) ?? [],
      stateChanges: changesByGuest.get(g.pk) ?? [],
      provisionalStatus,
      provisionalSeats,
    };
  });

  const snapshots: SnapshotView[] = snapRows.map((r) => ({
    pk: String(r.id),
    seq: Number(r.seq),
    frozenAtMs: Number(r.frozen_at_ms),
    createdAtMs: Number(r.created_at_ms),
    released: r.released === 1 || r.released === true,
    checksPassed: r.checks_passed === 1 || r.checks_passed === true,
    blockedReason: r.blocked_reason ? String(r.blocked_reason) : null,
    checks: JSON.parse(String(r.checks_json)) as ReleaseCheck[],
    payload: JSON.parse(String(r.payload_json)) as HostReportData,
    reportBody: String(r.report_body),
  }));

  const config = getConfig();
  const isOpen =
    event.status === "LAUNCHED" && event.cutoffAtMs !== null && nowMs < event.cutoffAtMs;

  return {
    event,
    guests: guestViews,
    outbox,
    inbound,
    jobs,
    audit,
    snapshots,
    latestSnapshot: snapshots.length ? snapshots[snapshots.length - 1] : null,
    nowMs,
    stats: {
      capacity: event.venueCapacity,
      provisionalSeats: provisional.totalSeats,
      repliesReceived: inbound.filter((m) => m.accepted).length,
      awaitingReply: guests.filter((g) => g.rsvpState === "NO_REPLY").length,
      clarifying: guests.filter((g) => g.rsvpState === "CLARIFYING").length,
      declined: guests.filter((g) => g.rsvpState === "DECLINED").length,
      waitlistedProvisional: provisional.outcomes.filter((o) => !o.seated).length,
      vipNoReply: guests.filter((g) => g.vip && g.rsvpState === "NO_REPLY").length,
      suppressed: guests.filter((g) => g.suppressed).length,
      bounced: guests.filter((g) => g.bounced).length,
      queuedMessages: outbox.filter((m) => m.status === "QUEUED").length,
      failedMessages: outbox.filter((m) => m.status === "FAILED" || m.status === "BLOCKED").length,
      ambiguousMessages: outbox.filter((m) => m.status === "AMBIGUOUS").length,
      pendingJobs: jobs.filter((j) => j.status === "PENDING" || j.status === "CLAIMED").length,
    },
    sla: assessSla({
      createdAtMs: event.createdAtMs,
      launchedAtMs: event.launchedAtMs,
      firstDispatchAtMs: event.firstDispatchAtMs,
      cutoffAtMs: event.cutoffAtMs,
      slaMinutes: config.slaMinutes,
    }),
    isOpen,
    remainingMs: event.cutoffAtMs === null ? null : event.cutoffAtMs - nowMs,
    config: {
      isSimulation: config.isSimulation,
      mailTransport: config.mailTransport,
      modelProvider: config.modelProvider,
      problems: config.problems,
    },
  };
}

function toInterpretation(r: Record<string, unknown>): InterpretationRow {
  return {
    pk: String(r.id),
    guestPk: String(r.guest_pk),
    inboundPk: String(r.inbound_pk),
    source: String(r.source),
    modelName: r.model_name ? String(r.model_name) : null,
    latencyMs: r.latency_ms === null || r.latency_ms === undefined ? null : Number(r.latency_ms),
    fallbackReason: r.fallback_reason ? String(r.fallback_reason) : null,
    intent: String(r.intent),
    partySize: r.party_size === null || r.party_size === undefined ? null : Number(r.party_size),
    partySizeKnown: r.party_size_known === 1 || r.party_size_known === true,
    optOut: r.opt_out === 1 || r.opt_out === true,
    checkerPassed: r.checker_passed === 1 || r.checker_passed === true,
    checks: JSON.parse(String(r.checker_json)) as CheckResult[],
    createdAtMs: Number(r.created_at_ms),
  };
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    const list = m.get(k);
    if (list) list.push(item);
    else m.set(k, [item]);
  }
  return m;
}

export { dietaryLabel };

import { getConfig } from "../config";
import { now } from "../clock";
import type { Db } from "../db/driver";
import { logAudit } from "../domain/audit";
import {
  claimForClose,
  getEvent,
  getWorkbookBytes,
  markClosed,
  setEventStatus,
} from "../domain/events";
import { listDietaryClaims, listGuests, setFinalOutcome } from "../domain/guests";
import { enqueueMessage, listOutbox } from "../domain/mailbox";
import type { EventRecord, FinalStatus, GuestRecord, UnresolvedReason } from "../domain/types";
import { newId, sendClaim } from "../ids";
import { parseWorkbook } from "../intake/workbook";
import {
  dietaryLabel,
  renderHostEscalation,
  renderHostException,
  renderHostReport,
  renderWaitlist,
  type DietaryCount,
  type HostReportData,
  type ReportLine,
} from "../mail/render";
import {
  allocate,
  allocateReference,
  verifyAllocation,
  type AllocationParty,
  type AllocationResult,
} from "./allocate";

/** Ambiguity outcomes that still leave the host without an answer. */
const AMBIGUOUS_REASONS: ReadonlySet<UnresolvedReason> = new Set([
  "AMBIGUOUS_AT_CUTOFF",
  "CLARIFICATION_UNANSWERED",
  "SECOND_REPLY_STILL_UNCLEAR",
]);

export interface ReleaseCheck {
  id: number;
  name: string;
  passed: boolean;
  detail: string;
}

export interface CloseResult {
  ok: boolean;
  status: "CLOSED" | "CLOSE_FAILED" | "SKIPPED";
  reason?: string;
  snapshotPk: string | null;
  snapshotSeq: number | null;
  checks: ReleaseCheck[];
  escalationsQueued: number;
  waitlistQueued: number;
  reportQueued: boolean;
}

interface FrozenState {
  event: EventRecord;
  guests: GuestRecord[];
  allocation: AllocationResult;
  parties: AllocationParty[];
  lines: ReportLine[];
  outcomes: Map<string, { status: FinalStatus; seats: number; reason: UnresolvedReason | null }>;
  dietary: DietaryCount[];
  unknownDietaryCount: number;
  escalatedVips: GuestRecord[];
  waitlisted: GuestRecord[];
  totalSeats: number;
  frozenAtMs: number;
}

/**
 * Closes an event at (or after) its cutoff.
 *
 * The sequence is built around two requirements that pull against each other:
 * the final report must not be released unless it is verifiably correct, and
 * VIP escalations must reach the host even when the report is blocked. So
 * escalations are queued first, in their own transaction, before the report
 * is ever gated.
 *
 * Concurrency: the event row is compare-and-swapped into CLOSING, so only one
 * caller proceeds. A rerun operates on the same immutable workbook input and
 * produces a new snapshot sequence rather than mutating the old one.
 */
export async function closeEvent(
  db: Db,
  eventPk: string,
  opts: { force?: boolean } = {},
): Promise<CloseResult> {
  const event0 = await getEvent(db, eventPk);
  if (!event0) {
    return emptyResult("SKIPPED", "Event not found.");
  }
  if (event0.cutoffAtMs === null) {
    return emptyResult("SKIPPED", "Event has not been launched.");
  }

  const nowMs = await now(db);
  if (nowMs < event0.cutoffAtMs && !opts.force) {
    return emptyResult("SKIPPED", "RSVP window is still open.");
  }

  // Only one closer proceeds. A second concurrent tick sees SKIPPED.
  // `force` marks a host-initiated close or rerun, which is the only way a
  // previously blocked release becomes claimable again.
  const claimed = await claimForClose(db, eventPk, { allowRerun: opts.force === true });
  if (!claimed) {
    return emptyResult("SKIPPED", `Event is ${event0.status}; another close is in progress or done.`);
  }

  try {
    const frozen = await freeze(db, eventPk, event0.cutoffAtMs);

    // --- escalations first, independent of the report gate ----------------
    const escalationsQueued = await queueEscalations(db, frozen);

    // --- nine release checks ----------------------------------------------
    const checks = await runReleaseChecks(db, frozen);
    const passed = checks.every((c) => c.passed);
    const seq = await nextSnapshotSeq(db, eventPk);
    const report = buildReportData(frozen);
    const rendered = renderHostReport(frozen.event, report);

    if (!passed) {
      const failed = checks.filter((c) => !c.passed);
      const reason = failed.map((c) => c.name).join(", ");
      const snapshotPk = newId();

      await db.tx(async (tx) => {
        await tx.run(
          `INSERT INTO snapshots
             (id, event_pk, seq, frozen_at_ms, created_at_ms, payload_json, checks_json,
              checks_passed, released, blocked_reason, report_body)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
          [
            snapshotPk,
            eventPk,
            seq,
            frozen.frozenAtMs,
            nowMs,
            JSON.stringify(report),
            JSON.stringify(checks),
            `Release blocked by: ${reason}`,
            rendered.body,
          ],
        );

        const exception = renderHostException(
          frozen.event,
          `Release blocked by ${failed.length} failed check${failed.length === 1 ? "" : "s"}: ${reason}`,
          failed.map((c) => ({ name: c.name, detail: c.detail })),
        );
        await enqueueMessage(tx, {
          eventPk,
          guestPk: null,
          kind: "HOST_EXCEPTION",
          idempotencyKey: sendClaim.hostException(frozen.event.eventId, seq),
          toEmail: frozen.event.hostEmail,
          subject: exception.subject,
          bodyText: exception.body,
          transport: frozen.event.mailTransport,
          createdAtMs: nowMs,
          snapshotPk,
        });

        await markClosed(tx, eventPk, nowMs, "CLOSE_FAILED");
        await logAudit(tx, {
          eventPk,
          atMs: nowMs,
          kind: "release_blocked",
          summary: `Final report held back: ${reason}. VIP escalations were still queued.`,
          detail: { snapshotSeq: seq, failed: failed.map((c) => c.name) },
        });
      });

      return {
        ok: false,
        status: "CLOSE_FAILED",
        reason: `Release blocked by: ${reason}`,
        snapshotPk,
        snapshotSeq: seq,
        checks,
        escalationsQueued,
        waitlistQueued: 0,
        reportQueued: false,
      };
    }

    // --- release, atomically ----------------------------------------------
    const snapshotPk = newId();
    let waitlistQueued = 0;

    await db.tx(async (tx) => {
      await tx.run(
        `INSERT INTO snapshots
           (id, event_pk, seq, frozen_at_ms, created_at_ms, payload_json, checks_json,
            checks_passed, released, blocked_reason, report_body)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, NULL, ?)`,
        [
          snapshotPk,
          eventPk,
          seq,
          frozen.frozenAtMs,
          nowMs,
          JSON.stringify(report),
          JSON.stringify(checks),
          rendered.body,
        ],
      );

      for (const [guestPk, outcome] of frozen.outcomes) {
        await setFinalOutcome(tx, guestPk, outcome.status, outcome.seats, outcome.reason);
      }

      await enqueueMessage(tx, {
        eventPk,
        guestPk: null,
        kind: "HOST_REPORT",
        idempotencyKey: sendClaim.hostReport(frozen.event.eventId, seq),
        toEmail: frozen.event.hostEmail,
        subject: rendered.subject,
        bodyText: rendered.body,
        transport: frozen.event.mailTransport,
        createdAtMs: nowMs,
        snapshotPk,
      });

      for (const guest of frozen.waitlisted) {
        // Suppression is applied at dispatch too, but skipping here keeps the
        // outbox honest rather than filling it with rows that will be blocked.
        if (guest.suppressed) continue;
        const wl = renderWaitlist(frozen.event, guest);
        const { inserted } = await enqueueMessage(tx, {
          eventPk,
          guestPk: guest.pk,
          kind: "WAITLIST",
          idempotencyKey: sendClaim.waitlist(frozen.event.eventId, guest.guestId, seq),
          toEmail: guest.email,
          subject: wl.subject,
          bodyText: wl.body,
          transport: frozen.event.mailTransport,
          createdAtMs: nowMs,
          snapshotPk,
        });
        if (inserted) waitlistQueued += 1;
      }

      await markClosed(tx, eventPk, nowMs, "CLOSED");
      await logAudit(tx, {
        eventPk,
        atMs: nowMs,
        kind: "event_closed",
        summary: `Released snapshot #${seq}: ${frozen.totalSeats} seats, ${frozen.waitlisted.length} waitlisted, ${frozen.escalatedVips.length} VIP escalations.`,
        detail: { snapshotSeq: seq, totalSeats: frozen.totalSeats },
      });
    });

    return {
      ok: true,
      status: "CLOSED",
      snapshotPk,
      snapshotSeq: seq,
      checks,
      escalationsQueued,
      waitlistQueued,
      reportQueued: true,
    };
  } catch (err) {
    // Put the event back into a state a rerun can claim.
    await setEventStatus(db, eventPk, "CLOSE_FAILED");
    await logAudit(db, {
      eventPk,
      atMs: nowMs,
      kind: "close_error",
      summary: `Close threw: ${err instanceof Error ? err.message : "unknown error"}`,
    });
    throw err;
  }
}

function emptyResult(status: CloseResult["status"], reason: string): CloseResult {
  return {
    ok: false,
    status,
    reason,
    snapshotPk: null,
    snapshotSeq: null,
    checks: [],
    escalationsQueued: 0,
    waitlistQueued: 0,
    reportQueued: false,
  };
}

// ---------------------------------------------------------------------------
// Freezing
// ---------------------------------------------------------------------------

/**
 * Freezes the eligible set and computes the allocation.
 *
 * Pure with respect to the database: it reads, it does not write. Nothing is
 * persisted until the release checks have run.
 */
async function freeze(db: Db, eventPk: string, cutoffAtMs: number): Promise<FrozenState> {
  const event = (await getEvent(db, eventPk))!;
  const guests = await listGuests(db, eventPk);
  const claims = await listDietaryClaims(db, eventPk);

  const parties: AllocationParty[] = guests
    .filter((g) => g.rsvpState === "ACCEPTED" && (g.partySize ?? 0) >= 1)
    .map((g) => ({
      guestPk: g.pk,
      guestId: g.guestId,
      vip: g.vip,
      partySize: g.partySize!,
      // An ACCEPTED guest always has an acceptance time; the fallback keeps
      // the comparator total rather than letting undefined order randomly.
      acceptanceAtMs: g.acceptanceAtMs ?? cutoffAtMs,
    }));

  const allocation = allocate(parties, event.venueCapacity);
  const seatedByPk = new Map(allocation.outcomes.map((o) => [o.guestPk, o]));

  const outcomes = new Map<string, { status: FinalStatus; seats: number; reason: UnresolvedReason | null }>();
  const lines: ReportLine[] = [];
  const waitlisted: GuestRecord[] = [];

  for (const g of guests) {
    const alloc = seatedByPk.get(g.pk);
    let status: FinalStatus;
    let seats = 0;
    let reason: UnresolvedReason | null = g.unresolvedReason;

    if (alloc?.seated) {
      status = "ATTENDING";
      seats = alloc.seats;
      reason = null;
    } else if (alloc) {
      status = "WAITLISTED";
      reason = "NO_SEATS_AVAILABLE";
      waitlisted.push(g);
    } else if (g.rsvpState === "DECLINED") {
      status = "DECLINED";
      reason = g.unresolvedReason ?? "EXPLICIT_DECLINE";
    } else if (g.rsvpState === "NO_REPLY") {
      status = "NO_REPLY";
    } else {
      // AMBIGUOUS or CLARIFYING at the cutoff: zero seats, recorded as
      // DECLINED with an internal reason that keeps it distinct from silence.
      status = "DECLINED";
      reason = g.unresolvedReason ?? "AMBIGUOUS_AT_CUTOFF";
    }

    outcomes.set(g.pk, { status, seats, reason });
    lines.push({ guestId: g.guestId, status, seats });
  }

  // Dietary counts: attending people only, each identified person counted once
  // per requirement, overlapping requirements allowed.
  const attendingPks = new Set(
    [...outcomes.entries()].filter(([, o]) => o.status === "ATTENDING").map(([pk]) => pk),
  );
  const counted = new Set<string>();
  const perRequirement = new Map<string, { count: number; isAllergy: boolean }>();
  let unknownDietaryCount = 0;

  for (const c of claims) {
    if (!attendingPks.has(c.guestPk)) continue;
    if (c.status === "UNKNOWN") {
      unknownDietaryCount += 1;
      continue;
    }
    const key = `${c.guestPk}::${c.personLabel}::${c.requirement}`;
    if (counted.has(key)) continue;
    counted.add(key);
    const entry = perRequirement.get(c.requirement) ?? { count: 0, isAllergy: c.isAllergy };
    entry.count += 1;
    entry.isAllergy = entry.isAllergy || c.isAllergy;
    perRequirement.set(c.requirement, entry);
  }

  const dietary: DietaryCount[] = [...perRequirement.entries()]
    .map(([requirement, v]) => ({
      requirement,
      label: dietaryLabel(requirement),
      count: v.count,
      isAllergy: v.isAllergy,
    }))
    // Allergies first, then alphabetical: the dangerous ones should be read first.
    .sort((a, b) =>
      a.isAllergy !== b.isAllergy ? (a.isAllergy ? -1 : 1) : a.label.localeCompare(b.label),
    );

  const escalatedVips = guests.filter((g) => {
    if (!g.vip) return false;
    const o = outcomes.get(g.pk)!;
    if (o.status === "NO_REPLY") return true;
    // A VIP whose reply never resolved also leaves the host without an answer.
    return o.status === "DECLINED" && o.reason !== null && AMBIGUOUS_REASONS.has(o.reason);
  });

  return {
    event,
    guests,
    allocation,
    parties,
    lines,
    outcomes,
    dietary,
    unknownDietaryCount,
    escalatedVips,
    waitlisted,
    totalSeats: allocation.totalSeats,
    frozenAtMs: cutoffAtMs,
  };
}

function buildReportData(f: FrozenState): HostReportData {
  return {
    lines: f.lines,
    totalSeats: f.totalSeats,
    capacity: f.event.venueCapacity,
    dietary: f.dietary,
    unknownDietaryCount: f.unknownDietaryCount,
    escalatedVipIds: f.escalatedVips.map((g) => g.guestId),
    waitlistedIds: f.waitlisted.map((g) => g.guestId),
    frozenAtMs: f.frozenAtMs,
  };
}

/**
 * One escalation per unanswered VIP, queued before the report gate so a
 * blocked release cannot swallow them.
 */
async function queueEscalations(db: Db, f: FrozenState): Promise<number> {
  let queued = 0;
  for (const vip of f.escalatedVips) {
    const rendered = renderHostEscalation(f.event, vip);
    const { inserted } = await enqueueMessage(db, {
      eventPk: f.event.pk,
      guestPk: null, // addressed to the host, not the guest
      kind: "HOST_ESCALATION",
      // Keyed per event+VIP, so a rerun after a blocked release does not
      // escalate the same person a second time.
      idempotencyKey: sendClaim.hostEscalation(f.event.eventId, vip.guestId),
      toEmail: f.event.hostEmail,
      subject: rendered.subject,
      bodyText: rendered.body,
      transport: f.event.mailTransport,
      createdAtMs: f.frozenAtMs,
    });
    if (inserted) queued += 1;
  }
  return queued;
}

async function nextSnapshotSeq(db: Db, eventPk: string): Promise<number> {
  const row = await db.get<{ n: number | null }>(
    `SELECT MAX(seq) AS n FROM snapshots WHERE event_pk = ?`,
    [eventPk],
  );
  return Number(row?.n ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// Nine release checks
// ---------------------------------------------------------------------------

/**
 * Independent verification of the proposed snapshot.
 *
 * The report maker proposed a snapshot and a recipient set; this reconciles it
 * against authoritative source facts — the stored workbook, the roster, the
 * accepted replies, the outgoing-message history and the address allowlist.
 *
 * It never calls the allocator and compares the output to itself: ordering and
 * capacity are validated from invariants, plus a cross-check against a
 * separately written reference implementation.
 */
export async function runReleaseChecks(db: Db, f: FrozenState): Promise<ReleaseCheck[]> {
  const checks: ReleaseCheck[] = [];
  const config = getConfig();

  // 1. Input ----------------------------------------------------------------
  {
    const problems: string[] = [];
    const bytes = await getWorkbookBytes(db, f.event.pk);
    if (!bytes) {
      problems.push("the launched workbook is no longer stored");
    } else {
      const reparsed = await parseWorkbook(bytes, {
        maxBytes: config.maxUploadBytes,
        maxRosterRows: config.maxRosterRows,
        maxIntervalMinutes: config.maxIntervalMinutes,
      });
      if (!reparsed.ok) {
        problems.push("the stored workbook no longer parses");
      } else {
        if (reparsed.event.eventId !== f.event.eventId) {
          problems.push(`workbook event id ${reparsed.event.eventId} != ${f.event.eventId}`);
        }
        if (reparsed.event.venueCapacity !== f.event.venueCapacity) {
          problems.push("venue capacity differs from the launched workbook");
        }
        if (reparsed.guests.length !== f.guests.length) {
          problems.push(
            `workbook has ${reparsed.guests.length} guests, the event has ${f.guests.length}`,
          );
        } else {
          const wbIds = reparsed.guests.map((g) => g.guestId).join("|");
          const evIds = f.guests.map((g) => g.guestId).join("|");
          if (wbIds !== evIds) problems.push("roster ids or order differ from the launched workbook");
        }
      }
    }
    checks.push({
      id: 1,
      name: "Input",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `Stored workbook ${f.event.workbookFingerprint.slice(0, 12)} re-parsed and matches the launched roster of ${f.guests.length}.`
          : problems.join("; "),
    });
  }

  // 2. Timing ---------------------------------------------------------------
  {
    const problems: string[] = [];
    const nowMs = await now(db);
    if (f.event.cutoffAtMs === null) problems.push("no cutoff recorded");
    else if (nowMs < f.event.cutoffAtMs) problems.push("cutoff has not been reached");
    if (f.frozenAtMs !== f.event.cutoffAtMs) {
      problems.push("snapshot is not frozen at the cutoff instant");
    }
    const unprocessed = await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM inbound_messages
        WHERE event_pk = ? AND late = 0 AND accepted = 0 AND rejection_reason IS NULL`,
      [f.event.pk],
    );
    if (Number(unprocessed?.n ?? 0) > 0) {
      problems.push(`${unprocessed!.n} pre-cutoff inbound messages are still unresolved`);
    }
    checks.push({
      id: 2,
      name: "Timing",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `Deadline reached; snapshot frozen at the cutoff; all pre-cutoff replies resolved.`
          : problems.join("; "),
    });
  }

  // 3. Roster reconciliation -------------------------------------------------
  {
    const problems: string[] = [];
    const allowed = new Set(["ATTENDING", "DECLINED", "WAITLISTED", "NO_REPLY"]);
    const rosterIds = f.guests.map((g) => g.guestId);
    const lineIds = f.lines.map((l) => l.guestId);

    if (lineIds.length !== rosterIds.length) {
      problems.push(`${lineIds.length} report lines for ${rosterIds.length} roster guests`);
    }
    const seen = new Set<string>();
    for (const l of f.lines) {
      if (seen.has(l.guestId)) problems.push(`${l.guestId} appears more than once`);
      seen.add(l.guestId);
      if (!allowed.has(l.status)) problems.push(`${l.guestId} has disallowed status ${l.status}`);
    }
    for (const id of rosterIds) {
      if (!seen.has(id)) problems.push(`${id} is missing from the report`);
    }
    for (const id of lineIds) {
      if (!rosterIds.includes(id)) problems.push(`${id} is in the report but not on the roster`);
    }
    if (lineIds.join("|") !== rosterIds.join("|")) {
      problems.push("report lines are not in original roster order");
    }
    checks.push({
      id: 3,
      name: "Roster reconciliation",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `Exactly one allowed status row for each of the ${rosterIds.length} roster guests, in workbook order.`
          : problems.join("; "),
    });
  }

  // 4. Seat reconciliation ---------------------------------------------------
  {
    const problems: string[] = [];
    let sum = 0;
    for (const l of f.lines) {
      if (l.status === "ATTENDING") {
        if (l.seats < 1) problems.push(`${l.guestId} is ATTENDING with ${l.seats} seats`);
        sum += l.seats;
      } else if (l.seats !== 0) {
        problems.push(`${l.guestId} is ${l.status} but carries ${l.seats} seats`);
      }
    }
    if (sum !== f.totalSeats) {
      problems.push(`attending seats sum to ${sum} but the report total says ${f.totalSeats}`);
    }
    if (f.totalSeats > f.event.venueCapacity) {
      problems.push(`total ${f.totalSeats} exceeds capacity ${f.event.venueCapacity}`);
    }
    checks.push({
      id: 4,
      name: "Seat reconciliation",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `${sum} seats across attending parties, within the capacity of ${f.event.venueCapacity}; every other row is zero.`
          : problems.join("; "),
    });
  }

  // 5. Allocation ------------------------------------------------------------
  {
    const violations = verifyAllocation(f.parties, f.event.venueCapacity, f.allocation);
    const reference = allocateReference(f.parties, f.event.venueCapacity);
    const makerSeated = f.allocation.outcomes
      .filter((o) => o.seated)
      .map((o) => o.guestId)
      .sort()
      .join(",");
    const refSeated = [...reference.seatedIds].sort().join(",");
    const problems = violations.map((v) => v.message);
    if (makerSeated !== refSeated || reference.totalSeats !== f.totalSeats) {
      problems.push(
        `independent reference implementation disagrees (reference seated [${refSeated}] total ${reference.totalSeats}; maker seated [${makerSeated}] total ${f.totalSeats})`,
      );
    }
    checks.push({
      id: 5,
      name: "Allocation",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `VIP tier, acceptance order and stable tie-breaks verified from invariants; parties atomic; an independently written reference implementation agrees. Order: ${f.allocation.order.join(
              " > ",
            )}.`
          : problems.join("; "),
    });
  }

  // 6. Dietary reconciliation ------------------------------------------------
  {
    const problems: string[] = [];
    const attendingPks = new Set(
      [...f.outcomes.entries()].filter(([, o]) => o.status === "ATTENDING").map(([pk]) => pk),
    );
    const attendingSeats = f.lines
      .filter((l) => l.status === "ATTENDING")
      .reduce((n, l) => n + l.seats, 0);
    const claims = await listDietaryClaims(db, f.event.pk);

    for (const c of claims) {
      if (c.status !== "CONFIRMED") continue;
      if (!attendingPks.has(c.guestPk)) continue;
      if (c.evidenceSpan.trim() === "") {
        problems.push(`a confirmed ${c.requirement} claim has no evidence span`);
      }
    }
    const totalCounted = f.dietary.reduce((n, d) => n + d.count, 0);
    if (totalCounted > attendingSeats) {
      problems.push(
        `${totalCounted} dietary requirements counted across ${attendingSeats} attending people`,
      );
    }
    // Any claim belonging to a non-attending party must not be counted.
    const leaked = claims.filter(
      (c) => c.status === "CONFIRMED" && !attendingPks.has(c.guestPk),
    ).length;
    const allergyCount = f.dietary.filter((d) => d.isAllergy).reduce((n, d) => n + d.count, 0);

    checks.push({
      id: 6,
      name: "Dietary reconciliation",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `${totalCounted} requirement${totalCounted === 1 ? "" : "s"} across ${attendingSeats} attending people (${allergyCount} allergy-related, ${f.unknownDietaryCount} unidentified listed separately). ${leaked} claim(s) from declined or waitlisted parties correctly excluded.`
          : problems.join("; "),
    });
  }

  // 7. Exceptions ------------------------------------------------------------
  {
    const problems: string[] = [];
    const outbox = await listOutbox(db, f.event.pk);

    for (const vip of f.escalatedVips) {
      const matching = outbox.filter(
        (m) => m.kind === "HOST_ESCALATION" && m.subject.includes(`[${vip.guestId}]`),
      );
      if (matching.length === 0) {
        problems.push(`no escalation queued for unanswered VIP ${vip.guestId}`);
      } else if (matching.length > 1) {
        problems.push(`${matching.length} escalations queued for VIP ${vip.guestId}`);
      } else if (matching[0].toEmail.toLowerCase() !== f.event.hostEmail.toLowerCase()) {
        problems.push(`escalation for ${vip.guestId} is not addressed to the host`);
      }
    }
    // Escalated VIPs must not be in the headcount.
    for (const vip of f.escalatedVips) {
      const line = f.lines.find((l) => l.guestId === vip.guestId);
      if (line && line.seats > 0) {
        problems.push(`escalated VIP ${vip.guestId} is also counted with ${line.seats} seats`);
      }
    }
    const suppressedWaitlisted = f.waitlisted.filter((g) => g.suppressed);
    checks.push({
      id: 7,
      name: "Exceptions",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `${f.escalatedVips.length} unanswered VIP(s) each have one host-addressed escalation and are excluded from the total. ${f.waitlisted.length} waitlisted, of which ${suppressedWaitlisted.length} are suppressed and will not be notified.`
          : problems.join("; "),
    });
  }

  // 8. Recipient and content -------------------------------------------------
  {
    const problems: string[] = [];
    const outbox = await listOutbox(db, f.event.pk);
    const rosterAddresses = new Set(f.guests.map((g) => g.email.toLowerCase()));
    const hostAddress = f.event.hostEmail.toLowerCase();

    for (const m of outbox) {
      const isHostKind = m.kind.startsWith("HOST_");
      if (isHostKind && m.toEmail.toLowerCase() !== hostAddress) {
        problems.push(`${m.kind} addressed to ${m.toEmail}, which is not the host`);
      }
      if (!isHostKind && !rosterAddresses.has(m.toEmail.toLowerCase())) {
        problems.push(`${m.kind} addressed to ${m.toEmail}, which is not on the roster`);
      }
      if (!m.subject.startsWith(`[${f.event.eventId}]`)) {
        problems.push(`subject "${m.subject.slice(0, 40)}" does not start with [${f.event.eventId}]`);
      }
    }

    // The report format is part of the contract, so it is checked literally.
    const rendered = renderHostReport(f.event, buildReportData(f));
    if (rendered.subject !== `[${f.event.eventId}] Final headcount`) {
      problems.push(`report subject is "${rendered.subject}"`);
    }
    const lineRe = /^[^|\n]+ \| (ATTENDING|DECLINED|WAITLISTED|NO_REPLY) \| \d+$/;
    const bodyLines = rendered.body.split("\n");
    for (const l of f.lines) {
      const expected = `${l.guestId} | ${l.status} | ${l.seats}`;
      if (!bodyLines.includes(expected)) problems.push(`report is missing the line "${expected}"`);
      else if (!lineRe.test(expected)) problems.push(`line "${expected}" does not match the contract`);
    }
    checks.push({
      id: 8,
      name: "Recipient and content",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `All ${outbox.length} message(s) routed to the host or a roster address, every subject prefixed [${f.event.eventId}], report lines match the "G001 | ATTENDING | 2" contract. No caterer or third-party recipient exists anywhere in the system.`
          : problems.join("; "),
    });
  }

  // 9. Delivery integrity ----------------------------------------------------
  {
    const problems: string[] = [];
    const outbox = await listOutbox(db, f.event.pk);
    const keys = new Set<string>();
    for (const m of outbox) {
      if (keys.has(m.idempotencyKey)) problems.push(`duplicate send claim ${m.idempotencyKey}`);
      keys.add(m.idempotencyKey);
      if (!m.idempotencyKey.startsWith(`${f.event.eventId}:`)) {
        problems.push(`send claim ${m.idempotencyKey} is not scoped to this event`);
      }
    }
    const stuck = outbox.filter((m) => m.status === "SENDING");
    if (stuck.length > 0) {
      problems.push(`${stuck.length} message(s) stuck mid-send; resolve before releasing`);
    }
    const ambiguous = outbox.filter((m) => m.status === "AMBIGUOUS");
    if (ambiguous.length > 0) {
      problems.push(
        `${ambiguous.length} message(s) have an unknown delivery state and need reconciliation`,
      );
    }
    const seqRow = await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM snapshots WHERE event_pk = ? AND released = 1`,
      [f.event.pk],
    );
    if (Number(seqRow?.n ?? 0) > 0) {
      problems.push("a released snapshot already exists for this event");
    }
    checks.push({
      id: 9,
      name: "Delivery integrity",
      passed: problems.length === 0,
      detail:
        problems.length === 0
          ? `${outbox.length} message(s) with unique event-scoped send claims, no stuck or ambiguous sends, no prior released snapshot.`
          : problems.join("; "),
    });
  }

  return checks;
}

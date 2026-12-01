/**
 * Seat allocation.
 *
 * Deterministic and total: the same frozen input always produces the same
 * result, with no dependence on map iteration order, clock reads or database
 * row order.
 *
 * Ordering, from the brief: VIP tier first; within a tier, the time the
 * current clear acceptance first became actionable; guest id as a stable
 * tie-break so two identical timestamps still order predictably.
 *
 * Fitting policy, also from the brief: STRICT QUEUE PRIORITY. The first
 * eligible party that does not fit, and every party below it, is waitlisted —
 * even when a smaller party further down would have filled the remaining
 * seat. This deliberately leaves seats empty rather than reordering guests
 * behind each other's backs. The brief leaves party splitting and backfilling
 * open; this choice is documented and tested, and `unusedSeats` makes the cost
 * visible on the desk.
 */

export interface AllocationParty {
  guestPk: string;
  guestId: string;
  vip: boolean;
  partySize: number;
  /** When the current clear acceptance first became actionable. */
  acceptanceAtMs: number;
}

export interface AllocationOutcome {
  guestPk: string;
  guestId: string;
  seats: number;
  seated: boolean;
}

export interface AllocationResult {
  /** Considered order, as guest ids. The audit trail for "why this seat". */
  order: string[];
  outcomes: AllocationOutcome[];
  totalSeats: number;
  unusedSeats: number;
  /** Guest id of the first party that did not fit, if any. */
  stoppedAtGuestId: string | null;
}

/**
 * Total order over parties. Exported so the verifier can check ordering
 * without re-running the allocator itself.
 */
export function compareParties(a: AllocationParty, b: AllocationParty): number {
  if (a.vip !== b.vip) return a.vip ? -1 : 1;
  if (a.acceptanceAtMs !== b.acceptanceAtMs) return a.acceptanceAtMs - b.acceptanceAtMs;
  return a.guestId < b.guestId ? -1 : a.guestId > b.guestId ? 1 : 0;
}

export function allocate(parties: AllocationParty[], capacity: number): AllocationResult {
  const ordered = [...parties].sort(compareParties);

  const outcomes: AllocationOutcome[] = [];
  let remaining = capacity;
  let stoppedAtGuestId: string | null = null;

  for (const party of ordered) {
    if (stoppedAtGuestId !== null) {
      // Strict queue priority: once someone does not fit, nobody below them
      // is considered, regardless of how small their party is.
      outcomes.push({ guestPk: party.guestPk, guestId: party.guestId, seats: 0, seated: false });
      continue;
    }
    // Parties are atomic: all of them sit, or none of them do.
    if (party.partySize <= remaining) {
      remaining -= party.partySize;
      outcomes.push({
        guestPk: party.guestPk,
        guestId: party.guestId,
        seats: party.partySize,
        seated: true,
      });
    } else {
      stoppedAtGuestId = party.guestId;
      outcomes.push({ guestPk: party.guestPk, guestId: party.guestId, seats: 0, seated: false });
    }
  }

  const totalSeats = outcomes.reduce((n, o) => n + o.seats, 0);
  return {
    order: ordered.map((p) => p.guestId),
    outcomes,
    totalSeats,
    unusedSeats: capacity - totalSeats,
    stoppedAtGuestId,
  };
}

/**
 * An independent reference implementation.
 *
 * Written deliberately differently from `allocate`: repeated minimum
 * extraction rather than a library sort, and an explicit seat ledger rather
 * than a running counter. The release checks compare the two, so a bug would
 * have to be reproduced identically in both to pass unnoticed.
 */
export function allocateReference(
  parties: AllocationParty[],
  capacity: number,
): { seatedIds: string[]; waitlistedIds: string[]; totalSeats: number } {
  const pool = [...parties];
  const sequence: AllocationParty[] = [];

  while (pool.length > 0) {
    let bestIndex = 0;
    for (let i = 1; i < pool.length; i++) {
      const a = pool[i];
      const b = pool[bestIndex];
      let better = false;
      if (a.vip !== b.vip) better = a.vip;
      else if (a.acceptanceAtMs !== b.acceptanceAtMs) better = a.acceptanceAtMs < b.acceptanceAtMs;
      else better = a.guestId < b.guestId;
      if (better) bestIndex = i;
    }
    sequence.push(pool.splice(bestIndex, 1)[0]);
  }

  const ledger: string[] = [];
  const seatedIds: string[] = [];
  const waitlistedIds: string[] = [];
  let blocked = false;

  for (const party of sequence) {
    if (blocked) {
      waitlistedIds.push(party.guestId);
      continue;
    }
    if (ledger.length + party.partySize <= capacity) {
      for (let s = 0; s < party.partySize; s++) ledger.push(party.guestId);
      seatedIds.push(party.guestId);
    } else {
      blocked = true;
      waitlistedIds.push(party.guestId);
    }
  }

  return { seatedIds, waitlistedIds, totalSeats: ledger.length };
}

export interface AllocationViolation {
  code: string;
  message: string;
}

/**
 * Independent verification of an allocation result.
 *
 * Checks invariants directly against the input rather than recomputing the
 * answer and comparing it to itself. The cross-check against the reference
 * implementation is a separate, additional test.
 */
export function verifyAllocation(
  parties: AllocationParty[],
  capacity: number,
  result: AllocationResult,
): AllocationViolation[] {
  const violations: AllocationViolation[] = [];
  const byId = new Map(parties.map((p) => [p.guestId, p]));

  // Every eligible party appears exactly once.
  if (result.outcomes.length !== parties.length) {
    violations.push({
      code: "party_count_mismatch",
      message: `${result.outcomes.length} outcomes for ${parties.length} eligible parties.`,
    });
  }
  const seenIds = new Set<string>();
  for (const o of result.outcomes) {
    if (seenIds.has(o.guestId)) {
      violations.push({ code: "duplicate_outcome", message: `${o.guestId} appears twice.` });
    }
    seenIds.add(o.guestId);
    if (!byId.has(o.guestId)) {
      violations.push({
        code: "unknown_party",
        message: `${o.guestId} is in the allocation but was not eligible.`,
      });
    }
  }
  for (const p of parties) {
    if (!seenIds.has(p.guestId)) {
      violations.push({
        code: "missing_party",
        message: `Eligible party ${p.guestId} is missing from the allocation.`,
      });
    }
  }

  // Atomicity and seat arithmetic.
  let sum = 0;
  for (const o of result.outcomes) {
    const party = byId.get(o.guestId);
    if (!party) continue;
    if (o.seated && o.seats !== party.partySize) {
      violations.push({
        code: "party_split",
        message: `${o.guestId} was seated with ${o.seats} of ${party.partySize} seats; parties are atomic.`,
      });
    }
    if (!o.seated && o.seats !== 0) {
      violations.push({
        code: "seats_without_seat",
        message: `${o.guestId} is not seated but carries ${o.seats} seats.`,
      });
    }
    sum += o.seats;
  }
  if (sum !== result.totalSeats) {
    violations.push({
      code: "total_mismatch",
      message: `Seat lines sum to ${sum} but the total says ${result.totalSeats}.`,
    });
  }
  if (result.totalSeats > capacity) {
    violations.push({
      code: "over_capacity",
      message: `${result.totalSeats} seats allocated against a capacity of ${capacity}.`,
    });
  }

  // Ordering: no waitlisted party may rank above a seated party.
  const rank = new Map<string, number>();
  [...parties].sort(compareParties).forEach((p, i) => rank.set(p.guestId, i));
  const seatedRanks = result.outcomes.filter((o) => o.seated).map((o) => rank.get(o.guestId) ?? -1);
  const waitRanks = result.outcomes.filter((o) => !o.seated).map((o) => rank.get(o.guestId) ?? -1);
  const worstSeated = seatedRanks.length ? Math.max(...seatedRanks) : -1;
  const bestWaitlisted = waitRanks.length ? Math.min(...waitRanks) : Number.MAX_SAFE_INTEGER;
  if (bestWaitlisted < worstSeated) {
    const offender = result.outcomes.find((o) => !o.seated && rank.get(o.guestId) === bestWaitlisted);
    violations.push({
      code: "priority_inversion",
      message: `${offender?.guestId ?? "a waitlisted party"} ranks above a seated party but did not get seats.`,
    });
  }

  // Strict queue priority: the cut must be a single clean break, and the
  // party at the break must genuinely not have fitted.
  if (result.stoppedAtGuestId) {
    const stopRank = rank.get(result.stoppedAtGuestId) ?? -1;
    for (const o of result.outcomes) {
      const r = rank.get(o.guestId) ?? -1;
      if (r > stopRank && o.seated) {
        violations.push({
          code: "backfill_detected",
          message: `${o.guestId} was seated after the queue was blocked at ${result.stoppedAtGuestId}.`,
        });
      }
    }
    const seatsBefore = result.outcomes
      .filter((o) => (rank.get(o.guestId) ?? -1) < stopRank)
      .reduce((n, o) => n + o.seats, 0);
    const blockedParty = byId.get(result.stoppedAtGuestId);
    if (blockedParty && blockedParty.partySize <= capacity - seatsBefore) {
      violations.push({
        code: "false_block",
        message: `${result.stoppedAtGuestId} was waitlisted but would have fitted in the remaining ${
          capacity - seatsBefore
        } seats.`,
      });
    }
  }

  return violations;
}

import type { Db } from "../db/driver";
import { newId } from "../ids";
import { recordStateChange } from "./audit";
import {
  rowToDietaryClaim,
  rowToGuest,
  type DietaryClaimRecord,
  type FinalStatus,
  type GuestRecord,
  type RsvpState,
  type SuppressionReason,
  type UnresolvedReason,
} from "./types";

/** Always ordered by the original workbook row, because the report must echo it. */
export async function listGuests(db: Db, eventPk: string): Promise<GuestRecord[]> {
  const rows = await db.all(
    `SELECT * FROM guests WHERE event_pk = ? ORDER BY row_index ASC, guest_id ASC`,
    [eventPk],
  );
  return rows.map(rowToGuest);
}

export async function getGuest(db: Db, pk: string): Promise<GuestRecord | null> {
  const row = await db.get(`SELECT * FROM guests WHERE id = ?`, [pk]);
  return row ? rowToGuest(row) : null;
}

export async function getGuestByToken(db: Db, token: string): Promise<GuestRecord | null> {
  const row = await db.get(`SELECT * FROM guests WHERE reply_token = ?`, [token]);
  return row ? rowToGuest(row) : null;
}

export async function getGuestByEmail(
  db: Db,
  eventPk: string,
  email: string,
): Promise<GuestRecord | null> {
  const row = await db.get(`SELECT * FROM guests WHERE event_pk = ? AND email = ?`, [
    eventPk,
    email.trim().toLowerCase(),
  ]);
  return row ? rowToGuest(row) : null;
}

export async function getGuestByBusinessId(
  db: Db,
  eventPk: string,
  guestId: string,
): Promise<GuestRecord | null> {
  const row = await db.get(`SELECT * FROM guests WHERE event_pk = ? AND guest_id = ?`, [
    eventPk,
    guestId,
  ]);
  return row ? rowToGuest(row) : null;
}

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

export interface AcceptanceInput {
  partySize: number;
  partySizeKnown: boolean;
  atMs: number;
  inboundPk?: string | null;
  reason: string;
}

/**
 * Records a clear acceptance.
 *
 * Priority time rule from the brief: an update that keeps the guest attending
 * (a diet detail, a corrected party size) preserves the original acceptance
 * time, but a reversal back into attending starts a new one. Queue position is
 * therefore earned once and not re-earned by chatter, while someone who
 * declined and changed their mind goes to the back.
 */
export async function applyAcceptance(
  db: Db,
  guest: GuestRecord,
  input: AcceptanceInput,
): Promise<GuestRecord> {
  const continuing = guest.rsvpState === "ACCEPTED" && guest.acceptanceAtMs !== null;
  const acceptanceAtMs = continuing ? guest.acceptanceAtMs : input.atMs;

  await db.run(
    `UPDATE guests
       SET rsvp_state = 'ACCEPTED',
           party_size = ?,
           party_size_known = ?,
           acceptance_at_ms = ?,
           last_reply_at_ms = ?,
           unresolved_reason = NULL
     WHERE id = ?`,
    [input.partySize, input.partySizeKnown, acceptanceAtMs, input.atMs, guest.pk],
  );

  await recordStateChange(db, {
    eventPk: guest.eventPk,
    guestPk: guest.pk,
    inboundPk: input.inboundPk ?? null,
    atMs: input.atMs,
    fromState: guest.rsvpState,
    toState: "ACCEPTED",
    reason: input.reason,
    actor: "checker",
  });

  return (await getGuest(db, guest.pk))!;
}

/**
 * Records a decline and latches suppression.
 *
 * A declined guest is never emailed again, including queued reminders and
 * waitlist notices. The suppression flag is separate from the RSVP state
 * precisely so that a later change of mind can move the state back to
 * ACCEPTED without un-suppressing the mailbox.
 */
export async function applyDecline(
  db: Db,
  guest: GuestRecord,
  input: {
    atMs: number;
    inboundPk?: string | null;
    reason: string;
    unresolvedReason: UnresolvedReason;
    suppressionReason: SuppressionReason;
  },
): Promise<GuestRecord> {
  await db.run(
    `UPDATE guests
       SET rsvp_state = 'DECLINED',
           party_size = 0,
           party_size_known = 1,
           acceptance_at_ms = NULL,
           last_reply_at_ms = ?,
           unresolved_reason = ?,
           suppressed = 1,
           suppression_reason = COALESCE(suppression_reason, ?),
           suppressed_at_ms = COALESCE(suppressed_at_ms, ?)
     WHERE id = ?`,
    [input.atMs, input.unresolvedReason, input.suppressionReason, input.atMs, guest.pk],
  );

  await recordStateChange(db, {
    eventPk: guest.eventPk,
    guestPk: guest.pk,
    inboundPk: input.inboundPk ?? null,
    atMs: input.atMs,
    fromState: guest.rsvpState,
    toState: "DECLINED",
    reason: input.reason,
    actor: "checker",
  });

  return (await getGuest(db, guest.pk))!;
}

/**
 * Latches suppression without changing the RSVP state.
 *
 * Used for a bare opt-out that carries no RSVP, and for hard bounces. Once set
 * it is never cleared: an irreversible state must be durable.
 */
export async function suppressGuest(
  db: Db,
  guest: GuestRecord,
  input: { atMs: number; reason: SuppressionReason; detail: string; inboundPk?: string | null },
): Promise<GuestRecord> {
  await db.run(
    `UPDATE guests
       SET suppressed = 1,
           suppression_reason = COALESCE(suppression_reason, ?),
           suppressed_at_ms = COALESCE(suppressed_at_ms, ?)
     WHERE id = ?`,
    [input.reason, input.atMs, guest.pk],
  );
  await recordStateChange(db, {
    eventPk: guest.eventPk,
    guestPk: guest.pk,
    inboundPk: input.inboundPk ?? null,
    atMs: input.atMs,
    fromState: guest.suppressed ? "SUPPRESSED" : guest.rsvpState,
    toState: "SUPPRESSED",
    reason: input.detail,
    actor: "checker",
  });
  return (await getGuest(db, guest.pk))!;
}

export async function setRsvpState(
  db: Db,
  guest: GuestRecord,
  state: RsvpState,
  input: { atMs: number; reason: string; inboundPk?: string | null; unresolvedReason?: UnresolvedReason | null },
): Promise<GuestRecord> {
  await db.run(
    `UPDATE guests SET rsvp_state = ?, last_reply_at_ms = ?, unresolved_reason = ? WHERE id = ?`,
    [state, input.atMs, input.unresolvedReason ?? null, guest.pk],
  );
  await recordStateChange(db, {
    eventPk: guest.eventPk,
    guestPk: guest.pk,
    inboundPk: input.inboundPk ?? null,
    atMs: input.atMs,
    fromState: guest.rsvpState,
    toState: state,
    reason: input.reason,
    actor: "checker",
  });
  return (await getGuest(db, guest.pk))!;
}

export async function incrementReminders(db: Db, guestPk: string): Promise<void> {
  await db.run(`UPDATE guests SET reminders_sent = reminders_sent + 1 WHERE id = ?`, [guestPk]);
}

export async function incrementClarifications(db: Db, guestPk: string): Promise<void> {
  await db.run(`UPDATE guests SET clarifications_sent = clarifications_sent + 1 WHERE id = ?`, [
    guestPk,
  ]);
}

export async function markBounced(
  db: Db,
  guest: GuestRecord,
  input: { atMs: number; reason: string },
): Promise<void> {
  await db.run(
    `UPDATE guests
       SET bounced = 1,
           bounce_reason = ?,
           suppressed = 1,
           suppression_reason = COALESCE(suppression_reason, 'BOUNCED'),
           suppressed_at_ms = COALESCE(suppressed_at_ms, ?)
     WHERE id = ?`,
    [input.reason, input.atMs, guest.pk],
  );
  await recordStateChange(db, {
    eventPk: guest.eventPk,
    guestPk: guest.pk,
    atMs: input.atMs,
    fromState: guest.rsvpState,
    toState: "BOUNCED",
    reason: input.reason,
    actor: "transport",
  });
}

/** Written only by the allocator, inside the close transaction. */
export async function setFinalOutcome(
  db: Db,
  guestPk: string,
  status: FinalStatus,
  seats: number,
  unresolvedReason: UnresolvedReason | null,
): Promise<void> {
  await db.run(
    `UPDATE guests SET final_status = ?, final_seats = ?, unresolved_reason = COALESCE(?, unresolved_reason) WHERE id = ?`,
    [status, seats, unresolvedReason, guestPk],
  );
}

// ---------------------------------------------------------------------------
// Dietary claims
// ---------------------------------------------------------------------------

export async function replaceDietaryClaims(
  db: Db,
  guest: GuestRecord,
  inboundPk: string | null,
  claims: {
    personLabel: string;
    requirement: string;
    isAllergy: boolean;
    status: "CONFIRMED" | "UNKNOWN";
    rawText: string;
    evidenceSpan: string;
  }[],
  atMs: number,
): Promise<void> {
  // A later reply supersedes the guest's earlier dietary picture rather than
  // accumulating with it, so a correction ("actually no nut allergy") cannot
  // leave the original claim standing.
  await db.run(`DELETE FROM dietary_claims WHERE guest_pk = ?`, [guest.pk]);
  for (const c of claims) {
    await db.run(
      `INSERT INTO dietary_claims
         (id, event_pk, guest_pk, inbound_pk, person_label, requirement, is_allergy, status, raw_text, evidence_span, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId(),
        guest.eventPk,
        guest.pk,
        inboundPk,
        c.personLabel,
        c.requirement,
        c.isAllergy,
        c.status,
        c.rawText,
        c.evidenceSpan,
        atMs,
      ],
    );
  }
}

export async function listDietaryClaims(db: Db, eventPk: string): Promise<DietaryClaimRecord[]> {
  const rows = await db.all(
    `SELECT * FROM dietary_claims WHERE event_pk = ? ORDER BY created_at_ms ASC, id ASC`,
    [eventPk],
  );
  return rows.map(rowToDietaryClaim);
}

export async function listDietaryClaimsForGuest(
  db: Db,
  guestPk: string,
): Promise<DietaryClaimRecord[]> {
  const rows = await db.all(
    `SELECT * FROM dietary_claims WHERE guest_pk = ? ORDER BY created_at_ms ASC, id ASC`,
    [guestPk],
  );
  return rows.map(rowToDietaryClaim);
}

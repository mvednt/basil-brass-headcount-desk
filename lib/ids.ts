import { randomBytes, randomUUID, createHash } from "node:crypto";

export function newId(): string {
  return randomUUID();
}

/**
 * Opaque per-event/guest reply token.
 *
 * Deliberately random rather than derived from the guest id or address: it is
 * one of the inputs the inbound path matches on, so it must not be guessable
 * from the roster.
 */
export function newReplyToken(): string {
  return randomBytes(18).toString("base64url");
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Short, stable fingerprint shown in the UI. */
export function shortFingerprint(hex: string): string {
  return hex.slice(0, 12);
}

/**
 * Send claims.
 *
 * Every logical message gets exactly one event-scoped key. The outbox has a
 * unique index on it, so a retried tick, a duplicated job or a concurrent
 * close cannot produce a second copy of the same logical message.
 */
export const sendClaim = {
  invite: (eventId: string, guestId: string) => `${eventId}:INVITE:${guestId}`,
  reminder: (eventId: string, guestId: string, n: number) => `${eventId}:REMINDER:${guestId}:${n}`,
  clarification: (eventId: string, guestId: string, n: number) =>
    `${eventId}:CLARIFICATION:${guestId}:${n}`,
  waitlist: (eventId: string, guestId: string, snapshotSeq: number) =>
    `${eventId}:WAITLIST:${guestId}:${snapshotSeq}`,
  hostReport: (eventId: string, snapshotSeq: number) => `${eventId}:HOST_REPORT:${snapshotSeq}`,
  /**
   * One escalation per unanswered VIP for the whole event, deliberately NOT
   * scoped to a snapshot sequence. A blocked release followed by a rerun must
   * not escalate the same VIP to the host twice.
   */
  hostEscalation: (eventId: string, guestId: string) => `${eventId}:HOST_ESCALATION:${guestId}`,
  hostException: (eventId: string, snapshotSeq: number) =>
    `${eventId}:HOST_EXCEPTION:${snapshotSeq}`,
  /** Validation failures are keyed by workbook fingerprint, not by event row. */
  hostValidationError: (eventId: string, fingerprint: string) =>
    `${eventId}:HOST_VALIDATION_ERROR:${fingerprint}`,
};

/** Job keys. Same reasoning as send claims: the scheduler must be re-entrant. */
export const jobKey = {
  reminder: (eventId: string, guestId: string, n: number) => `${eventId}:JOB_REMINDER:${guestId}:${n}`,
  clarifyTimeout: (eventId: string, guestId: string, n: number) =>
    `${eventId}:JOB_CLARIFY:${guestId}:${n}`,
  cutoffClose: (eventId: string) => `${eventId}:JOB_CUTOFF_CLOSE`,
  cutoffCloseRerun: (eventId: string, n: number) => `${eventId}:JOB_CUTOFF_CLOSE:rerun:${n}`,
};

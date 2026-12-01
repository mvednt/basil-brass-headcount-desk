import { toBool, toNum, toNumOrNull, type DbRow } from "../db/driver";

// ---------------------------------------------------------------------------
// Status vocabularies
// ---------------------------------------------------------------------------

export type EventStatus = "DRAFT" | "LAUNCHED" | "CLOSING" | "CLOSED" | "CLOSE_FAILED";

/**
 * Live interpretation state. Deliberately distinct from the final allocated
 * status: until the allocator runs at cutoff, nothing is ATTENDING or
 * WAITLISTED, only ACCEPTED.
 */
export type RsvpState = "NO_REPLY" | "ACCEPTED" | "DECLINED" | "AMBIGUOUS" | "CLARIFYING";

/** The only four statuses the host report may contain. */
export type FinalStatus = "ATTENDING" | "DECLINED" | "WAITLISTED" | "NO_REPLY";

export const FINAL_STATUSES: readonly FinalStatus[] = [
  "ATTENDING",
  "DECLINED",
  "WAITLISTED",
  "NO_REPLY",
];

/**
 * Why a zero-seat outcome happened. Kept internal: the host report only ever
 * shows the four public statuses, but the desk and the audit trail need to
 * distinguish "said no" from "never answered the clarification".
 */
export type UnresolvedReason =
  | "EXPLICIT_DECLINE"
  | "OPT_OUT"
  | "AMBIGUOUS_AT_CUTOFF"
  | "CLARIFICATION_UNANSWERED"
  | "SECOND_REPLY_STILL_UNCLEAR"
  | "NO_SEATS_AVAILABLE";

export type OutboxKind =
  | "INVITE"
  | "REMINDER"
  | "CLARIFICATION"
  | "WAITLIST"
  | "HOST_REPORT"
  | "HOST_ESCALATION"
  | "HOST_VALIDATION_ERROR"
  | "HOST_EXCEPTION";

export type OutboxStatus =
  | "QUEUED"
  | "SENDING"
  | "SENT"
  | "FAILED"
  | "BLOCKED"
  | "AMBIGUOUS"
  | "CANCELLED";

export type JobKind = "REMINDER" | "CLARIFY_TIMEOUT" | "CUTOFF_CLOSE" | "FLUSH_OUTBOX";
export type JobStatus = "PENDING" | "CLAIMED" | "DONE" | "FAILED" | "CANCELLED";

export type SuppressionReason = "DECLINED" | "OPT_OUT" | "BOUNCED";

/** Messages a suppressed guest must never receive. Suppression is latched. */
export const GUEST_MESSAGE_KINDS: readonly OutboxKind[] = [
  "INVITE",
  "REMINDER",
  "CLARIFICATION",
  "WAITLIST",
];

export const HOST_MESSAGE_KINDS: readonly OutboxKind[] = [
  "HOST_REPORT",
  "HOST_ESCALATION",
  "HOST_VALIDATION_ERROR",
  "HOST_EXCEPTION",
];

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface EventRecord {
  pk: string;
  eventId: string;
  eventName: string;
  venueCapacity: number;
  hostEmail: string;
  reminderGapMinutes: number;
  rsvpWindowMinutes: number;
  workbookFingerprint: string;
  workbookFilename: string;
  status: EventStatus;
  createdAtMs: number;
  launchedAtMs: number | null;
  firstDispatchAtMs: number | null;
  cutoffAtMs: number | null;
  closedAtMs: number | null;
  uploadToLaunchMs: number | null;
  launchToDispatchMs: number | null;
  demoMode: boolean;
  mailTransport: string;
  notes: string | null;
}

export interface GuestRecord {
  pk: string;
  eventPk: string;
  guestId: string;
  name: string;
  email: string;
  vip: boolean;
  rowIndex: number;
  sourceRowNumber: number;
  replyToken: string;
  rsvpState: RsvpState;
  finalStatus: FinalStatus | null;
  finalSeats: number;
  partySize: number | null;
  partySizeKnown: boolean;
  acceptanceAtMs: number | null;
  suppressed: boolean;
  suppressionReason: SuppressionReason | null;
  suppressedAtMs: number | null;
  remindersSent: number;
  clarificationsSent: number;
  lastReplyAtMs: number | null;
  bounced: boolean;
  bounceReason: string | null;
  unresolvedReason: UnresolvedReason | null;
}

export interface DietaryClaimRecord {
  pk: string;
  eventPk: string;
  guestPk: string;
  inboundPk: string | null;
  personLabel: string;
  requirement: string;
  isAllergy: boolean;
  status: "CONFIRMED" | "UNKNOWN";
  rawText: string;
  evidenceSpan: string;
  createdAtMs: number;
}

export interface InboundRecord {
  pk: string;
  eventPk: string | null;
  guestPk: string | null;
  providerMessageId: string;
  receivedAtMs: number;
  fromEmail: string;
  toEmail: string;
  subject: string;
  rawBody: string;
  cleanedBody: string;
  token: string | null;
  isAutomated: boolean;
  signatureVerified: boolean;
  accepted: boolean;
  rejectionReason: string | null;
  late: boolean;
}

export interface OutboxRecord {
  pk: string;
  eventPk: string | null;
  /** Business event id for a notice sent before an event row existed. */
  rejectedEventId: string | null;
  guestPk: string | null;
  kind: OutboxKind;
  idempotencyKey: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAtMs: number | null;
  providerMessageId: string | null;
  transport: string;
  error: string | null;
  createdAtMs: number;
  sentAtMs: number | null;
  snapshotPk: string | null;
}

export interface JobRecord {
  pk: string;
  eventPk: string;
  kind: JobKind;
  payloadJson: string;
  dueAtMs: number;
  status: JobStatus;
  idempotencyKey: string;
  claimToken: string | null;
  claimedAtMs: number | null;
  claimExpiresMs: number | null;
  attempts: number;
  lastError: string | null;
  createdAtMs: number;
  completedAtMs: number | null;
}

export interface StateChangeRecord {
  pk: string;
  eventPk: string;
  guestPk: string | null;
  inboundPk: string | null;
  atMs: number;
  fromState: string | null;
  toState: string;
  reason: string;
  actor: string;
}

// ---------------------------------------------------------------------------
// Row mappers
//
// `pg` returns BIGINT as a string and SQLite returns it as a number, so every
// numeric column goes through toNum/toNumOrNull rather than being trusted.
// ---------------------------------------------------------------------------

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown): string | null =>
  v === null || v === undefined || v === "" ? null : String(v);

export function rowToEvent(r: DbRow): EventRecord {
  return {
    pk: str(r.id),
    eventId: str(r.event_id),
    eventName: str(r.event_name),
    venueCapacity: toNum(r.venue_capacity),
    hostEmail: str(r.host_email),
    reminderGapMinutes: toNum(r.reminder_gap_minutes),
    rsvpWindowMinutes: toNum(r.rsvp_window_minutes),
    workbookFingerprint: str(r.workbook_fingerprint),
    workbookFilename: str(r.workbook_filename),
    status: str(r.status) as EventStatus,
    createdAtMs: toNum(r.created_at_ms),
    launchedAtMs: toNumOrNull(r.launched_at_ms),
    firstDispatchAtMs: toNumOrNull(r.first_dispatch_at_ms),
    cutoffAtMs: toNumOrNull(r.cutoff_at_ms),
    closedAtMs: toNumOrNull(r.closed_at_ms),
    uploadToLaunchMs: toNumOrNull(r.upload_to_launch_ms),
    launchToDispatchMs: toNumOrNull(r.launch_to_dispatch_ms),
    demoMode: toBool(r.demo_mode),
    mailTransport: str(r.mail_transport),
    notes: strOrNull(r.notes),
  };
}

export function rowToGuest(r: DbRow): GuestRecord {
  return {
    pk: str(r.id),
    eventPk: str(r.event_pk),
    guestId: str(r.guest_id),
    name: str(r.name),
    email: str(r.email),
    vip: toBool(r.vip),
    rowIndex: toNum(r.row_index),
    sourceRowNumber: toNum(r.source_row_number),
    replyToken: str(r.reply_token),
    rsvpState: str(r.rsvp_state) as RsvpState,
    finalStatus: (strOrNull(r.final_status) as FinalStatus | null) ?? null,
    finalSeats: toNum(r.final_seats),
    partySize: toNumOrNull(r.party_size),
    partySizeKnown: toBool(r.party_size_known),
    acceptanceAtMs: toNumOrNull(r.acceptance_at_ms),
    suppressed: toBool(r.suppressed),
    suppressionReason: strOrNull(r.suppression_reason) as SuppressionReason | null,
    suppressedAtMs: toNumOrNull(r.suppressed_at_ms),
    remindersSent: toNum(r.reminders_sent),
    clarificationsSent: toNum(r.clarifications_sent),
    lastReplyAtMs: toNumOrNull(r.last_reply_at_ms),
    bounced: toBool(r.bounced),
    bounceReason: strOrNull(r.bounce_reason),
    unresolvedReason: strOrNull(r.unresolved_reason) as UnresolvedReason | null,
  };
}

export function rowToDietaryClaim(r: DbRow): DietaryClaimRecord {
  return {
    pk: str(r.id),
    eventPk: str(r.event_pk),
    guestPk: str(r.guest_pk),
    inboundPk: strOrNull(r.inbound_pk),
    personLabel: str(r.person_label),
    requirement: str(r.requirement),
    isAllergy: toBool(r.is_allergy),
    status: str(r.status) as "CONFIRMED" | "UNKNOWN",
    rawText: str(r.raw_text),
    evidenceSpan: str(r.evidence_span),
    createdAtMs: toNum(r.created_at_ms),
  };
}

export function rowToInbound(r: DbRow): InboundRecord {
  return {
    pk: str(r.id),
    eventPk: strOrNull(r.event_pk),
    guestPk: strOrNull(r.guest_pk),
    providerMessageId: str(r.provider_message_id),
    receivedAtMs: toNum(r.received_at_ms),
    fromEmail: str(r.from_email),
    toEmail: str(r.to_email),
    subject: str(r.subject),
    rawBody: str(r.raw_body),
    cleanedBody: str(r.cleaned_body),
    token: strOrNull(r.token),
    isAutomated: toBool(r.is_automated),
    signatureVerified: toBool(r.signature_verified),
    accepted: toBool(r.accepted),
    rejectionReason: strOrNull(r.rejection_reason),
    late: toBool(r.late),
  };
}

export function rowToOutbox(r: DbRow): OutboxRecord {
  return {
    pk: str(r.id),
    eventPk: strOrNull(r.event_pk),
    rejectedEventId: strOrNull(r.rejected_event_id),
    guestPk: strOrNull(r.guest_pk),
    kind: str(r.kind) as OutboxKind,
    idempotencyKey: str(r.idempotency_key),
    toEmail: str(r.to_email),
    subject: str(r.subject),
    bodyText: str(r.body_text),
    status: str(r.status) as OutboxStatus,
    attempts: toNum(r.attempts),
    nextAttemptAtMs: toNumOrNull(r.next_attempt_at_ms),
    providerMessageId: strOrNull(r.provider_message_id),
    transport: str(r.transport),
    error: strOrNull(r.error),
    createdAtMs: toNum(r.created_at_ms),
    sentAtMs: toNumOrNull(r.sent_at_ms),
    snapshotPk: strOrNull(r.snapshot_pk),
  };
}

export function rowToJob(r: DbRow): JobRecord {
  return {
    pk: str(r.id),
    eventPk: str(r.event_pk),
    kind: str(r.kind) as JobKind,
    payloadJson: str(r.payload_json),
    dueAtMs: toNum(r.due_at_ms),
    status: str(r.status) as JobStatus,
    idempotencyKey: str(r.idempotency_key),
    claimToken: strOrNull(r.claim_token),
    claimedAtMs: toNumOrNull(r.claimed_at_ms),
    claimExpiresMs: toNumOrNull(r.claim_expires_ms),
    attempts: toNum(r.attempts),
    lastError: strOrNull(r.last_error),
    createdAtMs: toNum(r.created_at_ms),
    completedAtMs: toNumOrNull(r.completed_at_ms),
  };
}

export function rowToStateChange(r: DbRow): StateChangeRecord {
  return {
    pk: str(r.id),
    eventPk: str(r.event_pk),
    guestPk: strOrNull(r.guest_pk),
    inboundPk: strOrNull(r.inbound_pk),
    atMs: toNum(r.at_ms),
    fromState: strOrNull(r.from_state),
    toState: str(r.to_state),
    reason: str(r.reason),
    actor: str(r.actor),
  };
}

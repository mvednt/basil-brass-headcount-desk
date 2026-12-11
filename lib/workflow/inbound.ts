import { now } from "../clock";
import type { Db } from "../db/driver";
import { logAudit, recordStateChange } from "../domain/audit";
import { getEvent, getEventByBusinessId } from "../domain/events";
import {
  applyAcceptance,
  applyDecline,
  getGuestByEmail,
  getGuestByToken,
  incrementClarifications,
  listDietaryClaimsForGuest,
  replaceDietaryClaims,
  setRsvpState,
  suppressGuest,
} from "../domain/guests";
import { cancelJobsForGuest } from "../domain/jobs";
import { cancelQueuedForGuest, enqueueMessage, insertInbound } from "../domain/mailbox";
import type { EventRecord, GuestRecord, InboundRecord } from "../domain/types";
import { newId, sendClaim } from "../ids";
import { renderClarification } from "../mail/render";
import {
  cleanBody,
  detectAutomated,
  extractEventIdFromSubject,
  extractToken,
  interpretReply,
  runChecks,
  type CheckedAction,
  type CheckerVerdict,
  type ReplyInterpreter,
} from "../interpret";
import { getConfig } from "../config";

export const MAX_CLARIFICATIONS = 1;

export interface RawInboundEnvelope {
  from: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  /** Durable identifier from the provider. The dedupe key. */
  providerMessageId?: string;
  /** True only when a signature verified, or for the simulated transport. */
  signatureVerified: boolean;
}

export interface IngestResult {
  status: "applied" | "ignored" | "duplicate" | "unmatched";
  inboundPk: string | null;
  guestId: string | null;
  action: CheckedAction | null;
  verdict: CheckerVerdict | null;
  reason?: string;
}

/**
 * Ingests one inbound reply.
 *
 * Order matters and is deliberate:
 *   1. The receipt is persisted FIRST, before any interpretation, so an
 *      accepted reply cannot be lost to a crash in the parser or a model
 *      timeout.
 *   2. Deduplication is on the provider's durable message id, so a webhook
 *      re-delivery records nothing new and applies no second state change.
 *   3. Receive time comes from the server clock, never from the message. A
 *      guest cannot backdate themselves inside the window.
 *   4. The body is untrusted data throughout. It reaches the interpreter as
 *      content and nothing else.
 */
export async function ingestInbound(
  db: Db,
  envelope: RawInboundEnvelope,
  opts: { interpreter?: ReplyInterpreter | null; eventPkHint?: string } = {},
): Promise<IngestResult> {
  const config = getConfig();
  const receivedAtMs = await now(db);
  const providerMessageId = envelope.providerMessageId ?? `local-${newId()}`;

  const cleaned = cleanBody({ text: envelope.text, html: envelope.html });
  const automated = detectAutomated(envelope, cleaned);
  const fromEmail = normalizeAddress(envelope.from);

  // --- resolve the guest ---------------------------------------------------
  const token = extractToken(envelope.to);
  let guest: GuestRecord | null = token ? await getGuestByToken(db, token) : null;
  let event: EventRecord | null = guest ? await getEvent(db, guest.eventPk) : null;

  if (!guest) {
    // Fall back to subject prefix + sender, which is how a plain reply from a
    // mail client that drops the plus-address still lands.
    const subjectEventId = extractEventIdFromSubject(envelope.subject);
    event = opts.eventPkHint
      ? await getEvent(db, opts.eventPkHint)
      : subjectEventId
        ? await getEventByBusinessId(db, subjectEventId)
        : null;
    if (event) guest = await getGuestByEmail(db, event.pk, fromEmail);
  }

  // --- persist the receipt before anything else ----------------------------
  const unmatched = !guest || !event;
  const senderMismatch = !!guest && fromEmail !== guest.email.toLowerCase();
  const pastCutoff =
    !!event && event.cutoffAtMs !== null && receivedAtMs >= event.cutoffAtMs;

  const preRejection = unmatched
    ? "unknown_recipient"
    : senderMismatch
      ? "sender_mismatch"
      : automated.isAutomated
        ? "automated"
        : !envelope.signatureVerified
          ? "unverified"
          : pastCutoff
            ? "late"
            : null;

  const { inserted, record } = await insertInbound(db, {
    eventPk: event?.pk ?? null,
    guestPk: guest?.pk ?? null,
    providerMessageId,
    receivedAtMs,
    fromEmail,
    toEmail: normalizeAddress(envelope.to),
    subject: envelope.subject,
    rawBody: envelope.text ?? envelope.html ?? "",
    cleanedBody: cleaned,
    token,
    isAutomated: automated.isAutomated,
    signatureVerified: envelope.signatureVerified,
    accepted: false,
    rejectionReason: preRejection,
    late: pastCutoff,
  });

  if (!inserted) {
    // Re-delivery. Recorded once, no second state change.
    await logAudit(db, {
      eventPk: record.eventPk,
      atMs: receivedAtMs,
      kind: "inbound_duplicate",
      summary: `Duplicate inbound ${providerMessageId} ignored.`,
      detail: { inboundPk: record.pk },
    });
    return {
      status: "duplicate",
      inboundPk: record.pk,
      guestId: guest?.guestId ?? null,
      action: null,
      verdict: null,
      reason: "Duplicate provider message id.",
    };
  }

  if (!guest || !event) {
    await logAudit(db, {
      eventPk: event?.pk ?? null,
      atMs: receivedAtMs,
      kind: "inbound_unmatched",
      summary: `Inbound from ${fromEmail} could not be matched to a guest on any open event.`,
      detail: { inboundPk: record.pk, to: envelope.to },
    });
    return {
      status: "unmatched",
      inboundPk: record.pk,
      guestId: null,
      action: null,
      verdict: null,
      reason: "No roster guest matched this message.",
    };
  }

  // --- interpret (maker) ---------------------------------------------------
  const interpretation = await interpretReply(cleaned, opts.interpreter);

  // --- check (checker) -----------------------------------------------------
  const verdict = runChecks({
    event,
    guest,
    inbound: { ...record, eventPk: event.pk, guestPk: guest.pk },
    proposal: interpretation.proposal,
    supported: interpretation.supported,
    nowMs: receivedAtMs,
    requireSignature: config.mailTransport !== "simulated",
    maxClarifications: MAX_CLARIFICATIONS,
  });

  await db.run(
    `INSERT INTO interpretations
       (id, event_pk, guest_pk, inbound_pk, source, model_name, prompt_version, schema_version,
        latency_ms, fallback_reason, intent, party_size, party_size_known, opt_out,
        proposal_json, checker_passed, checker_json, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      event.pk,
      guest.pk,
      record.pk,
      interpretation.source,
      interpretation.modelName ?? null,
      "rsvp-interpret/2026-12-01",
      "reply-proposal/1",
      interpretation.latencyMs ?? null,
      interpretation.fallbackReason ?? null,
      interpretation.proposal?.intent ?? "unclear",
      interpretation.proposal?.partySize ?? null,
      interpretation.proposal?.partySizeKnown ?? false,
      interpretation.proposal?.optOut ?? false,
      JSON.stringify(interpretation.proposal ?? {}),
      verdict.passed,
      JSON.stringify(verdict.checks),
      receivedAtMs,
    ],
  );

  const applied = await applyAction(db, {
    event,
    guest,
    inbound: record,
    action: verdict.action,
    atMs: receivedAtMs,
  });

  await db.run(`UPDATE inbound_messages SET accepted = ?, rejection_reason = ? WHERE id = ?`, [
    applied,
    applied ? null : rejectionFor(verdict.action),
    record.pk,
  ]);

  return {
    status: applied ? "applied" : "ignored",
    inboundPk: record.pk,
    guestId: guest.guestId,
    action: verdict.action,
    verdict,
  };
}

function rejectionFor(action: CheckedAction): string | null {
  return action.kind === "IGNORE" ? action.reason.slice(0, 200) : null;
}

function normalizeAddress(raw: string): string {
  const angle = /<([^>]+)>/.exec(raw);
  return (angle ? angle[1] : raw).trim().toLowerCase();
}

/**
 * Applies a checked action.
 *
 * Nothing in here re-derives facts: the checker has already decided, and this
 * function only writes. Each branch runs inside one transaction so a state
 * change and the suppression or cancellation that must accompany it cannot be
 * separated by a crash.
 */
async function applyAction(
  db: Db,
  input: {
    event: EventRecord;
    guest: GuestRecord;
    inbound: InboundRecord;
    action: CheckedAction;
    atMs: number;
  },
): Promise<boolean> {
  const { event, guest, inbound, action, atMs } = input;

  switch (action.kind) {
    case "IGNORE":
      await recordStateChange(db, {
        eventPk: event.pk,
        guestPk: guest.pk,
        inboundPk: inbound.pk,
        atMs,
        fromState: guest.rsvpState,
        toState: guest.rsvpState,
        reason: `Recorded without a state change: ${action.reason}`,
        actor: "checker",
      });
      return false;

    case "ACCEPT":
    case "OPT_OUT_WITH_ACCEPT":
      await db.tx(async (tx) => {
        const updated = await applyAcceptance(tx, guest, {
          partySize: action.partySize,
          partySizeKnown: true,
          atMs,
          inboundPk: inbound.pk,
          reason:
            action.kind === "OPT_OUT_WITH_ACCEPT"
              ? "Unambiguous acceptance honoured alongside an opt-out request."
              : "Clear acceptance with an established party size.",
        });

        await replaceDietaryClaims(
          tx,
          updated,
          inbound.pk,
          action.dietary.map((d) => ({
            personLabel: d.personLabel,
            requirement: d.requirement,
            isAllergy: d.isAllergy,
            status: d.status,
            rawText: d.rawText,
            evidenceSpan: d.evidenceSpan,
          })),
          atMs,
        );

        if (action.kind === "OPT_OUT_WITH_ACCEPT") {
          await suppressGuest(tx, updated, {
            atMs,
            reason: "OPT_OUT",
            detail: "Guest asked not to be contacted again; seats still honoured.",
            inboundPk: inbound.pk,
          });
          await cancelQueuedForGuest(tx, event.pk, guest.pk, "Guest opted out.");
        }

        // They have replied; pending reminders are moot.
        await cancelJobsForGuest(tx, event.pk, guest.pk, ["REMINDER"]);

        if (action.kind === "ACCEPT" && action.clarifyDietary) {
          await queueClarification(tx, event, updated, "dietary", atMs);
        }
      });
      return true;

    case "DECLINE_EXPLICIT":
      await db.tx(async (tx) => {
        await applyDecline(tx, guest, {
          atMs,
          inboundPk: inbound.pk,
          reason: "Guest declined.",
          unresolvedReason: "EXPLICIT_DECLINE",
          suppressionReason: "DECLINED",
        });
        await cancelJobsForGuest(tx, event.pk, guest.pk, ["REMINDER", "CLARIFY_TIMEOUT"]);
        await cancelQueuedForGuest(tx, event.pk, guest.pk, "Guest declined.");
      });
      return true;

    case "OPT_OUT_ZERO":
      await db.tx(async (tx) => {
        await applyDecline(tx, guest, {
          atMs,
          inboundPk: inbound.pk,
          reason: "Guest asked not to be contacted again; counted as zero seats.",
          unresolvedReason: "OPT_OUT",
          suppressionReason: "OPT_OUT",
        });
        await cancelJobsForGuest(tx, event.pk, guest.pk, ["REMINDER", "CLARIFY_TIMEOUT"]);
        await cancelQueuedForGuest(tx, event.pk, guest.pk, "Guest opted out.");
      });
      return true;

    case "CLARIFY":
      await db.tx(async (tx) => {
        const updated = await setRsvpState(tx, guest, "CLARIFYING", {
          atMs,
          reason: `Reply was not conclusive; asking one ${action.topic} question.`,
          inboundPk: inbound.pk,
        });
        await cancelJobsForGuest(tx, event.pk, guest.pk, ["REMINDER"]);
        await queueClarification(tx, event, updated, action.topic, atMs);
      });
      return true;

    case "RESOLVE_ZERO":
      await db.tx(async (tx) => {
        await setRsvpState(tx, guest, "DECLINED", {
          atMs,
          reason: "Still not conclusive after a clarification; counted as zero seats.",
          inboundPk: inbound.pk,
          unresolvedReason: action.reason,
        });
        await cancelJobsForGuest(tx, event.pk, guest.pk, ["REMINDER", "CLARIFY_TIMEOUT"]);
      });
      return true;
  }
}

async function queueClarification(
  db: Db,
  event: EventRecord,
  guest: GuestRecord,
  topic: "attendance" | "party_size" | "dietary",
  atMs: number,
): Promise<void> {
  const n = guest.clarificationsSent + 1;
  const rendered = renderClarification(event, guest, topic, event.cutoffAtMs ?? atMs);
  const { inserted } = await enqueueMessage(db, {
    eventPk: event.pk,
    guestPk: guest.pk,
    kind: "CLARIFICATION",
    idempotencyKey: sendClaim.clarification(event.eventId, guest.guestId, n),
    toEmail: guest.email,
    subject: rendered.subject,
    bodyText: rendered.body,
    transport: event.mailTransport,
    createdAtMs: atMs,
  });
  if (inserted) await incrementClarifications(db, guest.pk);
}

/** Used by the desk drawer. */
export async function guestDietary(db: Db, guestPk: string) {
  return listDietaryClaimsForGuest(db, guestPk);
}

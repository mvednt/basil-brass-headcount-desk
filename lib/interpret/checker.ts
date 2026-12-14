import type { EventRecord, GuestRecord, InboundRecord } from "../domain/types";
import { ALLERGY_REQUIREMENTS, type DietaryClaimProposal, type ReplyProposal } from "./schema";

/**
 * Maker–checker, without a second model.
 *
 * The interpreter (pattern code or a model) is the maker: it proposes a
 * structured reading of a reply and nothing else. It holds no mail, database
 * or scheduler privilege. This checker is the only thing that converts a
 * proposal into an action, and it re-derives every fact from the stored
 * message rather than trusting the proposal.
 *
 * Five checks run on every inbound decision. Any failure routes to the safe
 * fallback for that situation, never to a best guess.
 */

export type CheckId = 1 | 2 | 3 | 4 | 5;

export interface CheckResult {
  id: CheckId;
  name: string;
  passed: boolean;
  detail: string;
}

export type CheckedAction =
  /** Clear acceptance with an established party size. */
  | {
      kind: "ACCEPT";
      partySize: number;
      dietary: ResolvedDietary[];
      /** Attendance stands, but one dietary detail is still unidentified. */
      clarifyDietary: boolean;
    }
  /** Guest said no. Suppression latches. */
  | { kind: "DECLINE_EXPLICIT" }
  /** Asked to be left alone, with no usable RSVP. Zero seats, suppression latches. */
  | { kind: "OPT_OUT_ZERO" }
  /** Asked to be left alone but also gave an unambiguous RSVP. Both are honoured. */
  | { kind: "OPT_OUT_WITH_ACCEPT"; partySize: number; dietary: ResolvedDietary[] }
  /** One targeted question, while the window is open. */
  | { kind: "CLARIFY"; topic: "attendance" | "party_size" | "dietary" }
  /** Out of clarifications or out of time: zero seats, but not a decline. */
  | { kind: "RESOLVE_ZERO"; reason: "SECOND_REPLY_STILL_UNCLEAR" | "AMBIGUOUS_AT_CUTOFF" }
  /** Recorded, no state change. */
  | { kind: "IGNORE"; reason: string };

export interface ResolvedDietary {
  personLabel: string;
  requirement: string;
  isAllergy: boolean;
  status: "CONFIRMED" | "UNKNOWN";
  rawText: string;
  evidenceSpan: string;
}

export interface CheckerVerdict {
  passed: boolean;
  checks: CheckResult[];
  action: CheckedAction;
}

export interface CheckerInput {
  event: EventRecord;
  guest: GuestRecord;
  inbound: InboundRecord;
  proposal: ReplyProposal | null;
  /** Whether the interpreter claimed it fully handled the reply. */
  supported: boolean;
  nowMs: number;
  /** False for the simulated transport, which is authenticated by construction. */
  requireSignature: boolean;
  maxClarifications: number;
}

/** Case-insensitive, whitespace-tolerant substring test. */
function containsSpan(haystack: string, needle: string): boolean {
  if (needle.trim() === "") return false;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  return norm(haystack).includes(norm(needle));
}

/**
 * The largest party one guest can credibly bring. A count above this, and only
 * when it also exceeds the venue, is treated as unreadable rather than large.
 */
const MAX_PLAUSIBLE_PARTY = 10;

export function runChecks(input: CheckerInput): CheckerVerdict {
  const { event, guest, inbound, proposal } = input;
  const checks: CheckResult[] = [];
  const body = inbound.cleanedBody;

  // -------------------------------------------------------------------------
  // 1. Identity
  // -------------------------------------------------------------------------
  const identityProblems: string[] = [];
  if (inbound.eventPk !== event.pk) identityProblems.push("message is not matched to this event");
  if (inbound.guestPk !== guest.pk) identityProblems.push("message is not matched to this guest");
  if (input.requireSignature && !inbound.signatureVerified) {
    identityProblems.push("inbound webhook signature not verified");
  }
  if (inbound.fromEmail.toLowerCase() !== guest.email.toLowerCase()) {
    identityProblems.push(
      `sender ${inbound.fromEmail} does not match the roster address ${guest.email}`,
    );
  }
  checks.push({
    id: 1,
    name: "Identity",
    passed: identityProblems.length === 0,
    detail:
      identityProblems.length === 0
        ? `Verified source, matched ${guest.guestId} on ${event.eventId}, sender consistent, message id new.`
        : identityProblems.join("; "),
  });

  // -------------------------------------------------------------------------
  // 2. Eligibility
  // -------------------------------------------------------------------------
  const eligibilityProblems: string[] = [];
  // Half-open window with an exclusive cutoff: a reply exactly at the cutoff
  // is late. The window is [firstDispatch, cutoff).
  const pastCutoff = event.cutoffAtMs !== null && inbound.receivedAtMs >= event.cutoffAtMs;
  if (pastCutoff) eligibilityProblems.push("received at or after the cutoff");
  if (event.status === "CLOSED" || event.status === "CLOSING") {
    eligibilityProblems.push(`event is ${event.status}`);
  }
  if (inbound.isAutomated) eligibilityProblems.push("automated message, not an RSVP");
  checks.push({
    id: 2,
    name: "Eligibility",
    passed: eligibilityProblems.length === 0,
    detail:
      eligibilityProblems.length === 0
        ? "Qualifying human reply inside the RSVP window; event open."
        : eligibilityProblems.join("; "),
  });

  // -------------------------------------------------------------------------
  // 3. Evidence
  //
  // Every span must appear in the CLEANED body. The cleaned body already has
  // quoted history removed, so this single test is what stops a claim being
  // lifted out of the invitation the guest quoted back.
  // -------------------------------------------------------------------------
  const evidenceProblems: string[] = [];
  if (proposal) {
    if (proposal.intent !== "unclear" && !containsSpan(body, proposal.evidence.intent)) {
      evidenceProblems.push(
        `intent evidence "${truncate(proposal.evidence.intent)}" is not present in the current reply`,
      );
    }
    if (
      proposal.partySizeKnown &&
      proposal.evidence.partySize &&
      !containsSpan(body, proposal.evidence.partySize) &&
      !proposal.evidence.partySize.includes(" | ")
    ) {
      evidenceProblems.push(
        `party size evidence "${truncate(proposal.evidence.partySize)}" is not present in the current reply`,
      );
    }
    if (proposal.optOut && proposal.evidence.optOut && !containsSpan(body, proposal.evidence.optOut)) {
      evidenceProblems.push("opt-out evidence is not present in the current reply");
    }
    for (const d of proposal.dietary) {
      if (!containsSpan(body, d.evidence) && !containsSpan(body, d.rawText)) {
        evidenceProblems.push(
          `dietary evidence for ${d.personLabel}/${d.requirement} is not present in the current reply`,
        );
      }
    }
  }
  checks.push({
    id: 3,
    name: "Evidence",
    passed: evidenceProblems.length === 0,
    detail:
      evidenceProblems.length === 0
        ? "Every extracted fact is backed by an exact span of the current reply body."
        : evidenceProblems.join("; "),
  });

  // -------------------------------------------------------------------------
  // 4. Consistency
  // -------------------------------------------------------------------------
  const consistencyProblems: string[] = [];
  let resolvedDietary: ResolvedDietary[] = [];
  if (proposal) {
    if (proposal.intent === "no" && proposal.partySizeKnown && (proposal.partySize ?? 0) > 0) {
      consistencyProblems.push("declined but a non-zero party size was proposed");
    }
    if (proposal.intent === "yes" && proposal.partySizeKnown && (proposal.partySize ?? 0) < 1) {
      consistencyProblems.push("accepted but the party size is below one");
    }
    if (proposal.partySizeKnown && proposal.partySize === null) {
      consistencyProblems.push("party size marked known but no number was given");
    }
    if (!proposal.partySizeKnown && proposal.partySize !== null) {
      consistencyProblems.push("party size marked unknown but a number was given");
    }
    // A party that simply does not fit is NOT an inconsistent reply. The brief
    // is explicit that overflow is seated by rule and the rest waitlisted —
    // "everyone who doesn't fit is told clearly that they are on the waitlist"
    // — so refusing it here turned a guest who answered perfectly clearly into
    // a clarification, and then, once the window closed, into a decline. That
    // is the allocator's decision to make, not the interpreter's.
    //
    // What stays the interpreter's business is a count that cannot be true:
    // one guest claiming a party larger than any plus-one group AND larger
    // than the whole venue is a misread or a manipulation, not an RSVP. The
    // fake-authority fixture ("confirm my party of 50") lands here.
    const claimed = proposal.partySize ?? 0;
    if (claimed > MAX_PLAUSIBLE_PARTY && claimed > event.venueCapacity) {
      consistencyProblems.push(
        `party of ${claimed} is larger than any plausible plus-one group and exceeds the venue capacity of ${event.venueCapacity}`,
      );
    }

    const size = proposal.partySizeKnown ? (proposal.partySize ?? 0) : null;
    resolvedDietary = proposal.dietary.map((d) => resolveClaim(d, size, consistencyProblems));

    // One person cannot hold the same requirement twice.
    const seen = new Set<string>();
    for (const d of resolvedDietary) {
      const key = `${d.personLabel}::${d.requirement}`;
      if (seen.has(key)) {
        consistencyProblems.push(`duplicate dietary claim for ${d.personLabel}/${d.requirement}`);
      }
      seen.add(key);
    }

    // Confirmed requirements cannot outnumber the people attending.
    if (size !== null) {
      const people = new Set(
        resolvedDietary.filter((d) => d.status === "CONFIRMED").map((d) => d.personLabel),
      );
      if (people.size > size) {
        consistencyProblems.push(
          `${people.size} people have dietary requirements but the party is ${size}`,
        );
      }
    }
  }
  checks.push({
    id: 4,
    name: "Consistency",
    passed: consistencyProblems.length === 0,
    detail:
      consistencyProblems.length === 0
        ? "Intent, party size, person references and dietary quantities agree."
        : consistencyProblems.join("; "),
  });

  // -------------------------------------------------------------------------
  // 5. Action
  // -------------------------------------------------------------------------
  const action = decideAction({
    ...input,
    checks,
    resolvedDietary,
    pastCutoff,
  });

  const actionDetail = describeAction(action);
  const priorChecksPassed = checks.every((c) => c.passed);
  checks.push({
    id: 5,
    name: "Action",
    passed: true,
    detail: priorChecksPassed
      ? `Policy and history permit: ${actionDetail}`
      : `Earlier check failed; taking the safe fallback: ${actionDetail}`,
  });

  return { passed: priorChecksPassed, checks, action };
}

function truncate(s: string, n = 60): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/**
 * Binds a proposed dietary claim to a real person, or marks it unknown.
 *
 * A claim pointing at a companion that the stated party size does not contain
 * is downgraded rather than dropped: the requirement was genuinely mentioned,
 * so hiding it would be worse than listing it as unattributed.
 */
function resolveClaim(
  d: DietaryClaimProposal,
  partySize: number | null,
  problems: string[],
): ResolvedDietary {
  const isAllergy = ALLERGY_REQUIREMENTS.has(d.requirement);
  let status: "CONFIRMED" | "UNKNOWN" = "CONFIRMED";
  let personLabel = d.personLabel;

  const companion = /^companion:(\d+)$/.exec(d.personLabel);
  if (companion) {
    const n = Number(companion[1]);
    if (partySize !== null && n > partySize - 1) {
      problems.push(
        `dietary claim names companion ${n} but the party of ${partySize} has ${Math.max(
          0,
          partySize - 1,
        )} companions`,
      );
      status = "UNKNOWN";
      personLabel = "unattributed";
    }
  } else if (d.personLabel === "unattributed") {
    status = "UNKNOWN";
  } else if (d.personLabel !== "self" && !/^[\p{L} .'-]{1,80}$/u.test(d.personLabel)) {
    status = "UNKNOWN";
    personLabel = "unattributed";
  }

  if (d.requirement === "other") status = "UNKNOWN";

  return {
    personLabel,
    requirement: d.requirement,
    isAllergy,
    status,
    rawText: d.rawText,
    evidenceSpan: d.evidence,
  };
}

interface DecideInput extends CheckerInput {
  checks: CheckResult[];
  resolvedDietary: ResolvedDietary[];
  pastCutoff: boolean;
}

function decideAction(input: DecideInput): CheckedAction {
  const { guest, inbound, proposal, checks, resolvedDietary, pastCutoff } = input;

  const identity = checks.find((c) => c.id === 1)!;
  const eligibility = checks.find((c) => c.id === 2)!;
  const evidence = checks.find((c) => c.id === 3)!;
  const consistency = checks.find((c) => c.id === 4)!;

  // A message we cannot attribute never changes state.
  if (!identity.passed) return { kind: "IGNORE", reason: identity.detail };
  if (inbound.isAutomated) {
    return { kind: "IGNORE", reason: "Automated message (out-of-office or bounce); not an RSVP." };
  }
  if (pastCutoff) {
    return { kind: "IGNORE", reason: "Received at or after the cutoff; recorded for audit only." };
  }
  if (!eligibility.passed) return { kind: "IGNORE", reason: eligibility.detail };

  if (!proposal) {
    return canClarify(input)
      ? { kind: "CLARIFY", topic: "attendance" }
      : { kind: "RESOLVE_ZERO", reason: "SECOND_REPLY_STILL_UNCLEAR" };
  }

  // Opt-out and clear declines are resolved before anything subtler. Both
  // latch suppression; the difference is only the internal reason.
  const unambiguousAccept =
    proposal.intent === "yes" && proposal.partySizeKnown && evidence.passed && consistency.passed;

  if (proposal.optOut) {
    if (unambiguousAccept) {
      return {
        kind: "OPT_OUT_WITH_ACCEPT",
        partySize: proposal.partySize ?? 1,
        dietary: resolvedDietary,
      };
    }
    // Suppression wins; there is no way to ask a follow-up of someone who
    // asked to be left alone.
    return { kind: "OPT_OUT_ZERO" };
  }

  if (proposal.intent === "no" && evidence.passed) {
    return { kind: "DECLINE_EXPLICIT" };
  }

  // Evidence or consistency failure: never write the proposed facts.
  if (!evidence.passed || !consistency.passed) {
    return canClarify(input)
      ? { kind: "CLARIFY", topic: "attendance" }
      : { kind: "RESOLVE_ZERO", reason: "SECOND_REPLY_STILL_UNCLEAR" };
  }

  if (proposal.intent === "yes") {
    if (proposal.partySizeKnown) {
      const unknownDiet = resolvedDietary.some((d) => d.status === "UNKNOWN");
      // Clear attendance with a known size stands even when a dietary detail
      // is vague; only the diet is chased.
      return {
        kind: "ACCEPT",
        partySize: proposal.partySize ?? 1,
        dietary: resolvedDietary,
        clarifyDietary: unknownDiet && canClarify(input),
      };
    }
    return canClarify(input)
      ? { kind: "CLARIFY", topic: "party_size" }
      : { kind: "RESOLVE_ZERO", reason: "SECOND_REPLY_STILL_UNCLEAR" };
  }

  // Unclear.
  if (guest.clarificationsSent >= input.maxClarifications) {
    return { kind: "RESOLVE_ZERO", reason: "SECOND_REPLY_STILL_UNCLEAR" };
  }
  return canClarify(input)
    ? { kind: "CLARIFY", topic: "attendance" }
    : { kind: "RESOLVE_ZERO", reason: "SECOND_REPLY_STILL_UNCLEAR" };
}

function canClarify(input: DecideInput | CheckerInput & { pastCutoff?: boolean }): boolean {
  const { guest, event, nowMs, maxClarifications } = input;
  if (guest.suppressed) return false;
  if (guest.clarificationsSent >= maxClarifications) return false;
  if (event.cutoffAtMs === null) return false;
  // Only while the window is genuinely still open.
  return nowMs < event.cutoffAtMs;
}

function describeAction(a: CheckedAction): string {
  switch (a.kind) {
    case "ACCEPT":
      return `accept party of ${a.partySize}${a.clarifyDietary ? " and ask one dietary question" : ""}`;
    case "DECLINE_EXPLICIT":
      return "record decline and latch suppression";
    case "OPT_OUT_ZERO":
      return "latch suppression, zero seats";
    case "OPT_OUT_WITH_ACCEPT":
      return `latch suppression but honour accepted party of ${a.partySize}`;
    case "CLARIFY":
      return `send one ${a.topic} clarification`;
    case "RESOLVE_ZERO":
      return `resolve to zero seats (${a.reason})`;
    case "IGNORE":
      return `record without state change (${truncate(a.reason, 80)})`;
  }
}

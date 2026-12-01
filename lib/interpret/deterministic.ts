import {
  ALLERGY_REQUIREMENTS,
  emptyProposal,
  type DietaryClaimProposal,
  type DietaryRequirement,
  type InterpretationResult,
  type ReplyProposal,
} from "./schema";

/**
 * Deterministic common-pattern interpreter.
 *
 * This is the primary path: it runs before any model, needs no key and no
 * network, and handles the ordinary replies a guest list actually produces.
 * A model is consulted only for what this cannot support.
 *
 * Design rules:
 *  - Every claim carries an exact substring of the body it came from, because
 *    the checker re-verifies spans and will reject anything it cannot find.
 *  - Decline and opt-out are resolved before anything else, so a reply that
 *    mixes them with other content still suppresses correctly.
 *  - Conflicting signals produce `unclear`, never a guess. "Unclear" costs one
 *    clarification email; a wrong guess costs a wrong headcount.
 */

interface Hit {
  text: string;
  index: number;
}

function find(body: string, patterns: RegExp[]): Hit | null {
  let best: Hit | null = null;
  for (const re of patterns) {
    const rx = new RegExp(re.source, re.flags.includes("i") ? re.flags : re.flags + "i");
    const m = rx.exec(body);
    if (m && (best === null || m.index < best.index)) {
      best = { text: m[0], index: m.index };
    }
  }
  return best;
}

function findAll(body: string, re: RegExp): RegExpExecArray[] {
  const rx = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  const out: RegExpExecArray[] = [];
  let m: RegExpExecArray | null;
  while ((m = rx.exec(body)) !== null) {
    out.push(m);
    if (m.index === rx.lastIndex) rx.lastIndex++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

const OPT_OUT: RegExp[] = [
  /\bunsubscribe\b/i,
  /\bstop (emailing|e-mailing|sending|contacting|messaging)\b/i,
  /\b(please\s+)?(remove|take) me off\b/i,
  /\bdo ?n'?o?t (email|e-mail|contact|message) me\b/i,
  /\bleave me alone\b/i,
  /\bno more (emails?|messages?|reminders?)\b/i,
  /\bopt me out\b/i,
  /\bstop\s+(these|the)\s+(emails?|reminders?)\b/i,
];

const DECLINE: RegExp[] = [
  /\b(can'?t|cannot|can ?not|won'?t be able to|unable to|not able to)\s+(make it|come|attend|be there|join|participate)\b/i,
  /\b(not|won'?t be|will not be)\s+(coming|attending|joining|able to attend)\b/i,
  /\b(have to|will have to|gonna have to)\s+(miss|skip|pass on)\b/i,
  /\bgive (it|this|that) a miss\b/i,
  /\bsorry,?\s*(i\s*)?(can'?t|cannot|won'?t|wont)\b/i,
  /\b(unfortunately|regrettably|regret)[^.!?]{0,60}?\b(can'?t|cannot|unable|not able|won'?t)\b/i,
  /\bcount me out\b/i,
  /\bi (must |have to )?decline\b/i,
  /\bnot going to make it\b/i,
  /\bi'?m out\b/i,
  /\bwill be out of town\b/i,
  // Hinglish
  /\bnahi aa (paunga|paungi|sakta|sakti|raha|rahi)\b/i,
  /\bnahi aa\b/i,
  /\bmaaf k(ar|ij)\w*/i,
];

/** A leading bare "no" is a decline, unless it is negating a dietary question. */
const BARE_NO =
  /^\s*(no|nope|nah|na)\b(?!\s*[,.]?\s*(dietary|diet|allerg|restrict|problem|issue|worr|preference|special|nuts|thanks))/i;

const STRONG_ACCEPT: RegExp[] = [
  /\b(i'?ll|i will|we'?ll|we will)\s+(be there|come|attend|join|make it)\b/i,
  /\bcount me in\b/i,
  /\bsee you there\b/i,
  /\b(i'?m|i am|we'?re|we are)\s+in\b/i,
  /\bhappy to attend\b/i,
  /\b(i'?m|i am|we'?re|we are)\s+(coming|attending)\b/i,
  /\bwill attend\b/i,
  /\b(confirmed|confirming)\b/i,
  /\blooking forward to (it|the)\b/i,
  // Hinglish
  /\baa raha (hoon|hun|hu)\b/i,
  /\baa rahi (hoon|hun|hu)\b/i,
  /\b(aaunga|aaungi)\b/i,
  /\bbilkul\b/i,
  /\bzaroor\b/i,
  /\bpakka\b/i,
];

/** A leading bare affirmative. */
const BARE_YES = /^\s*(yes|yep|yeah|yup|sure|absolutely|definitely|certainly|ok|okay|haan|ha|haa|theek hai)\b/i;

const UNCLEAR: RegExp[] = [
  /\bmaybe\b/i,
  /\bnot sure\b/i,
  /\bunsure\b/i,
  /\blet me (check|see|get back|confirm)\b/i,
  /\bi'?ll (try|see|let you know)\b/i,
  /\btentative(ly)?\b/i,
  /\bpossibly\b/i,
  /\bperhaps\b/i,
  /\bdepends\b/i,
  /\bif i can\b/i,
  /\bi might\b/i,
  /\bprobably\b/i,
  /\bhope to\b/i,
  /\bshayad\b/i,
  /\bdekhte hain\b/i,
  /\bpata nahi\b/i,
  /\bconfirm later\b/i,
  /\bget back to you\b/i,
];

/**
 * Words that mean an adjacent hedge is about the count, not about attending.
 * Note the absence of a bare "count": "count me in" is an acceptance idiom,
 * not a statement about party size.
 */
const COUNT_CONTEXT =
  /\b(how many|number of|headcount|bringing|bring|guests?|plus one|companion|wife|husband|partner|spouse|friend|colleague|others?|people|\+\s*\d|seats?)\b/i;

const WORD_NUMBERS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  a: 1, an: 1, couple: 2, few: 3,
};

function parseCount(raw: string): number | null {
  const t = raw.trim().toLowerCase();
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    return n >= 0 && n <= 50 ? n : null;
  }
  return WORD_NUMBERS[t] ?? null;
}

const COMPANION_NOUN =
  /(wife|husband|partner|spouse|friend|colleague|guest|son|daughter|boyfriend|girlfriend|plus one|plus-one|\+1)/i;

// ---------------------------------------------------------------------------
// Party size
// ---------------------------------------------------------------------------

interface PartyResult {
  size: number | null;
  known: boolean;
  evidence: string;
  conflicting: boolean;
  implied: boolean;
}

/**
 * Extracts the total seats a party needs, the guest included.
 *
 * Any disagreement between two patterns yields `conflicting`, which routes to
 * a clarification rather than picking a winner — a reply that says both "2 of
 * us" and "bringing 3 friends" is exactly the case where guessing is wrong.
 */
function extractPartySize(body: string): PartyResult {
  const candidates: { total: number; evidence: string }[] = [];

  // Explicit solo.
  const solo = find(body, [
    /\bjust me\b/i,
    /\bonly me\b/i,
    /\bmyself only\b/i,
    /\bjust myself\b/i,
    /\b(i'?ll|i will) be (coming )?alone\b/i,
    /\bno (one|-one|body) else\b/i,
    /\bnot bringing (anyone|anybody)\b/i,
    /\bno plus one\b/i,
    /\bsolo\b/i,
    /\bakela\b/i,
  ]);
  if (solo) candidates.push({ total: 1, evidence: solo.text });

  // "party of N" / "table of N" / "N of us" / "we are N"
  for (const m of findAll(body, /\b(?:party|table|group)\s+of\s+(\w+)\b/i)) {
    const n = parseCount(m[1]);
    if (n !== null && n > 0) candidates.push({ total: n, evidence: m[0] });
  }
  for (const m of findAll(body, /\b(\w+)\s+of\s+us\b/i)) {
    const n = parseCount(m[1]);
    if (n !== null && n > 0) candidates.push({ total: n, evidence: m[0] });
  }
  for (const m of findAll(body, /\b(?:we(?:'| a)?re|there (?:will )?be)\s+(\w+)\s*(?:people|guests?|of us)?\b/i)) {
    const n = parseCount(m[1]);
    if (n !== null && n > 1) candidates.push({ total: n, evidence: m[0] });
  }

  // "+N" / "plus N"
  for (const m of findAll(body, /\+\s*(\d+)\b/i)) {
    const n = parseCount(m[1]);
    if (n !== null) candidates.push({ total: 1 + n, evidence: m[0] });
  }
  for (const m of findAll(body, /\bplus\s+(one|two|three|four|\d+)\b/i)) {
    const n = parseCount(m[1]);
    if (n !== null) candidates.push({ total: 1 + n, evidence: m[0] });
  }

  // "bringing N guests/people/friends"
  for (const m of findAll(
    body,
    /\b(?:bringing|bring|with|along with)\s+(\w+)\s+(?:guests?|people|friends?|colleagues?|others?)\b/i,
  )) {
    const n = parseCount(m[1]);
    if (n !== null && n > 0) candidates.push({ total: 1 + n, evidence: m[0] });
  }

  // "bringing my wife" / "me and my husband" / "with my partner"
  for (const m of findAll(
    body,
    new RegExp(
      `\\b(?:bringing|bring|with|along with|me and|myself and|and)\\s+(?:my\\s+)?${COMPANION_NOUN.source}\\b`,
      "gi",
    ),
  )) {
    candidates.push({ total: 2, evidence: m[0] });
  }
  // A bare "+1" style mention.
  for (const m of findAll(body, /\b(?:my\s+)?(?:plus one|plus-one)\b/i)) {
    candidates.push({ total: 2, evidence: m[0] });
  }

  if (candidates.length === 0) {
    return { size: null, known: false, evidence: "", conflicting: false, implied: false };
  }

  const totals = [...new Set(candidates.map((c) => c.total))];
  if (totals.length > 1) {
    return {
      size: null,
      known: false,
      evidence: candidates.map((c) => c.evidence).join(" | "),
      conflicting: true,
      implied: false,
    };
  }

  return {
    size: totals[0],
    known: true,
    evidence: candidates[0].evidence,
    conflicting: false,
    implied: false,
  };
}

// ---------------------------------------------------------------------------
// Dietary
// ---------------------------------------------------------------------------

const DIET_PATTERNS: { requirement: DietaryRequirement; re: RegExp }[] = [
  { requirement: "vegan", re: /\bvegan\b/i },
  { requirement: "jain", re: /\bjain\b/i },
  { requirement: "halal", re: /\bhalal\b/i },
  { requirement: "kosher", re: /\bkosher\b/i },
  { requirement: "nut_allergy", re: /\b(?:nut|peanut)\s*allerg\w*|\ballergic to (?:nuts|peanuts)\b|\bno nuts\b/i },
  { requirement: "shellfish_allergy", re: /\b(?:shellfish|prawn|shrimp)\s*allerg\w*|\ballergic to (?:shellfish|prawns|shrimp)\b/i },
  { requirement: "gluten_free", re: /\bgluten[-\s]?free\b|\bno gluten\b|\b(?:coe|ce)liac\b/i },
  { requirement: "dairy_free", re: /\bdairy[-\s]?free\b|\blactose[-\s]?(?:free|intolerant)\b|\bno dairy\b/i },
  { requirement: "egg_free", re: /\begg[-\s]?free\b|\beggless\b|\bno eggs?\b/i },
  { requirement: "no_pork", re: /\bno pork\b|\bdon'?t eat pork\b/i },
  { requirement: "no_beef", re: /\bno beef\b|\bdon'?t eat beef\b/i },
  { requirement: "diabetic", re: /\bdiabetic\b/i },
  // Last: "veg"/"vegetarian" would otherwise swallow "vegan".
  { requirement: "vegetarian", re: /\b(?:pure\s+)?veg(?:etarian)?\b/i },
];

/** Explicit statements that there is nothing to record. */
const NO_DIET =
  /\bno (?:dietary|diet|food|special)\s*(?:requirements?|restrictions?|needs?|preferences?|issues?)\b|\bno allergies\b|\bnothing special\b|\bno restrictions?\b|\bnothing to (?:note|declare)\b|\beat anything\b|\bno preferences?\b/i;

/** A dietary matter is mentioned but not identified. */
const VAGUE_DIET =
  /\b(?:dietary|diet)\s*(?:requirements?|restrictions?|needs?|preferences?)\b|\ballerg(?:y|ies|ic)\b|\bintoleran\w+\b|\bcan'?t eat\b/i;

function attributePerson(body: string, index: number, partySize: number | null): string {
  // Look back far enough to catch "my wife is vegetarian" and
  // "she is vegetarian" after a companion was introduced.
  const windowStart = Math.max(0, index - 70);
  const before = body.slice(windowStart, index);

  if (new RegExp(`(?:my|his|her|their)\\s+${COMPANION_NOUN.source}`, "i").test(before)) {
    return "companion:1";
  }
  if (/\b(?:she|he|they)\s+(?:is|are|has|have|'s|'re)\b/i.test(before) && partySize && partySize > 1) {
    return "companion:1";
  }
  if (/\b(?:one of (?:us|them)|my guest|the other)\b/i.test(before)) return "companion:1";
  if (/\b(?:i|i'?m|i am|my|me|myself)\b/i.test(before)) return "self";

  // Nothing points elsewhere and the guest is coming alone: it is theirs.
  if (partySize === 1) return "self";
  return "unattributed";
}

function extractDietary(
  body: string,
  partySize: number | null,
): { claims: DietaryClaimProposal[]; vague: boolean } {
  if (NO_DIET.test(body)) return { claims: [], vague: false };

  const claims: DietaryClaimProposal[] = [];
  const consumed: [number, number][] = [];

  for (const { requirement, re } of DIET_PATTERNS) {
    for (const m of findAll(body, re)) {
      // "vegan" must not also register as "vegetarian".
      if (consumed.some(([s, e]) => m.index < e && m.index + m[0].length > s)) continue;

      // "non-veg" is the opposite of a vegetarian requirement.
      const prefix = body.slice(Math.max(0, m.index - 12), m.index).toLowerCase();
      if (/\b(?:non[-\s]?|not\s+)$/.test(prefix)) continue;

      consumed.push([m.index, m.index + m[0].length]);
      // Evidence is the whole sentence the requirement sits in, so a reviewer
      // can see the attribution ("she's vegetarian"), not just the word.
      const sentenceStart = Math.max(0, body.lastIndexOf(".", m.index) + 1);
      const rest = body.slice(m.index).search(/[.!?\n]/);
      const sentenceEnd = rest === -1 ? body.length : m.index + rest + 1;

      claims.push({
        personLabel: attributePerson(body, m.index, partySize),
        requirement,
        rawText: m[0],
        evidence: body.slice(sentenceStart, sentenceEnd).trim() || m[0],
      });
    }
  }

  const vague = claims.length === 0 && VAGUE_DIET.test(body);

  // A requirement that was clearly mentioned but not identified is carried as
  // an explicit UNKNOWN claim rather than dropped. The checker needs to see it
  // to keep the attendance and ask one dietary question; a silent omission
  // would lose a real requirement.
  if (vague) {
    const m = new RegExp(VAGUE_DIET.source, "i").exec(body);
    if (m) {
      const sentenceStart = Math.max(0, body.lastIndexOf(".", m.index) + 1);
      const rest = body.slice(m.index).search(/[.!?\n]/);
      const sentenceEnd = rest === -1 ? body.length : m.index + rest + 1;
      claims.push({
        personLabel: "unattributed",
        requirement: "other",
        rawText: m[0],
        evidence: body.slice(sentenceStart, sentenceEnd).trim() || m[0],
      });
    }
  }

  return { claims, vague };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface DeterministicOptions {
  /**
   * When a clear acceptance says nothing at all about companions, read it as
   * the guest alone. The invitation explicitly asks whether they are bringing
   * anyone, so silence on that question is an answer in context, and the
   * alternative is a clarification email to everyone who writes "yes".
   * Recorded as `implied` so the desk can show it as inferred, not stated.
   */
  impliedSoloOnBareYes: boolean;
}

export const DEFAULT_DETERMINISTIC_OPTIONS: DeterministicOptions = {
  impliedSoloOnBareYes: true,
};

export function interpretDeterministic(
  body: string,
  options: DeterministicOptions = DEFAULT_DETERMINISTIC_OPTIONS,
): InterpretationResult {
  const proposal: ReplyProposal = emptyProposal();
  const text = body.trim();

  if (text === "") {
    return {
      proposal: null,
      source: "deterministic",
      supported: false,
      fallbackReason: "empty_body",
    };
  }

  // --- opt-out -------------------------------------------------------------
  const optOutHit = find(text, OPT_OUT);
  if (optOutHit) {
    proposal.optOut = true;
    proposal.evidence.optOut = optOutHit.text;
  }

  // --- intent --------------------------------------------------------------
  const declineHit = find(text, DECLINE) ?? (BARE_NO.test(text) ? { text: BARE_NO.exec(text)![0].trim(), index: 0 } : null);
  const strongAcceptHit = find(text, STRONG_ACCEPT);
  const bareYesMatch = BARE_YES.exec(text);
  const bareYesHit: Hit | null = bareYesMatch ? { text: bareYesMatch[0].trim(), index: 0 } : null;
  const acceptHit = strongAcceptHit ?? bareYesHit;

  // Hedges that sit next to count words are about the party, not attendance.
  const unclearHits = UNCLEAR.map((re) => {
    const rx = new RegExp(re.source, "i");
    const m = rx.exec(text);
    return m ? { text: m[0], index: m.index } : null;
  }).filter((h): h is Hit => h !== null);

  const attendanceHedges = unclearHits.filter((h) => {
    const after = text.slice(h.index, h.index + 60);
    const before = text.slice(Math.max(0, h.index - 40), h.index);
    return !COUNT_CONTEXT.test(after) && !COUNT_CONTEXT.test(before);
  });

  let conflicting = false;

  if (declineHit && acceptHit) {
    // Mixed intent. Safe fallback is a clarification, not a coin flip.
    conflicting = true;
    proposal.intent = "unclear";
    proposal.evidence.intent = `${acceptHit.text} / ${declineHit.text}`;
  } else if (declineHit) {
    proposal.intent = "no";
    proposal.evidence.intent = declineHit.text;
  } else if (attendanceHedges.length > 0 && !strongAcceptHit) {
    proposal.intent = "unclear";
    proposal.evidence.intent = attendanceHedges[0].text;
  } else if (acceptHit) {
    proposal.intent = "yes";
    proposal.evidence.intent = acceptHit.text;
  } else {
    proposal.intent = "unclear";
    proposal.evidence.intent = "";
  }

  // --- party size ----------------------------------------------------------
  const party = extractPartySize(text);

  // Stating who is coming is itself an acceptance: "Just me" and "2 of us"
  // answer the invitation even without an explicit yes. Only applied when no
  // decline and no attendance hedge already settled the intent.
  if (
    proposal.intent === "unclear" &&
    !declineHit &&
    attendanceHedges.length === 0 &&
    party.known &&
    party.size !== null &&
    party.size > 0
  ) {
    proposal.intent = "yes";
    proposal.evidence.intent = party.evidence;
  }
  if (proposal.intent === "no") {
    proposal.partySize = 0;
    proposal.partySizeKnown = true;
  } else if (party.known && party.size !== null) {
    proposal.partySize = party.size;
    proposal.partySizeKnown = true;
    proposal.evidence.partySize = party.evidence;
  } else if (
    proposal.intent === "yes" &&
    !party.conflicting &&
    options.impliedSoloOnBareYes &&
    !COUNT_CONTEXT.test(text)
  ) {
    proposal.partySize = 1;
    proposal.partySizeKnown = true;
    proposal.evidence.partySize = acceptHit?.text ?? "";
    proposal.notes = "Party size implied: the reply accepts and mentions no companions.";
  } else {
    proposal.partySize = null;
    proposal.partySizeKnown = false;
    if (party.conflicting) {
      proposal.evidence.partySize = party.evidence;
      proposal.notes = "Conflicting party sizes in the same reply.";
    }
  }

  // --- dietary -------------------------------------------------------------
  const { claims, vague } = extractDietary(text, proposal.partySizeKnown ? proposal.partySize : null);
  proposal.dietary = claims;
  if (vague) {
    proposal.notes = [proposal.notes, "Dietary requirement mentioned but not identified."]
      .filter(Boolean)
      .join(" ");
  }

  // --- can this interpreter stand behind the answer? -----------------------
  let supported = true;
  let fallbackReason: string | undefined;

  if (conflicting) {
    supported = false;
    fallbackReason = "conflicting_intent";
  } else if (party.conflicting) {
    supported = false;
    fallbackReason = "conflicting_party_size";
  } else if (proposal.intent === "unclear" && proposal.evidence.intent === "" && !proposal.optOut) {
    // Nothing matched at all: let a model try before giving up.
    supported = false;
    fallbackReason = "no_pattern_matched";
  } else if (proposal.intent === "yes" && !proposal.partySizeKnown && !party.conflicting) {
    supported = false;
    fallbackReason = "party_size_unresolved";
  } else if (vague) {
    supported = false;
    fallbackReason = "dietary_unidentified";
  }

  return { proposal, source: "deterministic", supported, fallbackReason };
}

export function isAllergy(requirement: string): boolean {
  return ALLERGY_REQUIREMENTS.has(requirement);
}

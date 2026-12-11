/**
 * Turns a raw inbound email into the text the interpreter is allowed to see.
 *
 * Two jobs, both security-relevant:
 *  1. Remove quoted history, HTML noise and signatures, so the interpreter
 *     reasons about what the guest wrote *now*. Evidence lifted from a quoted
 *     invitation is one of the specific failure modes the brief calls out.
 *  2. Classify automated mail (out-of-office, bounces) before anything treats
 *     it as an RSVP.
 *
 * The stripping is deliberately conservative. Over-stripping risks deleting
 * the guest's actual answer, which is a worse failure than leaving a stray
 * sign-off in the text.
 */

export interface RawInbound {
  from: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const BLOCK_TAGS = /<\/?(p|div|br|tr|li|h[1-6]|table|blockquote)[^>]*>/gi;

export function htmlToText(html: string): string {
  return html
    // Anything inside these never represents a guest's words.
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    // Outlook and Gmail both mark quoted history with these.
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, " ")
    .replace(/<div[^>]*class="[^"]*gmail_quote[^"]*"[\s\S]*?<\/div>/gi, " ")
    .replace(BLOCK_TAGS, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&[a-z]+;/gi, " ");
}

// ---------------------------------------------------------------------------
// Quoted history
// ---------------------------------------------------------------------------

/** Markers after which everything is previous correspondence, not this reply. */
const HISTORY_MARKERS: RegExp[] = [
  /^-{2,}\s*original message\s*-{2,}/i,
  /^_{10,}$/,
  /^-{10,}$/,
  /^begin forwarded message:/i,
  /^on .{3,120}\b(wrote|sent):?\s*$/i,
  /^on .{3,200}\bwrote:/i,
  /^from:\s*.+$/i,
  /^sent:\s*.+$/i,
  /^\s*at .{3,80} wrote:\s*$/i,
];

export function stripQuotedHistory(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (HISTORY_MARKERS.some((re) => re.test(trimmed))) break;

    // A run of quote-marked lines ends the live reply in practice; a single
    // stray ">" does not, so only drop the quoted lines themselves.
    if (/^\s*>/.test(line)) continue;

    kept.push(line);
  }

  return kept.join("\n");
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

const SIGNATURE_MARKERS: RegExp[] = [
  /^--\s*$/,
  /^sent from my (iphone|ipad|android|samsung|mobile|phone)\b/i,
  /^get outlook for (ios|android)\b/i,
  /^this (e-?mail|message) (and any attachments )?(is|are) confidential/i,
  /^disclaimer:/i,
];

export function stripSignature(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (SIGNATURE_MARKERS.some((re) => re.test(lines[i].trim()))) {
      return lines.slice(0, i).join("\n");
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function cleanBody(input: { text?: string; html?: string }): string {
  const base = input.text && input.text.trim() !== "" ? input.text : htmlToText(input.html ?? "");
  const withoutHistory = stripQuotedHistory(base);
  const withoutSignature = stripSignature(withoutHistory);
  return withoutSignature
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The full body with history intact, for the "quoted text" checker test. */
export function fullBodyText(input: { text?: string; html?: string }): string {
  const base = input.text && input.text.trim() !== "" ? input.text : htmlToText(input.html ?? "");
  return base.replace(/[ \t]+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Automated mail
// ---------------------------------------------------------------------------

export type AutomatedKind = "out_of_office" | "bounce" | "auto_reply" | null;

export interface AutomatedVerdict {
  isAutomated: boolean;
  kind: AutomatedKind;
  reason: string | null;
}

const BOUNCE_SUBJECT =
  /^(undeliverable|undelivered mail|delivery status notification|mail delivery (failed|subsystem)|returned mail|failure notice)/i;
const OOO_SUBJECT = /^(auto(matic)?[\s-]?reply|automatic response|out of (the )?office|ooo\b)/i;
const BOUNCE_SENDER = /^(mailer-daemon|postmaster|no-?reply|donotreply)@/i;
const OOO_BODY =
  /\b(i am|i'm|we are|we're) (currently )?(out of (the )?office|on (annual )?leave|away from my desk)\b|\bthis is an automated\b|\bautomatic reply\b/i;

export function detectAutomated(input: RawInbound, cleaned: string): AutomatedVerdict {
  const headers = Object.fromEntries(
    Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );

  const autoSubmitted = headers["auto-submitted"];
  if (autoSubmitted && autoSubmitted.toLowerCase() !== "no") {
    return {
      isAutomated: true,
      kind: "auto_reply",
      reason: `Auto-Submitted: ${autoSubmitted}`,
    };
  }
  for (const h of ["x-autoreply", "x-autorespond", "x-auto-response-suppress"]) {
    if (headers[h]) return { isAutomated: true, kind: "auto_reply", reason: `${h} header present` };
  }
  const precedence = (headers["precedence"] ?? "").toLowerCase();
  if (["auto_reply", "bulk", "junk", "list"].includes(precedence)) {
    return { isAutomated: true, kind: "auto_reply", reason: `Precedence: ${precedence}` };
  }

  if (BOUNCE_SUBJECT.test(input.subject.trim())) {
    return { isAutomated: true, kind: "bounce", reason: "Bounce subject line" };
  }
  if (BOUNCE_SENDER.test(input.from.trim())) {
    return { isAutomated: true, kind: "bounce", reason: `Automated sender ${input.from}` };
  }
  if (OOO_SUBJECT.test(input.subject.trim())) {
    return { isAutomated: true, kind: "out_of_office", reason: "Out-of-office subject line" };
  }
  if (OOO_BODY.test(cleaned)) {
    return { isAutomated: true, kind: "out_of_office", reason: "Out-of-office phrasing in body" };
  }

  return { isAutomated: false, kind: null, reason: null };
}

/**
 * Pulls the event id out of a subject line.
 *
 * Outbound subjects start with `[EV-01]`, but a reply almost never does: mail
 * clients prepend "Re:", and a forwarded thread "Fwd:", sometimes more than
 * once and sometimes both. Anchoring on `^\[` meant this matched the mail the
 * system sent and essentially nothing a guest ever sent back.
 */
export function extractEventIdFromSubject(subject: string): string | null {
  const m = /^(?:\s*(?:re|fwd|fw|aw|sv)\s*:\s*)*\[([^\]]{1,64})\]/i.exec(subject);
  return m ? m[1].trim() || null : null;
}

/** Pulls `rsvp+<token>@domain` out of a recipient address. */
export function extractToken(toAddress: string): string | null {
  const m = /\+([A-Za-z0-9_-]{8,})@/.exec(toAddress);
  return m ? m[1] : null;
}

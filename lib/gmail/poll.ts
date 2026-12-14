/**
 * Reads replies out of the connected Gmail mailbox.
 *
 * This is the half that usually needs a domain. A provider webhook wants MX
 * records pointing at it; polling the host's own mailbox wants nothing. The
 * cost is latency — a reply is seen on the next tick rather than the instant
 * it lands — which is immaterial against reminder gaps measured in minutes.
 *
 * Every message is handed to the same `ingestInbound` the webhook path uses,
 * so interpretation, the five checks, dedupe and state changes are identical
 * no matter how the reply arrived. Only the envelope is built differently.
 */

import { getConfig } from "../config";
import type { Db } from "../db/driver";
import { extractEventIdFromSubject } from "../interpret/normalize";
import { ingestInbound } from "../workflow/inbound";
import { bodyParts, getFull, header, listRecent, type GMessage } from "./api";
import { baseAddress, getGmailAccount } from "./oauth";

const TOKEN_RE = /\+([A-Za-z0-9_-]{8,})@/;
const ADDRESS_RE = /[^\s<>,;"']+@[^\s<>,;"']+/g;

export interface PollSummary {
  scanned: number;
  applied: number;
  ignored: number;
  duplicate: number;
  unmatched: number;
  /** Why nothing was polled, when that is the case. */
  skipped?: string;
}

/** `Neha Joshi <neha@example.com>` -> `neha@example.com`. */
export function bareEmail(value: string): string {
  if (!value) return "";
  const angle = /<([^>]+)>/.exec(value);
  return (angle ? angle[1] : value).trim().toLowerCase();
}

/**
 * Finds a reply address belonging to the connected mailbox.
 *
 * The base-address comparison matters: a guest's own address could contain a
 * plus tag, and routing on the token alone would let an unrelated message
 * claim a guest's identity. The alias only counts when it is genuinely an
 * alias of the mailbox this app is reading.
 */
export function matchAlias(addressHeaders: string, mailbox: string): string | null {
  const wanted = baseAddress(mailbox);
  for (const addr of addressHeaders.match(ADDRESS_RE) ?? []) {
    // Strip the delimiters but keep the original case. Reply tokens are
    // case-sensitive (`ULT7kTSuJo0G5d1SqtbmhVry`), so lowercasing the address
    // here hands the ingest a token that can never be found, and every
    // genuine guest reply is filed as unknown_recipient. Comparison is still
    // case-insensitive: baseAddress lowercases its own operands.
    const clean = addr.replace(/^[<"']+|[>"',;]+$/g, "");
    if (TOKEN_RE.test(clean) && baseAddress(clean) === wanted) return clean;
  }
  return null;
}

/** A plain reply whose plus address a mail client stripped. */
function looksLikeReply(subject: string): boolean {
  return Boolean(extractEventIdFromSubject(subject)) && /^\s*(re|aw|sv|fwd?)\s*:/i.test(subject);
}

export async function pollGmailReplies(db: Db, opts: { max?: number } = {}): Promise<PollSummary> {
  const empty: PollSummary = { scanned: 0, applied: 0, ignored: 0, duplicate: 0, unmatched: 0 };
  const config = getConfig();
  if (config.mailTransport !== "gmail") return { ...empty, skipped: "Gmail transport is not active." };

  const acc = await getGmailAccount(db);
  if (!acc) return { ...empty, skipped: "No Gmail mailbox is connected." };

  const recent = await listRecent(acc, opts.max ?? 40);
  const summary: PollSummary = { ...empty };

  // Oldest first, so two replies in one thread are applied in the order the
  // guest actually sent them.
  for (const meta of [...recent].reverse()) {
    const addressHeaders = ["To", "Cc", "Delivered-To"].map((h) => header(meta, h)).join(", ");
    const subject = header(meta, "Subject");
    const alias = matchAlias(addressHeaders, acc.email);
    if (!alias && !looksLikeReply(subject)) continue;

    summary.scanned += 1;
    const full: GMessage = await getFull(acc, meta.id);
    const { text, html } = bodyParts(full);

    const result = await ingestInbound(db, {
      from: bareEmail(header(full, "From")),
      // The alias carries the reply token; without one the subject-plus-sender
      // fallback inside ingestInbound does the matching.
      to: alias ?? bareEmail(header(full, "To")),
      subject: header(full, "Subject"),
      text,
      html,
      // Not a webhook signature: this message was read directly from Google
      // over an authenticated TLS connection, which is a stronger guarantee
      // than verifying a signature on an unauthenticated POST.
      signatureVerified: true,
      providerMessageId: `gmail:${full.id}`,
    });

    summary[result.status] += 1;
  }

  return summary;
}

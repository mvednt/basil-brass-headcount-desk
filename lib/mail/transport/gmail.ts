/**
 * Sends through the host's connected Gmail mailbox.
 *
 * Two things this transport does that the others do not:
 *
 * 1. It overrides the From address. Gmail will only send as the authenticated
 *    mailbox, so honouring BB_MAIL_FROM here would produce a 400 on every
 *    message. The configured value becomes the display name instead.
 *
 * 2. It rewrites the reply address onto the connected mailbox. The dispatcher
 *    builds `rsvp+<token>@<BB_REPLY_DOMAIN>`, which is right for a provider
 *    with inbound routing and useless here. The token is what matters, so it
 *    is lifted out and re-attached to the host's own address as a plus alias
 *    that Gmail delivers without any DNS at all.
 */

import { getDb } from "../../db";
import { buildMime, GmailApiError, sendRaw } from "../../gmail/api";
import { accessToken, getGmailAccount, plusAlias, type GmailAccount } from "../../gmail/oauth";
import type { MailTransport, OutgoingMessage, SendResult } from "./types";

/** Same shape the dispatcher and the inbound parser agree on. */
const TOKEN_RE = /\+([A-Za-z0-9_-]{8,})@/;

export class GmailTransport implements MailTransport {
  readonly kind = "gmail" as const;

  constructor(private readonly fromName?: string) {}

  private async account(): Promise<GmailAccount | null> {
    return getGmailAccount(await getDb());
  }

  async send(msg: OutgoingMessage): Promise<SendResult> {
    const acc = await this.account();
    if (!acc) {
      // Retryable on purpose: the host may connect the mailbox a minute from
      // now, and these invites should then go out rather than stay failed.
      return {
        ok: false,
        retryable: true,
        error: "No Gmail mailbox is connected. Connect one on the Settings page.",
      };
    }

    const token = msg.replyTo ? TOKEN_RE.exec(msg.replyTo)?.[1] : undefined;
    const mime = buildMime({
      fromEmail: acc.email,
      fromName: this.fromName,
      to: msg.to,
      subject: msg.subject,
      body: msg.body,
      replyTo: token ? plusAlias(acc.email, token) : undefined,
    });

    try {
      const sent = await sendRaw(acc, mime);
      return { ok: true, providerMessageId: sent.id, retryable: false };
    } catch (err) {
      if (err instanceof GmailApiError) {
        // 429 and 5xx are Google asking us to come back later.
        if (err.status === 429 || err.status >= 500) {
          return { ok: false, retryable: true, error: err.message };
        }
        // 400 on a send is almost always an address Gmail will not accept.
        if (err.status === 400) {
          return { ok: false, retryable: false, hardBounce: true, error: err.message };
        }
        // 401/403: consent withdrawn or scope missing. Retrying cannot fix it.
        return { ok: false, retryable: false, error: err.message };
      }
      // No HTTP status means the request never completed. Gmail's send API has
      // no idempotency key, so a blind retry here risks a duplicate invitation;
      // the dispatcher parks these for a human instead.
      return {
        ok: false,
        retryable: false,
        ambiguous: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async verify(): Promise<{ ok: boolean; error?: string }> {
    const acc = await this.account();
    if (!acc) return { ok: false, error: "No Gmail mailbox is connected." };
    try {
      await accessToken(acc);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

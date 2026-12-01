import type { MailTransport, OutgoingMessage, SendResult } from "./types";

/**
 * Resend adapter.
 *
 * Send idempotency uses the documented `Idempotency-Key` header, so a retry
 * inside Resend's documented window returns the original message rather than
 * sending twice:
 *   https://resend.com/docs/dashboard/emails/idempotency-keys
 *
 * Inbound replies arrive at the signed webhook verified in
 * app/api/inbound/route.ts:
 *   https://resend.com/docs/dashboard/receiving/introduction
 */
export class ResendTransport implements MailTransport {
  readonly kind = "resend" as const;

  constructor(
    private readonly opts: { apiKey: string; timeoutMs?: number; baseUrl?: string },
  ) {}

  async send(msg: OutgoingMessage): Promise<SendResult> {
    const controller = new AbortController();
    const timeoutMs = this.opts.timeoutMs ?? 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${this.opts.baseUrl ?? "https://api.resend.com"}/emails`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.opts.apiKey}`,
          "Idempotency-Key": msg.idempotencyKey,
        },
        body: JSON.stringify({
          from: msg.from,
          to: [msg.to],
          subject: msg.subject,
          text: msg.body,
          ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
        }),
      });

      if (res.status === 429) {
        return { ok: false, error: "Rate limited by Resend", retryable: true };
      }
      if (res.status >= 500) {
        return { ok: false, error: `Resend error ${res.status}`, retryable: true };
      }
      if (!res.ok) {
        const detail = await safeText(res);
        const hardBounce = res.status === 422 || /invalid.*(email|recipient)/i.test(detail);
        return {
          ok: false,
          error: `Resend rejected the message (${res.status}): ${detail.slice(0, 200)}`,
          retryable: false,
          hardBounce,
        };
      }

      const json = (await res.json()) as { id?: string };
      return { ok: true, providerMessageId: json.id, retryable: false };
    } catch (err) {
      const aborted = err instanceof Error && err.name === "AbortError";
      // A timeout after the request was already on the wire is genuinely
      // ambiguous: the message may have been accepted. Parked, not resent.
      return {
        ok: false,
        error: aborted
          ? `No response from Resend within ${timeoutMs}ms; delivery state unknown`
          : `Network error contacting Resend: ${err instanceof Error ? err.message : "unknown"}`,
        retryable: !aborted,
        ambiguous: aborted,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async verify(): Promise<{ ok: boolean; error?: string }> {
    if (!this.opts.apiKey.startsWith("re_")) {
      return { ok: false, error: 'Resend API keys start with "re_".' };
    }
    return { ok: true };
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

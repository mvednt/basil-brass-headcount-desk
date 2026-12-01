import type { MailTransport, OutgoingMessage, SendResult } from "./types";

/**
 * SMTP adapter, primarily for local capture with Mailpit:
 *   docker run -p 1025:1025 -p 8025:8025 axllent/mailpit
 *
 * SMTP has no idempotency primitive, so the send claim in the outbox is the
 * only duplicate protection here. Nothing in this path promises exactly-once
 * delivery, and the dispatcher treats an unanswered send as ambiguous rather
 * than retrying it blindly.
 *
 * Note for deployment: Vercel's serverless runtime blocks most outbound SMTP
 * ports, so this transport is for local use. Use Resend in deployment.
 */
export class SmtpTransport implements MailTransport {
  readonly kind = "smtp" as const;

  constructor(
    private readonly opts: {
      host: string;
      port: number;
      user?: string;
      pass?: string;
      secure: boolean;
    },
  ) {}

  private async transporter() {
    const nodemailer = await import("nodemailer");
    return nodemailer.createTransport({
      host: this.opts.host,
      port: this.opts.port,
      secure: this.opts.secure,
      auth: this.opts.user ? { user: this.opts.user, pass: this.opts.pass ?? "" } : undefined,
      // Mailpit presents a self-signed certificate.
      tls: { rejectUnauthorized: false },
    });
  }

  async send(msg: OutgoingMessage): Promise<SendResult> {
    try {
      const tx = await this.transporter();
      const info = await tx.sendMail({
        from: msg.from,
        to: msg.to,
        subject: msg.subject,
        text: msg.body,
        replyTo: msg.replyTo,
        headers: { "X-Idempotency-Key": msg.idempotencyKey },
      });
      return { ok: true, providerMessageId: info.messageId, retryable: false };
    } catch (err) {
      const e = err as { responseCode?: number; message?: string; code?: string };
      const code = e.responseCode ?? 0;
      // 5xx at the SMTP level is a permanent rejection of this recipient.
      const hardBounce = code >= 500 && code < 600;
      const retryable = !hardBounce && (code >= 400 || e.code === "ECONNREFUSED" || e.code === "ETIMEDOUT");
      return {
        ok: false,
        error: `SMTP error${code ? ` ${code}` : ""}: ${e.message ?? "unknown"}`,
        retryable,
        hardBounce,
      };
    }
  }

  async verify(): Promise<{ ok: boolean; error?: string }> {
    try {
      const tx = await this.transporter();
      await tx.verify();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: `Could not reach SMTP server at ${this.opts.host}:${this.opts.port}: ${
          err instanceof Error ? err.message : "unknown"
        }`,
      };
    }
  }
}

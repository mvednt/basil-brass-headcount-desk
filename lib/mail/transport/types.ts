export interface OutgoingMessage {
  from: string;
  to: string;
  subject: string;
  body: string;
  /**
   * Passed to providers that honour it, so a retry inside the provider's
   * documented window cannot produce a duplicate delivery.
   */
  idempotencyKey: string;
  /** Per-guest reply address, when the transport supports inbound routing. */
  replyTo?: string;
}

export interface SendResult {
  ok: boolean;
  providerMessageId?: string;
  error?: string;
  /** Transient (throttle, 5xx, network): safe to retry with backoff. */
  retryable: boolean;
  /**
   * The provider may or may not have accepted the message, and the retry would
   * fall outside the window in which its idempotency key is honoured. The
   * dispatcher parks these for reconciliation instead of resending — nothing
   * here promises exactly-once delivery.
   */
  ambiguous?: boolean;
  /** Permanent rejection of the address. Triggers bounce handling. */
  hardBounce?: boolean;
}

export interface MailTransport {
  readonly kind: "simulated" | "smtp" | "resend" | "gmail";
  send(msg: OutgoingMessage): Promise<SendResult>;
  /** Called once at startup so a misconfiguration surfaces before a launch. */
  verify?(): Promise<{ ok: boolean; error?: string }>;
}

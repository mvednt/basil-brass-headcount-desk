import { newId } from "../../ids";
import type { MailTransport, OutgoingMessage, SendResult } from "./types";

/**
 * Keyless default.
 *
 * There is no separate "fake mailbox" store: the outbox table IS the simulated
 * mailbox, rendered by the same templates and dispatched through the same
 * code path as a real transport. That is what makes the simulation worth
 * trusting as a demo — the only thing that differs is the last hop.
 *
 * Nothing here opens a socket, so no real email can leave this mode.
 */
export class SimulatedTransport implements MailTransport {
  readonly kind = "simulated" as const;

  /** Optional fault injection, used by the provider-outage test. */
  constructor(
    private readonly faults: {
      failFor?: (msg: OutgoingMessage) => SendResult | null;
    } = {},
  ) {}

  async send(msg: OutgoingMessage): Promise<SendResult> {
    const injected = this.faults.failFor?.(msg);
    if (injected) return injected;
    return { ok: true, providerMessageId: `sim-${newId()}`, retryable: false };
  }

  async verify(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
}

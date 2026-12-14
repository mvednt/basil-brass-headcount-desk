import { getConfig, type AppConfig } from "../../config";
import { GmailTransport } from "./gmail";
import { ResendTransport } from "./resend";
import { SimulatedTransport } from "./simulated";
import { SmtpTransport } from "./smtp";
import type { MailTransport } from "./types";

export type { MailTransport, OutgoingMessage, SendResult } from "./types";
export { SimulatedTransport } from "./simulated";
export { ResendTransport } from "./resend";
export { GmailTransport } from "./gmail";
export { SmtpTransport } from "./smtp";

/**
 * Builds the transport named by configuration.
 *
 * Config resolution has already downgraded an unusable real transport to
 * simulated and recorded the reason in `config.problems`, which the UI shows.
 * The important property is that the choice is made once, from configuration,
 * and never switched part-way through an event.
 */
export function createTransport(config: AppConfig = getConfig()): MailTransport {
  switch (config.mailTransport) {
    case "gmail":
      return new GmailTransport(config.mailFromName);
    case "resend":
      return new ResendTransport({ apiKey: config.resend!.apiKey });
    case "smtp":
      return new SmtpTransport(config.smtp!);
    case "simulated":
    default:
      return new SimulatedTransport();
  }
}

type TransportGlobal = { __bbTransport?: MailTransport };

export function getTransport(): MailTransport {
  const g = globalThis as TransportGlobal;
  if (!g.__bbTransport) g.__bbTransport = createTransport();
  return g.__bbTransport;
}

/** Tests swap in a fault-injecting transport. */
export function setTransport(t: MailTransport | null): void {
  (globalThis as TransportGlobal).__bbTransport = t ?? undefined;
}

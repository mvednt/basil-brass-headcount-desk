import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Inbound webhook signature verification (Svix scheme, as used by Resend).
 *
 * An unverified inbound message is never treated as an RSVP. It is still
 * recorded, so an attempt to inject a reply is visible on the exceptions tab
 * rather than silently dropped.
 *
 * https://resend.com/docs/dashboard/receiving/introduction
 */

export interface SignatureHeaders {
  id?: string | null;
  timestamp?: string | null;
  signature?: string | null;
}

export interface VerifyResult {
  verified: boolean;
  reason?: string;
}

const TOLERANCE_SECONDS = 5 * 60;

export function verifyInboundSignature(
  rawBody: string,
  headers: SignatureHeaders,
  secret: string,
  nowMs: number = Date.now(),
): VerifyResult {
  if (!secret) return { verified: false, reason: "No inbound signing secret configured." };
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) {
    return { verified: false, reason: "Missing svix-id, svix-timestamp or svix-signature header." };
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { verified: false, reason: "Malformed svix-timestamp." };
  // Replay window. An old-but-valid signature must not be accepted forever.
  if (Math.abs(nowMs / 1000 - ts) > TOLERANCE_SECONDS) {
    return { verified: false, reason: "Signature timestamp outside the tolerance window." };
  }

  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64");

  // The header may carry several space-separated "v1,<sig>" values.
  const candidates = signature
    .split(" ")
    .map((part) => part.split(",").pop() ?? "")
    .filter(Boolean);

  for (const candidate of candidates) {
    const a = Buffer.from(candidate, "base64");
    const b = Buffer.from(expected, "base64");
    if (a.length === b.length && timingSafeEqual(a, b)) return { verified: true };
  }

  return { verified: false, reason: "No signature matched." };
}

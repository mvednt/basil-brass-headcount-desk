import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { fail, ok, serverError } from "@/lib/api";
import { verifyInboundSignature } from "@/lib/inbound/verify";
import { ingestInbound } from "@/lib/workflow/inbound";
import { tick } from "@/lib/workflow/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Inbound replies.
 *
 * One entry point for both the simulated composer and a real provider
 * webhook, so the demo exercises the same matching, deduplication, cleaning,
 * interpretation and checking path that production would.
 *
 * Signature policy:
 *  - Simulated transport: authenticated by construction (the message was
 *    created inside this process by the demo composer).
 *  - Real transport: the Svix signature must verify. An unverified message is
 *    still recorded, so an injection attempt is visible rather than silent,
 *    but it is never treated as an RSVP.
 */
export async function POST(request: Request) {
  try {
    const config = getConfig();
    const raw = await request.text();

    let signatureVerified = config.mailTransport === "simulated";
    let verificationError: string | null = null;

    if (config.mailTransport !== "simulated") {
      const result = verifyInboundSignature(
        raw,
        {
          id: request.headers.get("svix-id"),
          timestamp: request.headers.get("svix-timestamp"),
          signature: request.headers.get("svix-signature"),
        },
        config.resend?.inboundSecret ?? "",
      );
      signatureVerified = result.verified;
      verificationError = result.reason ?? null;
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return fail("Body is not valid JSON.");
    }

    // Accept both a flat shape (the demo composer) and Resend's nested one.
    const data = (payload.data as Record<string, unknown> | undefined) ?? payload;

    const from = pickAddress(data.from) ?? pickAddress(payload.from);
    const to = pickAddress(data.to) ?? pickAddress(payload.to);
    const subject = String(data.subject ?? payload.subject ?? "");
    const text = typeof data.text === "string" ? data.text : undefined;
    const html = typeof data.html === "string" ? data.html : undefined;
    const providerMessageId =
      (typeof data.message_id === "string" && data.message_id) ||
      (typeof data.email_id === "string" && data.email_id) ||
      (typeof payload.providerMessageId === "string" && payload.providerMessageId) ||
      undefined;

    if (!from || !to) return fail("Inbound message is missing a from or to address.");
    if (!text && !html) return fail("Inbound message has no body.");

    const headers = normalizeHeaders(data.headers ?? payload.headers);

    const db = await getDb();
    const result = await ingestInbound(db, {
      from,
      to,
      subject,
      text,
      html,
      headers,
      providerMessageId,
      signatureVerified,
    });

    // A reply may have queued a clarification; get it moving without waiting
    // for the next scheduled tick.
    await tick(db, { limit: 10 });

    return ok({
      status: result.status,
      guestId: result.guestId,
      action: result.action?.kind ?? null,
      checks: result.verdict?.checks ?? null,
      verificationError,
    });
  } catch (err) {
    return serverError(err);
  }
}

function pickAddress(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.length > 0) return pickAddress(v[0]);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.address === "string") return o.address;
    if (typeof o.email === "string") return o.email;
  }
  return null;
}

function normalizeHeaders(v: unknown): Record<string, string> | undefined {
  if (!v) return undefined;
  if (Array.isArray(v)) {
    const out: Record<string, string> = {};
    for (const h of v) {
      if (h && typeof h === "object") {
        const o = h as Record<string, unknown>;
        if (typeof o.name === "string") out[o.name.toLowerCase()] = String(o.value ?? "");
      }
    }
    return out;
  }
  if (typeof v === "object") {
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k.toLowerCase()] = String(val);
    }
    return out;
  }
  return undefined;
}

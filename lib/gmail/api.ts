/**
 * The slice of the Gmail REST API this app uses: send one message, list recent
 * messages, read one in full.
 *
 * Sending goes over HTTPS rather than Gmail's SMTP endpoint on purpose.
 * Serverless platforms commonly block outbound connections on the SMTP ports,
 * and when they do the failure is a connect timeout tens of seconds into a
 * function with a 60-second ceiling — slow, and easy to misread as a mail
 * problem. An HTTPS POST is subject to none of that.
 */

import { accessToken, type GmailAccount } from "./oauth";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

export class GmailApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GmailApiError";
  }
}

async function gapi<T>(acc: GmailAccount, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${await accessToken(acc)}`,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new GmailApiError(`Gmail API ${res.status}: ${text.slice(0, 300)}`, res.status);
  }
  return (await res.json()) as T;
}

// --- MIME -------------------------------------------------------------------

/**
 * RFC 2047 encoding, applied only when a header actually needs it. Subjects
 * here are ASCII by construction ("[EV-01] Final headcount"), but a guest name
 * can reach a header through the display name, and an unencoded non-ASCII byte
 * in a header is a protocol violation Gmail rejects outright.
 */
export function encodeHeader(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Headers are one line each; a newline smuggled in would inject a header. */
function headerSafe(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function buildMime(msg: {
  fromEmail: string;
  fromName?: string;
  to: string;
  subject: string;
  body: string;
  replyTo?: string;
}): string {
  const from = msg.fromName
    ? `${encodeHeader(headerSafe(msg.fromName))} <${headerSafe(msg.fromEmail)}>`
    : headerSafe(msg.fromEmail);

  const headers = [
    `From: ${from}`,
    `To: ${headerSafe(msg.to)}`,
    ...(msg.replyTo ? [`Reply-To: ${headerSafe(msg.replyTo)}`] : []),
    `Subject: ${encodeHeader(headerSafe(msg.subject))}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];

  // base64 bodies must be wrapped at or below 76 characters per line.
  const encoded = Buffer.from(msg.body, "utf8").toString("base64");
  const wrapped = encoded.match(/.{1,76}/g)?.join("\r\n") ?? "";

  return `${headers.join("\r\n")}\r\n\r\n${wrapped}`;
}

export async function sendRaw(acc: GmailAccount, mime: string): Promise<{ id: string; threadId: string }> {
  return gapi<{ id: string; threadId: string }>(acc, "messages/send", {
    method: "POST",
    body: JSON.stringify({ raw: Buffer.from(mime, "utf8").toString("base64url") }),
  });
}

// --- reading ----------------------------------------------------------------

interface GPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GPart[];
}

export interface GMessage {
  id: string;
  threadId: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: GPart & { headers?: { name: string; value: string }[] };
}

export function header(m: GMessage, name: string): string {
  return m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

const fromBase64Url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

export function bodyParts(m: GMessage): { text: string; html: string } {
  let text = "";
  let html = "";
  const walk = (p?: GPart) => {
    if (!p) return;
    if (p.mimeType === "text/plain" && p.body?.data && !text) text = fromBase64Url(p.body.data);
    else if (p.mimeType === "text/html" && p.body?.data && !html) html = fromBase64Url(p.body.data);
    p.parts?.forEach(walk);
  };
  walk(m.payload);
  return { text, html };
}

/**
 * Recent messages, metadata only, so deciding whether something is a reply
 * costs one small response rather than a full message body. Chats are excluded
 * because they carry no routable addresses.
 */
export async function listRecent(acc: GmailAccount, max = 40): Promise<GMessage[]> {
  const list = await gapi<{ messages?: { id: string }[] }>(
    acc,
    `messages?maxResults=${max}&q=${encodeURIComponent("newer_than:2d -in:chats")}`,
  );
  const ids = list.messages ?? [];
  const headers = ["To", "Cc", "Delivered-To", "From", "Subject"].map((h) => `metadataHeaders=${h}`).join("&");
  // Gmail has no batch-get for metadata; these are small and run concurrently.
  return Promise.all(ids.map(({ id }) => gapi<GMessage>(acc, `messages/${id}?format=metadata&${headers}`)));
}

export function getFull(acc: GmailAccount, id: string): Promise<GMessage> {
  return gapi<GMessage>(acc, `messages/${id}?format=full`);
}

/**
 * Google OAuth for the one connected Gmail mailbox.
 *
 * Why this exists at all: the brief wants real email without the host owning a
 * domain. A verified sending domain plus MX records is the textbook answer and
 * it costs money and a DNS wait. Borrowing the host's own mailbox costs
 * neither, reaches any recipient, and — because Gmail delivers `you+tag@` to
 * `you@` — gives every guest a distinct reply address with no DNS at all.
 *
 * Scopes are deliberately narrow. Sending and reading are separate Gmail
 * scopes, so this asks for exactly those two rather than the blanket
 * `https://mail.google.com/`, which would also grant delete and settings
 * access this app has no use for.
 *
 * The refresh token is a credential belonging to the host. It is written to
 * the application database, never to a log, never to the client, and never
 * into a page. Only the host can create it (Google's own consent screen) and
 * only someone holding BB_ADMIN_KEY can replace or revoke it here.
 */

import { randomBytes } from "node:crypto";
import type { Db } from "../db/driver";
import { getState, setState } from "../state";

/** Send, and read for reply polling. Nothing else. */
export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
  "openid",
  "email",
].join(" ");

const ACCOUNT_KEY = "gmail_account";
const STATE_PREFIX = "gmail_oauth_state:";
const STATE_TTL_MS = 10 * 60_000;

export interface GmailAccount {
  email: string;
  refreshToken: string;
  connectedAtMs: number;
}

export function googleConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

/**
 * The origin Google will redirect back to. It must match the authorised
 * redirect URI on the OAuth client exactly, which is why an explicit
 * BB_PUBLIC_BASE_URL wins over Vercel's inferred hostname: preview
 * deployments get their own hostnames that were never registered.
 */
export function appUrl(): string {
  const explicit = process.env.BB_PUBLIC_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercel) return `https://${vercel}`;
  return "http://localhost:3000";
}

export function redirectUri(): string {
  return `${appUrl()}/api/google/callback`;
}

export function authUrl(state: string): string {
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID ?? "",
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: GMAIL_SCOPES,
    // Required for a refresh token; `prompt=consent` forces Google to reissue
    // one even if the host has approved this app before, which is the usual
    // cause of "connected but cannot send tomorrow".
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
}

// --- CSRF state -------------------------------------------------------------
// A one-shot nonce, so a callback cannot be replayed and a third party cannot
// stitch their own Google account onto this installation. Real wall-clock
// time, not the virtual clock: this expiry is about the outside world.

export async function issueOAuthState(db: Db, nowMs: number = Date.now()): Promise<string> {
  const nonce = randomBytes(18).toString("base64url");
  await setState(db, STATE_PREFIX + nonce, String(nowMs + STATE_TTL_MS), nowMs);
  return nonce;
}

export async function consumeOAuthState(db: Db, nonce: string, nowMs: number = Date.now()): Promise<boolean> {
  if (!nonce) return false;
  const raw = await getState(db, STATE_PREFIX + nonce);
  if (!raw) return false;
  // Burn it before checking, so a replay of a valid nonce still fails.
  await setState(db, STATE_PREFIX + nonce, "0", nowMs);
  const expiresAt = Number(raw);
  return Number.isFinite(expiresAt) && expiresAt > nowMs;
}

// --- stored account ---------------------------------------------------------

export async function getGmailAccount(db: Db): Promise<GmailAccount | null> {
  const raw = await getState(db, ACCOUNT_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as GmailAccount | null;
    return parsed && parsed.refreshToken ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveGmailAccount(db: Db, acc: GmailAccount | null, atMs: number = Date.now()): Promise<void> {
  await setState(db, ACCOUNT_KEY, JSON.stringify(acc), atMs);
  clearAccessTokenCache();
}

// --- access tokens ----------------------------------------------------------

type TokenCache = { __bbGoogleToken?: { value: string; expiresAtMs: number; forEmail: string } };

export function clearAccessTokenCache(): void {
  delete (globalThis as TokenCache).__bbGoogleToken;
}

/**
 * Exchanges the long-lived refresh token for a short-lived access token,
 * cached in the process until a minute before it expires. A warm serverless
 * instance handling a burst of invites then costs one token call, not one per
 * message.
 */
export async function accessToken(acc: GmailAccount): Promise<string> {
  const g = globalThis as TokenCache;
  const hit = g.__bbGoogleToken;
  if (hit && hit.forEmail === acc.email && hit.expiresAtMs > Date.now() + 60_000) return hit.value;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID ?? "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
      refresh_token: acc.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new Error(`Google token refresh failed: ${data.error_description ?? data.error ?? res.status}`);
  }
  g.__bbGoogleToken = {
    value: data.access_token,
    expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
    forEmail: acc.email,
  };
  return data.access_token;
}

export async function exchangeCode(code: string): Promise<GmailAccount> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID ?? "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
      redirect_uri: redirectUri(),
      grant_type: "authorization_code",
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new Error(`Google token exchange failed: ${data.error_description ?? data.error ?? res.status}`);
  }
  if (!data.refresh_token) {
    throw new Error(
      "Google returned no refresh token. Remove this app's access at myaccount.google.com/permissions, then connect again.",
    );
  }
  const email = await profileEmail(data.access_token);
  return { email, refreshToken: data.refresh_token, connectedAtMs: Date.now() };
}

async function profileEmail(token: string): Promise<string> {
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const d = (await r.json().catch(() => ({}))) as { emailAddress?: string; error?: { message?: string } };
  if (!r.ok || !d.emailAddress) {
    throw new Error(`Could not read the Gmail profile: ${d.error?.message ?? r.status}`);
  }
  return d.emailAddress.toLowerCase();
}

// --- plus addressing --------------------------------------------------------

/**
 * `you@gmail.com` + token -> `you+<token>@gmail.com`.
 *
 * Gmail (and Google Workspace) deliver any `+tag` variant to the base mailbox,
 * so this is a per-guest reply address that needs no DNS record and no
 * provider feature. An existing tag on the host's own address is stripped
 * first, so connecting as `you+work@` cannot produce a double tag that Gmail
 * would route but this app could not parse back.
 */
export function plusAlias(mailbox: string, token: string): string {
  const [local = "", domain = ""] = mailbox.split("@");
  return `${local.split("+")[0]}+${token}@${domain}`;
}

/** `you+anything@gmail.com` -> `you@gmail.com`, for comparing identities. */
export function baseAddress(email: string): string {
  const [local = "", domain = ""] = email.toLowerCase().trim().split("@");
  return `${local.split("+")[0]}@${domain}`;
}

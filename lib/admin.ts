import { timingSafeEqual } from "node:crypto";
import { getConfig } from "./config";

/**
 * Guards the endpoints that change who this deployment sends mail as.
 *
 * Compared in constant time so the key cannot be recovered a byte at a time
 * from response timings. When no key is configured the endpoints stay open and
 * config.problems carries the warning — refusing outright would strand a local
 * run, where there is no secret to supply and no mailbox worth protecting.
 */
export function isAdminKey(supplied: string): boolean {
  const expected = getConfig().adminKey;
  if (!expected) return true;

  const a = Buffer.from(supplied ?? "", "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** True when a key is required at all. Lets a page explain itself. */
export function adminKeyRequired(): boolean {
  return Boolean(getConfig().adminKey);
}

/**
 * Reads the key from a form body in preference to the query string, so the
 * secret stays out of URLs — and therefore out of access logs, the Referer
 * header and browser history.
 */
export async function isAdminRequest(request: Request): Promise<boolean> {
  if (!adminKeyRequired()) return true;

  const contentType = request.headers.get("content-type") ?? "";
  if (request.method === "POST" && /form-data|x-www-form-urlencoded/.test(contentType)) {
    const form = await request.formData().catch(() => null);
    if (form) return isAdminKey(String(form.get("key") ?? ""));
  }

  const header = request.headers.get("x-admin-key");
  if (header) return isAdminKey(header);

  return isAdminKey(new URL(request.url).searchParams.get("key") ?? "");
}

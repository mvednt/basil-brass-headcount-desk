import { NextResponse } from "next/server";
import { isAdminRequest } from "@/lib/admin";
import { getDb } from "@/lib/db";
import { serverError } from "@/lib/api";
import { appUrl, saveGmailAccount } from "@/lib/gmail/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Forgets the stored refresh token. This does not revoke Google-side access —
 * the host does that at myaccount.google.com/permissions — so the page says so
 * rather than implying a revocation that did not happen.
 */
export async function POST(request: Request) {
  try {
    if (!(await isAdminRequest(request))) {
      return NextResponse.redirect(
        `${appUrl()}/settings?error=${encodeURIComponent("That admin key was not accepted.")}`,
        { status: 303 },
      );
    }
    await saveGmailAccount(await getDb(), null);
    return NextResponse.redirect(`${appUrl()}/settings?disconnected=1`, { status: 303 });
  } catch (err) {
    return serverError(err);
  }
}

import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { serverError } from "@/lib/api";
import { appUrl, consumeOAuthState, exchangeCode, saveGmailAccount } from "@/lib/gmail/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Google's redirect back. The authorisation code is exchanged server-side and
 * only the resulting mailbox address is ever shown; the refresh token goes
 * straight to the database.
 */
export async function GET(request: Request) {
  const settings = `${appUrl()}/settings`;
  try {
    const url = new URL(request.url);
    const error = url.searchParams.get("error");
    if (error) {
      return NextResponse.redirect(`${settings}?error=${encodeURIComponent(error)}`);
    }

    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const db = await getDb();

    if (!code || !(await consumeOAuthState(db, state))) {
      return NextResponse.redirect(
        `${settings}?error=${encodeURIComponent("That sign-in link had expired or was already used. Start again.")}`,
      );
    }

    const account = await exchangeCode(code);
    await saveGmailAccount(db, account);
    return NextResponse.redirect(`${settings}?connected=${encodeURIComponent(account.email)}`);
  } catch (err) {
    if (err instanceof Error) {
      return NextResponse.redirect(`${settings}?error=${encodeURIComponent(err.message)}`);
    }
    return serverError(err);
  }
}

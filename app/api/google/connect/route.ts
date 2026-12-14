import { NextResponse } from "next/server";
import { isAdminRequest } from "@/lib/admin";
import { getDb } from "@/lib/db";
import { serverError } from "@/lib/api";
import { appUrl, authUrl, googleConfigured, issueOAuthState } from "@/lib/gmail/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Starts the Google consent flow for the mailbox this desk will send from. */
async function start(request: Request) {
  try {
    if (!(await isAdminRequest(request))) {
      return NextResponse.redirect(
        `${appUrl()}/settings?error=${encodeURIComponent("That admin key was not accepted.")}`,
        { status: 303 },
      );
    }
    if (!googleConfigured()) {
      return NextResponse.redirect(
        `${appUrl()}/settings?error=${encodeURIComponent("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set.")}`,
        { status: 303 },
      );
    }
    const state = await issueOAuthState(await getDb());
    // 303 so the browser follows a POST with a GET, as the consent page needs.
    return NextResponse.redirect(authUrl(state), { status: 303 });
  } catch (err) {
    return serverError(err);
  }
}

export const GET = start;
export const POST = start;

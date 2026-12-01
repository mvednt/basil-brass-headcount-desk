import { NextResponse } from "next/server";

export function ok<T>(data: T, init?: ResponseInit) {
  return NextResponse.json({ ok: true, ...data }, init);
}

export function fail(message: string, status = 400, extra?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error: message, ...extra }, { status });
}

/** Keeps an unexpected server error from leaking internals to the browser. */
export function serverError(err: unknown) {
  const message = err instanceof Error ? err.message : "Unexpected error";
  console.error("[headcount-desk]", err);
  return NextResponse.json({ ok: false, error: message }, { status: 500 });
}

/**
 * Strips anything that could be interpreted as markup when free-form guest
 * text is echoed back into the UI. React escapes by default; this is the
 * second layer, applied to reply bodies before they are stored for display.
 */
export function scrubForDisplay(text: string, maxLength = 4000): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .slice(0, maxLength);
}

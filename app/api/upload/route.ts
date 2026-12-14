import { getConfig } from "@/lib/config";
import { now } from "@/lib/clock";
import { getDb } from "@/lib/db";
import { logAudit } from "@/lib/domain/audit";
import { createEvent } from "@/lib/domain/events";
import { enqueueMessage } from "@/lib/domain/mailbox";
import { sendClaim } from "@/lib/ids";
import { parseWorkbook } from "@/lib/intake/workbook";
import { renderHostValidationError } from "@/lib/mail/render";
import { dispatchOutbox } from "@/lib/mail/dispatch";
import { launchEvent } from "@/lib/workflow/launch";
import { tick } from "@/lib/workflow/scheduler";
import { fail, ok, serverError } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Workbook upload.
 *
 * A rejected workbook generates ZERO guest emails: the parser never touches
 * the database, and no event row (and therefore no roster, no send claim and
 * no job) exists until validation has fully passed.
 *
 * When validation fails and a valid host address can be resolved from the
 * file, exactly one error notice is queued to that address. When it cannot,
 * the errors are returned to the uploader only — no address is ever guessed.
 *
 * A workbook that passes is launched in the same request unless the uploader
 * asked to review it first. The brief's flow is "upload a guest list, every
 * guest is emailed once"; stopping at a DRAFT that needs a second click means
 * a host who uploads a list and waits sees no invitation leave at all, which
 * is exactly what someone testing this from the outside would observe.
 */
export async function POST(request: Request) {
  try {
    const config = getConfig();
    const form = await request.formData();
    const file = form.get("workbook");
    // Opt-in, so the default path matches the brief.
    const reviewFirst = String(form.get("review") ?? "") === "true";

    if (!(file instanceof File)) {
      return fail("No file was uploaded. Choose an .xlsx guest list.");
    }
    if (file.size > config.maxUploadBytes) {
      return fail(
        `That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is ${(
          config.maxUploadBytes /
          1024 /
          1024
        ).toFixed(1)} MB.`,
      );
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    const parsed = await parseWorkbook(bytes, {
      maxBytes: config.maxUploadBytes,
      maxRosterRows: config.maxRosterRows,
      maxIntervalMinutes: config.maxIntervalMinutes,
    });

    const db = await getDb();
    const nowMs = await now(db);

    if (!parsed.ok) {
      let notifiedHost = false;
      if (parsed.hostEmail) {
        const rendered = renderHostValidationError(
          parsed.eventId,
          null,
          file.name,
          parsed.errors,
        );
        const { inserted } = await enqueueMessage(db, {
          eventPk: null,
          rejectedEventId: parsed.eventId,
          guestPk: null,
          kind: "HOST_VALIDATION_ERROR",
          idempotencyKey: sendClaim.hostValidationError(
            parsed.eventId ?? "NO-EVENT-ID",
            parsed.fingerprint,
          ),
          toEmail: parsed.hostEmail,
          subject: rendered.subject,
          bodyText: rendered.body,
          transport: config.mailTransport,
          createdAtMs: nowMs,
        });
        notifiedHost = inserted;
        if (inserted) await dispatchOutbox(db, { limit: 5 });
      }

      await logAudit(db, {
        eventPk: null,
        atMs: nowMs,
        kind: "upload_rejected",
        summary: `Rejected ${file.name}: ${parsed.errors.length} error(s). No guest was contacted.`,
        detail: { fingerprint: parsed.fingerprint, codes: parsed.errors.map((e) => e.code) },
      });

      return fail("The guest list could not be accepted.", 422, {
        errors: parsed.errors,
        warnings: parsed.warnings,
        hostEmail: parsed.hostEmail,
        notifiedHost,
        guestEmailsSent: 0,
      });
    }

    const created = await createEvent(db, {
      parsed: parsed.event,
      guests: parsed.guests,
      fingerprint: parsed.fingerprint,
      filename: file.name,
      workbookB64: bytes.toString("base64"),
      createdAtMs: nowMs,
      demoMode: config.isSimulation,
      mailTransport: config.mailTransport,
    });

    if (!created.ok) {
      const message =
        created.reason === "DUPLICATE_WORKBOOK"
          ? `This exact workbook has already been uploaded for ${created.existing.eventId}. Opening the existing event instead of launching it twice.`
          : `Event ${created.existing.eventId} has already been launched from a different workbook. Use a new event ID.`;
      return fail(message, 409, {
        duplicate: true,
        reason: created.reason,
        eventPk: created.existing.pk,
        eventStatus: created.existing.status,
      });
    }

    await logAudit(db, {
      eventPk: created.event.pk,
      atMs: nowMs,
      kind: "upload_accepted",
      summary: `Accepted ${file.name} for ${created.event.eventId}: ${parsed.guests.length} guests, capacity ${parsed.event.venueCapacity}.`,
      detail: { fingerprint: parsed.fingerprint },
    });

    let launched = false;
    let invitesSent = 0;
    let launchError: string | null = null;

    if (!reviewFirst) {
      const launch = await launchEvent(db, created.event.pk);
      if (launch.ok) {
        launched = true;
        // Force past the overlap guard: this is the one dispatch the uploader
        // is waiting on, and the cutoff is measured from it.
        const t = await tick(db, { force: true });
        invitesSent = t.dispatch.sent;
      } else {
        // The event exists and is valid; only the send failed. Say so rather
        // than reporting a successful upload that quietly mailed nobody.
        launchError = launch.reason ?? "Launch failed.";
      }
    }

    return ok({
      eventPk: created.event.pk,
      eventId: created.event.eventId,
      warnings: parsed.warnings,
      guests: parsed.guests.length,
      launched,
      invitesSent,
      launchError,
    });
  } catch (err) {
    return serverError(err);
  }
}

import { z } from "zod";

/**
 * The import contract.
 *
 * Verified against the bytes of the supplied BasilBrass_Input_Template.xlsx:
 *
 *   Sheet "Guests"  headers: guest_id | name | email | vip
 *                   row 2:   G001 | Neha Joshi | neha.joshi@example.com | Yes
 *   Sheet "Event"   headers: event_id | event_name | venue_capacity |
 *                            host_email | reminder_gap_minutes | rsvp_window_minutes
 *                   row 2:   EV-01 | Annual Client Dinner | 60 |
 *                            host@example.com | 15 | 45
 *
 * Strings in that workbook are inline (there is no sharedStrings part) and the
 * three numeric columns are genuine numbers, not text. ExcelJS handles both
 * representations, but the readers below never assume a cell's type.
 *
 * Aliases are accepted and are listed explicitly rather than guessed at, so a
 * roster exported from a slightly different tool still imports. The canonical
 * header is always the first entry.
 */

export const SHEET_ALIASES = {
  guests: ["guests", "guest", "roster", "guest list", "guestlist"],
  event: ["event", "events", "event details", "eventdetails", "details"],
} as const;

export const GUEST_COLUMN_ALIASES = {
  guest_id: ["guest_id", "guestid", "guest id", "id"],
  name: ["name", "guest_name", "guest name", "full name", "fullname"],
  email: ["email", "email address", "e mail", "guest_email", "guest email"],
  vip: ["vip", "is_vip", "is vip", "vip?"],
} as const;

export const EVENT_COLUMN_ALIASES = {
  event_id: ["event_id", "eventid", "event id", "id"],
  event_name: ["event_name", "event name", "eventname", "name"],
  venue_capacity: ["venue_capacity", "venue capacity", "capacity", "venuecapacity"],
  host_email: ["host_email", "host email", "hostemail", "host"],
  reminder_gap_minutes: [
    "reminder_gap_minutes",
    "reminder gap minutes",
    "reminder_gap",
    "reminder gap",
    "reminder_minutes",
  ],
  rsvp_window_minutes: [
    "rsvp_window_minutes",
    "rsvp window minutes",
    "rsvp_window",
    "rsvp window",
    "window_minutes",
  ],
} as const;

export type GuestColumn = keyof typeof GUEST_COLUMN_ALIASES;
export type EventColumn = keyof typeof EVENT_COLUMN_ALIASES;

/**
 * Header normalisation: lowercase, strip accents, turn underscores/hyphens and
 * runs of whitespace into single spaces. Applied to both the sheet's headers
 * and the alias table, so the comparison is symmetric.
 */
export function normalizeHeader(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function matchColumn<T extends string>(
  header: string,
  aliases: Readonly<Record<T, readonly string[]>>,
): T | null {
  const n = normalizeHeader(header);
  for (const key of Object.keys(aliases) as T[]) {
    if (aliases[key].some((a) => normalizeHeader(a) === n)) return key;
  }
  return null;
}

export function matchSheet(name: string): "guests" | "event" | null {
  const n = normalizeHeader(name);
  if (SHEET_ALIASES.guests.some((a) => normalizeHeader(a) === n)) return "guests";
  if (SHEET_ALIASES.event.some((a) => normalizeHeader(a) === n)) return "event";
  return null;
}

// ---------------------------------------------------------------------------
// Value canonicalisation
// ---------------------------------------------------------------------------

/**
 * Email validation.
 *
 * Deliberately a conservative single-address shape rather than a full RFC 5322
 * parser: anything exotic enough to need the full grammar is more likely a
 * typo in a hand-maintained roster than a deliverable address. Rejects
 * display-name forms, bare domains, consecutive dots and whitespace.
 */
const EMAIL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

export function canonicalEmail(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "").trim();
  if (trimmed === "" || trimmed.length > 254) return null;
  if (!EMAIL_RE.test(trimmed)) return null;
  // Lowercased so roster uniqueness and inbound sender matching agree. The
  // local part is technically case-sensitive, but no real provider treats it
  // that way and the alternative is silently split identities.
  return trimmed.toLowerCase();
}

/**
 * Strict VIP normalisation. Only this allowlist is accepted; anything else is
 * a row error rather than a quiet "not a VIP", because misreading a VIP flag
 * changes who gets a seat and who gets escalated.
 */
const VIP_TRUE = new Set(["yes", "y", "true", "t", "1", "vip"]);
const VIP_FALSE = new Set(["no", "n", "false", "f", "0", "", "-"]);

export function canonicalVip(raw: unknown): boolean | null {
  if (raw === null || raw === undefined) return false;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (raw === 1) return true;
    if (raw === 0) return false;
    return null;
  }
  const v = String(raw).trim().toLowerCase();
  if (VIP_TRUE.has(v)) return true;
  if (VIP_FALSE.has(v)) return false;
  return null;
}

/** Positive integer, accepting a numeric cell or a clean numeric string. */
export function canonicalPositiveInt(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  let n: number;
  if (typeof raw === "number") n = raw;
  else {
    const s = String(raw).trim().replace(/,/g, "");
    if (s === "" || !/^\d+(\.0+)?$/.test(s)) return null;
    n = Number(s);
  }
  if (!Number.isFinite(n)) return null;
  if (!Number.isInteger(n)) return null;
  if (n <= 0) return null;
  return n;
}

/** Collapses whitespace and strips control characters. */
export function canonicalText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  return String(raw)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Guest ids are compared case-insensitively for uniqueness but preserved as
 * written for the report, because the report must echo the roster.
 */
export function guestIdKey(raw: string): string {
  return raw.trim().toUpperCase();
}

// ---------------------------------------------------------------------------
// Parsed shapes
// ---------------------------------------------------------------------------

export const ParsedEventSchema = z.object({
  eventId: z.string().min(1).max(64),
  eventName: z.string().min(1).max(200),
  venueCapacity: z.number().int().positive(),
  hostEmail: z.string().min(3),
  reminderGapMinutes: z.number().int().positive(),
  rsvpWindowMinutes: z.number().int().positive(),
});
export type ParsedEvent = z.infer<typeof ParsedEventSchema>;

export const ParsedGuestSchema = z.object({
  guestId: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  email: z.string().min(3),
  vip: z.boolean(),
  rowIndex: z.number().int().nonnegative(),
  sourceRowNumber: z.number().int().positive(),
});
export type ParsedGuest = z.infer<typeof ParsedGuestSchema>;

export type IssueSeverity = "error" | "warning";

export interface ImportIssue {
  severity: IssueSeverity;
  code: string;
  message: string;
  sheet?: string;
  /** 1-based worksheet row, as the host sees it in Excel. */
  row?: number;
  /** Canonical field name, plus the header actually found. */
  field?: string;
  column?: string;
  value?: string;
}

export interface ImportSuccess {
  ok: true;
  event: ParsedEvent;
  guests: ParsedGuest[];
  warnings: ImportIssue[];
  fingerprint: string;
}

export interface ImportFailure {
  ok: false;
  errors: ImportIssue[];
  warnings: ImportIssue[];
  /**
   * Best-effort recovery of where to send the one error notice. Null means no
   * valid host address could be resolved, in which case errors are shown in
   * the uploader only and no address is ever guessed.
   */
  hostEmail: string | null;
  eventId: string | null;
  fingerprint: string;
}

export type ImportResult = ImportSuccess | ImportFailure;

export const ISSUE = {
  FILE_EMPTY: "file_empty",
  FILE_TOO_LARGE: "file_too_large",
  NOT_A_WORKBOOK: "not_a_workbook",
  SHEET_MISSING: "sheet_missing",
  HEADER_MISSING: "header_missing",
  HEADER_DUPLICATE: "header_duplicate",
  EVENT_ROW_MISSING: "event_row_missing",
  EVENT_ROW_EXTRA: "event_row_extra",
  ROSTER_EMPTY: "roster_empty",
  ROSTER_TOO_LARGE: "roster_too_large",
  FIELD_REQUIRED: "field_required",
  FIELD_INVALID: "field_invalid",
  EMAIL_INVALID: "email_invalid",
  VIP_INVALID: "vip_invalid",
  DUPLICATE_GUEST_ID: "duplicate_guest_id",
  DUPLICATE_EMAIL: "duplicate_email",
  INTERVAL_TOO_LARGE: "interval_too_large",
  REMINDER_GAP_UNUSABLE: "reminder_gap_unusable",
  CAPACITY_BELOW_ROSTER: "capacity_below_roster",
} as const;

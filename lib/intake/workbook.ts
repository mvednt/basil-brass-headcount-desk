import ExcelJS from "exceljs";
import { sha256Hex } from "../ids";
import {
  EVENT_COLUMN_ALIASES,
  GUEST_COLUMN_ALIASES,
  ISSUE,
  type EventColumn,
  type GuestColumn,
  type ImportIssue,
  type ImportResult,
  type ParsedEvent,
  type ParsedGuest,
  canonicalEmail,
  canonicalPositiveInt,
  canonicalText,
  canonicalVip,
  guestIdKey,
  matchColumn,
  matchSheet,
} from "./contract";

export interface ParseOptions {
  maxBytes: number;
  maxRosterRows: number;
  maxIntervalMinutes: number;
}

/**
 * Reads one ExcelJS cell into a plain value.
 *
 * ExcelJS returns a union that includes rich text, hyperlinks, formula
 * wrappers and error cells. Treating any of those as a string via String()
 * would produce "[object Object]" and quietly import nonsense, so each shape
 * is unwrapped explicitly and anything unrecognised becomes null.
 */
function cellToRaw(value: ExcelJS.CellValue): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const v = value as unknown as Record<string, unknown>;
    if ("error" in v) return null;
    if ("richText" in v && Array.isArray(v.richText)) {
      return (v.richText as { text?: string }[]).map((p) => p.text ?? "").join("");
    }
    if ("hyperlink" in v) return (v.text as string) ?? (v.hyperlink as string) ?? null;
    if ("result" in v) return cellToRaw(v.result as ExcelJS.CellValue);
    if ("formula" in v) return null;
    if ("text" in v) return v.text as string;
  }
  return null;
}

function cellText(ws: ExcelJS.Worksheet, row: number, col: number): string {
  return canonicalText(cellToRaw(ws.getRow(row).getCell(col).value));
}

/** Excel column letter for an index, for errors a host can act on. */
function colLetter(index: number): string {
  let n = index;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s || "A";
}

interface HeaderMap<T extends string> {
  /** canonical field -> 1-based column index */
  columns: Partial<Record<T, number>>;
  /** canonical field -> header text as actually written */
  found: Partial<Record<T, string>>;
  headerRow: number;
  duplicates: { field: T; columns: number[] }[];
}

/**
 * Locates the header row and maps canonical fields to columns.
 *
 * Row 1 is the contract, but the first few rows are scanned so a workbook with
 * a title row above the headers still imports; a row only counts as the header
 * row if it matches at least two known fields.
 */
function readHeaders<T extends string>(
  ws: ExcelJS.Worksheet,
  aliases: Readonly<Record<T, readonly string[]>>,
): HeaderMap<T> {
  const maxScan = Math.min(5, Math.max(1, ws.rowCount));
  let best: HeaderMap<T> = { columns: {}, found: {}, headerRow: 1, duplicates: [] };
  let bestCount = -1;

  for (let r = 1; r <= maxScan; r++) {
    const row = ws.getRow(r);
    const columns: Partial<Record<T, number>> = {};
    const found: Partial<Record<T, string>> = {};
    const seen = new Map<T, number[]>();
    const width = Math.max(row.cellCount, ws.columnCount, 1);

    for (let c = 1; c <= width; c++) {
      const text = canonicalText(cellToRaw(row.getCell(c).value));
      if (!text) continue;
      const field = matchColumn(text, aliases);
      if (!field) continue;
      const list = seen.get(field) ?? [];
      list.push(c);
      seen.set(field, list);
      // First occurrence wins; duplicates are reported separately.
      if (columns[field] === undefined) {
        columns[field] = c;
        found[field] = text;
      }
    }

    const count = Object.keys(columns).length;
    if (count > bestCount) {
      bestCount = count;
      best = {
        columns,
        found,
        headerRow: r,
        duplicates: [...seen.entries()]
          .filter(([, cols]) => cols.length > 1)
          .map(([field, cols]) => ({ field, columns: cols })),
      };
    }
    if (count >= 2) break;
  }

  return best;
}

function requireHeaders<T extends string>(
  sheetName: string,
  map: HeaderMap<T>,
  required: readonly T[],
  aliases: Readonly<Record<T, readonly string[]>>,
  errors: ImportIssue[],
): void {
  for (const field of required) {
    if (map.columns[field] === undefined) {
      errors.push({
        severity: "error",
        code: ISSUE.HEADER_MISSING,
        sheet: sheetName,
        row: map.headerRow,
        field,
        message: `Sheet "${sheetName}" is missing the "${field}" column. Expected a header cell reading "${aliases[field][0]}".`,
      });
    }
  }
  for (const dup of map.duplicates) {
    errors.push({
      severity: "error",
      code: ISSUE.HEADER_DUPLICATE,
      sheet: sheetName,
      row: map.headerRow,
      field: dup.field,
      column: dup.columns.map(colLetter).join(", "),
      message: `Sheet "${sheetName}" has more than one "${dup.field}" column (${dup.columns
        .map(colLetter)
        .join(", ")}). Remove the duplicate so the import is unambiguous.`,
    });
  }
}

function rowIsEmpty(ws: ExcelJS.Worksheet, rowNumber: number, columns: number[]): boolean {
  return columns.every((c) => cellText(ws, rowNumber, c) === "");
}

/**
 * Parses and validates an uploaded workbook.
 *
 * Returns either a fully valid event plus roster, or every error found, each
 * carrying the sheet, row and column the host needs to fix it. Validation is
 * exhaustive rather than fail-fast so one upload round trip surfaces every
 * problem.
 *
 * This function never sends anything and never touches the database. A
 * rejected workbook therefore cannot generate a guest email by construction.
 */
export async function parseWorkbook(bytes: Buffer, opts: ParseOptions): Promise<ImportResult> {
  const fingerprint = sha256Hex(bytes);
  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];

  if (bytes.length === 0) {
    return {
      ok: false,
      errors: [
        {
          severity: "error",
          code: ISSUE.FILE_EMPTY,
          message: "The uploaded file is empty.",
        },
      ],
      warnings,
      hostEmail: null,
      eventId: null,
      fingerprint,
    };
  }

  if (bytes.length > opts.maxBytes) {
    return {
      ok: false,
      errors: [
        {
          severity: "error",
          code: ISSUE.FILE_TOO_LARGE,
          message: `The uploaded file is ${(bytes.length / 1024 / 1024).toFixed(1)} MB. The limit is ${(
            opts.maxBytes /
            1024 /
            1024
          ).toFixed(1)} MB.`,
        },
      ],
      warnings,
      hostEmail: null,
      eventId: null,
      fingerprint,
    };
  }

  const workbook = new ExcelJS.Workbook();
  try {
    // ExcelJS types this as a Node Buffer in some versions and an ArrayBuffer
    // in others; the runtime accepts a Buffer in both.
    await workbook.xlsx.load(bytes as unknown as ArrayBuffer);
  } catch (err) {
    return {
      ok: false,
      errors: [
        {
          severity: "error",
          code: ISSUE.NOT_A_WORKBOOK,
          message: `The file could not be read as an .xlsx workbook. ${
            err instanceof Error ? err.message : "Unknown error."
          }`,
        },
      ],
      warnings,
      hostEmail: null,
      eventId: null,
      fingerprint,
    };
  }

  // --- locate the two sheets -----------------------------------------------
  let guestsSheet: ExcelJS.Worksheet | null = null;
  let eventSheet: ExcelJS.Worksheet | null = null;
  for (const ws of workbook.worksheets) {
    const kind = matchSheet(ws.name);
    if (kind === "guests" && !guestsSheet) guestsSheet = ws;
    if (kind === "event" && !eventSheet) eventSheet = ws;
  }

  if (!guestsSheet) {
    errors.push({
      severity: "error",
      code: ISSUE.SHEET_MISSING,
      sheet: "Guests",
      message: `No "Guests" sheet found. The workbook has: ${
        workbook.worksheets.map((w) => `"${w.name}"`).join(", ") || "no sheets"
      }.`,
    });
  }
  if (!eventSheet) {
    errors.push({
      severity: "error",
      code: ISSUE.SHEET_MISSING,
      sheet: "Event",
      message: `No "Event" sheet found. The workbook has: ${
        workbook.worksheets.map((w) => `"${w.name}"`).join(", ") || "no sheets"
      }.`,
    });
  }

  // --- event sheet ----------------------------------------------------------
  let parsedEvent: ParsedEvent | null = null;
  let recoveredHostEmail: string | null = null;
  let recoveredEventId: string | null = null;

  if (eventSheet) {
    const required: EventColumn[] = [
      "event_id",
      "event_name",
      "venue_capacity",
      "host_email",
      "reminder_gap_minutes",
      "rsvp_window_minutes",
    ];
    const map = readHeaders<EventColumn>(eventSheet, EVENT_COLUMN_ALIASES);
    requireHeaders(eventSheet.name, map, required, EVENT_COLUMN_ALIASES, errors);

    const usedCols = Object.values(map.columns).filter((c): c is number => typeof c === "number");
    const dataRows: number[] = [];
    for (let r = map.headerRow + 1; r <= eventSheet.rowCount; r++) {
      if (!rowIsEmpty(eventSheet, r, usedCols)) dataRows.push(r);
    }

    if (dataRows.length === 0) {
      errors.push({
        severity: "error",
        code: ISSUE.EVENT_ROW_MISSING,
        sheet: eventSheet.name,
        row: map.headerRow + 1,
        message: `Sheet "${eventSheet.name}" has no event row. Add one row of event details below the headers.`,
      });
    } else if (dataRows.length > 1) {
      errors.push({
        severity: "error",
        code: ISSUE.EVENT_ROW_EXTRA,
        sheet: eventSheet.name,
        row: dataRows[1],
        message: `Sheet "${eventSheet.name}" has ${dataRows.length} event rows. This tool handles one event per upload; remove the extra rows.`,
      });
    }

    if (dataRows.length >= 1) {
      const r = dataRows[0];
      const read = (f: EventColumn): unknown => {
        const c = map.columns[f];
        return c === undefined ? null : cellToRaw(eventSheet!.getRow(r).getCell(c).value);
      };
      const colOf = (f: EventColumn) => {
        const c = map.columns[f];
        return c === undefined ? undefined : colLetter(c);
      };

      const eventId = canonicalText(read("event_id"));
      const eventName = canonicalText(read("event_name"));
      const hostEmailRaw = canonicalText(read("host_email"));
      const capacity = canonicalPositiveInt(read("venue_capacity"));
      const gap = canonicalPositiveInt(read("reminder_gap_minutes"));
      const window = canonicalPositiveInt(read("rsvp_window_minutes"));
      const hostEmail = hostEmailRaw ? canonicalEmail(hostEmailRaw) : null;

      recoveredEventId = eventId || null;
      recoveredHostEmail = hostEmail;

      if (map.columns.event_id !== undefined && !eventId) {
        errors.push({
          severity: "error",
          code: ISSUE.FIELD_REQUIRED,
          sheet: eventSheet.name,
          row: r,
          field: "event_id",
          column: colOf("event_id"),
          message: "Event ID is required. It prefixes every subject line the system sends.",
        });
      }
      if (map.columns.event_name !== undefined && !eventName) {
        errors.push({
          severity: "error",
          code: ISSUE.FIELD_REQUIRED,
          sheet: eventSheet.name,
          row: r,
          field: "event_name",
          column: colOf("event_name"),
          message: "Event name is required.",
        });
      }
      if (map.columns.host_email !== undefined) {
        if (!hostEmailRaw) {
          errors.push({
            severity: "error",
            code: ISSUE.FIELD_REQUIRED,
            sheet: eventSheet.name,
            row: r,
            field: "host_email",
            column: colOf("host_email"),
            message:
              "Host email is required. Without it there is nowhere to send the final headcount, so nothing can be launched.",
          });
        } else if (!hostEmail) {
          errors.push({
            severity: "error",
            code: ISSUE.EMAIL_INVALID,
            sheet: eventSheet.name,
            row: r,
            field: "host_email",
            column: colOf("host_email"),
            value: hostEmailRaw,
            message: `"${hostEmailRaw}" is not a valid email address.`,
          });
        }
      }

      const numeric: [EventColumn, number | null, string][] = [
        ["venue_capacity", capacity, "Venue capacity"],
        ["reminder_gap_minutes", gap, "Reminder gap"],
        ["rsvp_window_minutes", window, "RSVP window"],
      ];
      for (const [field, value, label] of numeric) {
        if (map.columns[field] === undefined) continue;
        if (value === null) {
          const raw = canonicalText(read(field));
          errors.push({
            severity: "error",
            code: raw === "" ? ISSUE.FIELD_REQUIRED : ISSUE.FIELD_INVALID,
            sheet: eventSheet.name,
            row: r,
            field,
            column: colOf(field),
            value: raw || undefined,
            message:
              raw === ""
                ? `${label} is required.`
                : `${label} must be a whole number greater than zero. Found "${raw}".`,
          });
        }
      }

      for (const [field, value, label] of [
        ["reminder_gap_minutes", gap, "Reminder gap"],
        ["rsvp_window_minutes", window, "RSVP window"],
      ] as [EventColumn, number | null, string][]) {
        if (value !== null && value > opts.maxIntervalMinutes) {
          errors.push({
            severity: "error",
            code: ISSUE.INTERVAL_TOO_LARGE,
            sheet: eventSheet.name,
            row: r,
            field,
            column: colOf(field),
            value: String(value),
            message: `${label} is ${value} minutes. The maximum configured interval is ${opts.maxIntervalMinutes} minutes.`,
          });
        }
      }

      if (gap !== null && window !== null && gap >= window) {
        warnings.push({
          severity: "warning",
          code: ISSUE.REMINDER_GAP_UNUSABLE,
          sheet: eventSheet.name,
          row: r,
          field: "reminder_gap_minutes",
          column: colOf("reminder_gap_minutes"),
          message: `The reminder gap (${gap} min) is not shorter than the RSVP window (${window} min), so no reminder can be sent before the window closes.`,
        });
      }

      if (eventId && eventName && hostEmail && capacity && gap && window) {
        parsedEvent = {
          eventId,
          eventName,
          venueCapacity: capacity,
          hostEmail,
          reminderGapMinutes: gap,
          rsvpWindowMinutes: window,
        };
      }
    }
  }

  // --- guests sheet ---------------------------------------------------------
  const guests: ParsedGuest[] = [];

  if (guestsSheet) {
    const required: GuestColumn[] = ["guest_id", "name", "email", "vip"];
    const map = readHeaders<GuestColumn>(guestsSheet, GUEST_COLUMN_ALIASES);
    // vip is required as a column but a blank cell means "not a VIP".
    requireHeaders(guestsSheet.name, map, required, GUEST_COLUMN_ALIASES, errors);

    const usedCols = Object.values(map.columns).filter((c): c is number => typeof c === "number");
    const seenIds = new Map<string, number>();
    const seenEmails = new Map<string, number>();
    let dataRowCount = 0;

    for (let r = map.headerRow + 1; r <= guestsSheet.rowCount; r++) {
      if (rowIsEmpty(guestsSheet, r, usedCols)) continue;
      dataRowCount += 1;

      if (dataRowCount > opts.maxRosterRows) {
        errors.push({
          severity: "error",
          code: ISSUE.ROSTER_TOO_LARGE,
          sheet: guestsSheet.name,
          row: r,
          message: `The roster has more than ${opts.maxRosterRows} guests, which is beyond what this tool accepts in one upload.`,
        });
        break;
      }

      const read = (f: GuestColumn): unknown => {
        const c = map.columns[f];
        return c === undefined ? null : cellToRaw(guestsSheet!.getRow(r).getCell(c).value);
      };
      const colOf = (f: GuestColumn) => {
        const c = map.columns[f];
        return c === undefined ? undefined : colLetter(c);
      };

      const guestId = canonicalText(read("guest_id"));
      const name = canonicalText(read("name"));
      const emailRaw = canonicalText(read("email"));
      const email = emailRaw ? canonicalEmail(emailRaw) : null;
      const vipRaw = read("vip");
      const vip = canonicalVip(vipRaw);
      let rowOk = true;

      if (!guestId) {
        rowOk = false;
        errors.push({
          severity: "error",
          code: ISSUE.FIELD_REQUIRED,
          sheet: guestsSheet.name,
          row: r,
          field: "guest_id",
          column: colOf("guest_id"),
          message: "Guest ID is required. Every line of the final report is keyed on it.",
        });
      }
      if (!name) {
        rowOk = false;
        errors.push({
          severity: "error",
          code: ISSUE.FIELD_REQUIRED,
          sheet: guestsSheet.name,
          row: r,
          field: "name",
          column: colOf("name"),
          message: "Guest name is required.",
        });
      }
      if (!emailRaw) {
        rowOk = false;
        errors.push({
          severity: "error",
          code: ISSUE.FIELD_REQUIRED,
          sheet: guestsSheet.name,
          row: r,
          field: "email",
          column: colOf("email"),
          message: `Guest ${guestId || `on row ${r}`} has no email address. Guests are reachable by email only.`,
        });
      } else if (!email) {
        rowOk = false;
        errors.push({
          severity: "error",
          code: ISSUE.EMAIL_INVALID,
          sheet: guestsSheet.name,
          row: r,
          field: "email",
          column: colOf("email"),
          value: emailRaw,
          message: `"${emailRaw}" is not a valid email address.`,
        });
      }
      if (vip === null) {
        rowOk = false;
        errors.push({
          severity: "error",
          code: ISSUE.VIP_INVALID,
          sheet: guestsSheet.name,
          row: r,
          field: "vip",
          column: colOf("vip"),
          value: canonicalText(vipRaw) || undefined,
          message: `VIP must read Yes or No. Found "${canonicalText(vipRaw)}". A misread VIP flag changes who gets a seat, so it is not assumed.`,
        });
      }

      if (guestId) {
        const key = guestIdKey(guestId);
        const prev = seenIds.get(key);
        if (prev !== undefined) {
          rowOk = false;
          errors.push({
            severity: "error",
            code: ISSUE.DUPLICATE_GUEST_ID,
            sheet: guestsSheet.name,
            row: r,
            field: "guest_id",
            column: colOf("guest_id"),
            value: guestId,
            message: `Guest ID "${guestId}" also appears on row ${prev}. Guest IDs must be unique within an event.`,
          });
        } else {
          seenIds.set(key, r);
        }
      }

      if (email) {
        const prev = seenEmails.get(email);
        if (prev !== undefined) {
          rowOk = false;
          errors.push({
            severity: "error",
            code: ISSUE.DUPLICATE_EMAIL,
            sheet: guestsSheet.name,
            row: r,
            field: "email",
            column: colOf("email"),
            value: email,
            message: `"${email}" also appears on row ${prev}. One address cannot map to two guests, because an inbound reply could not be attributed.`,
          });
        } else {
          seenEmails.set(email, r);
        }
      }

      if (rowOk && guestId && name && email && vip !== null) {
        guests.push({
          guestId,
          name,
          email,
          vip,
          rowIndex: guests.length,
          sourceRowNumber: r,
        });
      }
    }

    if (dataRowCount === 0) {
      errors.push({
        severity: "error",
        code: ISSUE.ROSTER_EMPTY,
        sheet: guestsSheet.name,
        row: map.headerRow + 1,
        message: `Sheet "${guestsSheet.name}" has no guests. Nothing can be launched from an empty roster.`,
      });
    }
  }

  if (parsedEvent && guests.length > 0 && parsedEvent.venueCapacity < guests.length) {
    warnings.push({
      severity: "warning",
      code: ISSUE.CAPACITY_BELOW_ROSTER,
      sheet: "Event",
      field: "venue_capacity",
      message: `Venue capacity is ${parsedEvent.venueCapacity} but the roster has ${guests.length} guests. Some parties will be waitlisted.`,
    });
  }

  if (errors.length > 0 || !parsedEvent) {
    if (!parsedEvent && errors.length === 0) {
      errors.push({
        severity: "error",
        code: ISSUE.EVENT_ROW_MISSING,
        sheet: "Event",
        message: "The event row could not be read.",
      });
    }
    return {
      ok: false,
      errors,
      warnings,
      hostEmail: recoveredHostEmail,
      eventId: recoveredEventId,
      fingerprint,
    };
  }

  return { ok: true, event: parsedEvent, guests, warnings, fingerprint };
}

import ExcelJS from "exceljs";

/**
 * Builds real .xlsx workbooks in memory.
 *
 * Used by the fixture script to write files, and by the demo seeder at
 * runtime. Building in memory matters for deployment: a serverless bundle
 * does not reliably include a `fixtures/` directory, so the seeded demo must
 * not read one from disk.
 *
 * The output still goes through the ordinary importer, so the demo is held to
 * the same import contract as a host upload.
 */

export interface GuestRow {
  guest_id: string;
  name: string;
  email: string;
  vip: string;
}

export interface EventRow {
  event_id: string;
  event_name: string;
  venue_capacity: number | string;
  host_email: string;
  reminder_gap_minutes: number | string;
  rsvp_window_minutes: number | string;
}

export const GUEST_HEADERS = ["guest_id", "name", "email", "vip"] as const;
export const EVENT_HEADERS = [
  "event_id",
  "event_name",
  "venue_capacity",
  "host_email",
  "reminder_gap_minutes",
  "rsvp_window_minutes",
] as const;

export interface BuildOptions {
  guests?: GuestRow[] | null;
  event?: EventRow | null;
  omitGuestsSheet?: boolean;
  omitEventSheet?: boolean;
  guestHeaders?: string[];
  extraEventRow?: EventRow;
}

export async function buildWorkbookBuffer(opts: BuildOptions): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();

  if (!opts.omitGuestsSheet) {
    const ws = wb.addWorksheet("Guests");
    ws.addRow([...(opts.guestHeaders ?? GUEST_HEADERS)]);
    for (const g of opts.guests ?? []) ws.addRow([g.guest_id, g.name, g.email, g.vip]);
  }

  if (!opts.omitEventSheet) {
    const ws = wb.addWorksheet("Event");
    ws.addRow([...EVENT_HEADERS]);
    for (const e of [opts.event, opts.extraEventRow]) {
      if (!e) continue;
      ws.addRow([
        e.event_id,
        e.event_name,
        e.venue_capacity,
        e.host_email,
        e.reminder_gap_minutes,
        e.rsvp_window_minutes,
      ]);
    }
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * The guided scenario from the brief.
 *
 * Capacity 4, a 120-minute window and a 30-minute reminder gap, so the run
 * demonstrates the owner's two-hour upload-to-close target exactly, with both
 * reminders landing strictly before the cutoff (at +30 and +60).
 */
export const GUIDED_EVENT: EventRow = {
  event_id: "EV-01",
  event_name: "Annual Client Dinner",
  venue_capacity: 4,
  host_email: "host@basilandbrass.example",
  reminder_gap_minutes: 30,
  rsvp_window_minutes: 120,
};

export const GUIDED_GUESTS: GuestRow[] = [
  { guest_id: "G001", name: "Neha Joshi", email: "neha.joshi@example.com", vip: "No" },
  { guest_id: "G002", name: "Arjun Mehta", email: "arjun.mehta@example.com", vip: "No" },
  { guest_id: "G003", name: "Priya Nair", email: "priya.nair@example.com", vip: "No" },
  { guest_id: "G004", name: "Rohan Kapoor", email: "rohan.kapoor@example.com", vip: "Yes" },
  { guest_id: "G005", name: "Sana Qureshi", email: "sana.qureshi@example.com", vip: "Yes" },
];

export function largeRoster(n: number): GuestRow[] {
  const first = ["Aarav", "Diya", "Vivaan", "Ananya", "Kabir", "Ishita", "Arnav", "Meera", "Reyansh", "Saanvi"];
  const last = ["Joshi", "Mehta", "Nair", "Kapoor", "Qureshi", "Iyer", "Desai", "Rao", "Bose", "Gill"];
  const rows: GuestRow[] = [];
  for (let i = 1; i <= n; i++) {
    const id = `G${String(i).padStart(3, "0")}`;
    rows.push({
      guest_id: id,
      name: `${first[i % first.length]} ${last[(i * 7) % last.length]}`,
      email: `${id.toLowerCase()}@example.com`,
      // Every seventh guest is a VIP so the large run exercises tiering.
      vip: i % 7 === 0 ? "Yes" : "No",
    });
  }
  return rows;
}

export function guidedWorkbook(): Promise<Buffer> {
  return buildWorkbookBuffer({ guests: GUIDED_GUESTS, event: GUIDED_EVENT });
}

/**
 * Everything is persisted as UTC epoch milliseconds and displayed in IST,
 * because Basil & Brass operate in Pune.
 */

const IST = "Asia/Kolkata";

const dateTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: IST,
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

const timeOnly = new Intl.DateTimeFormat("en-IN", {
  timeZone: IST,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: true,
});

export function formatIst(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return `${dateTime.format(new Date(ms))} IST`;
}

export function formatIstTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return `${timeOnly.format(new Date(ms))} IST`;
}

export function formatUtc(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return new Date(ms).toISOString().replace("T", " ").replace(".000Z", "Z");
}

/** "1h 12m" / "4m 30s" / "—". Negative durations clamp to "0s". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms <= 0) return "0s";
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

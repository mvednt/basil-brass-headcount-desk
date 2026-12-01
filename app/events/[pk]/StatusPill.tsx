/**
 * Status chips.
 *
 * Every status carries a glyph as well as a colour, so the four outcomes stay
 * distinguishable without relying on hue.
 */
const MAP: Record<string, { cls: string; glyph: string; label: string }> = {
  ATTENDING: { cls: "bb-pill-attending", glyph: "✓", label: "Attending" },
  DECLINED: { cls: "bb-pill-declined", glyph: "–", label: "Declined" },
  WAITLISTED: { cls: "bb-pill-waitlisted", glyph: "☰", label: "Waitlisted" },
  NO_REPLY: { cls: "bb-pill-noreply", glyph: "○", label: "No reply" },
  CLARIFYING: { cls: "bb-pill-waitlisted", glyph: "?", label: "Clarifying" },
  UNRESOLVED: { cls: "bb-pill-noreply", glyph: "?", label: "Unresolved" },
  ACCEPTED: { cls: "bb-pill-attending", glyph: "✓", label: "Accepted" },
};

export function StatusPill({ status }: { status: string }) {
  const entry = MAP[status] ?? { cls: "bb-pill-declined", glyph: "•", label: status };
  return (
    <span className={`bb-pill ${entry.cls}`}>
      <span aria-hidden="true">{entry.glyph}</span>
      {entry.label}
    </span>
  );
}

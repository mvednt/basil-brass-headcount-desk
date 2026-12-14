"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

interface ImportIssue {
  severity: string;
  code: string;
  message: string;
  sheet?: string;
  row?: number;
  field?: string;
  column?: string;
  value?: string;
}

interface UploadResponse {
  ok: boolean;
  error?: string;
  errors?: ImportIssue[];
  warnings?: ImportIssue[];
  eventPk?: string;
  eventId?: string;
  guests?: number;
  hostEmail?: string | null;
  notifiedHost?: boolean;
  duplicate?: boolean;
  launched?: boolean;
  invitesSent?: number;
  launchError?: string | null;
}

export function UploadForm({ canSeedDemo }: { canSeedDemo: boolean }) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<null | "upload" | "demo">(null);
  const [result, setResult] = useState<UploadResponse | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [reviewFirst, setReviewFirst] = useState(false);

  async function upload(file: File) {
    setBusy("upload");
    setResult(null);
    setFileName(file.name);
    try {
      const body = new FormData();
      body.append("workbook", file);
      body.append("review", reviewFirst ? "true" : "false");
      const res = await fetch("/api/upload", { method: "POST", body });
      const json = (await res.json()) as UploadResponse;
      setResult(json);
      if (json.eventPk && (json.ok || json.duplicate)) router.push(`/events/${json.eventPk}`);
    } catch {
      setResult({ ok: false, error: "The upload could not be sent. Check your connection and try again." });
    } finally {
      setBusy(null);
    }
  }

  async function seedDemo() {
    setBusy("demo");
    setResult(null);
    try {
      const res = await fetch("/api/demo/seed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeEdgeCases: true }),
      });
      const json = (await res.json()) as { ok: boolean; eventPk?: string; error?: string };
      if (json.ok && json.eventPk) router.push(`/events/${json.eventPk}`);
      else setResult({ ok: false, error: json.error ?? "The demo could not be seeded." });
    } catch {
      setResult({ ok: false, error: "The demo could not be seeded." });
    } finally {
      setBusy(null);
    }
  }

  const errors = result?.errors ?? [];
  const warnings = result?.warnings ?? [];

  return (
    <div className="space-y-3">
      <section className="bb-panel overflow-hidden">
        <div className="bb-panel-head">
          <p className="bb-label">Guest list</p>
          <p className="text-[12px] text-[var(--color-ink-faint)]">
            {reviewFirst
              ? "Nothing is sent until you review and launch"
              : "Invitations go out as soon as the file passes checking"}
          </p>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const f = e.dataTransfer.files?.[0];
            if (f) void upload(f);
          }}
          className={`m-3 flex flex-col items-center justify-center gap-3 rounded-md border border-dashed px-6 py-9 text-center transition-colors ${
            dragging
              ? "border-[var(--color-basil)] bg-[var(--color-basil-wash)]"
              : "border-[var(--color-line-strong)] bg-[var(--color-sunk)]/40"
          }`}
        >
          <p className="bb-title">Drop the .xlsx here</p>
          <p className="max-w-sm text-[12.5px] leading-snug text-[var(--color-ink-soft)]">
            A <strong>Guests</strong> sheet and an <strong>Event</strong> sheet with one row. The
            whole file is checked before an event is created, so a bad list sends nothing to
            anybody.
          </p>

          <label className="flex items-center gap-2 text-[12.5px] text-[var(--color-ink-soft)]">
            <input
              type="checkbox"
              checked={reviewFirst}
              onChange={(e) => setReviewFirst(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--color-basil)]"
            />
            Let me review the roster before anything is sent
          </label>

          <input
            ref={inputRef}
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void upload(f);
            }}
          />

          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              className="bb-btn bb-btn-primary"
              disabled={busy !== null}
              onClick={() => inputRef.current?.click()}
            >
              {busy === "upload" ? "Checking the file…" : "Choose a file"}
            </button>
            {canSeedDemo && (
              <button type="button" className="bb-btn" disabled={busy !== null} onClick={seedDemo}>
                {busy === "demo" ? "Seeding…" : "Run the guided demo"}
              </button>
            )}
          </div>
          {fileName && (
            <p className="bb-mono text-[11.5px] text-[var(--color-ink-faint)]">{fileName}</p>
          )}
        </div>
      </section>

      {result && !result.ok && (
        <section className="bb-panel overflow-hidden border-[var(--color-clay-edge)]">
          <div className="bb-panel-head border-[var(--color-clay-edge)] bg-[var(--color-clay-wash)]">
            <p className="text-[13px] font-semibold text-[var(--color-clay)]">
              {result.error ?? "The guest list could not be accepted."}
            </p>
            <span className="bb-pill bb-pill-alert">0 guest emails sent</span>
          </div>
          <p className="border-b border-[var(--color-line)] px-4 py-2.5 text-[12.5px] text-[var(--color-ink-soft)]">
            Fix the file and upload it again.
            {result.notifiedHost && " An error notice has gone to the host address in the file."}
            {result.hostEmail === null &&
              errors.length > 0 &&
              " No valid host address could be read, so these errors are shown here only — no address is guessed."}
          </p>

          {errors.length > 0 && (
            <div className="overflow-x-auto">
              <table className="bb-table">
                <thead>
                  <tr>
                    <th>Sheet</th>
                    <th className="bb-num">Row</th>
                    <th>Col</th>
                    <th>Field</th>
                    <th>What&rsquo;s wrong</th>
                  </tr>
                </thead>
                <tbody>
                  {errors.map((e, i) => (
                    <tr key={i}>
                      <td className="bb-mono">{e.sheet ?? "—"}</td>
                      <td className="bb-num bb-mono">{e.row ?? "—"}</td>
                      <td className="bb-mono">{e.column ?? "—"}</td>
                      <td className="bb-mono">{e.field ?? "—"}</td>
                      <td>{e.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {warnings.length > 0 && (
        <section className="bb-panel border-[var(--color-brass-edge)] bg-[var(--color-brass-wash)] p-3">
          <p className="bb-label text-[var(--color-brass-deep)]">Worth checking</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-[12.5px]">
            {warnings.map((w, i) => (
              <li key={i}>{w.message}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

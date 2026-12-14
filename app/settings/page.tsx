import Link from "next/link";
import { adminKeyRequired } from "@/lib/admin";
import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { getGmailAccount, googleConfigured, redirectUri } from "@/lib/gmail/oauth";
import { formatIst } from "@/lib/time";

export const dynamic = "force-dynamic";

function Step({ done, children }: { done: boolean; children: React.ReactNode }) {
  return (
    <li className="flex gap-2.5 text-[13px] leading-relaxed">
      <span
        aria-hidden="true"
        className={done ? "text-[var(--color-basil)]" : "text-[var(--color-ink-faint)]"}
      >
        {done ? "✓" : "○"}
      </span>
      <span className={done ? "" : "text-[var(--color-ink-soft)]"}>{children}</span>
    </li>
  );
}

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ connected?: string; error?: string; disconnected?: string }>;
}) {
  const { connected, error, disconnected } = await searchParams;
  const config = getConfig();
  const db = await getDb();
  const account = await getGmailAccount(db);
  const needsKey = adminKeyRequired();
  const gmailSelected = config.mailTransport === "gmail";

  return (
    <div className="max-w-3xl space-y-6">
      <section>
        <h1 className="bb-display">Sending mailbox</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-[var(--color-ink-soft)]">
          The desk sends invitations, reminders and the final report from one connected Gmail
          mailbox, and reads guest replies back out of it. No sending domain and no DNS records
          are involved.
        </p>
      </section>

      {connected && (
        <section className="bb-panel border-[var(--color-basil-edge)] bg-[var(--color-basil-wash)] p-4">
          <p className="bb-label text-[var(--color-basil)]">Connected</p>
          <p className="mt-1 text-[13px]">
            The desk will now send as <span className="bb-mono font-semibold">{connected}</span>.
          </p>
        </section>
      )}
      {disconnected && (
        <section className="bb-panel p-4">
          <p className="bb-label">Disconnected</p>
          <p className="mt-1 text-[13px] text-[var(--color-ink-soft)]">
            The stored token has been forgotten. To withdraw access at Google as well, remove this
            app at <span className="bb-mono">myaccount.google.com/permissions</span>.
          </p>
        </section>
      )}
      {error && (
        <section className="bb-panel border-[var(--color-clay-edge)] bg-[var(--color-clay-wash)] p-4">
          <p className="bb-label text-[var(--color-clay)]">That did not work</p>
          <p className="mt-1 text-[13px]">{error}</p>
        </section>
      )}

      <section className="bb-panel">
        <div className="bb-panel-head">
          <h2 className="bb-title text-[15px]">Status</h2>
          <span className={`bb-pill ${account ? "bb-pill-attending" : "bb-pill-noreply"}`}>
            {account ? "Mailbox connected" : "Not connected"}
          </span>
        </div>
        <div className="p-4">
          <ul className="space-y-2">
            <Step done={gmailSelected}>
              <span className="bb-mono font-semibold">BB_MAIL_TRANSPORT</span> is{" "}
              <span className="bb-mono">{config.mailTransport}</span>
              {gmailSelected ? "." : " — set it to gmail for real email to leave this deployment."}
            </Step>
            <Step done={googleConfigured()}>
              Google OAuth client configured (<span className="bb-mono">GOOGLE_CLIENT_ID</span> and{" "}
              <span className="bb-mono">GOOGLE_CLIENT_SECRET</span>).
            </Step>
            <Step done={Boolean(account)}>
              {account ? (
                <>
                  Sending as <span className="bb-mono font-semibold">{account.email}</span>, connected{" "}
                  {formatIst(account.connectedAtMs)}.
                </>
              ) : (
                "A mailbox has been connected and its token stored."
              )}
            </Step>
          </ul>

          <p className="mt-4 text-[12.5px] leading-relaxed text-[var(--color-ink-soft)]">
            The authorised redirect URI this deployment will use is{" "}
            <span className="bb-mono break-all font-semibold">{redirectUri()}</span>. It must match
            the one registered on the OAuth client exactly.
          </p>
        </div>
      </section>

      <section className="bb-panel">
        <div className="bb-panel-head">
          <h2 className="bb-title text-[15px]">{account ? "Replace or disconnect" : "Connect a mailbox"}</h2>
        </div>
        <div className="space-y-4 p-4">
          <form action="/api/google/connect" method="post" className="flex flex-wrap items-end gap-2">
            {needsKey && (
              <label className="flex-1 min-w-[220px] text-[13px]">
                <span className="bb-label block">Admin key</span>
                <input
                  type="password"
                  name="key"
                  required
                  autoComplete="off"
                  className="bb-input mt-1 w-full"
                  placeholder="BB_ADMIN_KEY"
                />
              </label>
            )}
            <button type="submit" className="bb-btn bb-btn-primary" disabled={!googleConfigured()}>
              {account ? "Connect a different mailbox" : "Connect Gmail"}
            </button>
          </form>

          <p className="text-[12.5px] leading-relaxed text-[var(--color-ink-soft)]">
            Google asks for permission to send mail and to read it. Reading is what lets the desk
            see guest replies; the narrower pair of scopes is requested rather than full mailbox
            access, so this app cannot delete mail or change account settings.
          </p>

          {account && (
            <form action="/api/google/disconnect" method="post" className="flex flex-wrap items-end gap-2 border-t border-[var(--color-line)] pt-4">
              {needsKey && (
                <label className="flex-1 min-w-[220px] text-[13px]">
                  <span className="bb-label block">Admin key</span>
                  <input
                    type="password"
                    name="key"
                    required
                    autoComplete="off"
                    className="bb-input mt-1 w-full"
                    placeholder="BB_ADMIN_KEY"
                  />
                </label>
              )}
              <button type="submit" className="bb-btn">
                Disconnect
              </button>
            </form>
          )}
        </div>
      </section>

      <section className="bb-panel">
        <div className="bb-panel-head">
          <h2 className="bb-title text-[15px]">How replies find their way back</h2>
        </div>
        <div className="space-y-2 p-4 text-[13px] leading-relaxed text-[var(--color-ink-soft)]">
          <p>
            Each invitation carries a reply address of the form{" "}
            <span className="bb-mono">you+&lt;token&gt;@gmail.com</span>. Gmail delivers every{" "}
            <span className="bb-mono">+tag</span> variant to the same inbox, so one mailbox gives
            every guest a distinct, unguessable return address without a single DNS record.
          </p>
          <p>
            Each scheduler tick reads recent mail, matches those tokens back to guests, and hands
            the text to the same interpreter and the same five checks a webhook would. A reply
            whose plus address a mail client stripped still matches on the{" "}
            <span className="bb-mono">[EV-xx]</span> subject tag plus the sender address.
          </p>
        </div>
      </section>

      {config.problems.length > 0 && (
        <section className="bb-panel border-[var(--color-clay-edge)]">
          <div className="bb-panel-head">
            <h2 className="bb-title text-[15px]">Configuration notes</h2>
          </div>
          <ul className="space-y-2 p-4">
            {config.problems.map((p) => (
              <li key={p.field} className="text-[13px] leading-relaxed">
                <span className="bb-mono font-semibold">{p.field}</span>
                <span className="text-[var(--color-ink-soft)]"> — {p.message}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <p className="text-[13px]">
        <Link href="/" className="underline underline-offset-2">
          Back to the desk
        </Link>
      </p>
    </div>
  );
}

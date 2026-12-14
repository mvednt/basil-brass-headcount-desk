import type { Metadata } from "next";
import { Instrument_Serif, Inter } from "next/font/google";
import Link from "next/link";
import "./globals.css";
import { getConfig } from "@/lib/config";

const instrumentSerif = Instrument_Serif({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-instrument-serif",
  display: "swap",
});

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Basil & Brass Headcount Desk",
  description:
    "Upload a guest list, let guests reply by email in their own words, and get a verified final headcount and dietary summary.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const config = getConfig();

  return (
    <html lang="en" className={`${instrumentSerif.variable} ${inter.variable}`}>
      <body className="min-h-screen">
        <header className="sticky top-0 z-30 border-b border-[var(--color-line)] bg-[var(--color-paper)]/95 backdrop-blur">
          <div className="mx-auto flex max-w-[1240px] items-center gap-4 px-4 py-2.5 sm:px-6">
            <Link href="/" className="group flex items-baseline gap-2">
              <span className="bb-title text-[19px] leading-none">Basil &amp; Brass</span>
              <span className="hidden h-3 w-px bg-[var(--color-brass)] sm:block" aria-hidden="true" />
              <span className="hidden text-[10.5px] font-semibold uppercase tracking-[0.13em] text-[var(--color-ink-faint)] sm:block">
                Headcount Desk
              </span>
            </Link>

            <div className="ml-auto flex items-center gap-1.5">
              <Link
                href="/settings"
                className="mr-1 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--color-ink-faint)] underline-offset-4 hover:text-[var(--color-ink)] hover:underline"
              >
                Mailbox
              </Link>
              {config.isSimulation ? (
                <span
                  className="bb-pill bb-pill-waitlisted"
                  title="No real email can leave this mode."
                >
                  <span aria-hidden="true">◎</span> Simulation
                </span>
              ) : (
                <span className="bb-pill bb-pill-alert" title={`Live ${config.mailTransport} transport`}>
                  <span aria-hidden="true">▲</span> Live · {config.mailTransport}
                </span>
              )}
              <span
                className="bb-pill bb-pill-declined"
                title={
                  config.modelProvider === "anthropic"
                    ? "Deterministic patterns first; a structured-output model handles what they cannot."
                    : "Deterministic pattern interpreter only. No model key configured."
                }
              >
                {config.modelProvider === "anthropic" ? "Rules + model" : "Rules only"}
              </span>
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-[1240px] px-4 py-6 sm:px-6 sm:py-8">{children}</main>

        <footer className="mx-auto max-w-[1240px] border-t border-[var(--color-line)] px-4 py-5 text-[12px] text-[var(--color-ink-faint)] sm:px-6">
          Guests and the host are the only people this system ever emails. There is no caterer
          contact, no CC and no forwarding anywhere in it.
        </footer>
      </body>
    </html>
  );
}

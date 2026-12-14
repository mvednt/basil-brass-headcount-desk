/**
 * Runtime configuration.
 *
 * The governing rule from the brief: keyless by default. With no environment
 * at all the app runs in Simulation mode — simulated mailbox, deterministic
 * interpreter, virtual clock — and no real email can leave the process.
 *
 * A misconfigured real transport is surfaced as an actionable error rather
 * than silently degraded to simulation, because silently switching transports
 * mid-event is exactly the failure the brief forbids.
 */

export type MailTransportKind = "simulated" | "smtp" | "resend" | "gmail";
export type ModelProviderKind = "deterministic" | "anthropic";

export interface ConfigProblem {
  field: string;
  message: string;
}

export interface AppConfig {
  mailTransport: MailTransportKind;
  mailFrom: string;
  /** Display name on outbound mail. The Gmail transport can set only this. */
  mailFromName: string;
  /**
   * Hard rail for non-simulated transports. When set, any outbound message
   * addressed outside this list is blocked and recorded, never delivered.
   */
  allowedTestRecipients: string[] | null;

  smtp: { host: string; port: number; user?: string; pass?: string; secure: boolean } | null;
  resend: { apiKey: string; inboundSecret?: string } | null;
  /** OAuth client for the Gmail transport. The refresh token lives in the database, not here. */
  google: { clientId: string; clientSecret: string } | null;
  /** Gates connecting and disconnecting the sending mailbox. */
  adminKey?: string;

  modelProvider: ModelProviderKind;
  modelTimeoutMs: number;
  anthropicApiKey?: string;
  anthropicModel: string;

  replyDomain: string;
  publicBaseUrl: string;

  /** True when nothing can reach a real mailbox. */
  isSimulation: boolean;
  /** Problems that make the configured real transport unusable. */
  problems: ConfigProblem[];

  maxUploadBytes: number;
  maxRosterRows: number;
  /** The brief's upper bound on any configured interval. */
  maxIntervalMinutes: number;
  /** Operating target from upload to close. */
  slaMinutes: number;
}

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() !== "" ? v.trim() : undefined;
}

function intEnv(name: string, fallback: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function readConfig(): AppConfig {
  const problems: ConfigProblem[] = [];

  const transportRaw = (env("BB_MAIL_TRANSPORT") ?? "simulated").toLowerCase();
  const known: string[] = ["simulated", "smtp", "resend", "gmail"];
  let mailTransport: MailTransportKind = known.includes(transportRaw)
    ? (transportRaw as MailTransportKind)
    : "simulated";
  if (!known.includes(transportRaw)) {
    problems.push({
      field: "BB_MAIL_TRANSPORT",
      message: `Unknown transport "${transportRaw}". Expected simulated, smtp, resend or gmail. Falling back to simulated.`,
    });
  }

  let smtp: AppConfig["smtp"] = null;
  if (mailTransport === "smtp") {
    const host = env("BB_SMTP_HOST");
    if (!host) {
      problems.push({ field: "BB_SMTP_HOST", message: "SMTP transport selected but BB_SMTP_HOST is not set." });
      mailTransport = "simulated";
    } else {
      smtp = {
        host,
        port: intEnv("BB_SMTP_PORT", 1025),
        user: env("BB_SMTP_USER"),
        pass: env("BB_SMTP_PASS"),
        secure: (env("BB_SMTP_SECURE") ?? "false") === "true",
      };
    }
  }

  let resend: AppConfig["resend"] = null;
  if (mailTransport === "resend") {
    const apiKey = env("BB_RESEND_API_KEY");
    if (!apiKey) {
      problems.push({
        field: "BB_RESEND_API_KEY",
        message: "Resend transport selected but BB_RESEND_API_KEY is not set.",
      });
      mailTransport = "simulated";
    } else {
      resend = { apiKey, inboundSecret: env("BB_RESEND_INBOUND_SECRET") };
      if (!resend.inboundSecret) {
        problems.push({
          field: "BB_RESEND_INBOUND_SECRET",
          message:
            "Resend transport is configured but no inbound signing secret is set. Inbound webhooks will be rejected as unverified.",
        });
      }
    }
  }

  // The Gmail transport needs an OAuth client here; the mailbox itself is
  // connected at runtime and its refresh token is stored in the database.
  let google: AppConfig["google"] = null;
  if (mailTransport === "gmail") {
    const clientId = env("GOOGLE_CLIENT_ID");
    const clientSecret = env("GOOGLE_CLIENT_SECRET");
    if (!clientId || !clientSecret) {
      problems.push({
        field: "GOOGLE_CLIENT_ID",
        message:
          "Gmail transport selected but GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not both set. Falling back to simulated.",
      });
      mailTransport = "simulated";
    } else {
      google = { clientId, clientSecret };
      if (!env("BB_ADMIN_KEY")) {
        problems.push({
          field: "BB_ADMIN_KEY",
          message:
            "Gmail transport is configured without BB_ADMIN_KEY. Anyone who can reach this deployment could then connect or disconnect the sending mailbox.",
        });
      }
    }
  }

  const modelRaw = (env("BB_MODEL_PROVIDER") ?? "deterministic").toLowerCase();
  let modelProvider: ModelProviderKind = modelRaw === "anthropic" ? "anthropic" : "deterministic";
  const anthropicApiKey = env("BB_ANTHROPIC_API_KEY") ?? env("ANTHROPIC_API_KEY");
  if (modelProvider === "anthropic" && !anthropicApiKey) {
    problems.push({
      field: "BB_ANTHROPIC_API_KEY",
      message:
        "Model provider is set to anthropic but no API key is present. Replies will use the deterministic interpreter only.",
    });
    modelProvider = "deterministic";
  }

  const allowedRaw = env("BB_ALLOWED_TEST_RECIPIENTS");
  const allowedTestRecipients = allowedRaw
    ? allowedRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : null;

  if (mailTransport !== "simulated" && !allowedTestRecipients) {
    problems.push({
      field: "BB_ALLOWED_TEST_RECIPIENTS",
      message:
        "A real transport is active with no recipient allowlist. Set BB_ALLOWED_TEST_RECIPIENTS to restrict outbound mail to addresses you have authorised.",
    });
  }

  return {
    mailTransport,
    mailFrom: env("BB_MAIL_FROM") ?? "headcount@basilandbrass.example",
    mailFromName: env("BB_MAIL_FROM_NAME") ?? "Basil & Brass Headcount Desk",
    allowedTestRecipients,
    smtp,
    resend,
    google,
    adminKey: env("BB_ADMIN_KEY"),
    modelProvider,
    modelTimeoutMs: intEnv("BB_MODEL_TIMEOUT_MS", 8000),
    anthropicApiKey,
    anthropicModel: env("BB_ANTHROPIC_MODEL") ?? "claude-sonnet-5-5",
    replyDomain: env("BB_REPLY_DOMAIN") ?? "reply.basilandbrass.example",
    publicBaseUrl: env("BB_PUBLIC_BASE_URL") ?? "http://localhost:3000",
    isSimulation: mailTransport === "simulated",
    problems,
    maxUploadBytes: intEnv("BB_MAX_UPLOAD_BYTES", 2 * 1024 * 1024),
    maxRosterRows: intEnv("BB_MAX_ROSTER_ROWS", 1000),
    maxIntervalMinutes: 120,
    slaMinutes: 120,
  };
}

let cached: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cached) cached = readConfig();
  return cached;
}

/** Tests mutate process.env and need the cache dropped. */
export function resetConfigCache(): void {
  cached = null;
}

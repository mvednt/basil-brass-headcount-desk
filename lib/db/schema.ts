/**
 * One DDL string for both engines.
 *
 * Every construct here is accepted by SQLite 3.38+ and PostgreSQL 12+:
 *  - `TEXT` / `INTEGER` / `BIGINT` (SQLite is permissive about type names and
 *    gives BIGINT integer affinity).
 *  - `CREATE TABLE IF NOT EXISTS`, `CREATE UNIQUE INDEX IF NOT EXISTS`.
 *  - `ON CONFLICT DO NOTHING` (SQLite >= 3.24, Postgres >= 9.5).
 *
 * Deliberately absent: AUTOINCREMENT/SERIAL (ids are app-generated UUIDs),
 * date/time types (instants are BIGINT epoch ms), BLOB (workbook bytes are
 * stored base64 in TEXT so one column type works on both engines), and
 * `FOR UPDATE SKIP LOCKED` (job claiming uses a portable compare-and-swap).
 */
export const SCHEMA_SQL = `
-- ---------------------------------------------------------------------------
-- Key/value for the virtual clock and other process-wide state.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_state (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

-- ---------------------------------------------------------------------------
-- One row per uploaded, accepted workbook. Holds the immutable source bytes so
-- a controlled rerun operates on exactly the input that was launched.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS events (
  id                        TEXT PRIMARY KEY,
  event_id                  TEXT NOT NULL,
  event_name                TEXT NOT NULL,
  venue_capacity            INTEGER NOT NULL,
  host_email                TEXT NOT NULL,
  reminder_gap_minutes      INTEGER NOT NULL,
  rsvp_window_minutes       INTEGER NOT NULL,

  workbook_fingerprint      TEXT NOT NULL,
  workbook_filename         TEXT NOT NULL,
  workbook_b64              TEXT NOT NULL,

  -- DRAFT | LAUNCHED | CLOSING | CLOSED | CLOSE_FAILED
  status                    TEXT NOT NULL,

  created_at_ms             BIGINT NOT NULL,
  launched_at_ms            BIGINT,
  first_dispatch_at_ms      BIGINT,
  cutoff_at_ms              BIGINT,
  closed_at_ms              BIGINT,

  -- SLA instrumentation (upload -> launch -> first dispatch).
  upload_to_launch_ms       BIGINT,
  launch_to_dispatch_ms     BIGINT,

  demo_mode                 INTEGER NOT NULL DEFAULT 1,
  mail_transport            TEXT NOT NULL DEFAULT 'simulated',
  notes                     TEXT
);

-- Duplicate-launch policy: the same workbook cannot be launched twice, and a
-- business event id cannot be launched twice with different content either
-- (enforced additionally in code against non-DRAFT rows).
CREATE UNIQUE INDEX IF NOT EXISTS ux_events_id_fingerprint
  ON events (event_id, workbook_fingerprint);

-- ---------------------------------------------------------------------------
-- Roster. row_index preserves original workbook order for the report.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS guests (
  id                     TEXT PRIMARY KEY,
  event_pk               TEXT NOT NULL,
  guest_id               TEXT NOT NULL,
  name                   TEXT NOT NULL,
  email                  TEXT NOT NULL,
  vip                    INTEGER NOT NULL DEFAULT 0,
  row_index              INTEGER NOT NULL,
  source_row_number      INTEGER NOT NULL,

  -- Opaque per-event/guest reply token. Never derived from the email address.
  reply_token            TEXT NOT NULL,

  -- Live interpretation state, distinct from the final allocated status.
  -- NO_REPLY | ACCEPTED | DECLINED | AMBIGUOUS | CLARIFYING
  rsvp_state             TEXT NOT NULL DEFAULT 'NO_REPLY',
  -- Final allocated status, written only at close.
  -- ATTENDING | DECLINED | WAITLISTED | NO_REPLY
  final_status           TEXT,
  final_seats            INTEGER NOT NULL DEFAULT 0,

  -- Guest + companions. NULL means "attending but size not yet established".
  party_size             INTEGER,
  party_size_known       INTEGER NOT NULL DEFAULT 0,

  -- Priority time: when the current clear acceptance first became actionable.
  acceptance_at_ms       BIGINT,

  suppressed             INTEGER NOT NULL DEFAULT 0,
  suppression_reason     TEXT,
  suppressed_at_ms       BIGINT,

  reminders_sent         INTEGER NOT NULL DEFAULT 0,
  clarifications_sent    INTEGER NOT NULL DEFAULT 0,
  last_reply_at_ms       BIGINT,

  bounced                INTEGER NOT NULL DEFAULT 0,
  bounce_reason          TEXT,

  -- Why a zero-seat outcome happened, kept distinct from the public status.
  unresolved_reason      TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_guests_event_guestid ON guests (event_pk, guest_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_guests_event_email   ON guests (event_pk, email);
CREATE UNIQUE INDEX IF NOT EXISTS ux_guests_token         ON guests (reply_token);
CREATE INDEX        IF NOT EXISTS ix_guests_event         ON guests (event_pk);

-- ---------------------------------------------------------------------------
-- Dietary claims, one row per (person, requirement). Overlapping requirements
-- for the same person are separate rows by design.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dietary_claims (
  id              TEXT PRIMARY KEY,
  event_pk        TEXT NOT NULL,
  guest_pk        TEXT NOT NULL,
  inbound_pk      TEXT,
  -- 'self' | 'companion:1' | a name the guest actually wrote
  person_label    TEXT NOT NULL,
  requirement     TEXT NOT NULL,
  is_allergy      INTEGER NOT NULL DEFAULT 0,
  -- CONFIRMED (linked to an identified person) | UNKNOWN (unresolved detail)
  status          TEXT NOT NULL,
  raw_text        TEXT NOT NULL,
  evidence_span   TEXT NOT NULL,
  created_at_ms   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_diet_event ON dietary_claims (event_pk);
CREATE INDEX IF NOT EXISTS ix_diet_guest ON dietary_claims (guest_pk);

-- ---------------------------------------------------------------------------
-- Inbound receipts. Persisted before any interpretation runs.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inbound_messages (
  id                   TEXT PRIMARY KEY,
  event_pk             TEXT,
  guest_pk             TEXT,
  -- Durable provider identifier; the dedupe key.
  provider_message_id  TEXT NOT NULL,
  received_at_ms       BIGINT NOT NULL,
  from_email           TEXT NOT NULL,
  to_email             TEXT NOT NULL,
  subject              TEXT NOT NULL,
  raw_body             TEXT NOT NULL,
  cleaned_body         TEXT NOT NULL,
  token                TEXT,
  is_automated         INTEGER NOT NULL DEFAULT 0,
  signature_verified   INTEGER NOT NULL DEFAULT 0,
  accepted             INTEGER NOT NULL DEFAULT 0,
  -- sender_mismatch | duplicate | closed_event | automated | unverified |
  -- unknown_token | late (audit-only) | suppressed
  rejection_reason     TEXT,
  late                 INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_inbound_provider_id ON inbound_messages (provider_message_id);
CREATE INDEX        IF NOT EXISTS ix_inbound_event       ON inbound_messages (event_pk);
CREATE INDEX        IF NOT EXISTS ix_inbound_guest       ON inbound_messages (guest_pk);

-- ---------------------------------------------------------------------------
-- What the interpreter proposed and what the deterministic checker decided.
-- The model never writes facts; it only produces rows here.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS interpretations (
  id                TEXT PRIMARY KEY,
  event_pk          TEXT NOT NULL,
  guest_pk          TEXT NOT NULL,
  inbound_pk        TEXT NOT NULL,
  -- deterministic | model | stub
  source            TEXT NOT NULL,
  model_name        TEXT,
  prompt_version    TEXT,
  schema_version    TEXT,
  latency_ms        INTEGER,
  fallback_reason   TEXT,
  -- yes | no | unclear
  intent            TEXT NOT NULL,
  party_size        INTEGER,
  party_size_known  INTEGER NOT NULL DEFAULT 0,
  opt_out           INTEGER NOT NULL DEFAULT 0,
  proposal_json     TEXT NOT NULL,
  checker_passed    INTEGER NOT NULL DEFAULT 0,
  checker_json      TEXT NOT NULL,
  created_at_ms     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_interp_event ON interpretations (event_pk);
CREATE INDEX IF NOT EXISTS ix_interp_guest ON interpretations (guest_pk);

-- ---------------------------------------------------------------------------
-- Applied state transitions (audit trail for the guest drawer timeline).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS state_changes (
  id            TEXT PRIMARY KEY,
  event_pk      TEXT NOT NULL,
  guest_pk      TEXT,
  inbound_pk    TEXT,
  at_ms         BIGINT NOT NULL,
  from_state    TEXT,
  to_state      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  actor         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_state_event ON state_changes (event_pk);
CREATE INDEX IF NOT EXISTS ix_state_guest ON state_changes (guest_pk);

-- ---------------------------------------------------------------------------
-- Outbox. One row per logical message; idempotency_key is the send claim.
-- Delivery state here is deliberately separate from report state.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox (
  id                   TEXT PRIMARY KEY,
  -- Nullable: a rejected workbook produces one host error notice before any
  -- event row exists. Those rows carry rejected_event_id instead.
  event_pk             TEXT,
  rejected_event_id    TEXT,
  guest_pk             TEXT,
  -- INVITE | REMINDER | CLARIFICATION | WAITLIST |
  -- HOST_REPORT | HOST_ESCALATION | HOST_VALIDATION_ERROR | HOST_EXCEPTION
  kind                 TEXT NOT NULL,
  idempotency_key      TEXT NOT NULL,
  to_email             TEXT NOT NULL,
  subject              TEXT NOT NULL,
  body_text            TEXT NOT NULL,
  -- QUEUED | SENDING | SENT | FAILED | BLOCKED | AMBIGUOUS | CANCELLED
  status               TEXT NOT NULL,
  attempts             INTEGER NOT NULL DEFAULT 0,
  next_attempt_at_ms   BIGINT,
  provider_message_id  TEXT,
  transport            TEXT NOT NULL,
  error                TEXT,
  created_at_ms        BIGINT NOT NULL,
  sent_at_ms           BIGINT,
  snapshot_pk          TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_outbox_idem ON outbox (idempotency_key);
CREATE INDEX        IF NOT EXISTS ix_outbox_event ON outbox (event_pk);
CREATE INDEX        IF NOT EXISTS ix_outbox_status ON outbox (status, next_attempt_at_ms);

-- ---------------------------------------------------------------------------
-- Durable due-job loop. Restart-safe: a claim that is never completed expires
-- and becomes claimable again.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS jobs (
  id                TEXT PRIMARY KEY,
  event_pk          TEXT NOT NULL,
  -- REMINDER | CLARIFY_TIMEOUT | CUTOFF_CLOSE | FLUSH_OUTBOX
  kind              TEXT NOT NULL,
  payload_json      TEXT NOT NULL,
  due_at_ms         BIGINT NOT NULL,
  -- PENDING | CLAIMED | DONE | FAILED | CANCELLED
  status            TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  claim_token       TEXT,
  claimed_at_ms     BIGINT,
  claim_expires_ms  BIGINT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  created_at_ms     BIGINT NOT NULL,
  completed_at_ms   BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_jobs_idem ON jobs (idempotency_key);
CREATE INDEX        IF NOT EXISTS ix_jobs_due  ON jobs (status, due_at_ms);
CREATE INDEX        IF NOT EXISTS ix_jobs_event ON jobs (event_pk);

-- ---------------------------------------------------------------------------
-- Immutable checked snapshots produced at cutoff.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS snapshots (
  id                     TEXT PRIMARY KEY,
  event_pk               TEXT NOT NULL,
  seq                    INTEGER NOT NULL,
  frozen_at_ms           BIGINT NOT NULL,
  created_at_ms          BIGINT NOT NULL,
  payload_json           TEXT NOT NULL,
  checks_json            TEXT NOT NULL,
  checks_passed          INTEGER NOT NULL DEFAULT 0,
  released               INTEGER NOT NULL DEFAULT 0,
  blocked_reason         TEXT,
  rerun_of               TEXT,
  report_body            TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_snapshots_event_seq ON snapshots (event_pk, seq);
CREATE INDEX        IF NOT EXISTS ix_snapshots_event     ON snapshots (event_pk);

-- ---------------------------------------------------------------------------
-- General audit log for things that are not guest state changes.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  id          TEXT PRIMARY KEY,
  event_pk    TEXT,
  at_ms       BIGINT NOT NULL,
  kind        TEXT NOT NULL,
  summary     TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS ix_audit_event ON audit_log (event_pk, at_ms);
`;

/**
 * The tables SCHEMA_SQL creates. Used to decide whether a Postgres schema is
 * already fully provisioned, so a least-privilege deployment role never has to
 * run DDL it does not have the ownership to run.
 */
export const EXPECTED_TABLES = [
  "app_state",
  "events",
  "guests",
  "dietary_claims",
  "inbound_messages",
  "interpretations",
  "state_changes",
  "outbox",
  "jobs",
  "snapshots",
  "audit_log",
] as const;

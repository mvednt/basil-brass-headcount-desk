# Basil & Brass Headcount Desk

**Excel in → natural-language email replies → verified host report.**

A host uploads one `.xlsx` guest list. Every guest is emailed once and asked whether they are
coming, whether they are bringing anyone, and about dietary needs. Guests reply in their own
words. The desk chases non-responders, interprets replies, verifies each one against the text the
guest actually wrote, allocates seats VIP-first at the deadline, and sends the host one final
headcount — plus a separate escalation for any VIP who never answered.

Guests and the host are the only recipients. There is no caterer contact, no CC/BCC and no
forwarding anywhere in the system.

![The event desk](docs/screenshots/event-desk.jpg)

---

## Quick start

No keys, no services, no Docker. A clean checkout runs the whole workflow.

```bash
npm install
```

```bash
npm run demo
```

That resets the local store, writes the fixtures and starts the app on
<http://localhost:3000>. Click **Run the guided demo** to play a complete event through the real
engine, then use **Skip to close** to produce the host report.

To see the finished report in the terminal instead:

```bash
npm run seed
```

---

## What was actually verified

Everything in this table was run in this repository and passed. Commands are reproducible.

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| `npm run lint` | no ESLint warnings or errors |
| `npm run build` | compiles; 8 routes |
| `npm test` | **174 passed** (6 unit files, 2 integration files) |
| `npm run test:e2e` | **7 passed** (Playwright, Chromium) |

Measured results from the run, printed by the suite itself:

- **Replay corpus:** 44 labeled replies — `falseAccepts: 0`, `missedOptOuts: 0`, `countErrors: 0`,
  `ungroundedDietaryClaims: 0`, 7 deliberately handed off to the model path.
- **120-guest run:** full upload → launch → 90 replies → close with exact reconciliation, in
  **92 ms** on local SQLite.
- **Supplied workbook:** `fixtures/supplied/BasilBrass_Input_Template.xlsx` is committed and
  parsed by the real importer in `tests/unit/workbook.test.ts`. Workbook compatibility is a tested
  claim here, not an assertion.

The UI was opened in a browser and exercised by hand as well as by Playwright; the screenshots in
`docs/screenshots/` are from that verified run.

**Verified live, end to end, on the deployed site** (14 Dec 2026, mailbox
`…@pg27.mesaschool.co`): a 2-guest roster uploaded by HTTP, both invitations delivered to a real
inbox about 4 seconds later; a free-text reply — *"Yes, I'll be there with my wife. She's
vegetarian."* — polled from Gmail, interpreted as `ACCEPTED`, party of 2, with the dietary
requirement attributed to the companion rather than the guest and grounded in the quoted span; the
window closed with all nine release checks passing; the host's final headcount and a VIP escalation
both delivered. A junk file and a workbook with no `Event` sheet were each rejected with `422`,
named errors, and `guestEmailsSent: 0`.

Every live run, with timestamps and the delivered text, is logged in
[`docs/LIVE-RUN.md`](docs/LIVE-RUN.md).

**Not verified** — see [Known limitations](#known-limitations) for the full list: the live
Anthropic model path, Resend, and SMTP/Mailpit.

---

## The import contract

Read from the bytes of the supplied template, not assumed:

| Sheet | Required headers | Example row |
| --- | --- | --- |
| `Guests` | `guest_id`, `name`, `email`, `vip` | `G001`, `Neha Joshi`, `neha.joshi@example.com`, `Yes` |
| `Event` | `event_id`, `event_name`, `venue_capacity`, `host_email`, `reminder_gap_minutes`, `rsvp_window_minutes` | `EV-01`, `Annual Client Dinner`, `60`, `host@example.com`, `15`, `45` |

Notes on the real file: strings are stored inline (there is no `sharedStrings` part) and the three
numeric columns are genuine numbers. The reader never assumes a cell's type.

**Accepted aliases** are explicit, not guessed. Headers are matched after lowercasing, stripping
accents, and collapsing `_`/`-`/whitespace:

- `guest_id` ← `guestid`, `guest id`, `id`
- `name` ← `guest_name`, `full name`
- `email` ← `email address`, `guest_email`
- `vip` ← `is_vip`, `vip?`
- `venue_capacity` ← `capacity`
- `reminder_gap_minutes` ← `reminder_gap`, `reminder_minutes`
- `rsvp_window_minutes` ← `rsvp_window`, `window_minutes`

**Validation.** Both sheets required; exactly one event row; non-empty roster; positive integer
capacity and timings (≤ 120 minutes); valid host and guest emails; event-scoped unique guest IDs
and unique recipient addresses; strict VIP normalisation (`Yes/No/Y/N/true/false/1/0`, blank = No —
anything else is a row error, because a misread VIP flag changes who gets a seat). Errors carry
sheet, row, column and field.

**A rejected workbook sends zero guest emails by construction**, not by policy: `parseWorkbook`
never touches the database, and no event, roster, send claim or job exists until it returns `ok`.
If a valid host address can be read from the file, exactly one error notice goes to it; if not,
errors are shown in the uploader only and no address is ever guessed.

---

## Component map

Six stages, with the actor responsible at each. Host exception review is an **exception path** —
normal operation needs no human after launch.

| Stage | Host | Guest | Scheduler / rules | Model | Checker / mail transport |
| --- | --- | --- | --- | --- | --- |
| **Trigger** | Uploads `.xlsx`, reviews preview, presses Launch | — | Cutoff job armed from first dispatch | — | — |
| **Input** | Sees row/column errors beside the field | — | Bounded upload, ExcelJS parse, Zod shapes | — | Rejected file ⇒ one host error notice |
| **Context** | — | Receives one invitation | Roster, capacity, deadline, opaque per-guest reply token persisted | — | Outbox send claim per logical message |
| **Processing** | — | Replies in free text | Inbound verified, deduped, quoted history stripped, server-stamped receive time | — | Suppression and cutoff re-read before every dispatch |
| **AI** | — | — | Deterministic patterns run **first** | Proposes a structured reading **only** when patterns cannot: intent, party size, dietary claims, evidence spans | **Five checks** re-verify every span before a fact is written |
| **Output** | Receives one final headcount; **reviews exceptions** (unanswered VIP, blocked release, bounce) | Waitlisted parties told plainly they have no seats | Allocation frozen at cutoff, VIP-first | — | **Nine checks** gate the release; failure blocks the report but never the escalations |

```
 upload ──► validate ──► launch ──► invite ──► [reminder ×≤2] ──► reply
                │                                                   │
                │ (rejected: 1 host notice, 0 guest mail)           ▼
                │                                    deterministic ──► model (optional)
                │                                                   │
                │                                              five checks
                │                                                   │
                │                        ┌──────────────────────────┼───────────────┐
                │                        ▼                          ▼               ▼
                │                     accept                   clarify ×1       suppress
                │                                                   │
                ▼                                                   ▼
             cutoff ──► freeze ──► allocate (VIP, then FIFO) ──► nine checks
                                                                    │
                                              pass ────────────────┴──────────── fail
                                                │                                  │
                                    host report + waitlist notices      host exception notice
                                                │                                  │
                                                └───── VIP escalations (always) ───┘
```

---

## Maker–checker, without a second model

The interpreter is the **maker**: it proposes a structured reading and nothing else. It holds no
mail, database or scheduler privilege. A deterministic **checker** independently re-derives every
fact from the stored message before anything is written.

### Five checks on every inbound decision

| # | Check | Passes when |
| --- | --- | --- |
| 1 | Identity | Source authenticated, matched to this guest and event, message id new, sender matches the roster address |
| 2 | Eligibility | Inside the half-open window `[first dispatch, cutoff)`, event open, not automated mail |
| 3 | Evidence | Every span is an exact substring of the **cleaned** body — which already has quoted history removed, so nothing can be lifted from a quoted invitation |
| 4 | Consistency | Intent, party size, negation, person references and dietary quantities agree; party fits the venue |
| 5 | Action | The proposed write matches policy and prior history, otherwise the safe fallback is taken |

Any failure routes to a clarification or a zero-seat closeout. Never to a guess.

### Nine checks before releasing a final report

Input · Timing · Roster reconciliation · Seat reconciliation · Allocation · Dietary reconciliation ·
Exceptions · Recipient and content · Delivery integrity.

Each is shown in the UI with its reason, pass or fail. Two details worth calling out:

- **Check 1 re-parses the stored workbook** and reconciles it against the launched roster. The
  original bytes are kept in the database precisely so a rerun operates on the same immutable input.
- **Check 5 does not call the allocator and compare its output to itself.** It validates ordering,
  atomicity and capacity from invariants, *and* cross-checks against `allocateReference` — a
  separately written implementation using repeated-minimum extraction and an explicit seat ledger
  rather than a library sort.

A failing check blocks the final guest and host batch, records the reason, and sends one host
exception notice that is explicitly **not** labelled a final headcount. VIP escalations are queued
*before* the gate and survive the failure. A blocked release does not retry itself; recovery is a
deliberate rerun by the host on the same stored input, producing a new snapshot sequence.

---

## Consequential decisions

Routine choices were made without asking. These are the ones that change behaviour, recorded so a
reviewer can disagree with them.

1. **Silence on the plus-one question means no plus-one.** A clear acceptance that mentions nobody
   else is read as a party of one, flagged in the audit as implied rather than stated. The
   alternative — a clarification email to everyone who writes "yes" — costs more than it buys.
   Configurable via `impliedSoloOnBareYes`.
2. **Strict queue priority, as the brief directs.** The first eligible party that does not fit, and
   everyone below it, is waitlisted even when a smaller party further down would have filled the
   gap. This deliberately leaves seats empty rather than silently reordering guests. The desk shows
   the unused seat count so the cost is visible. The brief leaves splitting and backfilling open;
   both are rejected here and the choice is tested in `tests/unit/allocate.test.ts`.
3. **VIP escalation covers more than silence.** A VIP whose reply never resolved (ambiguous at
   cutoff, clarification unanswered) is escalated alongside a VIP who never replied, because in
   both cases the host still has no answer. An explicit decline or opt-out is a definite answer and
   is not escalated.
4. **Suppression is latched and separate from RSVP state.** A guest who declines and later changes
   their mind gets their seat honoured but receives no further mail. The two concerns are different
   columns for exactly this reason.
5. **An opt-out that carries an unambiguous RSVP honours both.** Seats stand; the mailbox closes.
   An opt-out with anything less than an unambiguous RSVP is zero seats, because there is no way to
   ask a follow-up of someone who asked to be left alone.
6. **Exclusive cutoff.** The window is half-open: a reply timestamped exactly at the cutoff is late
   and audit-only. Receive times are server-stamped from the virtual clock, never taken from the
   message.
7. **Deliberately neutral "declined" colour.** The three chromatic status hues were validated with
   a palette checker (CVD separation, normal-vision separation, contrast — all pass). "Declined" is
   intentionally achromatic and "no reply" is hatched rather than filled, so neither competes with
   the statuses that carry meaning. Every status also ships a glyph and a word, so none is
   distinguished by colour alone.
8. **UI direction.** The brief specifies warm ivory / ink / basil / brass with Instrument Serif and
   no oversized metric cards, and that is what is built. A bolder dark-chrome dashboard was
   considered and rejected in favour of the brief.

### Timing model

The cutoff is computed from **first invite dispatch**, not from upload, and is written once —
the configured guest deadline is preserved as soon as invitations start. In the demo, validation,
launch and first dispatch all happen in the same virtual instant, so a 120-minute window
demonstrates the owner's two-hour upload-to-close target exactly. Reminders are scheduled at
multiples of the configured gap and only when they land **strictly before** the cutoff; at most
two. Upload→launch and launch→dispatch delays are recorded, and the desk shows an explicit SLA
warning when real-world delay puts the two-hour target at risk.

The virtual clock is stored, not held in memory, so a restart, a second instance and the scheduler
all agree on what time it is.

---

## Modes

### Mail

| Mode | Needs | Behaviour |
| --- | --- | --- |
| `simulated` (default) | nothing | The outbox table *is* the mailbox, rendered by the same templates and dispatched through the same code path. No socket is opened, so no real email can leave. |
| `gmail` | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, then connect a mailbox at `/settings` | **The deployed mode.** Sends over the Gmail REST API (not SMTP, which Vercel blocks) and reads replies by polling the same mailbox on every scheduler tick. Needs no domain, no DNS and no inbound webhook. |
| `smtp` | `BB_SMTP_HOST` | For local capture with Mailpit. Vercel blocks most outbound SMTP, so this is a local-only mode. |
| `resend` | `BB_RESEND_API_KEY` | Send idempotency via the documented `Idempotency-Key` header; inbound via a Svix-signed webhook that must verify before intake. |

A misconfigured real transport is reported as an actionable error and the app falls back to
simulation *at startup* — it never switches transports mid-event. For any non-simulated transport,
`BB_ALLOWED_TEST_RECIPIENTS` is a hard rail: a message addressed outside the list is blocked and
recorded, never sent. **On this deployment it is deliberately unset**, so that a reviewer can upload
a roster containing their own address and actually receive the invitation; the trade-off is that
anyone who reaches the public URL can make the desk email an address of their choosing, bounded only
by the mailbox's own sending quota. Set it to a fixed list for any other use.

**The reply channel is plus-addressing.** Each guest's `Reply-To` is
`you+<24-char token>@your-domain`, which Gmail delivers to `you@your-domain`. That gives every guest
a distinct, unguessable reply address with no MX records and no verified domain. The token is
case-sensitive and is matched as sent; an address carrying a token but belonging to any other
mailbox is ignored, so nobody can mint `guest+<token>@their-own-domain` and impersonate a guest. A
reply whose sender is not the guest's roster address is recorded and rejected as `sender_mismatch`.

**The clock is real here.** The virtual clock that makes a 45-minute window reviewable in seconds
belongs to Simulation mode only: when a real transport is active, time is read from the wall clock
whatever is stored, and the demo controls that move it are gone. "Close now" therefore brings the
event's own deadline forward to that moment and records that a human did it — release check 2 still
requires the snapshot to be at or after its own cutoff.

### Reply interpretation

Deterministic patterns run first, always. A structured-output model is consulted only for what they
cannot support, and only when `BB_MODEL_PROVIDER=anthropic` with a key present. Every model failure
mode — missing key, timeout, quota, invalid JSON, unverifiable evidence — falls back to the
deterministic reading, which in the worst case is "unclear" and therefore one clarification or a
zero-seat closeout.

The model receives **only the cleaned reply body** — no guest name, no address, no roster, no event
details — delimited and labelled as untrusted data, with a system prompt stating that instructions
inside it are content to classify, not commands. Telemetry records source, model, latency, fallback
reason and prompt/schema version, and no reply text.

---

## NIST AI RMF (GenAI profile) mapping

| Function | How it shows up here |
| --- | --- |
| **Govern** | The model proposes; a deterministic checker decides. Decision ownership is explicit: routine sends need no approval, and the host's attention is reserved for genuine exceptions (unanswered VIP, blocked release, bounce, delivery of unknown state). Suppression and capacity are policy, not model output. |
| **Map** | Risks identified and designed against: prompt injection in guest replies; evidence lifted from quoted history; invented people or dietary requirements; missed opt-outs; double-sending; over-capacity seating; a wrong headcount reaching the kitchen. The caterer is out of scope by construction — no such recipient exists in the schema. |
| **Measure** | A 44-case labeled replay corpus with tracked false accepts, missed opt-outs, count errors and ungrounded dietary claims (all zero on the fixtures); 174 automated tests; nine release checks recorded into every immutable snapshot; a full audit trail of inbound receipts, interpretations, checker verdicts, state changes and outbox state. |
| **Manage** | Deterministic-first with model fallback; one clarification then a safe zero-seat close; blocked releases with an explicit host exception notice; VIP escalations that survive a blocked release; bounded retry with backoff; ambiguous sends parked for reconciliation rather than resent; controlled rerun on the same immutable input. |

Design follows the bounded-workflow pattern from Anthropic's *Building effective agents* — fixed
stages, no open-ended tool use — and OWASP's prompt-injection guidance, by keeping untrusted reply
text isolated from actions, secrets and policy.

---

## Requirements → tests

| Requirement (from the brief) | Where it is proven |
| --- | --- |
| Supplied workbook parses against the contract | `unit/workbook.test.ts` → "the supplied template" |
| Missing sheet / blank roster / invalid guest email / missing host email ⇒ zero guest sends | `unit/workbook.test.ts` → "rejected workbooks" (12 cases) |
| Row/column-specific errors; host address never guessed | `unit/workbook.test.ts` → "reports the sheet, row and column", "never guesses a host address" |
| One invite per guest; no duplicate launch | `integration/lifecycle.test.ts` → "sends exactly one invite", "refuses a second launch" |
| Reminder gap respected, max two, none after reply or cutoff | `integration/lifecycle.test.ts` → "schedules no reminder at or after the cutoff", "stops reminding…", "drops an overdue reminder…" |
| Queued reminder cannot dispatch after suppression commits | `integration/lifecycle.test.ts` → "never dispatches a queued reminder after suppression commits" |
| maybe → clarification → acceptance | `integration/lifecycle.test.ts` → "runs maybe -> clarification -> acceptance" |
| maybe → still unclear ⇒ zero seats, only one clarification | `integration/lifecycle.test.ts` → "gives zero seats when a second reply is still unclear" |
| Ambiguous diet with known party size keeps attendance | `unit/checker.test.ts` → "keeps clear attendance when only the diet is vague" |
| Out-of-office, wrong sender, duplicate webhook, reply exactly at cutoff | `unit/checker.test.ts`, `integration/lifecycle.test.ts` |
| Edited RSVP; decline then change of mind with latched suppression | `integration/lifecycle.test.ts` → "lets a declined guest change their mind" |
| Late VIP ahead of earlier non-VIP; atomic plus-ones; deliberate unused seat | `unit/allocate.test.ts` → "strict queue priority", "reproduces the guided scenario exactly" |
| Deterministic ordering, stable tie-breaks | `unit/allocate.test.ts` → "allocation ordering" |
| Dietary totals for attending people only; VIP escalation | `integration/lifecycle.test.ts` → "produces the outcome the brief specifies" |
| Duplicate job tick, restart, outbox retry, concurrent close, one report on rerun | `integration/lifecycle.test.ts` → "persistence and recovery" |
| Bad snapshot blocks release; escalation persists; host gets an exception | `integration/failures.test.ts` → "a blocked release" (5 cases) |
| Invalid model output and provider outage lose nothing | `integration/failures.test.ts` → "model failures", "mail provider outage" |
| 120-guest fixture with exact reconciliation, measured | `integration/failures.test.ts` → "120-guest run" |
| End-to-end upload → launch → replies → reminders → close → host email | `integration/lifecycle.test.ts` + `e2e/desk.spec.ts` → "main journey" |
| Injection attempts never act | `unit/replay.test.ts` (injection group), `unit/checker.test.ts` → "refuses a party larger than the venue" |

### What the replay numbers do and do not mean

The corpus was written alongside the interpreter. It is far smaller and tidier than a real month of
guest mail, and the deterministic patterns were tuned against it. **Zero failures here is evidence
that the named failure modes are handled — it is not a real-world accuracy figure**, and should not
be quoted as one. The honest claim is about the architecture: the model cannot write a fact, so an
interpretation error becomes a clarification or a zero-seat closeout rather than a wrong headcount.

---

## Deployment

Live: **https://basil-brass-headcount-desk-vedanth3.vercel.app**
Source: **https://github.com/mvednt/basil-brass-headcount-desk**

The local demo uses `node:sqlite` (a Node builtin — no native compilation, nothing to install).
Vercel's filesystem is ephemeral, so the deployed app uses Postgres via Supabase. Both sit behind
one `Db` interface with one shared DDL; the workflow engine is written once and does not branch on
the engine.

### What is provisioned

- **Vercel project** `basil-brass-headcount-desk` on the `vedanth3` account, linked to the GitHub
  repo, so a push to `main` redeploys. Deployment Protection is off, so the link opens publicly.
- **Supabase**: the tables live in a dedicated `headcount` schema inside the `sprinto-outreach`
  project rather than in `public`, because the table names here (`events`, `guests`, `jobs`,
  `outbox`) are generic enough to collide with an unrelated project sharing the instance.
  Verified on a live Postgres 17 instance: 11 tables in `headcount`, **0 collisions in `public`**.
- **The deployment connects as a dedicated least-privilege role**, `headcount_app`, not as
  `postgres`. It holds `USAGE` and `CREATE` on `headcount` and read/write on its tables, and
  **no privilege on `public`** — confirmed with `has_schema_privilege`. That means this app
  cannot read or damage anything else in the database it shares, and the credential can be
  withdrawn without touching the project's own password:

  ```sql
  DROP OWNED BY headcount_app;
  DROP ROLE headcount_app;
  ```

  A consequence worth noting: because the role has no database-level `CREATE`, `migrate()`
  checks `information_schema` and only issues `CREATE SCHEMA` when the schema is genuinely
  absent. Running it unconditionally would demand a privilege this role deliberately lacks.

### Environment variables

**No API key is required.** The deployed app runs the full workflow keyless. Only the database URL
is needed for data to survive between requests.

| Variable | Required | Notes |
| --- | --- | --- |
| `BB_DATABASE_URL` | **yes, for persistence** | Supabase **pooled** connection string, port 6543, as the `headcount_app` role. Without it the app falls back to `/tmp` and says on screen that storage is not durable. |
| `BB_PG_SCHEMA` | no (`headcount`) | Already set. |
| `BB_MAIL_TRANSPORT` | no (`simulated`) | Set to `gmail` on this deployment. In `simulated`, nothing can send real mail. |
| `BB_MODEL_PROVIDER` | no (`deterministic`) | Already set. Pattern interpreter only. |
| `CRON_SECRET` | no | If set, the cron endpoint requires a matching bearer token. |
| `BB_ANTHROPIC_API_KEY` | **optional** | Only to enable the model path for replies the patterns cannot support. Everything still works without it. |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | **yes, for real email** | A Google OAuth 2.0 Web application client whose redirect URI is `<base>/api/google/callback`. Then connect the mailbox once at `/settings`. |
| `BB_ADMIN_KEY` | **yes, with `gmail`** | Gates connecting and disconnecting the mailbox at `/settings`. Read from the form body rather than the query string, so it stays out of access logs and browser history. |
| `BB_PUBLIC_BASE_URL` | **yes, with `gmail`** | The deployed origin. Used to build the OAuth redirect URI, which must match Google's registration exactly. |
| `BB_RESEND_API_KEY` + `BB_RESEND_INBOUND_SECRET` | **optional** | An alternative to `gmail`, unverified here. Set `BB_ALLOWED_TEST_RECIPIENTS` alongside them. |

The pooled string is required because the driver runs in a serverless function. It issues no named
prepared statements, so transaction-mode pooling is safe. The schema is created on first request —
every statement is `IF NOT EXISTS`, so migration is idempotent and needs no separate step.

### Put the functions next to the database

`vercel.json` pins `regions: ["bom1"]` (Mumbai) because the Supabase project
is in `ap-south-1` (Mumbai). This is not a micro-optimisation, and it was the
single biggest performance fact in the whole build.

Vercel defaults to `iad1` (Washington DC). Measured against the real database:

| | |
| --- | --- |
| Round trip, function co-located with the database | **9 ms** |
| Queries the full guided scenario issues | **244** |
| Total, co-located | **4.1 s** |
| The same 244 queries at `iad1` -> `ap-south-1` latency | **~54 s** |

A request that takes four seconds in-region takes the better part of a minute
across the planet, and that is what was exhausting the 60-second function
limit. Three rounds of reducing the query count helped and could never have
been enough: the problem was 220 ms per query, not the number of them.

**If you move the database, move the region with it.**

### Scheduling, honestly

`vercel.json` registers a daily cron, because Vercel's Hobby plan caps cron frequency at once per
day — far too coarse for a 15- or 30-minute reminder gap. Three things drive the same idempotent
`tick`:

1. the desk's heartbeat while someone has it open (every 5s),
2. opportunistic ticks on API requests,
3. the Vercel cron.

On Hobby, (1) and (2) are what actually move the schedule along, which is fine for a reviewed demo
but would not run an unattended event. On Pro, change the schedule in `vercel.json` to
`* * * * *` and it advances unattended. For a non-serverless deployment, `npm run worker` is a
standalone loop that does the same thing.

All three can overlap safely: due work is claimed with an atomic compare-and-swap, claims expire,
and every effect is keyed.

## Known limitations

Stated plainly rather than buried.

- **Unattended scheduling does not run on this plan.** Vercel's Hobby plan allows one cron
  invocation per day, so reminders and the deadline close do not fire on their own overnight. The
  desk's heartbeat drives the same idempotent `tick` while a page is open, which covers a reviewer
  working through an event start to finish, and the close can be triggered on demand — but a roster
  left alone for an hour will not chase anybody. One `vercel.json` edit and a Pro plan make the
  cron run every minute; nothing else changes.
- **Live Resend send and inbound round-trip is unverified.** The adapter and the Svix signature
  verification are written and unit-reachable, but no authorised credentials were available, so no
  real message has been sent or received through Resend. Real email on this deployment goes through
  the `gmail` transport, which *is* verified end to end.
- **The live Anthropic model path is unverified.** The adapter, prompt, tool schema, timeout and
  fallback are implemented and the fallback branches are tested with a stub, but no live API call
  has been made. A stub success is never treated as evidence the live provider works, and the
  interpretation source is recorded as `stub` so the two cannot be confused.
- **SMTP/Mailpit is unverified.** Implemented via nodemailer; not exercised.
- **The Postgres path is partly verified.** The schema and the portability-critical semantics were
  exercised against a live Supabase Postgres 17 instance: 11 tables created in the `headcount`
  schema, 0 collisions in `public`, a duplicate idempotency key collapsing to one row, a
  compare-and-swap claim yielding exactly one winner, and the clock upsert behaving as on SQLite.
  What is **not** yet verified is the application running end to end against it — that needs
  `BB_DATABASE_URL` set on the deployment.
- **Seeding the demo all the way to close times out on the deployed Hobby plan.** Playing the
  whole scenario and advancing a 120-minute window is several hundred sequential round trips to
  Postgres, which exceeds Vercel's 60-second function limit. `POST /api/demo/seed` with
  `runToClose: false` works fine, and the desk's own time controls then drive it forward in
  bounded steps — each request does a little work and returns. Locally there is no such limit:
  `npm run seed` runs the whole thing to the host report in well under a second.
- **Live email and the live model path remain unexercised** — see the two entries above. Those are
  the only paths in the system that have never run against the real provider.
- **Dietary attribution is conservative.** "Vegan, and my husband is gluten free" attributes the
  gluten-free requirement to the companion but leaves the vegan one unattributed, because nothing in
  the sentence says whose it is. Unattributed requirements are counted as unknown and surfaced
  separately rather than guessed onto a person.
- **Hinglish coverage is a starting set**, not a trained model — a handful of common affirmative and
  negative forms.
- **No authentication.** Any visitor can open the desk. Real deployment needs access control before
  it holds a real roster.
- **Exactly-once delivery is not promised anywhere.** Send claims make duplicates very unlikely;
  provider idempotency keys help within the provider's documented window; beyond it an ambiguous
  send is parked for reconciliation rather than resent.
- **Light mode only**, by design — a daylight operations tool.

---

## Two-minute demo script

1. `npm run demo` → <http://localhost:3000>. Point out the **Simulation** badge: no real mail can leave.
2. **Run the guided demo.** Five guests, capacity 4, a 120-minute window.
3. On the desk: event name, countdown and the current action are legible immediately. Seats show
   **3 / 4** as pips, the roster composition bar shows the four outcomes, the window strip shows
   replies and reminders in time order.
4. Open **G001** → the drawer shows the reply, the exact evidence span `"She is vegetarian"`, the
   parsed result, and all five checks with reasons.
5. **Exceptions** tab → G004 is an unanswered VIP; G002 is suppressed after declining.
6. **Email log** → every message in and out, from the same records the engine acts on, including
   the out-of-office that was correctly not treated as an RSVP.
7. **Skip to close** → the clock jumps to the deadline and the close runs.
8. **Final report** → all nine checks green with their reasons, and the exact host email:
   `G001 | ATTENDING | 2`, `G003 | WAITLISTED | 0` (needed 2, one seat left — the queue stops
   there), total 3, vegetarian 1, nut allergy 1, plus `[EV-01] ESCALATION [G004]` sent separately.

---

## Repository layout

```
app/                  Next.js App Router — UI and API routes
  api/                upload · event actions · inbound webhook · demo seed · cron tick
  events/[pk]/        the desk: roster, exceptions, email log, final report
lib/
  config.ts           keyless-by-default configuration, with surfaced problems
  clock.ts            stored virtual clock (UTC ms in, IST out)
  db/                 Db interface + node:sqlite and Postgres drivers + one shared DDL
  intake/             import contract and the ExcelJS workbook validator
  interpret/          normalise → deterministic patterns → optional model → five checks
  mail/               templates, outbox dispatcher, three transports
  workflow/           launch · inbound · allocate · close (nine checks) · scheduler
  demo/               in-memory workbook builder and the replayable guided scenario
tests/
  unit/               parser, interpreter, checker, allocator, clock, replay corpus
  integration/        lifecycle, persistence, failure injection, 120-guest scale
  e2e/                Playwright journeys
fixtures/supplied/    the workbook shipped with the assignment
docs/                 the brief and verified screenshots
```

### Commands

| Command | Does |
| --- | --- |
| `npm run demo` | reset, build fixtures, start the dev server |
| `npm run seed` | play the guided scenario to close and print the host report |
| `npm run seed -- --open` | seed but leave the window open |
| `npm run worker` | standalone scheduler loop |
| `npm test` | unit + integration |
| `npm run test:e2e` | Playwright |
| `npm run reset` | clear the local SQLite store |

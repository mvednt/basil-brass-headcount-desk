# Live run log

Every line below was produced by the deployed site
(`https://basil-brass-headcount-desk-vedanth3.vercel.app`) against a real Gmail
mailbox on **14 December 2026**, between 20:24 and 20:59 IST. Guest addresses are
plus-aliases of that one mailbox, so every message landed in a real inbox and
nothing was sent to a stranger. Quoted text is copied from the delivered mail.

The purpose is to separate what has actually been observed in production from
what is only covered by the 222 tests. Anything not listed here is a test claim,
not a live one.

---

## EV-LIVE4 — the whole path, start to finish

Capacity 2, both guests VIP, 60-minute window.

| 20:24:10 | Roster uploaded over HTTP. `{"launched": true, "invitesSent": 2}` |
| 20:24:14 | Both invitations **delivered**, ~4 seconds after upload. |
| | `Reply-To: vedanth_mudholkar+tErKlgzG8DEn1kH69OoKfVZU@…` — a distinct token per guest. |
| 20:24:34 | G001 replies: *"Yes, I'll be there with my wife. She's vegetarian."* |
| 20:24:50 | Polled and applied. `ACCEPTED`, party of 2. |
| | Dietary claim recorded against `companion:1` — **not** the guest — with the evidence span `"She's vegetarian."` |
| 20:28:25 | Window closed on demand. **All nine release checks passed.** |
| 20:28:31 | Host report and VIP escalation **delivered**. |

```
Final headcount for Live Email Test Dinner
Event ID: EV-LIVE4
List closed: 14 Dec, 08:28 pm IST

G001 | ATTENDING | 2
G002 | NO_REPLY | 0

Total headcount including plus-ones: 2
Venue capacity: 2

Dietary requirements (attending people only):
  Vegetarian: 1

VIPs with no reply (excluded from the total, escalated separately): G002
```

> **[EV-LIVE4] ESCALATION [G002]** — "Arjun Rao (G002) is a VIP and has not
> replied by the time the RSVP window closed… They are NOT counted in the final
> headcount. This one is your call."

---

## EV-LIVE5 — reminders, the cap of two, and one clarification

Reminder gap 1 minute, 20-minute window.

| 20:45:47 | Reminder 1 to **both** guests: *"We haven't heard back from you yet."* |
| 20:46:25 | Reminder 2 to both: *"This is our last reminder before we close the list."* |
| | `reminders_sent` reaches 2 and stops. No third reminder is ever sent. |
| 20:46:09 | G001 replies: *"Maybe, let me check my calendar and get back to you."* |
| 20:47:17 | State becomes `CLARIFYING`; **one** clarification is sent: *"We weren't sure from your reply whether you're able to join us. Could you confirm with a simple yes or no?"* |
| 20:47:51 | G001 replies again, still unclear: *"Still not sure, I'll see how it goes on the day."* |
| | No second clarification. Counted as not attending, per the brief. |
| 20:48:39 | Report: `G001 | DECLINED | 0`, `G002 | NO_REPLY | 0`, total 0. |

---

## EV-LIVE7 — a party that does not fit is waitlisted

Capacity 1. Upload warned up front: *"Venue capacity is 1 but the roster has 2
guests. Some parties will be waitlisted."*

| 20:56:07 | G001 replies: *"Yes, count me in — my wife is coming too, so two of us. She has a nut allergy."* |
| 20:56:46 | Read correctly: intent yes, party of 2, allergy attributed to the companion. The party cannot fit one seat. |
| 20:57:09 | Closed, nine checks passed. Guest told plainly: *"the venue reached its capacity before we could fit your party, so you are on the waitlist"*. |
| | Report: `G001 | WAITLISTED | 0`, `G002 | NO_REPLY | 0`. |

This run is the reason for the fix in `Waitlist a party that cannot fit`. The
first attempt sent a clarification instead and ended `DECLINED`.

---

## EV-LIVE8 — a guest who asks to be left alone

Reminder gap 1 minute.

| 20:58:12 | G001 replies: *"Please take me off this list and don't email me again."* |
| 20:58:41 | Suppressed. `rsvp_state = DECLINED`, `suppressed = 1`, `reminders_sent = 0`. |
| 20:59:56 | The reminder round fires. The outbox for this event, in full: |

```
INVITE    -> …@pg27.mesaschool.co          (G001)
INVITE    -> …+arjun@pg27.mesaschool.co    (G002)
REMINDER  -> …+arjun@pg27.mesaschool.co    (G002)
REMINDER  -> …+arjun@pg27.mesaschool.co    (G002)
```

G001 received exactly one message — the first invitation, sent before they asked
to be left alone. Nothing after it.

---

## Broken files

Both rejected by the live site, with nothing sent to any guest.

| Junk bytes named `.xlsx` | `HTTP 422` · `not_a_workbook` · `guestEmailsSent: 0` |
| A real workbook with no `Event` sheet and an invalid address | `HTTP 422` · `sheet_missing` *"No "Event" sheet found. The workbook has: "Guests"."* and `email_invalid` *""not-an-email" is not a valid email address."* · `guestEmailsSent: 0` |

---

## Observed in passing

- **Gmail rate-limited a poll** (`429 Too many concurrent requests for user`).
  The tick recorded the reason, skipped the poll and carried on dispatching; the
  next tick picked the replies up. An unreachable mailbox does not stall the
  scheduler.
- **No caterer recipient exists anywhere.** Release check 8 asserts it on every
  close and passed on all four events, as did the rule that every subject begins
  with the event ID.

## Not verified live

- Reminders and the deadline close firing **unattended**. Vercel's Hobby plan
  allows one cron run a day; the ticks above were driven by request. See
  *Known limitations* in the README.
- The Anthropic model path. The deterministic interpreter handled every reply
  here; the model is a fallback and no live call has been made.

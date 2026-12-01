# Claude Motion prompt — explanatory UI walkthrough

A ~90-second screen walkthrough of the real interface: zoom into each region, highlight it,
explain what it does and why. Paste the block below into Claude Motion and attach the four
screenshots in `docs/screenshots/`.

Each scene names **which screenshot**, **where to zoom**, **what to highlight** and **what to say**,
so the output does not have to guess at the layout.

---

Create a 90-second explanatory walkthrough of **Basil & Brass Headcount Desk**. Treat it like a
screen recording with a narrator pointing things out: slow Ken Burns pushes into regions of each
screenshot, a soft rectangular highlight or arrow on the element being discussed, and a short
caption. Everything else dims to about 35% while a region is highlighted.

**Source images** (attached):
1. `event-desk.jpg` — the live event desk
2. `guest-drawer.jpg` — one guest's detail panel, open over the desk
3. `release-checks.jpg` — the nine release checks after closing
4. `final-report.jpg` — the checks tail plus the host email

**Visual direction.** Calm, documentary, operations-software. Warm ivory (#F7F4EC) letterboxing,
ink (#171714) captions in a clean sans, section titles in a serif. Highlight colour: basil green
(#1B6B3A) at low opacity with a 2px border. Alert callouts in terracotta (#A33224). Zooms ease
in over ~1.2s and hold; never whip-pan, never bounce. No music stings, no swoosh SFX.

---

### Scene 1 — What this is (0:00–0:08)
Full view of **event-desk.jpg**, slightly scaled down on an ivory field.
Caption, serif, centred over a brief dim: **"A guest list goes in. A verified headcount comes out."**
Then undim and hold on the full desk for 2s.

### Scene 2 — Where you are (0:08–0:16)
Zoom to the **top-left header**: "Annual Client Dinner", and the line beneath it
`EV-01 · capacity 4 · host host@basilandbrass.example`.
Highlight that metadata line.
Narration: *"One event per upload. The event ID, the venue capacity, and the one address the
report goes to."*
Then pan right to the **"CLOSES IN 1h 10m"** block, top-right. Highlight it.
Narration: *"And the deadline. Everything the host needs to know, before reading anything else."*

### Scene 3 — Seats, as seats (0:16–0:26)
Zoom into the **"SEATS CONFIRMED" card** on the left. Push in on the big **3 / 4** and then the row
of four small squares beneath it — three filled green, one empty.
Highlight the four squares individually, left to right, 0.2s apart.
Narration: *"Capacity is four, so it draws four seats. Three are taken."*
Then highlight the sentence underneath: *"1 seat unused. 1 party waitlisted needing 2 seats."*
Narration, slightly slower: *"One seat is empty on purpose. The next party needs two, and parties
are never split."*

### Scene 4 — The roster at a glance (0:26–0:34)
Pan to the **"ROSTER" card**, centre. Zoom on the horizontal segmented bar, then the legend beneath
it (Attending 2, Waitlisted 1, Declined 1, No reply 1).
Highlight each legend row in turn as you name it.
Narration: *"Four outcomes, and only four. Each one carries a symbol and a word, so none of them
depends on you seeing colour."*
Briefly highlight the hatched "No reply" swatch specifically.
Narration: *"No reply is hatched rather than coloured. It's an absence, not a decision."*

### Scene 5 — Time (0:34–0:42)
Pan right to the **"RSVP WINDOW" card**. Zoom on the horizontal track with its dots.
Highlight the left label "Invites 02:30:00 pm IST", then the right "Closes 04:30:00 pm IST", then
sweep across the dots in between.
Narration: *"Invitations at one end, the cutoff at the other, and every reply and reminder placed
where it actually happened."*
Highlight the legend: Replies 6 · Reminders 2 · Clarifications 1.

### Scene 6 — The roster table (0:42–0:52)
Zoom out to the full desk, then push into the **roster table**.
Highlight the **G004 row** — the one showing a ★ VIP badge and "No reply".
Narration: *"G004 is a VIP who hasn't answered. Two reminders have gone out. Nothing more will."*
Then highlight the **G002 row**, with its suppressed marker.
Narration: *"G002 declined. They're suppressed — no further mail of any kind, including a waitlist
notice."*

### Scene 7 — Why a guest holds their status (0:52–1:10) — *the key scene, give it room*
Cut to **guest-drawer.jpg**. Zoom to the top of the drawer: "G001 — Neha Joshi", the Attending pill,
and the "Provisional until the window closes" tag. Highlight that tag.
Narration: *"Nothing is final until the window shuts, and it says so."*

Push down to the **DIETARY block**. Highlight the italic quoted line **"She is vegetarian."** and
the `companion:1` label beside it.
Narration: *"The requirement is attributed to the companion, not to Neha — and here's the exact
sentence it came from."*

Push down to **INTERPRETATION AND CHECKS**. Highlight `source=deterministic`, then the five ticked
checks in sequence, 0.4s apart: **Identity, Eligibility, Evidence, Consistency, Action.**
Linger on **Evidence** and enlarge its text: *"Every extracted fact is backed by an exact span of
the current reply body."*
Narration: *"A model never writes a fact. It proposes a reading, and a separate deterministic
check re-verifies every quote against the stored message before anything is saved. Quoted history
is stripped first, so nothing can be lifted out of the invitation a guest quoted back."*

Finally pan to the **TIMELINE** at the bottom and sweep down it.
Narration: *"And every message in and out, in order."*

### Scene 8 — Closing (1:10–1:18)
Cut to **release-checks.jpg**. Zoom on the header line "RELEASE CHECKS — SNAPSHOT #1, FROZEN
01 DEC, 04:30 PM IST". Highlight **"FROZEN"**.
Narration: *"At the deadline the result is frozen, then checked nine ways before it's allowed out."*
Scroll-reveal checks 1 to 9, each ticking as it enters.
Pause and enlarge **check 5, Allocation**: *"…an independently written reference implementation
agrees. Order: G005 > G001 > G003."*
Narration: *"This one matters: the checker doesn't re-run the allocator and compare it to itself.
A second, separately written implementation has to agree."*

### Scene 9 — The report (1:18–1:28)
Cut to **final-report.jpg**. Zoom on **check 8**, highlighting the phrase *"No caterer or
third-party recipient exists anywhere in the system."*
Narration: *"The system emails guests and the host. Nobody else. That's enforced, not promised."*

Pan down to the **host email**. Highlight the subject `[EV-01] Final headcount`, then reveal the
body line by line, 0.3s apart:

```
G001 | ATTENDING  | 2
G002 | DECLINED   | 0
G003 | WAITLISTED | 0
G004 | NO_REPLY   | 0
G005 | ATTENDING  | 1
```

Highlight **"Total headcount including plus-ones: 3"**.
Narration: *"One line per guest, the total including plus-ones, and the dietary counts."*

### Scene 10 — The exception (1:28–1:35)
Slide a second envelope card in from the right, stamped **`[EV-01] ESCALATION [G004]`**.
Highlight it in terracotta.
Narration: *"And separately, the one thing a human has to decide: a VIP who never replied. Not
counted, not guessed at — handed back."*

Hold, dim, then the wordmark: *Basil & Brass — Headcount Desk*.
Final caption: **"Excel in. Email replies out. One verified headcount."**

---

**Narration tone.** Dry, specific, unhurried. No superlatives, no "AI-powered", no "seamlessly".
Short declarative sentences. An operations lead explaining their own tool to a colleague.

**Do not invent UI.** Every element named above exists in the attached screenshots. If a scene
needs something that isn't visible in them, cut the scene rather than fabricating a screen.

# Claude Motion prompt

Paste the block below into Claude Motion. It is written as a ~60-second explainer with explicit
scenes, timings and on-screen text, so the output is close to usable on the first pass. Trim scenes
3 or 5 first if you need a 30-second cut.

---

Create a 60-second product explainer for **Basil & Brass Headcount Desk**, a tool that turns an
Excel guest list and free-text email replies into one verified headcount for an event host.

**Visual direction.** Restrained hospitality operations software, not a SaaS sizzle reel. Warm
ivory paper background (#F7F4EC), near-black ink text (#171714), basil green (#1B6B3A) for
confirmed things, muted brass (#B3761A) for things needing a decision, terracotta (#A33224) for
alerts. Headings in a serif (Instrument Serif or similar); everything else a clean sans. No
gradients, no glow, no drop-shadow-heavy cards, no stock photography, no bouncing easing. Motion
should be calm and purposeful: short cross-fades, elements settling rather than springing. Think
a well-made documentary title sequence, not a startup launch video.

**Scene 1 — the problem (0:00–0:10).**
Open on a spreadsheet cell grid in ivory. Guest names fill in, then handwritten-looking email
fragments drift over the top: "will bring my wife", "maybe, let me check", "nahi aa paunga",
"no nuts please". The grid cannot hold them — the fragments overflow the cells and spill past the
edge. Caption, centred, serif: **"One event in three gets the headcount wrong."** Smaller line
beneath: *"The caterer over-orders. It costs ₹40,000–60,000 a time."*

**Scene 2 — the input (0:10–0:18).**
A single `.xlsx` file icon drops onto an upload area. It splits cleanly into two labelled sheets:
**Guests** (guest_id, name, email, vip) and **Event** (capacity, host email, reminder gap, RSVP
window). A green tick lands. Caption: **"One file. Validated before anything is sent."** Then, in
smaller terracotta text that appears and holds: *"A bad file reaches no one."*

**Scene 3 — the conversation (0:18–0:32).**
Five guest avatars in a row. An envelope flies from a central desk icon to each. Replies come back
as short speech bubbles in the guests' own words:
— "Yes, I'll be there with my wife. She's vegetarian."
— "Sorry, I can't make it."
— "Maybe, let me check."
— *(one avatar stays silent and dims)*
— "Yes, just me. I have a nut allergy."
A reminder envelope goes out twice to the silent one, then stops. Caption: **"Guests reply however
they like. The desk chases, twice, then stops."**

**Scene 4 — the check (0:32–0:44).** *The most important scene — give it room.*
Zoom into one reply: "Yes, I'll be there with my wife. She's vegetarian." A highlight sweeps the
sentence and the exact phrase **"She's vegetarian"** lifts off the line and docks into a small card
labelled `companion:1 · vegetarian`. Beside it, five checks tick in sequence, 0.4s apart:
**Identity · Eligibility · Evidence · Consistency · Action**. As "Evidence" ticks, show a greyed-out
quoted block below the reply with a line struck through it. Caption: **"The model proposes. It never
writes."** Second line: *"Every claim is checked against what the guest actually wrote."*

**Scene 5 — the allocation (0:44–0:52).**
Four seat squares in a row. A VIP badge appears on a late-arriving guest and their square fills
basil green first, jumping the queue. Then a party of two fills two more. A third party of two
approaches, does not fit, and slides into a brass "waitlisted" row — leaving the fourth seat
visibly empty. Caption: **"VIPs first, then reply order. Parties stay whole."** Smaller: *"The empty
seat is deliberate."*

**Scene 6 — the report (0:52–1:00).**
Nine checks tick down a list in quick succession, then the host email composes itself in monospace:

```
G001 | ATTENDING  | 2
G002 | DECLINED   | 0
G003 | WAITLISTED | 0
G004 | NO_REPLY   | 0
G005 | ATTENDING  | 1

Total headcount including plus-ones: 3
```

A second, separate envelope slides out beside it, stamped `[EV-01] ESCALATION [G004]`. Hold on both.
Final caption, serif, centred: **"One verified headcount. One flagged exception."** Then the
wordmark: *Basil & Brass — Headcount Desk*.

**Narration tone, if you add a voiceover.** Dry, specific, under-stated. No superlatives, no "AI-
powered", no "revolutionise". Short declarative sentences. It should sound like an operations lead
explaining their own tool to a colleague, not a brand speaking.

**One hard constraint, and it is a plot point, not a detail.** The system emails only guests and
the host. It never contacts the caterer. If any scene shows a recipient, it is one of those two.

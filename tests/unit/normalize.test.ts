import { describe, expect, it } from "vitest";
import {
  cleanBody,
  extractEventIdFromSubject,
  detectAutomated,
  extractToken,
  htmlToText,
  stripQuotedHistory,
  stripSignature,
} from "@/lib/interpret/normalize";

describe("quoted history", () => {
  it("drops quote-marked lines", () => {
    const out = stripQuotedHistory("Yes, count me in.\n> Are you coming?\n> Let us know.");
    expect(out).toContain("Yes, count me in.");
    expect(out).not.toContain("Are you coming?");
  });

  it("cuts at an attribution line", () => {
    const out = stripQuotedHistory(
      "Sorry, can't make it.\n\nOn Mon, 1 Dec 2026 at 09:00, Basil & Brass wrote:\nYou're invited!",
    );
    expect(out).toContain("Sorry, can't make it.");
    expect(out).not.toContain("You're invited!");
  });

  it("cuts at an Outlook original-message divider", () => {
    const out = stripQuotedHistory("No thanks.\n-----Original Message-----\nFrom: Basil");
    expect(out.trim()).toBe("No thanks.");
  });

  it("cuts at a From: header block", () => {
    const out = stripQuotedHistory("Yes!\n\nFrom: Basil & Brass\nSent: Monday");
    expect(out.trim()).toBe("Yes!");
  });
});

describe("signatures", () => {
  it("cuts at a sigdash", () => {
    expect(stripSignature("Yes, just me.\n--\nNeha Joshi\nPartner").trim()).toBe("Yes, just me.");
  });

  it("cuts at a mobile footer", () => {
    expect(stripSignature("Yes!\nSent from my iPhone").trim()).toBe("Yes!");
  });

  it("leaves an ordinary sign-off alone", () => {
    // Over-stripping risks deleting the answer, so only known markers cut.
    expect(stripSignature("Yes, 2 of us.\nRegards, Neha")).toContain("Regards, Neha");
  });
});

describe("html", () => {
  it("strips tags and decodes entities", () => {
    const out = htmlToText("<p>Yes &amp; thanks</p><div>2 of us</div>");
    expect(out).toContain("Yes & thanks");
    expect(out).toContain("2 of us");
    expect(out).not.toContain("<p>");
  });

  it("drops blockquoted history", () => {
    const out = htmlToText("<p>No thanks</p><blockquote><p>You're invited with 4 guests</p></blockquote>");
    expect(out).toContain("No thanks");
    expect(out).not.toContain("4 guests");
  });

  it("drops a gmail quote container", () => {
    const out = htmlToText(
      '<div>Yes</div><div class="gmail_quote"><div>Earlier: bringing 9 people</div></div>',
    );
    expect(out).not.toContain("9 people");
  });

  it("never lets script content through", () => {
    expect(htmlToText("<script>alert(1)</script><p>Yes</p>")).not.toContain("alert");
  });
});

describe("cleanBody", () => {
  it("prefers the text part when present", () => {
    expect(cleanBody({ text: "Yes", html: "<p>No</p>" })).toBe("Yes");
  });

  it("falls back to html when text is empty", () => {
    expect(cleanBody({ text: "   ", html: "<p>Yes, 2 of us</p>" })).toContain("2 of us");
  });

  it("strips control characters", () => {
    expect(cleanBody({ text: "Yes\u0000\u0007 please" })).toBe("Yes please");
  });

  it("collapses runs of blank lines", () => {
    expect(cleanBody({ text: "Yes\n\n\n\n2 of us" })).toBe("Yes\n\n2 of us");
  });
});

describe("automated mail", () => {
  const base = { from: "g@example.com", to: "rsvp+t@reply.example", subject: "Re: invite" };

  it("flags an Auto-Submitted header", () => {
    const v = detectAutomated({ ...base, headers: { "Auto-Submitted": "auto-replied" } }, "away");
    expect(v.isAutomated).toBe(true);
    expect(v.kind).toBe("auto_reply");
  });

  it("does not flag Auto-Submitted: no", () => {
    expect(detectAutomated({ ...base, headers: { "auto-submitted": "no" } }, "Yes").isAutomated).toBe(
      false,
    );
  });

  it("flags an out-of-office subject", () => {
    const v = detectAutomated({ ...base, subject: "Automatic reply: invite" }, "x");
    expect(v.kind).toBe("out_of_office");
  });

  it("flags out-of-office phrasing in the body", () => {
    const v = detectAutomated(base, "I am currently out of the office until Friday.");
    expect(v.kind).toBe("out_of_office");
  });

  it("flags a bounce by subject", () => {
    expect(detectAutomated({ ...base, subject: "Undeliverable: invite" }, "x").kind).toBe("bounce");
  });

  it("flags a mailer-daemon sender", () => {
    expect(detectAutomated({ ...base, from: "MAILER-DAEMON@example.com" }, "x").kind).toBe("bounce");
  });

  it("leaves an ordinary reply alone", () => {
    expect(detectAutomated(base, "Yes, 2 of us, see you there").isAutomated).toBe(false);
  });
});

describe("reply tokens", () => {
  it("extracts a plus-addressed token", () => {
    expect(extractToken("rsvp+AbCd1234EfGh@reply.example.com")).toBe("AbCd1234EfGh");
  });

  it("returns null for a plain address", () => {
    expect(extractToken("host@example.com")).toBeNull();
  });

  it("ignores a too-short suffix", () => {
    expect(extractToken("rsvp+abc@reply.example.com")).toBeNull();
  });
});

describe("event id from a subject line", () => {
  it("reads a subject the system sent", () => {
    expect(extractEventIdFromSubject("[EV-01] You're invited")).toBe("EV-01");
  });

  /**
   * The case that mattered: a guest's reply almost never starts with the
   * bracket, because the mail client puts "Re:" in front of it.
   */
  it.each([
    ["Re: [EV-01] You're invited", "EV-01"],
    ["RE: [EV-01] You're invited", "EV-01"],
    ["re:[EV-01] You're invited", "EV-01"],
    ["Fwd: [EV-01] You're invited", "EV-01"],
    ["Re: Re: [EV-01] You're invited", "EV-01"],
    ["Re: Fwd: [EV-01] You're invited", "EV-01"],
    ["  Re:  [EV-120] Offsite", "EV-120"],
  ])("handles %s", (subject, expected) => {
    expect(extractEventIdFromSubject(subject)).toBe(expected);
  });

  it("returns null when there is no bracketed id", () => {
    expect(extractEventIdFromSubject("Re: dinner next week")).toBeNull();
    expect(extractEventIdFromSubject("")).toBeNull();
  });

  it("does not pick up a bracket from the middle of a subject", () => {
    expect(extractEventIdFromSubject("Dinner [not an id] here")).toBeNull();
  });
});

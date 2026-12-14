import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bodyParts, buildMime, encodeHeader, header, type GMessage } from "@/lib/gmail/api";
import { baseAddress, plusAlias } from "@/lib/gmail/oauth";
import { bareEmail, matchAlias } from "@/lib/gmail/poll";
import { GmailTransport } from "@/lib/mail/transport/gmail";
import type { OutgoingMessage } from "@/lib/mail/transport/types";

const ACCOUNT = { email: "host@gmail.com", refreshToken: "refresh", connectedAtMs: 0 };

vi.mock("@/lib/db", () => ({ getDb: async () => ({}) }));
vi.mock("@/lib/gmail/oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gmail/oauth")>();
  return { ...actual, getGmailAccount: async () => ACCOUNT, accessToken: async () => "access-token" };
});

describe("plus addressing", () => {
  it("attaches the token to the mailbox local part", () => {
    expect(plusAlias("host@gmail.com", "abc12345")).toBe("host+abc12345@gmail.com");
  });

  it("replaces an existing tag rather than stacking one", () => {
    // Connecting as host+work@ must not produce host+work+token@, which Gmail
    // would deliver but the token parser would read back wrongly.
    expect(plusAlias("host+work@gmail.com", "abc12345")).toBe("host+abc12345@gmail.com");
  });

  it("reduces any alias to the mailbox it belongs to", () => {
    expect(baseAddress("Host+Tag@Gmail.com")).toBe("host@gmail.com");
  });
});

describe("MIME construction", () => {
  const base = {
    fromEmail: "host@gmail.com",
    fromName: "Basil & Brass",
    to: "neha@example.com",
    subject: "[EV-01] Final headcount",
    body: "Attending: 42\n",
  };

  it("carries the reply address and decodes back to the body", () => {
    const mime = buildMime({ ...base, replyTo: "host+tok12345@gmail.com" });
    expect(mime).toContain("Reply-To: host+tok12345@gmail.com");
    expect(mime).toContain("To: neha@example.com");

    const [headers, encoded] = mime.split("\r\n\r\n");
    expect(headers).toContain("Content-Transfer-Encoding: base64");
    expect(Buffer.from(encoded.replace(/\r\n/g, ""), "base64").toString("utf8")).toBe(base.body);
  });

  it("omits Reply-To when there is none", () => {
    expect(buildMime(base)).not.toContain("Reply-To:");
  });

  it("wraps the base64 body at the line limit the RFC sets", () => {
    const mime = buildMime({ ...base, body: "x".repeat(5000) });
    const encoded = mime.split("\r\n\r\n")[1];
    for (const line of encoded.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
  });

  it("encodes a non-ASCII subject rather than emitting a raw byte", () => {
    const mime = buildMime({ ...base, subject: "Café table" });
    expect(mime).toContain("Subject: =?UTF-8?B?");
    expect(mime).not.toContain("Subject: Café");
  });

  it("leaves a plain ASCII header alone", () => {
    expect(encodeHeader("[EV-01] Final headcount")).toBe("[EV-01] Final headcount");
  });

  it("refuses to let a newline forge an extra header", () => {
    // A guest-controlled display name reaching a header must not be able to
    // append Bcc: and quietly copy someone in.
    const mime = buildMime({ ...base, subject: "Hi\r\nBcc: sneak@example.com" });
    expect(mime).not.toMatch(/\r\nBcc:/);
    expect(mime).toContain("Subject: Hi Bcc: sneak@example.com");
  });
});

describe("matching a reply to this mailbox", () => {
  it("finds the alias among the recipient headers", () => {
    expect(matchAlias("Someone <other@example.com>, host+tok12345@gmail.com", "host@gmail.com")).toBe(
      "host+tok12345@gmail.com",
    );
  });

  it("ignores a plus address belonging to somebody else", () => {
    // Otherwise any sender could mint guest+<token>@their-own-domain and
    // claim another guest's identity.
    expect(matchAlias("guest+tok12345@elsewhere.com", "host@gmail.com")).toBeNull();
  });

  it("ignores recipients with no token at all", () => {
    expect(matchAlias("host@gmail.com, friend@example.com", "host@gmail.com")).toBeNull();
  });

  it("matches regardless of case, and hands back the address as sent", () => {
    // The match is case-insensitive, but the token must survive untouched.
    expect(matchAlias("<HOST+TOK12345@Gmail.com>", "host@gmail.com")).toBe("HOST+TOK12345@Gmail.com");
  });

  /**
   * This shipped, and it silently broke every real reply. The matcher
   * lowercased the whole address, so a mixed-case token reached the ingest as
   * something no guest could own and the message was filed as
   * unknown_recipient — invitations went out, nothing ever came back.
   */
  it("preserves the case of a mixed-case reply token", () => {
    const token = "ULT7kTSuJo0G5d1SqtbmhVry";
    const hit = matchAlias(
      `vedanth_mudholkar+${token}@pg27.mesaschool.co`,
      "vedanth_mudholkar@pg27.mesaschool.co",
    );
    expect(hit).toBe(`vedanth_mudholkar+${token}@pg27.mesaschool.co`);
  });

  it("still finds the mailbox when the domain is written in another case", () => {
    const token = "aBcDeF12GhIjKl";
    expect(
      matchAlias(`Vedanth_Mudholkar+${token}@PG27.MesaSchool.co`, "vedanth_mudholkar@pg27.mesaschool.co"),
    ).toContain(token);
  });

  it("reads a bare address out of a display-name header", () => {
    expect(bareEmail("Neha Joshi <Neha@Example.com>")).toBe("neha@example.com");
  });
});

describe("reading a fetched message", () => {
  const message: GMessage = {
    id: "m1",
    threadId: "t1",
    payload: {
      headers: [
        { name: "Subject", value: "Re: [EV-01] You are invited" },
        { name: "From", value: "Neha <neha@example.com>" },
      ],
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/plain", body: { data: Buffer.from("Yes, count me in.").toString("base64url") } },
        { mimeType: "text/html", body: { data: Buffer.from("<p>Yes, count me in.</p>").toString("base64url") } },
      ],
    },
  };

  it("reads headers case-insensitively", () => {
    expect(header(message, "subject")).toBe("Re: [EV-01] You are invited");
  });

  it("pulls both body parts out of base64url", () => {
    const { text, html } = bodyParts(message);
    expect(text).toBe("Yes, count me in.");
    expect(html).toContain("<p>Yes, count me in.</p>");
  });
});

describe("GmailTransport", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const okResponse = () =>
    ({ ok: true, status: 200, json: async () => ({ id: "gm-1", threadId: "th-1" }) }) as unknown as Response;
  const errResponse = (status: number) =>
    ({ ok: false, status, text: async () => `error ${status}` }) as unknown as Response;

  async function send(overrides: Partial<OutgoingMessage> = {}) {
    return new GmailTransport("Basil & Brass").send({
      from: "configured@example.com",
      to: "neha@example.com",
      subject: "[EV-01] You are invited",
      body: "Please reply.",
      idempotencyKey: "k1",
      replyTo: "rsvp+tok12345@reply.example",
      ...overrides,
    });
  }

  it("sends as the connected mailbox, not the configured from address", async () => {
    fetchMock.mockResolvedValue(okResponse());
    const result = await send();
    expect(result.ok).toBe(true);
    expect(result.providerMessageId).toBe("gm-1");

    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as { raw: string };
    const mime = Buffer.from(body.raw, "base64url").toString("utf8");
    expect(mime).toContain("From: Basil & Brass <host@gmail.com>");
    expect(mime).not.toContain("configured@example.com");
  });

  it("re-homes the reply token onto the connected mailbox", async () => {
    fetchMock.mockResolvedValue(okResponse());
    await send();
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as { raw: string };
    const mime = Buffer.from(body.raw, "base64url").toString("utf8");
    // The dispatcher's reply.example domain does not exist; the token must be
    // carried over to an address Gmail will actually deliver to.
    expect(mime).toContain("Reply-To: host+tok12345@gmail.com");
    expect(mime).not.toContain("reply.example");
  });

  it("treats throttling and server faults as retryable", async () => {
    for (const status of [429, 500, 503]) {
      fetchMock.mockResolvedValue(errResponse(status));
      const r = await send();
      expect(r.ok, `status ${status}`).toBe(false);
      expect(r.retryable, `status ${status}`).toBe(true);
    }
  });

  it("treats a rejected address as a hard bounce, not a retry", async () => {
    fetchMock.mockResolvedValue(errResponse(400));
    const r = await send();
    expect(r.retryable).toBe(false);
    expect(r.hardBounce).toBe(true);
  });

  it("does not retry after consent is withdrawn", async () => {
    fetchMock.mockResolvedValue(errResponse(403));
    const r = await send();
    expect(r.retryable).toBe(false);
    expect(r.hardBounce).toBeUndefined();
  });

  it("parks a request that never completed instead of risking a duplicate", async () => {
    // Gmail's send API has no idempotency key, so a resend after an unknown
    // outcome could put two invitations in a guest's inbox.
    fetchMock.mockRejectedValue(new Error("socket hang up"));
    const r = await send();
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(false);
    expect(r.ambiguous).toBe(true);
  });
});

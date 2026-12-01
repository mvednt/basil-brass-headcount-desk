import type {
  EventRecord,
  GuestRecord,
  InboundRecord,
} from "@/lib/domain/types";

export const T0 = Date.parse("2026-12-01T09:00:00.000Z");
export const MIN = 60_000;

export function makeEvent(over: Partial<EventRecord> = {}): EventRecord {
  return {
    pk: "evt-1",
    eventId: "EV-01",
    eventName: "Annual Client Dinner",
    venueCapacity: 4,
    hostEmail: "host@basilandbrass.example",
    reminderGapMinutes: 30,
    rsvpWindowMinutes: 120,
    workbookFingerprint: "fingerprint",
    workbookFilename: "guests.xlsx",
    status: "LAUNCHED",
    createdAtMs: T0,
    launchedAtMs: T0,
    firstDispatchAtMs: T0,
    cutoffAtMs: T0 + 120 * MIN,
    closedAtMs: null,
    uploadToLaunchMs: 0,
    launchToDispatchMs: 0,
    demoMode: true,
    mailTransport: "simulated",
    notes: null,
    ...over,
  };
}

export function makeGuest(over: Partial<GuestRecord> = {}): GuestRecord {
  return {
    pk: "guest-1",
    eventPk: "evt-1",
    guestId: "G001",
    name: "Neha Joshi",
    email: "neha.joshi@example.com",
    vip: false,
    rowIndex: 0,
    sourceRowNumber: 2,
    replyToken: "token-1",
    rsvpState: "NO_REPLY",
    finalStatus: null,
    finalSeats: 0,
    partySize: null,
    partySizeKnown: false,
    acceptanceAtMs: null,
    suppressed: false,
    suppressionReason: null,
    suppressedAtMs: null,
    remindersSent: 0,
    clarificationsSent: 0,
    lastReplyAtMs: null,
    bounced: false,
    bounceReason: null,
    unresolvedReason: null,
    ...over,
  };
}

export function makeInbound(body: string, over: Partial<InboundRecord> = {}): InboundRecord {
  return {
    pk: "in-1",
    eventPk: "evt-1",
    guestPk: "guest-1",
    providerMessageId: "msg-1",
    receivedAtMs: T0 + 5 * MIN,
    fromEmail: "neha.joshi@example.com",
    toEmail: "rsvp+token-1@reply.basilandbrass.example",
    subject: "Re: [EV-01] You're invited",
    rawBody: body,
    cleanedBody: body,
    token: "token-1",
    isAutomated: false,
    signatureVerified: true,
    accepted: false,
    rejectionReason: null,
    late: false,
    ...over,
  };
}

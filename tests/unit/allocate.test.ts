import { describe, expect, it } from "vitest";
import {
  allocate,
  allocateReference,
  compareParties,
  verifyAllocation,
  type AllocationParty,
} from "@/lib/workflow/allocate";

function party(
  guestId: string,
  partySize: number,
  acceptanceAtMs: number,
  vip = false,
): AllocationParty {
  return { guestPk: `pk-${guestId}`, guestId, vip, partySize, acceptanceAtMs };
}

describe("allocation ordering", () => {
  it("puts every VIP ahead of every non-VIP regardless of reply time", () => {
    const parties = [
      party("G001", 1, 10),
      party("G002", 1, 20),
      party("G005", 1, 9_999, true),
    ];
    expect(allocate(parties, 10).order).toEqual(["G005", "G001", "G002"]);
  });

  it("orders within a tier by acceptance time", () => {
    const parties = [party("G003", 1, 300), party("G001", 1, 100), party("G002", 1, 200)];
    expect(allocate(parties, 10).order).toEqual(["G001", "G002", "G003"]);
  });

  it("breaks identical acceptance times by guest id, stably", () => {
    const parties = [party("G009", 1, 100), party("G002", 1, 100), party("G005", 1, 100)];
    expect(allocate(parties, 10).order).toEqual(["G002", "G005", "G009"]);
    // Shuffling the input must not change the result.
    const reversed = allocate([...parties].reverse(), 10);
    expect(reversed.order).toEqual(["G002", "G005", "G009"]);
  });

  it("is a total order", () => {
    const a = party("G001", 1, 100);
    const b = party("G002", 1, 100);
    expect(compareParties(a, b)).toBeLessThan(0);
    expect(compareParties(b, a)).toBeGreaterThan(0);
    expect(compareParties(a, a)).toBe(0);
  });
});

describe("strict queue priority", () => {
  /**
   * The documented trade: the first party that does not fit blocks everyone
   * behind it, even when a smaller party further down would have filled the
   * gap. This leaves seats empty on purpose rather than quietly reordering
   * guests behind each other's backs.
   */
  it("waitlists everyone below the first party that does not fit", () => {
    const parties = [
      party("G001", 2, 10),
      party("G002", 3, 20), // needs 3, only 2 remain
      party("G003", 1, 30), // would have fitted
    ];
    const r = allocate(parties, 4);
    expect(r.outcomes.find((o) => o.guestId === "G001")!.seated).toBe(true);
    expect(r.outcomes.find((o) => o.guestId === "G002")!.seated).toBe(false);
    expect(r.outcomes.find((o) => o.guestId === "G003")!.seated).toBe(false);
    expect(r.totalSeats).toBe(2);
    expect(r.unusedSeats).toBe(2);
    expect(r.stoppedAtGuestId).toBe("G002");
  });

  it("never splits a party", () => {
    const r = allocate([party("G001", 5, 10)], 4);
    expect(r.outcomes[0].seated).toBe(false);
    expect(r.outcomes[0].seats).toBe(0);
    expect(r.totalSeats).toBe(0);
  });

  it("never exceeds capacity", () => {
    const parties = Array.from({ length: 40 }, (_, i) =>
      party(`G${String(i).padStart(3, "0")}`, (i % 4) + 1, i * 10),
    );
    for (const capacity of [1, 7, 23, 50, 120]) {
      const r = allocate(parties, capacity);
      expect(r.totalSeats).toBeLessThanOrEqual(capacity);
      expect(verifyAllocation(parties, capacity, r)).toEqual([]);
    }
  });

  it("reproduces the guided scenario exactly", () => {
    const parties = [
      party("G001", 2, 10), // early non-VIP pair
      party("G003", 2, 30), // later non-VIP pair
      party("G005", 1, 40, true), // late VIP single
    ];
    const r = allocate(parties, 4);
    expect(r.order).toEqual(["G005", "G001", "G003"]);
    expect(r.outcomes.filter((o) => o.seated).map((o) => o.guestId)).toEqual(["G005", "G001"]);
    expect(r.totalSeats).toBe(3);
    expect(r.unusedSeats).toBe(1);
  });
});

describe("independent verification", () => {
  it("agrees with a separately written reference implementation", () => {
    for (let seed = 0; seed < 60; seed++) {
      const parties = Array.from({ length: 1 + (seed % 12) }, (_, i) =>
        party(`G${String(i).padStart(3, "0")}`, 1 + ((seed + i) % 4), (i * 37 + seed) % 500, (seed + i) % 5 === 0),
      );
      const capacity = 1 + ((seed * 7) % 25);
      const maker = allocate(parties, capacity);
      const reference = allocateReference(parties, capacity);

      expect(reference.totalSeats, `seed ${seed}`).toBe(maker.totalSeats);
      expect([...reference.seatedIds].sort(), `seed ${seed}`).toEqual(
        maker.outcomes.filter((o) => o.seated).map((o) => o.guestId).sort(),
      );
      expect(verifyAllocation(parties, capacity, maker), `seed ${seed}`).toEqual([]);
    }
  });

  it("catches an over-capacity result", () => {
    const parties = [party("G001", 3, 10)];
    const bad = allocate(parties, 10);
    bad.totalSeats = 99;
    expect(verifyAllocation(parties, 2, bad).map((v) => v.code)).toContain("over_capacity");
  });

  it("catches a priority inversion", () => {
    const parties = [party("G001", 1, 10), party("G002", 1, 20)];
    const bad = allocate(parties, 1);
    // Flip the outcome so the later party is seated and the earlier is not.
    bad.outcomes = [
      { guestPk: "pk-G001", guestId: "G001", seats: 0, seated: false },
      { guestPk: "pk-G002", guestId: "G002", seats: 1, seated: true },
    ];
    bad.totalSeats = 1;
    bad.stoppedAtGuestId = null;
    expect(verifyAllocation(parties, 1, bad).map((v) => v.code)).toContain("priority_inversion");
  });

  it("catches a split party", () => {
    const parties = [party("G001", 3, 10)];
    const bad = allocate(parties, 10);
    bad.outcomes = [{ guestPk: "pk-G001", guestId: "G001", seats: 2, seated: true }];
    bad.totalSeats = 2;
    expect(verifyAllocation(parties, 10, bad).map((v) => v.code)).toContain("party_split");
  });

  it("catches a backfill after the queue was blocked", () => {
    const parties = [party("G001", 3, 10), party("G002", 1, 20)];
    const bad = allocate(parties, 2);
    bad.outcomes = [
      { guestPk: "pk-G001", guestId: "G001", seats: 0, seated: false },
      { guestPk: "pk-G002", guestId: "G002", seats: 1, seated: true },
    ];
    bad.totalSeats = 1;
    bad.stoppedAtGuestId = "G001";
    expect(verifyAllocation(parties, 2, bad).map((v) => v.code)).toContain("backfill_detected");
  });

  it("catches a missing party", () => {
    const parties = [party("G001", 1, 10), party("G002", 1, 20)];
    const bad = allocate(parties, 10);
    bad.outcomes = bad.outcomes.slice(0, 1);
    const codes = verifyAllocation(parties, 10, bad).map((v) => v.code);
    expect(codes).toContain("missing_party");
  });
});

describe("edge cases", () => {
  it("handles an empty eligible set", () => {
    const r = allocate([], 10);
    expect(r.totalSeats).toBe(0);
    expect(r.outcomes).toEqual([]);
    expect(verifyAllocation([], 10, r)).toEqual([]);
  });

  it("handles a capacity of one", () => {
    const r = allocate([party("G001", 1, 10), party("G002", 1, 20)], 1);
    expect(r.totalSeats).toBe(1);
    expect(r.outcomes.filter((o) => o.seated).map((o) => o.guestId)).toEqual(["G001"]);
  });
});

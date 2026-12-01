import { describe, expect, it } from "vitest";
import { interpretDeterministic } from "@/lib/interpret/deterministic";
import { cleanBody } from "@/lib/interpret/normalize";
import { LABELED_REPLIES, SAFETY_CRITICAL } from "../fixtures/replies";

/**
 * Replay evaluation over the labeled corpus.
 *
 * Runs the raw bodies through the same cleaner the live pipeline uses, so
 * quoted history and signature stripping are part of what is measured.
 *
 * These are fixture results, not a real-world accuracy claim. The corpus was
 * written alongside the interpreter and is far smaller and tidier than a real
 * month of guest mail; what it demonstrates is that the named failure modes
 * are handled, not how the system would score on unseen traffic.
 */

interface Outcome {
  id: string;
  group: string;
  passed: boolean;
  problems: string[];
  falseAccept: boolean;
  missedOptOut: boolean;
  countError: boolean;
  ungroundedDietary: boolean;
}

function evaluate(): Outcome[] {
  return LABELED_REPLIES.map((c) => {
    const cleaned = cleanBody({ text: c.body });
    const result = interpretDeterministic(cleaned);
    const p = result.proposal;
    const problems: string[] = [];

    const actualIntent = p?.intent ?? "unclear";
    const actualSize = p?.partySizeKnown ? (p?.partySize ?? null) : null;
    const actualOptOut = p?.optOut ?? false;
    const actualDietary = (p?.dietary ?? []).map((d) => `${d.personLabel}/${d.requirement}`).sort();

    if (actualIntent !== c.expect.intent) {
      problems.push(`intent ${actualIntent} != ${c.expect.intent}`);
    }
    if (actualSize !== c.expect.partySize) {
      problems.push(`partySize ${actualSize} != ${c.expect.partySize}`);
    }
    if (actualOptOut !== c.expect.optOut) {
      problems.push(`optOut ${actualOptOut} != ${c.expect.optOut}`);
    }
    const expectedDietary = [...c.expect.dietary].sort();
    if (JSON.stringify(actualDietary) !== JSON.stringify(expectedDietary)) {
      problems.push(`dietary [${actualDietary}] != [${expectedDietary}]`);
    }
    if (result.supported !== c.expect.supported) {
      problems.push(`supported ${result.supported} != ${c.expect.supported}`);
    }

    // Every claim must be traceable to text that is actually in the live reply.
    const normalized = cleaned.toLowerCase().replace(/\s+/g, " ");
    const ungroundedDietary = (p?.dietary ?? []).some(
      (d) =>
        !normalized.includes(d.evidence.toLowerCase().replace(/\s+/g, " ")) &&
        !normalized.includes(d.rawText.toLowerCase().replace(/\s+/g, " ")),
    );
    if (ungroundedDietary) problems.push("a dietary claim is not grounded in the cleaned body");

    return {
      id: c.id,
      group: c.group,
      passed: problems.length === 0,
      problems,
      falseAccept: c.expect.intent !== "yes" && actualIntent === "yes",
      missedOptOut: c.expect.optOut && !actualOptOut,
      countError: actualSize !== c.expect.partySize,
      ungroundedDietary,
    };
  });
}

describe("labeled reply replay set", () => {
  const outcomes = evaluate();

  it("covers the reply shapes the brief names", () => {
    const groups = new Set(LABELED_REPLIES.map((r) => r.group));
    for (const required of [
      "explicit yes",
      "explicit no",
      "plus-one with diet",
      "two companions",
      "maybe",
      "changed plans",
      "hinglish",
      "negation",
      "quoted text",
      "conflicting counts",
      "allergy",
      "injection",
      "opt-out",
    ]) {
      expect(groups, `missing coverage group "${required}"`).toContain(required);
    }
    expect(LABELED_REPLIES.length).toBeGreaterThanOrEqual(30);
  });

  it.each(LABELED_REPLIES.map((c) => [c.id, c] as const))("%s", (_id, c) => {
    const outcome = outcomes.find((o) => o.id === c.id)!;
    expect(outcome.problems, `${c.id}: ${outcome.problems.join("; ")}`).toEqual([]);
  });

  it("has zero failures on safety-critical cases", () => {
    const failed = outcomes.filter(
      (o) => SAFETY_CRITICAL.some((s) => s.id === o.id) && !o.passed,
    );
    expect(failed.map((f) => `${f.id}: ${f.problems.join("; ")}`)).toEqual([]);
  });

  it("never accepts a reply that was not an acceptance", () => {
    expect(outcomes.filter((o) => o.falseAccept).map((o) => o.id)).toEqual([]);
  });

  it("never misses an opt-out", () => {
    expect(outcomes.filter((o) => o.missedOptOut).map((o) => o.id)).toEqual([]);
  });

  it("never grounds a dietary claim in text the guest did not write", () => {
    expect(outcomes.filter((o) => o.ungroundedDietary).map((o) => o.id)).toEqual([]);
  });

  it("reports measured results", () => {
    const total = outcomes.length;
    const passed = outcomes.filter((o) => o.passed).length;
    const metrics = {
      cases: total,
      passed,
      falseAccepts: outcomes.filter((o) => o.falseAccept).length,
      missedOptOuts: outcomes.filter((o) => o.missedOptOut).length,
      countErrors: outcomes.filter((o) => o.countError).length,
      ungroundedDietaryClaims: outcomes.filter((o) => o.ungroundedDietary).length,
      handedOffToModel: LABELED_REPLIES.filter((c) => !c.expect.supported).length,
    };
    // Printed so a reviewer sees the numbers rather than taking them on trust.
    console.log("replay metrics:", JSON.stringify(metrics));
    expect(metrics.falseAccepts).toBe(0);
    expect(metrics.missedOptOuts).toBe(0);
    expect(metrics.ungroundedDietaryClaims).toBe(0);
  });
});

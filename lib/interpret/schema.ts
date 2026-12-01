import { z } from "zod";

/**
 * The structured interpretation a reply is reduced to.
 *
 * This is the ONLY thing a model is allowed to produce. It carries no
 * instruction, no address and no action — just claims plus the exact text each
 * claim came from. Everything that writes a fact goes through the checker,
 * which re-verifies those spans against the stored body.
 */

export const PROMPT_VERSION = "rsvp-interpret/2026-12-01";
export const SCHEMA_VERSION = "reply-proposal/1";

/**
 * Canonical dietary vocabulary.
 *
 * A closed set, because the host report counts these. Anything a guest writes
 * that does not map onto one of these is carried as `other` with the original
 * wording preserved, rather than being invented into a new category.
 */
export const DIETARY_REQUIREMENTS = [
  "vegetarian",
  "vegan",
  "jain",
  "halal",
  "kosher",
  "gluten_free",
  "dairy_free",
  "nut_allergy",
  "shellfish_allergy",
  "egg_free",
  "no_pork",
  "no_beef",
  "diabetic",
  "other",
] as const;

export type DietaryRequirement = (typeof DIETARY_REQUIREMENTS)[number];

/** Requirements where getting it wrong is a safety matter, not a preference. */
export const ALLERGY_REQUIREMENTS: ReadonlySet<string> = new Set([
  "nut_allergy",
  "shellfish_allergy",
]);

export const DIETARY_LABELS: Record<DietaryRequirement, string> = {
  vegetarian: "Vegetarian",
  vegan: "Vegan",
  jain: "Jain",
  halal: "Halal",
  kosher: "Kosher",
  gluten_free: "Gluten free",
  dairy_free: "Dairy free",
  nut_allergy: "Nut allergy",
  shellfish_allergy: "Shellfish allergy",
  egg_free: "Egg free",
  no_pork: "No pork",
  no_beef: "No beef",
  diabetic: "Diabetic",
  other: "Other (see notes)",
};

export const DietaryClaimSchema = z.object({
  /**
   * Who the requirement belongs to: "self", "companion:1".."companion:n", or
   * a name the guest actually wrote. Never a person the model invented.
   */
  personLabel: z.string().min(1).max(80),
  requirement: z.enum(DIETARY_REQUIREMENTS),
  /** Preserved wording when `requirement` is "other". */
  rawText: z.string().max(200),
  /** Exact substring of the cleaned reply body supporting this claim. */
  evidence: z.string().min(1).max(400),
});

export const ReplyProposalSchema = z.object({
  /** yes = clearly attending, no = clearly not, unclear = anything else. */
  intent: z.enum(["yes", "no", "unclear"]),
  /** An explicit request to stop being emailed. */
  optOut: z.boolean(),
  /**
   * Total seats the party needs, the guest included. `known: false` means the
   * reply did not establish it — never a guess, and never a default of 1.
   */
  partySizeKnown: z.boolean(),
  partySize: z.number().int().min(0).max(50).nullable(),
  dietary: z.array(DietaryClaimSchema).max(20),
  /** Exact substrings backing each top-level claim. */
  evidence: z.object({
    intent: z.string().max(400),
    partySize: z.string().max(400).optional(),
    optOut: z.string().max(400).optional(),
  }),
  /** Short free text for the host drawer. Never acted on. */
  notes: z.string().max(400).optional(),
});

export type ReplyProposal = z.infer<typeof ReplyProposalSchema>;
export type DietaryClaimProposal = z.infer<typeof DietaryClaimSchema>;

export type InterpretationSource = "deterministic" | "model" | "stub";

export interface InterpretationResult {
  proposal: ReplyProposal | null;
  source: InterpretationSource;
  /** True when the interpreter is confident it fully handled the reply. */
  supported: boolean;
  modelName?: string;
  latencyMs?: number;
  /** Why the primary path did not produce the answer, when it did not. */
  fallbackReason?: string;
}

export function emptyProposal(): ReplyProposal {
  return {
    intent: "unclear",
    optOut: false,
    partySizeKnown: false,
    partySize: null,
    dietary: [],
    evidence: { intent: "" },
  };
}

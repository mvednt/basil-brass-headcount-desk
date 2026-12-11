import { getConfig } from "../config";
import { interpretDeterministic } from "./deterministic";
import { AnthropicInterpreter, type ReplyInterpreter } from "./model";
import type { InterpretationResult } from "./schema";

export * from "./schema";
export { runChecks } from "./checker";
export type { CheckerVerdict, CheckResult, CheckedAction, ResolvedDietary } from "./checker";
export { cleanBody, detectAutomated, extractEventIdFromSubject, extractToken, fullBodyText } from "./normalize";
export { interpretDeterministic } from "./deterministic";
export { AnthropicInterpreter, StubInterpreter } from "./model";
export type { ReplyInterpreter } from "./model";

/**
 * Interpretation pipeline.
 *
 * Deterministic patterns run first, always. A model is consulted only for what
 * they cannot support, and only when one is configured. Every model failure
 * mode — missing key, timeout, quota, invalid JSON, unparseable evidence —
 * falls back to the deterministic reading, which in the worst case is
 * "unclear" and therefore one clarification or a zero-seat closeout. No path
 * through here can produce a fact the checker has not re-verified.
 */
export async function interpretReply(
  cleanedBody: string,
  interpreter?: ReplyInterpreter | null,
): Promise<InterpretationResult> {
  const deterministic = interpretDeterministic(cleanedBody);
  if (deterministic.supported) return deterministic;

  const model = interpreter ?? defaultInterpreter();
  if (!model) {
    return {
      ...deterministic,
      fallbackReason: deterministic.fallbackReason ?? "no_model_configured",
    };
  }

  const modelResult = await model.interpret(cleanedBody);
  if (modelResult.supported && modelResult.proposal) return modelResult;

  // The model was asked and could not help. Keep the deterministic reading,
  // but record why the model path did not win so the desk can show it.
  return {
    ...deterministic,
    modelName: modelResult.modelName,
    latencyMs: modelResult.latencyMs,
    fallbackReason: modelResult.fallbackReason ?? deterministic.fallbackReason,
  };
}

export function defaultInterpreter(): ReplyInterpreter | null {
  const cfg = getConfig();
  if (cfg.modelProvider !== "anthropic" || !cfg.anthropicApiKey) return null;
  return new AnthropicInterpreter({
    apiKey: cfg.anthropicApiKey,
    model: cfg.anthropicModel,
    timeoutMs: cfg.modelTimeoutMs,
  });
}

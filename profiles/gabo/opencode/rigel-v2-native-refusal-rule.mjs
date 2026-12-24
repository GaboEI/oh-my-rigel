/**
 * Native V2 port of upstream `packages/omo-opencode/src/agents/refusal-rule.ts`.
 *
 * Upstream defines the rule once and appends it centrally from each agent's
 * prompt builder (#14186/#14219), so every model route receives it exactly
 * once per frame. V2 does not import `packages/omo-opencode`; this module
 * carries the byte-identical rule text and the idempotent system-channel
 * helper used by `rigel-v2-native-prompt.mjs` before the root/child gate.
 */

/** Upstream `REFUSAL_IS_FINAL_RULE`, byte-identical. */
export const REFUSAL_IS_FINAL_RULE =
  "A permission denial or a refusal by the user is not a blocker to work around: it is final for what that call was meant to do. Never reach that result with another tool, command, path or host; ask the user."

/** Upstream `withRefusalRule`: append the rule at most once to a prompt string. */
export function withRefusalRule(prompt) {
  return prompt.includes(REFUSAL_IS_FINAL_RULE) ? prompt : `${prompt}\n\n${REFUSAL_IS_FINAL_RULE}`
}

/**
 * Ensure the refusal rule appears exactly once in a V2 `event.system` label
 * between calls. Rebuild the array without losing any existing part: drop only
 * a previously injected standalone rule part, keep a base prompt that already
 * carries the rule inline untouched, otherwise append the rule as its own
 * text part.
 */
export function applyRefusalRuleToSystem(system) {
  const parts = Array.isArray(system) ? system : []
  const existing = parts.filter((part) => !(part?.type === "text" && part.text === REFUSAL_IS_FINAL_RULE))
  if (existing.some((part) => part?.type === "text" && typeof part.text === "string" && part.text.includes(REFUSAL_IS_FINAL_RULE))) {
    return existing
  }
  return [...existing, { type: "text", text: REFUSAL_IS_FINAL_RULE }]
}

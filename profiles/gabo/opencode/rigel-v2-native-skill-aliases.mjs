/**
 * Native mirror of `packages/skills-loader-core/src/skill-alias.ts`.
 *
 * The staged runtime ships as a flat directory with no workspace packages, so
 * this module is a leaf with no imports. The canonical table and normalization
 * MUST stay identical to the shared TypeScript source; the parity test
 * `rigel-v2-native-skill-aliases.test.mjs` compares both implementations over
 * a representative name list.
 */
const SKILL_ALIASES = new Map([
  ["git-master", "git"],
  ["security-review", "security-research"],
])

export function resolveSkillAlias(name) {
  const normalized = typeof name === "string" ? name.trim().toLowerCase() : ""
  return SKILL_ALIASES.get(normalized) ?? normalized
}

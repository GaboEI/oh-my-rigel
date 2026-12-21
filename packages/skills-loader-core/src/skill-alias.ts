/**
 * Canonical skill-name aliases shared by every surface that filters skills by
 * name (`enabled_skills`, `disabled_skills`, `skillPolicy`).
 *
 * The table is intentionally tiny: only names whose upstream skill id differs
 * from the name a user or profile writes. Everything else normalizes with
 * `trim().toLowerCase()`. The native runtime cannot import TypeScript packages,
 * so `profiles/gabo/opencode/rigel-v2-native-skill-aliases.mjs` mirrors this
 * module byte-for-byte in behavior and a parity test pins the two together.
 */
const SKILL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["git-master", "git"],
  ["security-review", "security-research"],
])

export function resolveSkillAlias(name: string): string {
  const normalized = name.trim().toLowerCase()
  return SKILL_ALIASES.get(normalized) ?? normalized
}

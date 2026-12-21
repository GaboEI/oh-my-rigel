import { resolveSkillAlias } from "@oh-my-opencode/skills-loader-core"

import { canonicalHarnessName, harnessBlockKey, OMO_CONFIG_LEGACY_HARNESS_ALIASES } from "../schema"
import type { HarnessId, OmoHarnessId, OmoLegacyHarnessId } from "../schema"
import type { OmoConfigRawLayer } from "./types"

export type CollectDisabledSkillsOptions = {
  readonly harness?: OmoHarnessId | OmoLegacyHarnessId | HarnessId
  readonly layers: readonly OmoConfigRawLayer[]
  readonly profile?: string
}

export type CollectEnabledSkillsOptions = CollectDisabledSkillsOptions

function toRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function namesAt(record: Record<string, unknown> | undefined, key: "disabled_skills" | "enabled_skills"): readonly string[] {
  const value = record?.[key]
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
}

// Both spellings of a renamed harness are read. The denylist is a union, so there is no precedence
// to decide, and a raw layer handed in by a caller that did not canonicalize it still contributes.
function harnessBlockKeys(harness: string): readonly string[] {
  const canonical = canonicalHarnessName(harness)
  const legacy = Object.entries(OMO_CONFIG_LEGACY_HARNESS_ALIASES)
    .filter(([, target]) => target === canonical)
    .map(([name]) => harnessBlockKey(name))
  return [harnessBlockKey(canonical), ...legacy]
}

function scopesOf(config: Record<string, unknown>, harness: string | undefined): readonly (Record<string, unknown> | undefined)[] {
  if (harness === undefined) return [config]
  return [config, ...harnessBlockKeys(harness).map((key) => toRecord(config[key]))]
}

function skillScopes(options: CollectDisabledSkillsOptions): readonly (Record<string, unknown> | undefined)[] {
  const scopes: (Record<string, unknown> | undefined)[] = []
  for (const layer of options.layers) {
    const config = toRecord(layer.config)
    if (config === undefined) continue
    const profile = options.profile === undefined ? undefined : toRecord(toRecord(config["profiles"])?.[options.profile])
    scopes.push(...scopesOf(config, options.harness))
    if (profile !== undefined) scopes.push(...scopesOf(profile, options.harness))
  }
  return scopes
}

/**
 * The canonical skill denylist across every loaded layer.
 *
 * Unlike the generic view merge, where a later array replaces an earlier one, `disabled_skills`
 * is a UNION: a project layer cannot re-enable a skill the user layer turned off by omitting it.
 * The shared base, the `[harness]` block, and the selected profile's copies of both all count.
 */
export function collectDisabledSkills(options: CollectDisabledSkillsOptions): readonly string[] {
  const names = new Set<string>()
  for (const scope of skillScopes(options)) {
    for (const name of namesAt(scope, "disabled_skills")) names.add(name.trim())
  }
  return [...names]
}

/**
 * The canonical skill allow-list across every loaded layer, or `undefined` when no layer
 * declares `enabled_skills`.
 *
 * `enabled_skills` INTERSECTS across layers: a project layer can only narrow what the user layer
 * allowed, never widen it. Each layer's declarations are canonicalized before the intersection so
 * an alias spelling on one layer (`git-master`) still meets the canonical name on another (`git`).
 * An absent key or an empty list places no constraint. Intersecting non-empty lists with nothing in
 * common yields an empty list, which stays a restriction: a later layer cannot revive a skill.
 */
export function collectEnabledSkills(options: CollectEnabledSkillsOptions): readonly string[] | undefined {
  let allowed: Set<string> | undefined
  for (const scope of skillScopes(options)) {
    const canonical = new Set(namesAt(scope, "enabled_skills").map(resolveSkillAlias))
    if (canonical.size === 0) continue
    if (allowed === undefined) {
      allowed = canonical
      continue
    }
    for (const name of [...allowed]) {
      if (!canonical.has(name)) allowed.delete(name)
    }
  }
  return allowed === undefined ? undefined : [...allowed]
}

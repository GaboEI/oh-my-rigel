import { existsSync, readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { collectDisabledSkills, collectEnabledSkills, loadOmoConfig } from "@oh-my-opencode/omo-config-core"
import { resolveSkillAlias } from "@oh-my-opencode/skills-loader-core"

import type { SenpiExtensionAPI } from "../../extension/types"

declare const OMO_SENPI_BUNDLED: boolean

const SKILL_POLICY_ASSET_NAME = "skill-policy.json"

/** The `skillPolicy` families that form the ceiling, in stable order. */
const SKILL_POLICY_CEILING_FAMILIES = [
  "bundled",
  "gaboCore",
  "gaboAvailable",
  "omoAdopt",
  "omoAdapt",
  "omoProgressive",
  "projectAligned",
] as const

/** The `skillPolicy` families explicitly excluded from the ceiling. */
const SKILL_POLICY_EXCLUDED_FAMILIES = ["omoDisabled", "projectLocalExcluded"] as const

export interface SkillPolicy {
  readonly disabled: ReadonlySet<string>
  readonly allowed: ReadonlySet<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Fixed location of the package-owned skill policy asset, generated at build time from
 * `profiles/gabo/integration-manifest.json`. The bundled plugin resolves it under its own
 * `runtime/`; source checkouts resolve the same generated package asset. No ancestor search, so a
 * consumer project can never supply the ceiling.
 */
function skillPolicyAssetPath(): string {
  const bundled = typeof OMO_SENPI_BUNDLED !== "undefined" && OMO_SENPI_BUNDLED
  return fileURLToPath(new URL(
    bundled ? `../runtime/${SKILL_POLICY_ASSET_NAME}` : `../../../plugin/runtime/${SKILL_POLICY_ASSET_NAME}`,
    import.meta.url,
  ))
}

/**
 * Read the ceiling from the package-owned `skill-policy.json`, canonicalizing every policy name.
 * A missing or invalid asset fails closed to an empty ceiling (no skill may load), matching the
 * Native V2 runtime's unconditional ceiling.
 */
function readSkillPolicyCeiling(): ReadonlySet<string> {
  let document: unknown
  try {
    document = JSON.parse(readFileSync(skillPolicyAssetPath(), "utf-8"))
  } catch {
    return new Set()
  }
  if (!isRecord(document) || !isRecord(document.skillPolicy)) return new Set()
  const policy = document.skillPolicy
  const names = new Set<string>()
  for (const family of SKILL_POLICY_CEILING_FAMILIES) {
    const list = policy[family]
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (typeof entry !== "string") continue
      const canonical = resolveSkillAlias(entry)
      if (canonical.length > 0) names.add(canonical)
    }
  }
  for (const family of SKILL_POLICY_EXCLUDED_FAMILIES) {
    const list = policy[family]
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (typeof entry === "string") names.delete(resolveSkillAlias(entry))
    }
  }
  return names
}

/**
 * The effective skill policy: the canonical denylist, and the effective allow-list — the ceiling
 * from the package skill policy asset, intersected with the configured `enabled_skills` when one
 * exists (an empty intersection stays empty), minus the canonicalized denylist. The allow-list is
 * never `undefined`, so an absent, empty, invalid or unreadable `enabled_skills` cannot admit a
 * skill outside the ceiling.
 */
export function readSkillPolicy(cwd: string, env: Record<string, string | undefined>): SkillPolicy {
  const loaded = loadOmoConfig({ cwd, env })
  const options = {
    harness: "senpi" as const,
    layers: loaded.layers,
    ...(loaded.profile === undefined ? {} : { profile: loaded.profile }),
  }
  const disabled = new Set(collectDisabledSkills(options).map(resolveSkillAlias))
  const ceiling = readSkillPolicyCeiling()
  const enabled = collectEnabledSkills(options)
  const allowed = new Set(enabled === undefined ? ceiling : enabled.filter((name) => ceiling.has(name)))
  for (const name of disabled) allowed.delete(name)
  return { disabled, allowed }
}

export function readDisabledSkills(cwd: string, env: Record<string, string | undefined>): ReadonlySet<string> {
  return readSkillPolicy(cwd, env).disabled
}

export function readSkillAllowList(cwd: string, env: Record<string, string | undefined>): ReadonlySet<string> {
  return readSkillPolicy(cwd, env).allowed
}

export type ContributedSkill =
  | { readonly kind: "contributed"; readonly path: string }
  | { readonly kind: "disabled" }
  | { readonly kind: "yielded"; readonly ownerPath: string | undefined }

export interface ResolveContributedSkillOptions {
  readonly pi: SenpiExtensionAPI
  readonly name: string
  readonly path: () => string
  readonly cwd: string
  readonly env: Record<string, string | undefined>
}

/**
 * One `resources_discover` pass for a skill an omo component contributes on its own (computer-use,
 * x-search), as opposed to the bundled skills directory.
 *
 * senpi appends extension skill paths after the user, project, settings and package skills it has
 * already loaded, keeps the first skill of each name, and reports every later one as a "Skill
 * conflicts" collision (#9160). A same-name skill that is already loaded wins either way, so ours
 * yields without a word. Our own copy left over from an earlier pass is not a rival. `disabled_skills`
 * and the effective `enabled_skills` allow-list hide the skill exactly as they hide a bundled one.
 */
export function resolveContributedSkill(options: ResolveContributedSkillOptions): ContributedSkill {
  const policy = readSkillPolicy(options.cwd, options.env)
  const canonicalName = resolveSkillAlias(options.name)
  if (policy.disabled.has(canonicalName)) return { kind: "disabled" }
  if (!policy.allowed.has(canonicalName)) return { kind: "disabled" }
  const command = `skill:${options.name}`
  const loaded = options.pi.getCommands?.().find((entry) => entry.source === "skill" && entry.name === command)
  const path = options.path()
  if (loaded === undefined) return { kind: "contributed", path }
  const ownerPath = loaded.sourceInfo?.path
  if (ownerPath !== undefined && canonicalPath(ownerPath) === canonicalPath(path)) return { kind: "contributed", path }
  return { kind: "yielded", ownerPath }
}

export function readDiscoverCwd(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== "object") return undefined
  const cwd = Reflect.get(payload, "cwd")
  return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined
}

function canonicalPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path)
}

/**
 * Single authority for resolving the active Rigel profile name.
 *
 * Zero imports on purpose: the native runtime, the live config readers, the
 * setting-target resolver, and the isolated generators all read this file
 * directly from the flat profile directory, where no package resolution exists.
 *
 * Precedence is fixed:
 *   OMO_PROFILE > OCX_PROFILE > the `profiles/<name>` tail of
 *   OPENCODE_CONFIG_DIR > manifest.metadata.profile > undefined.
 *
 * `manifest.metadata.profile` is only a NAME (never values): the manifest
 * materializes which profile ships, while every profile VALUE still comes from
 * the live `omo.jsonc` chain.
 */

/** Read the valid non-empty profile name the manifest declares, if any. */
export function resolveManifestProfileName(manifest) {
  const value = manifest?.metadata?.profile
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Resolve the explicit env selectors (OMO/OCX profile, then config-dir tail). */
function resolveEnvProfile(env) {
  const value = env?.OMO_PROFILE || env?.OCX_PROFILE
  if (typeof value === "string" && value.length > 0) return { profileName: value, selector: "env" }
  const opencodeConfigDir = env?.OPENCODE_CONFIG_DIR
  const match = typeof opencodeConfigDir === "string"
    ? /(?:^|[\\/])profiles[\\/]([^\\/]+)[\\/]*$/.exec(opencodeConfigDir)
    : null
  if (match?.[1] && match[1].length > 0) return { profileName: match[1], selector: "config-dir" }
  return undefined
}

/** Resolve the active profile name from env and manifest (fixed precedence). */
export function resolveProfileName(env, manifest) {
  const fromEnv = resolveEnvProfile(env)
  if (fromEnv !== undefined) return fromEnv.profileName
  return resolveManifestProfileName(manifest)
}

/**
 * Build the frozen startup profile context a live config reader receives.
 *
 * `selector` names which precedence tier produced `profileName`:
 * `"env" | "config-dir" | "manifest" | "none"`. `manifestProfile` is the valid
 * profile the installed manifest declares (`undefined` when absent/invalid), so
 * callers can tell a manifest-promised profile apart from an env override.
 *
 * A manifest whose `metadata.profile` is present but not a non-empty string is
 * exposed through the non-enumerable `manifestProfileInvalid` flag: the invalid
 * value only invalidates the manifest FALLBACK tier, while an explicit env or
 * config-dir selector still supplies `profileName`. The flag stays
 * non-enumerable so the frozen context keeps its documented three-field shape.
 */
export function resolveProfileContext({ env = process.env, manifest } = {}) {
  const rawManifestProfile = manifest?.metadata?.profile
  const manifestProfile = resolveManifestProfileName(manifest)
  const manifestProfileInvalid = rawManifestProfile !== undefined && manifestProfile === undefined
  const fromEnv = resolveEnvProfile(env)
  const context = fromEnv !== undefined
    ? { profileName: fromEnv.profileName, manifestProfile, selector: fromEnv.selector }
    : manifestProfile !== undefined
      ? { profileName: manifestProfile, manifestProfile, selector: "manifest" }
      : { profileName: undefined, manifestProfile, selector: "none" }
  Object.defineProperty(context, "manifestProfileInvalid", {
    value: manifestProfileInvalid,
    enumerable: false,
  })
  return Object.freeze(context)
}

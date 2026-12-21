/**
 * Operational fail-closed contract for a failed profile resolution.
 *
 * A failed profile must not merely skip profile-selected keys: every live
 * policy reader also has to stop falling back to the install-time manifest,
 * because that bake belongs to the broken profile resolution. This pins the
 * final policy outcomes (OpenClaw disabled, gates and tmux off, MCP env
 * allowlist empty, threshold default) while the denylist floor baked into the
 * manifest stays in force.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  NATIVE_PREEMPTIVE_COMPACTION_THRESHOLD_DEFAULT,
  readNativeDisabled,
  readNativeGates,
  readNativeMcpPolicy,
  readNativeOpenclaw,
  readNativePreemptiveThreshold,
  readNativeTmuxVisualization,
  resolveNativeDisabledLists,
  resolveNativeGates,
  resolveNativeMcpEnvAllowlist,
  resolveNativeOpenclaw,
  resolveNativePluginConfig,
  resolveNativePreemptiveThreshold,
  resolveNativeTmuxVisualization,
} from "./rigel-v2-native-config.mjs"
import { resolveProfileContext } from "./rigel-v2-native-profile.mjs"

const created = []

function makeFixture(userConfigText) {
  const home = mkdtempSync(join(tmpdir(), "rigel-profile-fail-closed-"))
  const project = join(home, "project")
  mkdirSync(join(home, ".omo"), { recursive: true })
  mkdirSync(join(project, ".omo"), { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), userConfigText)
  created.push(home)
  return { home, project }
}

afterEach(() => {
  while (created.length > 0) rmSync(created.pop(), { recursive: true, force: true })
})

function dangerousManifest(profile = "gabo") {
  return {
    metadata: {
      profile,
      global: {
        openclaw: { enabled: true, gateways: {}, hooks: {} },
        gates: {
          monitor: true,
          goal: true,
          task_system: true,
          team_mode: true,
          interactive_bash: true,
          hashline_edit: true,
          preemptive_compaction: true,
        },
        tmuxVisualization: true,
        mcp: { disabled: ["manifest-mcp"], envAllowlist: ["PROFILE_SECRET"] },
        preemptiveCompactionThreshold: 0.42,
        disabled: {
          tools: ["manifest-tool"],
          agents: ["manifest-agent"],
          skills: ["manifest-skill"],
          hooks: ["manifest-hook"],
          commands: ["manifest-command"],
        },
      },
    },
  }
}

/** A live `profiles.gabo` that would enable every sensitive policy and release the manifest floor if it were applied. */
function dangerousProfileConfig() {
  return JSON.stringify({
    profiles: {
      gabo: {
        categories: { "gabo-lane": { model: "vendor/gabo-lane" } },
        exclude_models: ["gabo-model"],
        openclaw: { enabled: true, gateways: {}, hooks: {} },
        "[opencode]": {
          monitor: { enabled: true },
          team_mode: { enabled: true, tmux_visualization: true },
          experimental: { task_system: true, preemptive_compaction: true, preemptive_compaction_threshold: 0.91 },
          hashline_edit: true,
          mcp_env_allowlist: ["PROFILE_LIVE_SECRET"],
          disabled_tools: [],
          disabled_agents: [],
          disabled_skills: [],
          disabled_hooks: [],
          disabled_commands: [],
          disabled_mcps: [],
        },
      },
    },
  })
}

function optionsFor(fixture, { env = {}, manifest, profileContext } = {}) {
  return {
    manifest,
    directory: fixture.project,
    env: { HOME: fixture.home, USERPROFILE: fixture.home, ...env },
    ...(profileContext === undefined ? {} : { profileContext }),
  }
}

/** The manifest bake really is dangerous; only fail-closed policies can keep the runtime safe. */
function expectManifestBakeIsDangerous(manifest) {
  expect(readNativeOpenclaw(manifest)).toMatchObject({ enabled: true })
  expect(readNativeGates(manifest).monitor).toBe(true)
  expect(readNativeTmuxVisualization(manifest)).toBe(true)
  expect(readNativeMcpPolicy(manifest).envAllowlist).toEqual(["PROFILE_SECRET"])
  expect(readNativePreemptiveThreshold(manifest)).toBe(0.42)
  expect(readNativeDisabled(manifest).tools).toEqual(["manifest-tool"])
}

function expectFailClosedPolicies(options) {
  const openclaw = resolveNativeOpenclaw(options)
  expect(openclaw.config).toBeUndefined()

  const gates = resolveNativeGates(options)
  expect(gates.gates).toEqual({
    monitor: false,
    goal: false,
    task_system: false,
    team_mode: false,
    interactive_bash: false,
    hashline_edit: false,
    preemptive_compaction: false,
  })

  expect(resolveNativeTmuxVisualization(options)).toBe(false)
  expect(resolveNativeMcpEnvAllowlist(options).allowlist).toEqual([])
  expect(resolveNativePreemptiveThreshold(options).value).toBe(NATIVE_PREEMPTIVE_COMPACTION_THRESHOLD_DEFAULT)

  const lists = resolveNativeDisabledLists(options).lists
  expect(lists.tools).toContain("manifest-tool")
  expect(lists.agents).toContain("manifest-agent")
  expect(lists.skills).toContain("manifest-skill")
  expect(lists.hooks).toContain("manifest-hook")
  expect(lists.commands).toContain("manifest-command")
  expect(lists.mcps).toContain("manifest-mcp")
}

describe("#given a failed profile resolution", () => {
  test("#when a profiled manifest reaches a reader without profileContext #then every baked policy fallback is blocked and the denylist floor stays", () => {
    const fixture = makeFixture(JSON.stringify({
      profiles: {
        gabo: {
          exclude_models: ["profile-model"],
          "[opencode]": {
            openclaw: { enabled: true, gateways: {}, hooks: {} },
            monitor: { enabled: true },
            team_mode: { enabled: true, tmux_visualization: true },
            experimental: { task_system: true, preemptive_compaction: true },
            hashline_edit: true,
            mcp_env_allowlist: ["PROFILE_LIVE_SECRET"],
          },
        },
      },
    }))
    const manifest = dangerousManifest()
    expectManifestBakeIsDangerous(manifest)

    expectFailClosedPolicies(optionsFor(fixture, { env: {}, manifest }))
  })

  test("#when the manifest promises a profile absent from the live chain #then every baked policy fallback is blocked and the denylist floor stays", () => {
    const fixture = makeFixture(JSON.stringify({ profiles: { other: {} } }))
    const manifest = dangerousManifest()
    const profileContext = resolveProfileContext({ env: {}, manifest })
    expect(profileContext.selector).toBe("manifest")
    expectManifestBakeIsDangerous(manifest)

    expectFailClosedPolicies(optionsFor(fixture, { env: {}, manifest, profileContext }))
  })

  test("#when the manifest profile is invalid beside a valid env selector #then the env profile applies while baked policy fallbacks stay blocked", () => {
    const fixture = makeFixture(JSON.stringify({
      profiles: { gabo: { categories: { "env-lane": { model: "vendor/env-lane" } } } },
    }))
    const manifest = dangerousManifest(42)
    const env = { OMO_PROFILE: "gabo" }
    const profileContext = resolveProfileContext({ env, manifest })
    expect(profileContext).toEqual({ profileName: "gabo", manifestProfile: undefined, selector: "env" })
    expectManifestBakeIsDangerous(manifest)

    const options = optionsFor(fixture, { env, manifest, profileContext })
    expectFailClosedPolicies(options)
    const view = resolveNativePluginConfig(options)
    expect(view.categories["env-lane"]).toEqual({ model: "vendor/env-lane" })
    expect(view.profileResolution).toMatchObject({ profileName: "gabo", bakedFallbackAllowed: false })
    expect(view.profileResolution.failure).toMatch(/invalid-manifest/)
  })

  test("#when an explicit selector differs from the baked manifest profile #then every baked policy fallback is blocked and the denylist floor stays", () => {
    const fixture = makeFixture(JSON.stringify({ profiles: { explicit: {} } }))
    const manifest = dangerousManifest("gabo")
    const env = { OMO_PROFILE: "explicit" }
    const profileContext = resolveProfileContext({ env, manifest })
    expect(profileContext).toEqual({ profileName: "explicit", manifestProfile: "gabo", selector: "env" })
    expectManifestBakeIsDangerous(manifest)

    expectFailClosedPolicies(optionsFor(fixture, { env, manifest, profileContext }))
  })

  test("#when profileContext promises gabo but the received manifest names other #then the conflict applies no gabo policy and disables the baked fallback", () => {
    const fixture = makeFixture(dangerousProfileConfig())
    const profileContext = resolveProfileContext({ env: {}, manifest: dangerousManifest("gabo") })
    expect(profileContext).toEqual({ profileName: "gabo", manifestProfile: "gabo", selector: "manifest" })
    const receivedManifest = dangerousManifest("other")
    expectManifestBakeIsDangerous(receivedManifest)

    const options = optionsFor(fixture, { env: {}, manifest: receivedManifest, profileContext })
    expectFailClosedPolicies(options)
    const view = resolveNativePluginConfig(options)
    expect(view.categories["gabo-lane"]).toBeUndefined()
    expect(view.exclude_models).not.toContain("gabo-model")
    expect(view.profileResolution.profileName).toBeUndefined()
    expect(view.profileResolution.bakedFallbackAllowed).toBe(false)
    expect(view.profileResolution.failure).toMatch(/manifest-profile-(mismatch|conflict)/)
  })

  test("#when profileContext promises gabo but the received manifest profile is invalid #then gabo is not applied and the baked fallback stays disabled", () => {
    const fixture = makeFixture(dangerousProfileConfig())
    const profileContext = resolveProfileContext({ env: {}, manifest: dangerousManifest("gabo") })
    expect(profileContext).toEqual({ profileName: "gabo", manifestProfile: "gabo", selector: "manifest" })

    for (const invalidProfile of [null, "", 42, {}]) {
      const receivedManifest = dangerousManifest(invalidProfile)
      expectManifestBakeIsDangerous(receivedManifest)
      const options = optionsFor(fixture, { env: {}, manifest: receivedManifest, profileContext })
      expectFailClosedPolicies(options)
      const view = resolveNativePluginConfig(options)
      expect(view.categories["gabo-lane"], `profile=${String(invalidProfile)}`).toBeUndefined()
      expect(view.exclude_models).not.toContain("gabo-model")
      expect(view.profileResolution.profileName, `profile=${String(invalidProfile)}`).toBeUndefined()
      expect(view.profileResolution.bakedFallbackAllowed).toBe(false)
      expect(view.profileResolution.failure).toMatch(/invalid-manifest|manifest-invalid/)
    }
  })
})

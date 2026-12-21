/**
 * Owner tests for the single profile-name authority.
 *
 * The native runtime, live config readers, setting-target resolver and isolated
 * generators all resolve the active profile from this leaf module. These pin the
 * fixed precedence (env > config-dir > manifest > none), which precedence tier
 * produced the name (`selector`), and the frozen context contract.
 */
import { describe, expect, test } from "bun:test"

import {
  resolveManifestProfileName,
  resolveProfileContext,
  resolveProfileName,
} from "./rigel-v2-native-profile.mjs"

const GABO_MANIFEST = Object.freeze({ metadata: Object.freeze({ profile: "gabo" }) })

describe("#given a profile manifest", () => {
  test("#when metadata.profile is a non-empty string #then it resolves to that name", () => {
    expect(resolveManifestProfileName(GABO_MANIFEST)).toBe("gabo")
    expect(resolveManifestProfileName({ metadata: { profile: "hephaestus" } })).toBe("hephaestus")
  })

  test("#when metadata.profile is absent, empty or not a string #then it resolves to undefined", () => {
    const invalid = [
      undefined,
      {},
      { metadata: {} },
      { metadata: { profile: "" } },
      { metadata: { profile: 42 } },
      { metadata: { profile: null } },
      { metadata: { profile: false } },
      { metadata: { profile: {} } },
      { metadata: { profile: ["gabo"] } },
    ]
    for (const manifest of invalid) {
      expect([manifest, resolveManifestProfileName(manifest)]).toEqual([manifest, undefined])
    }
  })
})

describe("#given env and manifest selectors", () => {
  test("#when both are present #then OMO_PROFILE wins over every other source", () => {
    const env = {
      OMO_PROFILE: "from-env",
      OCX_PROFILE: "from-ocx",
      OPENCODE_CONFIG_DIR: "/opt/profiles/from-dir",
    }
    expect(resolveProfileName(env, GABO_MANIFEST)).toBe("from-env")
  })

  test("#when OMO_PROFILE is absent #then OCX_PROFILE wins over config-dir and manifest", () => {
    const env = { OCX_PROFILE: "from-ocx", OPENCODE_CONFIG_DIR: "/opt/profiles/from-dir" }
    expect(resolveProfileName(env, GABO_MANIFEST)).toBe("from-ocx")
  })

  test("#when only OPENCODE_CONFIG_DIR names a profiles tail #then its last segment wins over the manifest", () => {
    expect(resolveProfileName({ OPENCODE_CONFIG_DIR: "/opt/profiles/atlas" }, GABO_MANIFEST)).toBe("atlas")
    expect(resolveProfileName({ OPENCODE_CONFIG_DIR: "/opt/profiles/atlas/" }, GABO_MANIFEST)).toBe("atlas")
    // The reader matches the END of the path, so a deeper segment falls through
    // to the manifest instead of picking the middle `atlas` segment.
    expect(resolveProfileName({ OPENCODE_CONFIG_DIR: "/opt/profiles/atlas/opencode" }, GABO_MANIFEST)).toBe("gabo")
  })

  test("#when no env selector exists #then the manifest profile is the fallback", () => {
    expect(resolveProfileName({}, GABO_MANIFEST)).toBe("gabo")
    expect(resolveProfileName({ OMO_PROFILE: "", OCX_PROFILE: "" }, GABO_MANIFEST)).toBe("gabo")
  })

  test("#when neither env nor manifest selects a profile #then the result is undefined", () => {
    expect(resolveProfileName({}, undefined)).toBeUndefined()
    expect(resolveProfileName({}, { metadata: {} })).toBeUndefined()
    expect(resolveProfileName({ OMO_PROFILE: "" }, { metadata: { profile: "" } })).toBeUndefined()
  })

  test("#when metadata.profile is invalid beside a valid explicit selector #then the selector wins and only the manifest fallback level is invalidated", () => {
    const selectors = [
      { env: { OMO_PROFILE: "from-omo" }, profileName: "from-omo", selector: "env" },
      { env: { OCX_PROFILE: "from-ocx" }, profileName: "from-ocx", selector: "env" },
      { env: { OPENCODE_CONFIG_DIR: "/opt/profiles/atlas" }, profileName: "atlas", selector: "config-dir" },
    ]
    for (const invalidProfile of [null, "", 42, {}, []]) {
      const manifest = { metadata: { profile: invalidProfile } }
      for (const { env, profileName, selector } of selectors) {
        expect([invalidProfile, resolveProfileName(env, manifest)]).toEqual([invalidProfile, profileName])
        expect(resolveProfileContext({ env, manifest })).toEqual({
          profileName,
          manifestProfile: undefined,
          selector,
        })
      }
      // With no explicit selector the invalid manifest invalidates only its own
      // fallback tier: resolution ends at none, not at a guessed name.
      expect([invalidProfile, resolveProfileName({}, manifest)]).toEqual([invalidProfile, undefined])
      expect(resolveProfileContext({ env: {}, manifest })).toEqual({
        profileName: undefined,
        manifestProfile: undefined,
        selector: "none",
      })
    }
  })
})

describe("#given a resolved profile context", () => {
  test("#when the env selects a different profile than the manifest #then selector is env and both names survive", () => {
    const context = resolveProfileContext({
      env: { OMO_PROFILE: "from-env" },
      manifest: GABO_MANIFEST,
    })
    expect(context).toEqual({ profileName: "from-env", manifestProfile: "gabo", selector: "env" })
  })

  test("#when the config-dir selects the profile #then selector is config-dir", () => {
    const context = resolveProfileContext({
      env: { OPENCODE_CONFIG_DIR: "/opt/profiles/atlas" },
      manifest: GABO_MANIFEST,
    })
    expect(context).toEqual({ profileName: "atlas", manifestProfile: "gabo", selector: "config-dir" })
  })

  test("#when only the manifest selects the profile #then selector is manifest", () => {
    const context = resolveProfileContext({ env: {}, manifest: GABO_MANIFEST })
    expect(context).toEqual({ profileName: "gabo", manifestProfile: "gabo", selector: "manifest" })
  })

  test("#when neither env nor manifest selects a profile #then selector is none and both names are undefined", () => {
    expect(resolveProfileContext({ env: {} })).toEqual({
      profileName: undefined,
      manifestProfile: undefined,
      selector: "none",
    })
  })

  test("#when the manifest profile is invalid #then the context fails closed to none without a manifest profile", () => {
    const context = resolveProfileContext({ env: {}, manifest: { metadata: { profile: "" } } })
    expect(context).toEqual({ profileName: undefined, manifestProfile: undefined, selector: "none" })
  })

  test("#when the context is built #then it is frozen", () => {
    const context = resolveProfileContext({ env: {}, manifest: GABO_MANIFEST })
    expect(Object.isFrozen(context)).toBe(true)
    expect(() => {
      context.profileName = "mutated"
    }).toThrow(TypeError)
  })
})

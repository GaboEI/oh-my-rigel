import { describe, expect, test } from "bun:test"

import { collectEnabledSkills } from "./disabled-skills"
import type { OmoConfigRawLayer } from "./types"

function layer(config: Record<string, unknown>): OmoConfigRawLayer {
  return { config, source: { exists: true, loaded: true, path: "/tmp/omo.jsonc", scope: "user" } }
}

describe("collectEnabledSkills across layers and the harness rename", () => {
  test("#given no layer declares enabled_skills #when collecting for the native harness #then there is no allow-list", () => {
    // given
    const layers = [layer({ disabled_skills: ["frontend"] })]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect(names).toBeUndefined()
  })

  test("#given a layer declares an empty enabled_skills #when collecting #then it places no restriction", () => {
    // given
    const layers = [layer({ enabled_skills: [] })]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect(names).toBeUndefined()
  })

  test("#given an empty enabled_skills alongside another layer's list #when collecting #then the empty layer is identity", () => {
    // given
    const layers = [
      layer({ enabled_skills: [] }),
      layer({ "[native]": { enabled_skills: ["frontend"] } }),
    ]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect([...(names ?? [])]).toEqual(["frontend"])
  })

  test("#given a canonical [native]-scoped allow-list #when collecting for the native harness #then the names are allowed", () => {
    // given
    const layers = [layer({ "[native]": { enabled_skills: ["native-scoped"] } })]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect([...(names ?? [])]).toEqual(["native-scoped"])
  })

  test("#given a legacy [senpi]-scoped allow-list #when collecting for the native harness #then the names are still honored", () => {
    // given
    const layers = [layer({ "[senpi]": { enabled_skills: ["legacy-scoped"] } })]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect([...(names ?? [])]).toEqual(["legacy-scoped"])
  })

  test("#given a caller still naming the senpi harness #when collecting #then a canonical [native] allow-list is honored", () => {
    // given
    const layers = [layer({ "[native]": { enabled_skills: ["native-scoped"] } })]

    // when
    const names = collectEnabledSkills({ harness: "senpi", layers })

    // then
    expect([...(names ?? [])]).toEqual(["native-scoped"])
  })

  test("#given base, harness blocks and a profile copy #when collecting #then every scope intersects", () => {
    // given
    const layers = [layer({
      enabled_skills: ["Frontend", "git-master", "backend"],
      "[native]": { enabled_skills: ["frontend", "git"] },
      "[senpi]": { enabled_skills: ["frontend", "git-master"] },
      profiles: { kimi: { "[senpi]": { enabled_skills: ["frontend", "git"] } } },
    })]

    // when
    const names = collectEnabledSkills({ harness: "native", layers, profile: "kimi" })

    // then
    expect([...(names ?? [])].sort()).toEqual(["frontend", "git"])
  })

  test("#given aliases spelled on different layers #when collecting #then canonicalization happens before the fold", () => {
    // given
    const layers = [
      layer({ enabled_skills: ["git"] }),
      layer({ enabled_skills: ["git-master"] }),
    ]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect([...(names ?? [])]).toEqual(["git"])
  })

  test("#given disjoint non-empty lists in two layers #when collecting #then the empty intersection stays a restriction", () => {
    // given
    const layers = [
      layer({ enabled_skills: ["frontend"] }),
      layer({ enabled_skills: ["visual-qa"] }),
    ]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect(names).toEqual([])
  })

  test("#given another harness scope #when collecting #then its allow-list is ignored", () => {
    // given
    const layers = [layer({ "[codex]": { enabled_skills: ["codex-scoped"] } })]

    // when / then
    expect(collectEnabledSkills({ harness: "native", layers })).toBeUndefined()
  })

  test("#given an alias with surrounding whitespace #when collecting #then the canonical name is returned", () => {
    // given
    const layers = [layer({ enabled_skills: [" Git-Master "] })]

    // when
    const names = collectEnabledSkills({ harness: "native", layers })

    // then
    expect([...(names ?? [])]).toEqual(["git"])
  })
})

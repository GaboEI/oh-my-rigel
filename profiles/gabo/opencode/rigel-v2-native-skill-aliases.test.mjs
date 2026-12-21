import { describe, expect, test } from "bun:test"

import { resolveSkillAlias as resolveSharedSkillAlias } from "../../../packages/skills-loader-core/src/skill-alias.ts"
import { resolveSkillAlias as resolveNativeSkillAlias } from "./rigel-v2-native-skill-aliases.mjs"

const NAMES = [
  "git-master",
  "GIT-MASTER",
  "  Git-Master  ",
  "git",
  "Git",
  "security-review",
  "Security-Review",
  "security-research",
  "frontend",
  "  Debugging  ",
  "github-public-writing",
  "dev-browser",
  "watchdogvpn-session-start",
  "unknown-skill",
  "",
]

describe("#given the shared skill alias table and its native mirror", () => {
  test("#when both resolve a representative name list #then every result is identical", () => {
    // given
    const expected = {
      "git-master": "git",
      "GIT-MASTER": "git",
      "  Git-Master  ": "git",
      git: "git",
      Git: "git",
      "security-review": "security-research",
      "Security-Review": "security-research",
      "security-research": "security-research",
      frontend: "frontend",
      "  Debugging  ": "debugging",
      "github-public-writing": "github-public-writing",
      "dev-browser": "dev-browser",
      "watchdogvpn-session-start": "watchdogvpn-session-start",
      "unknown-skill": "unknown-skill",
      "": "",
    }
    // when / then
    for (const name of NAMES) {
      const shared = resolveSharedSkillAlias(name)
      const native = resolveNativeSkillAlias(name)
      expect(native, name).toBe(shared)
      expect(native, name).toBe(expected[name])
    }
  })
})

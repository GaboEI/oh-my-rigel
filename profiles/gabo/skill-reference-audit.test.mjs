/**
 * Contract for the N7 reference audit: explicit skill, agent, and category
 * references in shipped `SKILL.md` files and prompts must resolve against the
 * profile's real catalogs; placeholders stay ignored; a dead name exits
 * non-zero and suggests the nearest real name. Fixtures live only in temporary
 * directories and the audit mode never writes to the checkout.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url))
const validator = path.join(moduleDirectory, "validate-profile.mjs")
const roots = []

function makeFixtureDir(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-skill-refs-"))
  roots.push(dir)
  fs.writeFileSync(path.join(dir, "SKILL.md"), content)
  return dir
}

function auditOnly(dir) {
  return spawnSync(process.execPath, [validator, "--check-references-only", dir], {
    encoding: "utf8",
    timeout: 30_000,
  })
}

afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop(), { recursive: true, force: true })
})

describe("#given explicit skill, agent, and category references", () => {
  test("#when only placeholders appear #then the audit exits zero", () => {
    const dir = makeFixtureDir(
      '---\nname: fixture-placeholders\ndescription: fixture\n---\n\ntask(subagent_type="...", category="[cat]", load_skills=["skill-1"])\n',
    )
    const result = auditOnly(dir)
    expect(result.status).toBe(0)
  })

  test("#when a dead reference appears #then the audit exits non-zero and suggests the nearest real name", () => {
    const dir = makeFixtureDir(
      '---\nname: fixture-dead\ndescription: fixture\n---\n\ntask(subagent_type="oracke", load_skills=[])\n',
    )
    const result = auditOnly(dir)
    const output = `${result.stdout}\n${result.stderr}`
    expect(result.status).not.toBe(0)
    expect(output).toContain('agent-name "oracke"')
    expect(output).toContain('did you mean "oracle"')
  })

  test("#when the references are real #then oracle, explore, and plan all resolve and the audit exits zero", () => {
    const dir = makeFixtureDir(
      [
        "---",
        "name: fixture-valid",
        "description: fixture",
        "---",
        "",
        'task(subagent_type="oracle", load_skills=[])',
        'task(subagent_type="explore", load_skills=[])',
        'task(subagent_type="plan", load_skills=[])',
        "",
      ].join("\n"),
    )
    const result = auditOnly(dir)
    expect(result.status).toBe(0)
  })
})

#!/usr/bin/env node
/**
 * Proves the Block 2 skill materialization inside an isolated sandbox.
 *
 * Run through `run-isolated-command.mjs` so HOME, the XDG roots, and the Rigel
 * state root all resolve inside a disposable sandbox. The script proves that
 * isolation again, runs `materialize-v2-skills.mjs` with the same environment,
 * then checks every delivered link under `<HOME>/.agents/skills/<skill>` and
 * the recorded inventory at `<HOME>/.local/share/oh-my-rigel/skills-v2.json`:
 * `eval-integrity` must be delivered and `playwright` must stay absent.
 *
 * Prints `MATERIALIZE_BLOCK2=PASS` and exits 0, or reports the first violation
 * and exits 1.
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(moduleDirectory, "../..")
const profileDir = moduleDirectory
const materializer = path.join(profileDir, "materialize-v2-skills.mjs")
const manifestFile = path.join(profileDir, "integration-manifest.json")
const rigelSkillsDir = path.join(profileDir, "skills")
const sharedSkillsDir = path.join(repoRoot, "packages/shared-skills/skills")
const projectSkillsDir = path.join(repoRoot, ".agents/skills")

function fail(message) {
  console.error(`MATERIALIZE_BLOCK2=FAIL ${message}`)
  process.exit(1)
}

function listSkills(directory) {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => {
      const candidate = path.join(directory, entry.name)
      try {
        return fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, "SKILL.md"))
      } catch {
        return false
      }
    })
    .map((entry) => entry.name)
    .sort()
}

function entryExists(candidate) {
  try {
    fs.lstatSync(candidate)
    return true
  } catch {
    return false
  }
}

function main() {
  const sandboxRoot = typeof process.env.RIGEL_SANDBOX_ROOT === "string"
    ? path.resolve(process.env.RIGEL_SANDBOX_ROOT)
    : ""
  if (!sandboxRoot || !path.isAbsolute(sandboxRoot)) {
    fail("RIGEL_SANDBOX_ROOT is not set; run through run-isolated-command.mjs")
  }
  const insideSandbox = (value) => {
    if (typeof value !== "string" || value.length === 0) return false
    const resolved = path.resolve(value)
    return resolved === sandboxRoot || resolved.startsWith(`${sandboxRoot}${path.sep}`)
  }
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    if (!insideSandbox(process.env[key])) fail(`${key} escapes the sandbox ${sandboxRoot}`)
  }
  if (path.resolve(process.env.HOME) !== path.join(sandboxRoot, "home")) {
    fail(`HOME must be the sandbox home, got ${process.env.HOME}`)
  }

  const home = process.env.HOME
  if (typeof home !== "string" || home.length === 0) fail("HOME is not set in the isolated environment")

  const materialized = spawnSync(process.execPath, [materializer], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    timeout: 60_000,
  })
  if (materialized.error) fail(`materialize-v2-skills.mjs could not start: ${materialized.error.message}`)
  if (materialized.status !== 0) {
    fail(`materialize-v2-skills.mjs exited ${materialized.status}: ${materialized.stderr || materialized.stdout}`)
  }

  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"))
  const policy = manifest.skillPolicy ?? {}
  for (const [key, value] of Object.entries(policy)) {
    if (Array.isArray(value) && value.includes("playwright")) {
      fail(`skillPolicy.${key} still lists playwright`)
    }
  }

  // Expected deliveries mirror materialize-v2-skills.mjs: Rigel skills first,
  // then policy-authorized shared skills, then explicitly allowlisted project
  // skills. Earlier families win a colliding name.
  const expected = new Map()
  const expectDelivery = (name, source, kind) => {
    if (!expected.has(name)) expected.set(name, { source, kind })
  }
  for (const name of listSkills(rigelSkillsDir)) {
    expectDelivery(name, path.join(rigelSkillsDir, name), "rigel")
  }
  const authorizedShared = new Set()
  for (const key of ["omoAdopt", "omoAdapt", "omoProgressive"]) {
    if (!Array.isArray(policy[key])) continue
    for (const name of policy[key]) {
      if (typeof name === "string" && name.length > 0) authorizedShared.add(name)
    }
  }
  for (const name of listSkills(sharedSkillsDir)) {
    if (!authorizedShared.has(name)) continue
    expectDelivery(name, path.join(sharedSkillsDir, name), "shared")
  }
  const projectAligned = new Set(
    Array.isArray(policy.projectAligned) ? policy.projectAligned.filter((name) => typeof name === "string") : [],
  )
  for (const name of listSkills(projectSkillsDir)) {
    if (!projectAligned.has(name)) continue
    expectDelivery(name, path.join(projectSkillsDir, name), "project-aligned")
  }

  const evalEntry = expected.get("eval-integrity")
  if (!evalEntry) fail("eval-integrity is not authorized or has no shared SKILL.md")
  if (evalEntry.kind !== "shared") fail(`eval-integrity must be delivered from the shared pool, found ${evalEntry.kind}`)

  const skillsRoot = path.join(home, ".agents", "skills")
  const stateFile = path.join(home, ".local", "share", "oh-my-rigel", "skills-v2.json")
  if (!fs.existsSync(stateFile)) fail(`inventory is missing: ${stateFile}`)
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"))
  const managed = Array.isArray(state.managed) ? state.managed : []
  const managedByName = new Map()
  for (const entry of managed) {
    if (entry && typeof entry.name === "string") managedByName.set(entry.name, entry)
  }

  if (managed.length !== expected.size) {
    fail(`inventory has ${managed.length} managed entries, expected ${expected.size}`)
  }
  for (const [name, wanted] of expected) {
    const recorded = managedByName.get(name)
    if (!recorded) fail(`inventory does not include ${name}`)
    if (recorded.kind !== wanted.kind) fail(`inventory kind for ${name} is ${recorded.kind}, expected ${wanted.kind}`)
    if (path.resolve(recorded.source) !== path.resolve(wanted.source)) {
      fail(`inventory source for ${name} is ${recorded.source}, expected ${wanted.source}`)
    }
    const linkPath = path.join(skillsRoot, name)
    if (!entryExists(linkPath)) fail(`missing link ${linkPath}`)
    if (!fs.lstatSync(linkPath).isSymbolicLink()) fail(`${linkPath} must be a symlink`)
    if (!fs.existsSync(path.join(linkPath, "SKILL.md"))) fail(`${linkPath} does not expose SKILL.md`)
    let resolvedLink
    let resolvedSource
    try {
      resolvedLink = fs.realpathSync(linkPath)
      resolvedSource = fs.realpathSync(wanted.source)
    } catch (error) {
      fail(`link ${name} does not resolve: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (resolvedLink !== resolvedSource) fail(`link ${name} resolves to ${resolvedLink}, expected ${resolvedSource}`)
  }

  if (!managedByName.has("eval-integrity")) fail("skills-v2.json inventory does not include eval-integrity")
  if (!entryExists(path.join(skillsRoot, "eval-integrity"))) {
    fail("eval-integrity is not linked under ~/.agents/skills")
  }
  if (entryExists(path.join(skillsRoot, "playwright"))) fail("playwright must not be linked under ~/.agents/skills")
  if (managedByName.has("playwright")) fail("skills-v2.json inventory includes playwright")
  if (Array.isArray(state.preserved) && state.preserved.includes("playwright")) {
    fail("skills-v2.json preserved list mentions playwright")
  }

  console.log("MATERIALIZE_BLOCK2=PASS")
}

main()

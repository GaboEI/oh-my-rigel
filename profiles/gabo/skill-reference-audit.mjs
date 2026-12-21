/**
 * Dangling-reference audit for the Gabo V2 profile skills and prompts.
 *
 * Every explicit skill, agent, or category name a shipped `SKILL.md` or prompt
 * hands to the model must resolve to a real target in this profile's V2
 * installation. A dead name fails silently at runtime (a task call refuses the
 * whole request, a prose pointer loads nothing), so the audit reports the file
 * and line with the nearest real name.
 *
 * Authorities:
 * - agents: `v2-agent-selection.json` (`orchestratedAgentIds`,
 *   `optionalAgentIds`, `demotedAgentIds`, `nativeAgentModeOverrides` keys), the
 *   generated agent manifest, and `opencode/agents` only for `judge`.
 *   `nativeModes` is configuration and never supplies a name.
 * - categories: the generated V2 category manifest.
 * - skills: every shipped `SKILL.md` directory in the checkout, the upstream
 *   corpora shared skill prose may name, and Codex's own bundled system skills.
 *
 * The scanning scope is the `SKILL.md` files of the union of every
 * `skillPolicy` list plus the profile prompt files. Plain text placeholders
 * ("...", "[cat]", "skill-1") are ignored; any other unresolved name is a
 * finding and fails closed.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import generatedAgentManifest from "./opencode/rigel-v2-native-agent-manifest.mjs"
import categoryManifest from "./opencode/rigel-v2-category-manifest.mjs"

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url))
const defaultRepoRoot = path.resolve(moduleDirectory, "../..")

const PLACEHOLDER_NAMES = new Set([
  "...",
  "[cat]",
  "a",
  "b",
  "example",
  "foo",
  "item-name",
  "my-skill",
  "name",
  "skill-1",
  "skill-2",
  "skill-name",
  "your-skill",
])

// Codex's own bundled system skills (codex-rs/skills/src/assets/samples), which
// shared skill prose may point at when describing the Codex surface.
const CODEX_SYSTEM_SKILL_NAMES = ["imagegen", "openai-docs", "review-agent", "skill-creator", "skill-installer"]

const LOAD_SKILLS_LIST = /\bload_skills["']?\s*[=:]\s*\[([^\]\n]*)\]/g
const QUOTED = /["']([^"'\s]+)["']/g
const SKILL_TOOL_CALL = /\bskill\s*\(\s*(?:name\s*[=:]\s*)?["']([^"']+)["']/g
const SLASH_SKILL = /\/skill:([A-Za-z0-9][A-Za-z0-9_-]*)/g
const SKILL_FILE_PATH = /(?:^|[\s`'"(/])skills\/([A-Za-z0-9][A-Za-z0-9_-]*)\/SKILL\.md/g
const BACKTICK_THEN_SKILL = /`\/?([a-z0-9][a-z0-9_-]*)`\s+skill\b/g
const SKILL_THEN_BACKTICK = /\b[Ss]kill\s+`\/?([a-z0-9][a-z0-9_-]*)`/g
const SUBAGENT_TYPE = /["']?subagent_type["']?\s*[=:]\s*["']([^"']+)["']/g
const AGENT_TYPE = /["']?agent_type["']?\s*[=:]\s*["']([^"']+)["']/g
const CATEGORY = /["']?category["']?\s*[=:]\s*["']([^"']+)["']/g
const TASK_CALL_OPEN = /\b(?:task|rigel_task|call_omo_agent|delegate_task)\s*\(/g

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

function toPortable(filePath) {
  return filePath.split(path.sep).join("/")
}

function isIgnoredReference(value) {
  if (typeof value !== "string") return true
  const trimmed = value.trim()
  if (trimmed.length === 0 || PLACEHOLDER_NAMES.has(trimmed)) return true
  return /[<>{}*$[\]|]|\.\.\./.test(trimmed)
}

function lineNumber(content, index) {
  let line = 1
  for (let cursor = content.indexOf("\n"); cursor !== -1 && cursor < index; cursor = content.indexOf("\n", cursor + 1)) {
    line += 1
  }
  return line
}

function normalizeSeparators(name) {
  return name.toLowerCase().replaceAll("_", "-").replace(/-{2,}/g, "-")
}

/** Optimal-string-alignment distance (Damerau-Levenshtein with adjacent transpositions). */
function editDistance(left, right) {
  const table = Array.from({ length: left.length + 1 }, (_, row) =>
    Array.from({ length: right.length + 1 }, (_, column) => (row === 0 ? column : column === 0 ? row : 0)),
  )
  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1
      let best = Math.min(table[row - 1][column] + 1, table[row][column - 1] + 1, table[row - 1][column - 1] + cost)
      if (row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        best = Math.min(best, table[row - 2][column - 2] + 1)
      }
      table[row][column] = best
    }
  }
  return table[left.length][right.length]
}

/**
 * The closest real name: an exact match after separator/case normalization
 * wins, otherwise the nearest name within an edit distance of 2 (1 for names of
 * 4 characters or fewer), ties broken alphabetically.
 */
export function suggestName(reference, candidates) {
  const sorted = [...new Set(candidates)].filter((candidate) => typeof candidate === "string").sort()
  const normalized = normalizeSeparators(reference)
  const separatorMatch = sorted.find((candidate) => normalizeSeparators(candidate) === normalized)
  if (separatorMatch !== undefined) return separatorMatch
  const limit = normalized.length <= 4 ? 1 : 2
  let best
  for (const candidate of sorted) {
    const distance = editDistance(normalized, normalizeSeparators(candidate))
    if (distance <= limit && (best === undefined || distance < best.distance)) best = { candidate, distance }
  }
  return best?.candidate
}

function taskCallBodies(content) {
  const bodies = []
  for (const match of content.matchAll(TASK_CALL_OPEN)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let end = start
    while (end < content.length && end - start < 4000 && depth > 0) {
      const char = content[end]
      if (char === "(") depth += 1
      else if (char === ")") depth -= 1
      end += 1
    }
    bodies.push({ start, body: content.slice(start, end) })
  }
  return bodies
}

/** Extract every explicit structured skill, agent, and category reference. */
export function extractReferences(content) {
  const references = []
  const push = (kind, reference, index) => {
    if (typeof reference === "string" && reference.length > 0) references.push({ kind, reference, index })
  }

  for (const match of content.matchAll(LOAD_SKILLS_LIST)) {
    const listStart = (match.index ?? 0) + match[0].indexOf("[") + 1
    for (const quoted of (match[1] ?? "").matchAll(QUOTED)) {
      push("skill-name", quoted[1] ?? "", listStart + (quoted.index ?? 0))
    }
  }
  for (const pattern of [SKILL_TOOL_CALL, SLASH_SKILL, SKILL_FILE_PATH, BACKTICK_THEN_SKILL, SKILL_THEN_BACKTICK]) {
    for (const match of content.matchAll(pattern)) push("skill-name", match[1] ?? "", match.index ?? 0)
  }
  for (const match of content.matchAll(SUBAGENT_TYPE)) push("agent-name", match[1] ?? "", match.index ?? 0)
  for (const match of content.matchAll(CATEGORY)) push("category-name", match[1] ?? "", match.index ?? 0)
  // `agent_type` belongs to the Codex spawn surface; only treat it as a task
  // argument when it sits inside a task-like call body, never as a table value.
  for (const { start, body } of taskCallBodies(content)) {
    for (const match of body.matchAll(AGENT_TYPE)) push("agent-name", match[1] ?? "", start + (match.index ?? 0))
  }

  const seen = new Set()
  return references.filter((reference) => {
    const key = `${reference.kind}:${reference.reference}:${reference.index}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function listSkillNames(root) {
  if (!fs.existsSync(root)) return []
  const names = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const skillRoot = path.join(root, entry.name)
    let isDirectory = entry.isDirectory()
    if (!isDirectory && entry.isSymbolicLink()) {
      try {
        isDirectory = fs.statSync(skillRoot).isDirectory()
      } catch {
        isDirectory = false
      }
    }
    if (!isDirectory) continue
    const skillFile = path.join(skillRoot, "SKILL.md")
    if (!fs.existsSync(skillFile)) continue
    names.push(entry.name)
    try {
      const content = fs.readFileSync(skillFile, "utf8").replace(/\r\n?/g, "\n")
      const frontmatter = content.match(/^---\n([\s\S]*?)\n---/)?.[1]
      const declared = frontmatter?.match(/^name:\s*["']?([^"'\n]+?)["']?\s*$/m)?.[1]?.trim()
      if (declared) names.push(declared)
    } catch {
      // An unreadable skill file still contributes its directory name.
    }
  }
  return names
}

/** Build the authoritative name sets for this checkout. */
export function buildReferenceCatalog({ repoRoot = defaultRepoRoot } = {}) {
  const resolvedRepoRoot = path.resolve(repoRoot)
  const skills = new Set()
  const skillRoots = [
    path.join(resolvedRepoRoot, "profiles/gabo/skills"),
    path.join(resolvedRepoRoot, "packages/shared-skills/skills"),
    path.join(resolvedRepoRoot, ".agents/skills"),
    path.join(resolvedRepoRoot, "packages/omo-senpi/skills"),
    path.join(resolvedRepoRoot, ".opencode/skills"),
  ]
  for (const root of skillRoots) {
    for (const name of listSkillNames(root)) skills.add(name)
  }
  const componentsRoot = path.join(resolvedRepoRoot, "packages/omo-codex/plugin/components")
  if (fs.existsSync(componentsRoot)) {
    for (const entry of fs.readdirSync(componentsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const name of listSkillNames(path.join(componentsRoot, entry.name, "skills"))) skills.add(name)
    }
  }
  const upstreamsRoot = path.join(resolvedRepoRoot, "packages/shared-skills/upstreams")
  if (fs.existsSync(upstreamsRoot)) {
    for (const entry of fs.readdirSync(upstreamsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) skills.add(entry.name)
    }
  }
  for (const name of CODEX_SYSTEM_SKILL_NAMES) skills.add(name)

  const selection = readJson(path.join(resolvedRepoRoot, "profiles/gabo/v2-agent-selection.json")) ?? {}
  const agents = new Set()
  for (const field of ["orchestratedAgentIds", "optionalAgentIds", "demotedAgentIds"]) {
    if (!Array.isArray(selection[field])) continue
    for (const id of selection[field]) {
      if (typeof id === "string" && id.length > 0) agents.add(id)
    }
  }
  if (selection.nativeAgentModeOverrides && typeof selection.nativeAgentModeOverrides === "object") {
    for (const id of Object.keys(selection.nativeAgentModeOverrides)) {
      if (id.length > 0) agents.add(id)
    }
  }
  // `nativeModes` is configuration, not a roster of names.
  if (typeof generatedAgentManifest?.defaultAgent === "string" && generatedAgentManifest.defaultAgent) {
    agents.add(generatedAgentManifest.defaultAgent)
  }
  if (generatedAgentManifest?.agents && typeof generatedAgentManifest.agents === "object") {
    for (const id of Object.keys(generatedAgentManifest.agents)) {
      if (id.length > 0) agents.add(id)
    }
  }
  // The packaged agents directory contributes only the independent judge source.
  const packagedAgentsDir = path.join(resolvedRepoRoot, "profiles/gabo/opencode/agents")
  if (fs.existsSync(packagedAgentsDir)) {
    for (const file of fs.readdirSync(packagedAgentsDir)) {
      if (file === "judge.md" || file === "judge.v2.json") agents.add("judge")
    }
  }

  const categories = new Set()
  if (categoryManifest?.categories && typeof categoryManifest.categories === "object") {
    for (const id of Object.keys(categoryManifest.categories)) {
      if (id.length > 0) categories.add(id)
    }
  }

  return { repoRoot: resolvedRepoRoot, skills, agents, categories }
}

function profileLayout(root) {
  const resolved = path.resolve(root)
  if (fs.existsSync(path.join(resolved, "profiles/gabo/integration-manifest.json"))) {
    return { repoRoot: resolved, profileDir: path.join(resolved, "profiles/gabo") }
  }
  if (fs.existsSync(path.join(resolved, "integration-manifest.json"))) {
    const parent = path.dirname(resolved)
    const repoRoot =
      path.basename(resolved) === "gabo" && path.basename(parent) === "profiles"
        ? path.resolve(resolved, "../..")
        : resolved
    return { repoRoot, profileDir: resolved }
  }
  return undefined
}

function collectProfileFiles(layout) {
  const manifest = readJson(path.join(layout.profileDir, "integration-manifest.json")) ?? {}
  const policyNames = new Set()
  for (const value of Object.values(manifest.skillPolicy ?? {})) {
    if (!Array.isArray(value)) continue
    for (const name of value) {
      if (typeof name === "string" && name.trim().length > 0) policyNames.add(name)
    }
  }
  const skillRoots = [
    path.join(layout.profileDir, "skills"),
    path.join(layout.repoRoot, "packages/shared-skills/skills"),
    path.join(layout.repoRoot, ".agents/skills"),
  ]
  const files = []
  for (const name of [...policyNames].sort()) {
    for (const root of skillRoots) {
      const candidate = path.join(root, name, "SKILL.md")
      if (fs.existsSync(candidate)) {
        files.push(candidate)
        break
      }
    }
  }
  for (const dir of [
    path.join(layout.profileDir, "opencode/prompts"),
    path.join(layout.profileDir, "opencode/agents"),
  ]) {
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) files.push(path.join(dir, entry.name))
    }
  }
  return [...new Set(files)]
}

function listMarkdownFiles(target) {
  let stat
  try {
    stat = fs.statSync(target)
  } catch {
    return []
  }
  if (stat.isFile()) return target.toLowerCase().endsWith(".md") ? [target] : []
  const files = []
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue
    const full = path.join(target, entry.name)
    if (entry.isDirectory()) files.push(...listMarkdownFiles(full))
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(full)
  }
  return files
}

/**
 * Audit one root (the repository root, the `profiles/gabo` directory, or a
 * disposable fixture directory). Pure with respect to the audited tree: it
 * reads only, writes nothing, and returns findings sorted by file and line.
 */
export function auditSkillReferences(root = defaultRepoRoot, options = {}) {
  const resolvedRoot = path.resolve(root)
  const layout = profileLayout(resolvedRoot)
  const catalog = createReferenceCatalog({
    repoRoot: options.repoRoot ?? layout?.repoRoot ?? defaultRepoRoot,
  })
  const files = layout ? collectProfileFiles(layout) : listMarkdownFiles(resolvedRoot)
  const base = layout ? layout.repoRoot : resolvedRoot
  const findings = []

  for (const file of files) {
    let content
    try {
      content = fs.readFileSync(file, "utf8")
    } catch {
      continue
    }
    const relativeFile = toPortable(path.relative(base, file))
    for (const reference of extractReferences(content)) {
      if (isIgnoredReference(reference.reference)) continue
      const available =
        reference.kind === "skill-name"
          ? catalog.skills
          : reference.kind === "agent-name"
            ? catalog.agents
            : catalog.categories
      if (available.has(reference.reference)) continue
      findings.push({
        kind: reference.kind,
        file: relativeFile,
        line: lineNumber(content, reference.index),
        reference: reference.reference,
        suggestion: suggestName(reference.reference, available),
      })
    }
  }

  return findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line)
}

/** Alias kept explicit for callers that build the catalog themselves. */
export function createReferenceCatalog(options) {
  return buildReferenceCatalog(options)
}

export function formatFinding(finding) {
  const hint = finding.suggestion === undefined ? "" : ` (did you mean "${finding.suggestion}"?)`
  return `${finding.file}:${finding.line}: ${finding.kind} "${finding.reference}" resolves to nothing${hint}`
}

function invokedDirectly() {
  if (import.meta.main === true) return true
  if (!process.argv[1]) return false
  try {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
  } catch {
    return false
  }
}

function runCli(argv) {
  let target = defaultRepoRoot
  if (argv[0] === "--check-references-only") {
    if (!argv[1]) {
      console.error("--check-references-only requires a directory")
      process.exit(1)
    }
    target = argv[1]
  } else if (argv[0]) {
    target = argv[0]
  }
  const findings = auditSkillReferences(target)
  for (const finding of findings) console.error(formatFinding(finding))
  console.log(`SKILL_REFERENCE_AUDIT findings=${findings.length}`)
  process.exit(findings.length === 0 ? 0 : 1)
}

if (invokedDirectly()) runCli(process.argv.slice(2))

// Rigel V2 CLI `doctor`.
//
// Real 4-category diagnostics (SYSTEM / CONFIG / TOOLS / MODELS) ported from the
// V1 doctor's observable output shapes, but owned entirely by this fork. Every
// check is pure over the injected `io`: it reads only the isolated V2 lab config
// and cache through io.env / io.home, never a V1 path, and never launches
// OpenCode. Nothing here imports `packages/omo-opencode/src` (V1).
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { compareNativeVersions, deriveNativeMinOpenCodeVersion, readLiveAgentOverridesSource } from "../../opencode/rigel-v2-native-config.mjs"
import nativeAgentManifest from "../../opencode/rigel-v2-native-agent-manifest.mjs"
import { resolveProfileContext } from "../../opencode/rigel-v2-native-profile.mjs"
import { AGENT_MODEL_CHAINS, agentChain, categoryChain, resolveFallbackModel } from "../../opencode/rigel-v2-native-model-chains.mjs"
import { excludedModelPattern } from "../../opencode/rigel-v2-native-excluded-models.mjs"
import { mergeCategories, normalizeUserChain, normalizeUserChainEntry } from "../../opencode/rigel-v2-native-categories.mjs"
import { agentOverrideChain, agentOverrideFor, resolveAgentDelegationModel, resolveAuthoritativeAgentOverrides, resolveEffectiveChain } from "../../opencode/rigel-v2-native-explicit-chain.mjs"
import { parseJsonc } from "../../notification-activation-config.mjs"
import { parseArgs, writeJson } from "../rigel-v2-cli-io.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..")
const TARGET = "opencode"

function repoRoot(io) {
  return io.env.RIGEL_V2_REPO_ROOT ?? REPO_ROOT
}

function labRoot(io) {
  return io.env.RIGEL_V2_LAB_ROOT ?? path.join(io.home, ".local", "share", "opencode-v2-lab")
}

function configFile(io) {
  return io.env.RIGEL_V2_CONFIG ?? path.join(labRoot(io), "config", "opencode", "opencode.json")
}

function binaryPath(io) {
  return io.env.RIGEL_OPENCODE_V2_BIN ?? path.join(io.home, ".opencode", "bin", "opencode")
}

function cacheFile(io) {
  return path.join(io.env.XDG_CACHE_HOME ?? path.join(io.home, ".cache"), "opencode", "models.json")
}

function readText(file) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

function readJsonVersion(file) {
  try {
    const document = JSON.parse(readText(file) ?? "")
    return typeof document.version === "string" ? document.version : undefined
  } catch {
    return undefined
  }
}

function loadConfig(io) {
  const file = configFile(io)
  if (!existsSync(file)) return { path: file, exists: false, document: null, error: null }
  try {
    return { path: file, exists: true, document: parseJsonc(readText(file) ?? ""), error: null }
  } catch (error) {
    return { path: file, exists: true, document: null, error: error instanceof Error ? error.message : String(error) }
  }
}

function entrySource(entry) {
  if (typeof entry === "string") return entry
  if (entry && typeof entry === "object") {
    for (const key of ["package", "path", "entry", "name"]) {
      if (typeof entry[key] === "string") return entry[key]
    }
  }
  return ""
}

function isRuntimeEntry(entry) {
  return entrySource(entry).includes("rigel-v2-native")
}

function loadedRuntimeVersion(entry) {
  const source = entrySource(entry).replace(/^file:\/\//, "")
  if (!source) return undefined
  const dir = /\.(mjs|js|cjs)$/.test(source) ? path.dirname(source) : source
  return readJsonVersion(path.join(dir, "package.json"))
}

function minimumVersion(io) {
  try {
    const manifest = JSON.parse(readText(path.join(repoRoot(io), "profiles", "gabo", "integration-manifest.json")) ?? "")
    return deriveNativeMinOpenCodeVersion(manifest)
  } catch {
    return undefined
  }
}

function statusOf(issues) {
  if (issues.some((issue) => issue.severity === "error")) return "fail"
  if (issues.some((issue) => issue.severity === "warning")) return "warn"
  return "pass"
}

function agentOverrides(document) {
  const overrides = []
  for (const key of ["agent", "agents"]) {
    const agents = document?.[key]
    if (!agents || typeof agents !== "object" || Array.isArray(agents)) continue
    for (const [name, value] of Object.entries(agents)) {
      if (value && typeof value === "object" && typeof value.model === "string") overrides.push({ name, model: value.model })
    }
  }
  return overrides
}

function providerModels(document) {
  const providers = document?.provider
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return []
  const ids = []
  for (const provider of Object.values(providers)) {
    if (!provider || typeof provider !== "object") continue
    if (typeof provider.model === "string") ids.push(provider.model)
    if (provider.models && typeof provider.models === "object") ids.push(...Object.keys(provider.models))
  }
  return ids
}

async function checkSystem(io, directory) {
  const details = []
  const issues = []
  const bin = binaryPath(io)
  details.push(`binary: ${bin}`)
  let hostVersion
  try {
    const result = io.spawn(bin, ["--version"], { cwd: directory, encoding: "utf8" })
    const status = typeof result?.status === "number" ? result.status : 1
    const output = `${result?.stdout ?? ""}${result?.stderr ?? ""}`.trim()
    if (result?.error || status !== 0) throw new Error(output || `exit ${status}`)
    hostVersion = output.match(/(\d+\.\d+(?:\.\d+)*)/)?.[1]
  } catch (error) {
    issues.push({
      title: "OpenCode V2 binary not found",
      description: `Could not run ${bin} --version: ${error instanceof Error ? error.message : String(error)}`,
      fix: "Install OpenCode V2 or set RIGEL_OPENCODE_V2_BIN",
      severity: "error",
    })
  }
  const minimum = minimumVersion(io)
  if (hostVersion) details.push(`version: ${hostVersion}`)
  if (minimum) details.push(`required: >= ${minimum}`)
  if (hostVersion && minimum && compareNativeVersions(hostVersion, minimum) < 0) {
    issues.push({ title: "OpenCode version below minimum", description: `Detected ${hostVersion}; required >= ${minimum}.`, fix: "Update OpenCode V2", severity: "warning" })
  }
  const config = loadConfig(io)
  const plugins = Array.isArray(config.document?.plugin) ? config.document.plugin : []
  const entry = plugins.find(isRuntimeEntry)
  if (!entry) {
    issues.push({
      title: "Rigel runtime plugin is not registered",
      description: `The lab config ${config.path} does not register the Rigel V2 runtime.`,
      fix: "Run: rigel-v2 install --platform opencode",
      severity: "error",
    })
  } else {
    const loaded = loadedRuntimeVersion(entry)
    const expected = readJsonVersion(path.join(repoRoot(io), "package.json"))
    if (loaded) details.push(`loaded version: ${loaded}`)
    if (expected) details.push(`repo version: ${expected}`)
    if (loaded && expected && loaded !== expected) {
      issues.push({ title: "Loaded runtime version mismatch", description: `Registered runtime is ${loaded}; repo package.json is ${expected}.`, fix: "Run: rigel-v2 install --platform opencode", severity: "warning" })
    }
  }
  const status = statusOf(issues)
  return { name: "SYSTEM", status, message: status === "pass" ? "System checks passed" : `${issues.length} system issue(s) detected`, details, issues }
}

async function checkConfig(io) {
  const config = loadConfig(io)
  if (!config.exists) {
    return {
      name: "CONFIG",
      status: "warn",
      message: `No lab config found at ${config.path}`,
      details: [`source: ${config.path}`],
      issues: [{ title: "Configuration missing", description: "The active Rigel V2 lab config does not exist.", fix: "Run: rigel-v2 install --platform opencode", severity: "warning" }],
    }
  }
  if (config.error) {
    return {
      name: "CONFIG",
      status: "fail",
      message: "Configuration invalid",
      details: [`source: ${config.path}`],
      issues: [{ title: "Configuration parse error", description: config.error, fix: "Fix the JSONC syntax in the lab config", severity: "error" }],
    }
  }
  const document = config.document ?? {}
  const sources = Array.isArray(document.plugin) ? document.plugin.length : 0
  const overrides = agentOverrides(document)
  return {
    name: "CONFIG",
    status: "pass",
    message: `Configuration valid (${sources} source(s), ${overrides.length} override(s))`,
    details: [`source: ${config.path}`, `plugin sources: ${sources}`, `agent overrides: ${overrides.length}`, `model overrides: ${overrides.length}`],
    issues: [],
  }
}

function probeBinary(io, bin, directory) {
  try {
    const result = io.spawn(bin, ["--version"], { cwd: directory, encoding: "utf8" })
    return !result?.error && typeof result?.status === "number" && result.status === 0
  } catch {
    return false
  }
}

async function checkTools(io, directory) {
  const details = []
  const issues = []
  for (const [bin, label] of [["sg", "AST-Grep"], ["comment-checker", "comment-checker"], ["gh", "GitHub CLI"]]) {
    const present = probeBinary(io, bin, directory)
    details.push(`${label}: ${present ? "present" : "missing"}`)
    if (!present) issues.push({ title: `${label} not found`, description: `${bin} is not available on PATH.`, severity: "warning" })
  }
  const config = loadConfig(io)
  const mcp = config.document?.mcp && typeof config.document.mcp === "object" && !Array.isArray(config.document.mcp) ? Object.keys(config.document.mcp) : []
  details.push(`MCP servers: ${mcp.length > 0 ? mcp.join(", ") : "none"}`)
  const status = statusOf(issues) === "fail" ? "warn" : statusOf(issues)
  return { name: "TOOLS", status, message: status === "pass" ? "All tools checks passed" : `${issues.length} tool warning(s)`, details, issues }
}

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.prototype.toString.call(value) === "[object Object]"
}

function comparableModel(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
}

function modelSelectorOfRef(ref) {
  if (!isPlainRecord(ref)) return undefined
  const providerID = ref.providerID ?? ref.provider
  const id = ref.id ?? ref.modelID
  if (typeof providerID === "string" && providerID && typeof id === "string" && id) return `${providerID}/${id}`
  return typeof id === "string" && id ? id : undefined
}

function normalizeInventoryRow(value) {
  if (typeof value === "string") {
    const selector = value.trim()
    const slash = selector.indexOf("/")
    if (slash <= 0 || slash === selector.length - 1) return undefined
    return { providerID: selector.slice(0, slash), id: selector.slice(slash + 1), enabled: true }
  }
  if (!isPlainRecord(value)) return undefined
  const providerID = value.providerID ?? value.provider
  const id = value.id ?? value.modelID
  if (typeof providerID !== "string" || !providerID || typeof id !== "string" || !id) return undefined
  return { ...value, providerID, id, enabled: value.enabled !== false }
}

function pushInventoryRows(rows, seen, values) {
  for (const value of values) {
    const row = normalizeInventoryRow(value)
    if (!row) continue
    const key = `${row.providerID}/${row.id}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push(row)
  }
}

function inventoryRowsFromCacheValue(parsed) {
  const rows = []
  const seen = new Set()
  if (Array.isArray(parsed)) {
    pushInventoryRows(rows, seen, parsed)
    return rows
  }
  if (!isPlainRecord(parsed)) return rows
  if (Array.isArray(parsed.data)) {
    pushInventoryRows(rows, seen, parsed.data)
    return rows
  }
  if (normalizeInventoryRow(parsed)) {
    pushInventoryRows(rows, seen, [parsed])
    return rows
  }
  for (const [key, value] of Object.entries(parsed)) {
    const slash = key.indexOf("/")
    if (slash > 0 && slash < key.length - 1) {
      pushInventoryRows(rows, seen, [{ providerID: key.slice(0, slash), id: key.slice(slash + 1), enabled: isPlainRecord(value) ? value.enabled !== false : true }])
      continue
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string" && !entry.includes("/")) {
          pushInventoryRows(rows, seen, [{ providerID: key, id: entry, enabled: true }])
          continue
        }
        const row = normalizeInventoryRow(entry)
        if (row) {
          pushInventoryRows(rows, seen, [row])
          continue
        }
        if (isPlainRecord(entry) && typeof (entry.id ?? entry.modelID) === "string") {
          pushInventoryRows(rows, seen, [{ providerID: key, id: entry.id ?? entry.modelID, enabled: entry.enabled !== false }])
        }
      }
      continue
    }
    if (!isPlainRecord(value)) continue
    const row = normalizeInventoryRow(value)
    if (row) {
      pushInventoryRows(rows, seen, [row])
      continue
    }
    const models = isPlainRecord(value.models) ? value.models : value
    for (const modelID of Object.keys(models)) {
      if (typeof modelID === "string" && modelID.length > 0) {
        pushInventoryRows(rows, seen, [{ providerID: key, id: modelID, enabled: true }])
      }
    }
  }
  return rows
}

function modelInventoryRows(io, document) {
  const rows = []
  const seen = new Set()
  const file = cacheFile(io)
  if (existsSync(file)) {
    try {
      pushInventoryRows(rows, seen, inventoryRowsFromCacheValue(JSON.parse(readText(file) ?? "")))
    } catch {
      // An unreadable cache yields no inventory; the read-only report still
      // prints the chains and their discard reasons.
    }
  }
  const providers = document?.provider
  if (isPlainRecord(providers)) {
    for (const [providerID, provider] of Object.entries(providers)) {
      if (!isPlainRecord(provider) || !isPlainRecord(provider.models)) continue
      for (const modelID of Object.keys(provider.models)) {
        pushInventoryRows(rows, seen, [{ providerID, id: modelID, enabled: true }])
      }
    }
  }
  return rows
}

function normalizeDeclaredRung(entry, source) {
  const rung = normalizeUserChainEntry(entry)
  if (!rung || typeof rung.model !== "string") return undefined
  return { ...rung, source }
}

function selectorsForRung(rung) {
  const providers = Array.isArray(rung.providers) ? rung.providers : []
  if (providers.length === 0) return [rung.model]
  return providers.map((providerID) => `${providerID}/${rung.model}`)
}

function selectorMatchesRow(selector, row) {
  const slash = selector.indexOf("/")
  if (slash <= 0) {
    return row.id === selector || comparableModel(row.id) === comparableModel(selector)
  }
  const providerID = selector.slice(0, slash)
  const id = selector.slice(slash + 1)
  if (row.providerID !== providerID) return false
  return row.id === id || comparableModel(row.id) === comparableModel(id)
}

function selectorIsAvailable(selector, rows) {
  return rows.some((row) => row.enabled !== false && selectorMatchesRow(selector, row))
}

function rungExcludedBy(rung, excludeModels) {
  const selectors = selectorsForRung(rung)
  if (selectors.length === 0) return excludedModelPattern(rung.model, excludeModels)
  const matches = selectors.map((selector) => excludedModelPattern(selector, excludeModels))
  if (matches.some((pattern) => pattern === undefined)) return undefined
  return matches.find((pattern) => pattern !== undefined)
}

function rungIsAvailable(rung, rows, excludeModels) {
  const providers = Array.isArray(rung.providers) ? rung.providers : []
  return rows.some((row) => {
    if (row.enabled === false) return false
    if (providers.length > 0 && !providers.includes(row.providerID)) return false
    if (excludedModelPattern(`${row.providerID}/${row.id}`, excludeModels) !== undefined) return false
    return row.id === rung.model || comparableModel(row.id) === comparableModel(rung.model)
  })
}

function rungDisplaySelector(rung, rows, excludeModels) {
  const selectors = selectorsForRung(rung)
  if (selectors.length === 1) return selectors[0]
  const allowed = selectors.filter((selector) => excludedModelPattern(selector, excludeModels) === undefined)
  const available = allowed.find((selector) => selectorIsAvailable(selector, rows))
  return available ?? allowed[0] ?? selectors[0]
}

function reportRungs(rawRungs, { startSelector, runtimeChain, rows, excludeModels, builtInNotReachedReason }) {
  const rungs = []
  const seen = new Set()
  for (const raw of rawRungs) {
    const selector = rungDisplaySelector(raw, rows, excludeModels)
    if (seen.has(selector)) continue
    seen.add(selector)
    const excludedBy = rungExcludedBy(raw, excludeModels)
    const available = rungIsAvailable(raw, rows, excludeModels)
    let state
    let reason
    if (startSelector !== undefined && selector === startSelector) {
      state = "primary"
      reason = "runs first"
    } else if (excludedBy !== undefined) {
      state = "excluded"
      reason = `excluded by exclude_models "${excludedBy}"`
    } else if (!available) {
      state = "no-login"
      reason = "no login (not in the local model inventory)"
    } else if (startSelector !== undefined && runtimeChain.indexOf(selector) > 0) {
      state = "fallback"
      reason = `fallback ${runtimeChain.indexOf(selector)}`
    } else {
      state = "not-reached"
      reason = raw.source === "built-in" && builtInNotReachedReason
        ? builtInNotReachedReason
        : "an earlier rung is selected first"
    }
    rungs.push({
      model: selector,
      source: raw.source,
      state,
      reason,
      ...(excludedBy !== undefined ? { excludedBy } : {}),
    })
  }
  return rungs
}

function describeCategoryChainForDoctor(name, userConfig, rows, excludeModels) {
  const config = isPlainRecord(userConfig) ? userConfig : undefined
  const explicitModels = Array.isArray(config?.models) && config.models.length > 0
    ? config.models.map((entry) => normalizeDeclaredRung(entry, "omo.json")).filter(Boolean)
    : undefined
  const pin = typeof config?.model === "string" && config.model.trim() ? config.model.trim() : undefined
  const pinRung = pin ? normalizeDeclaredRung(pin, "omo.json") : undefined
  const fallbackRungs = (normalizeUserChain(config?.fallback_models) ?? []).map((rung) => ({ ...rung, source: "omo.json" }))
  const canonical = (categoryChain(name) ?? []).map((entry) => normalizeDeclaredRung(entry, "built-in")).filter(Boolean)
  const explicit = Boolean(pinRung || (explicitModels && explicitModels.length > 0))
  const rawRungs = explicit
    ? [...(explicitModels ?? (pinRung ? [pinRung] : [])), ...fallbackRungs, ...canonical]
    : canonical
  let start
  if (explicit) {
    if (explicitModels && explicitModels.length > 0) {
      start = resolveFallbackModel({ chain: explicitModels, availableModels: rows, excludeModels })
    } else if (pinRung) {
      const pinExcluded = rungExcludedBy(pinRung, excludeModels) !== undefined
      start = pinExcluded
        ? (fallbackRungs.length > 0 ? resolveFallbackModel({ chain: fallbackRungs, availableModels: rows, excludeModels }) : undefined)
        : resolveFallbackModel({ chain: [pinRung], availableModels: rows, excludeModels })
    }
  } else {
    start = resolveFallbackModel({ chain: canonical, availableModels: rows, excludeModels })
  }
  const effective = resolveEffectiveChain({
    descriptor: { name, explicit },
    agent: "Sisyphus-Junior",
    userCategories: { [name]: config ?? {} },
    excludeModels,
  })
  const fallbackChain = Array.isArray(effective) ? effective : []
  const startSelector = start ? modelSelectorOfRef(start) : undefined
  const chainSelectors = start
    ? [...new Set([startSelector, ...fallbackChain.map((rung) => rungDisplaySelector(rung, rows, excludeModels))])]
    : []
  const rungs = reportRungs(rawRungs, {
    startSelector,
    runtimeChain: chainSelectors,
    rows,
    excludeModels,
    builtInNotReachedReason: "explicit omo.json model suppresses the built-in chain",
  })
  let status = start ? "resolved" : "unavailable"
  let reason
  if (!start) {
    const effectiveRungs = explicit
      ? [...(explicitModels ?? (pinRung ? [pinRung] : [])), ...fallbackRungs]
      : canonical
    const effectiveExcludedBy = effectiveRungs.map((rung) => rungExcludedBy(rung, excludeModels))
    const allEffectiveExcluded = effectiveRungs.length > 0
      && effectiveExcludedBy.every((pattern) => pattern !== undefined)
    const excludedBy = allEffectiveExcluded
      ? effectiveExcludedBy.find((pattern) => pattern !== undefined)
      : rawRungs.map((rung) => rungExcludedBy(rung, excludeModels)).find((pattern) => pattern !== undefined)
    if (allEffectiveExcluded) status = "blocked"
    if (explicit && pin && excludedBy !== undefined) {
      reason = `pinned model ${pin} is excluded by exclude_models "${excludedBy}"`
    } else if (excludedBy !== undefined) {
      reason = `every declared rung is excluded by exclude_models "${excludedBy}"`
    } else if (explicit) {
      reason = "pinned model is not available in the local model inventory"
    } else {
      reason = "no canonical rung is available in the local model inventory"
    }
  }
  return {
    name,
    status,
    model: startSelector ?? null,
    chain: chainSelectors,
    rungs,
    ...(reason === undefined ? {} : { reason }),
  }
}

function describeAgentChainForDoctor(name, agentOverrides, rows, excludeModels) {
  const override = agentOverrideFor(agentOverrides, name)
  const overridePresent = isPlainRecord(override)
  const declaredOverrideRungs = overridePresent ? (agentOverrideChain(override) ?? []) : []
  const overrideRungs = overridePresent
    ? (agentOverrideChain(override, excludeModels) ?? []).map((rung) => ({ ...rung, source: "omo.json" }))
    : []
  const canonical = (agentChain(name) ?? []).map((entry) => normalizeDeclaredRung(entry, "built-in")).filter(Boolean)
  const rawRungs = [...declaredOverrideRungs.map((rung) => ({ ...rung, source: "omo.json" })), ...canonical]
  const configured = declaredOverrideRungs.length > 0
  const fullyExcluded = overridePresent && configured && overrideRungs.length === 0
  const excludedBy = fullyExcluded
    ? declaredOverrideRungs.map((rung) => rungExcludedBy(rung, excludeModels)).find((pattern) => pattern !== undefined)
    : undefined
  const start = overridePresent && configured && !fullyExcluded ? resolveAgentDelegationModel(override, rows, excludeModels) : undefined
  const effective = resolveEffectiveChain({ agent: name, agentOverrides, excludeModels })
  const fallbackChain = Array.isArray(effective) ? effective : []
  const startSelector = start ? modelSelectorOfRef(start) : undefined
  const chainSelectors = start
    ? [...new Set([startSelector, ...fallbackChain.map((rung) => rungDisplaySelector(rung, rows, excludeModels))])]
    : []
  const rungs = reportRungs(rawRungs, {
    startSelector,
    runtimeChain: chainSelectors,
    rows,
    excludeModels,
    builtInNotReachedReason: overridePresent
      ? "omo.json agent entry replaces the built-in chain (JSON-only runtime)"
      : "built-in chain is not consulted by the JSON-only runtime",
  })
  let status = start ? "resolved" : "inherits-global"
  let reason
  if (!start && overridePresent && configured && fullyExcluded && excludedBy !== undefined) {
    status = "blocked"
    reason = `configured agent chain is fully excluded by exclude_models "${excludedBy}"`
  } else if (!start && overridePresent && configured) {
    status = "unavailable"
    reason = "configured agent chain has no rung available in the local model inventory"
  } else if (!start) {
    reason = overridePresent
      ? "omo.json agent entry declares no model; inherits the OpenCode global"
      : "no omo.json agent entry; inherits the OpenCode global"
  }
  return {
    name,
    status,
    model: startSelector ?? null,
    chain: chainSelectors,
    rungs,
    ...(reason === undefined ? {} : { reason }),
  }
}

function buildModelChainsReport(io) {
  const manifest = io.manifest ?? nativeAgentManifest
  const profileContext = resolveProfileContext({ env: io.env ?? {}, manifest })
  let source
  try {
    source = readLiveAgentOverridesSource({ home: io.home, env: io.env ?? {}, manifest, profileContext })
  } catch (error) {
    source = { state: "error", reason: error instanceof Error ? error.message : String(error) }
  }
  const excludeModels = source.state === "loaded" && Array.isArray(source.exclude_models)
    ? source.exclude_models.filter((entry) => typeof entry === "string")
    : []
  const agentOverrides = resolveAuthoritativeAgentOverrides({ live: source })
  const userCategories = source.state === "loaded" && isPlainRecord(source.categories) ? source.categories : {}
  const document = loadConfig(io).document
  const rows = modelInventoryRows(io, document)
  const categories = Object.keys(mergeCategories(userCategories)).sort()
    .map((name) => describeCategoryChainForDoctor(name, userCategories[name], rows, excludeModels))
  const agentNames = [...new Set([...Object.keys(AGENT_MODEL_CHAINS), ...Object.keys(agentOverrides)])].sort()
  const agents = agentNames.map((name) => describeAgentChainForDoctor(name, agentOverrides, rows, excludeModels))
  return {
    target: TARGET,
    exclude_models: excludeModels,
    config: {
      state: source.state ?? "absent",
      path: source.path ?? null,
      ...(typeof source.reason === "string" ? { reason: source.reason } : {}),
    },
    categories,
    agents,
  }
}

function formatModelChainEntry(entry) {
  if (entry.status === "resolved") {
    const tail = entry.chain.length > 1 ? ` -> ${entry.chain.slice(1).join(" -> ")}` : ""
    return `  ${entry.name}: ${entry.model}${tail}`
  }
  return `  ${entry.name}: ${entry.status}${entry.reason === undefined ? "" : ` (${entry.reason})`}`
}

function formatModelRung(rung) {
  if (rung.state === "excluded") return `excluded by exclude_models "${rung.excludedBy}"`
  if (rung.state === "primary") return "runs first"
  if (rung.state === "fallback") return rung.reason
  if (rung.state === "no-login") return rung.reason
  return `not reached (${rung.reason})`
}

function formatModelChainLines(report) {
  const lines = [
    "Models a spawn resolves right now (local model cache read offline; credentials are not probed).",
    `exclude_models: ${report.exclude_models.length === 0 ? "none" : report.exclude_models.join(", ")}`,
  ]
  if (report.config.state !== "loaded") {
    const where = report.config.path === null ? "" : ` (${report.config.path})`
    const reason = report.config.reason === undefined ? "" : `: ${report.config.reason}`
    lines.push(`live config: ${report.config.state}${where}${reason}`)
  }
  lines.push("", "categories")
  for (const entry of report.categories) {
    lines.push(formatModelChainEntry(entry))
    for (const [index, rung] of entry.rungs.entries()) {
      lines.push(`    ${index + 1}. ${rung.model}  ${rung.source}  ${formatModelRung(rung)}`)
    }
  }
  lines.push("", "agents")
  for (const entry of report.agents) {
    lines.push(formatModelChainEntry(entry))
    for (const [index, rung] of entry.rungs.entries()) {
      lines.push(`    ${index + 1}. ${rung.model}  ${rung.source}  ${formatModelRung(rung)}`)
    }
  }
  return lines
}

async function checkModels(io) {
  const details = []
  const issues = []
  const config = loadConfig(io)
  const document = config.document ?? {}
  const overrides = agentOverrides(document)
  for (const override of overrides.filter((entry) => !entry.model.includes("/"))) {
    issues.push({ title: `Invalid model override: ${override.name}`, description: `Override '${override.model}' must be in provider/model format.`, severity: "warning" })
  }
  const models = providerModels(document)
  const providers = document.provider && typeof document.provider === "object" && !Array.isArray(document.provider) ? Object.keys(document.provider).length : 0
  let cached = 0
  const file = cacheFile(io)
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readText(file) ?? "")
      cached = Array.isArray(parsed) ? parsed.length : parsed && typeof parsed === "object" ? Object.keys(parsed).length : 0
      details.push(`models cache: ${file} (${cached} models)`)
    } catch {
      details.push(`models cache: unreadable (${file})`)
    }
  } else {
    details.push(`models cache: missing (${file})`)
    issues.push({ title: "Model cache not found", description: "The lab model cache is missing, so model availability cannot be validated.", fix: "Run: rigel-v2 refresh-model-capabilities", severity: "warning" })
  }
  details.push(`config providers: ${providers}`, `config models: ${models.length}`, `agent model overrides: ${overrides.length}`)
  return { name: "MODELS", status: statusOf(issues), message: `${models.length + cached} models, ${overrides.length} override(s)`, details, issues }
}

async function runChecks(io, directory) {
  const started = Date.now()
  const results = await Promise.all([
    checkSystem(io, directory),
    checkConfig(io),
    checkTools(io, directory),
    checkModels(io),
  ])
  const duration = Date.now() - started
  const summary = {
    total: results.length,
    passed: results.filter((result) => result.status === "pass").length,
    failed: results.filter((result) => result.status === "fail").length,
    warnings: results.filter((result) => result.status === "warn").length,
    skipped: results.filter((result) => result.status === "skip").length,
    duration,
  }
  const exitCode = results.some((result) => result.status === "fail") ? 1 : 0
  return { results, summary, exitCode }
}

function writeStatus(io, results) {
  for (const result of results) io.stdout.write(`${result.name.padEnd(7)} ${result.status.padEnd(4)} ${result.message}\n`)
}

function writeVerbose(io, results) {
  for (const result of results) {
    io.stdout.write(`${result.name}: ${result.status} - ${result.message}\n`)
    for (const detail of result.details ?? []) io.stdout.write(`  - ${detail}\n`)
    for (const issue of result.issues ?? []) io.stdout.write(`  ! [${issue.severity}] ${issue.title}: ${issue.description}${issue.fix ? ` (fix: ${issue.fix})` : ""}\n`)
  }
}

function writeDefault(io, results, exitCode) {
  io.stdout.write("Rigel V2 doctor\n")
  for (const result of results) io.stdout.write(`${result.name}: ${result.status} - ${result.message}\n`)
  const issues = results.flatMap((result) => (result.issues ?? []).map((issue) => ({ category: result.name, ...issue })))
  if (issues.length > 0) {
    io.stdout.write("\nIssues:\n")
    for (const issue of issues) {
      io.stdout.write(`- [${issue.severity}] ${issue.category}/${issue.title}: ${issue.description}\n`)
      if (issue.fix) io.stdout.write(`  fix: ${issue.fix}\n`)
    }
  }
  if (exitCode === 0) io.stdout.write("Rigel V2 doctor: OK\n")
}

export const doctorCommand = {
  name: "doctor",
  summary: "Run 4-category Rigel V2 health diagnostics",
  usage: "rigel-v2 doctor [--json] [--status] [--verbose] [--directory <p>] [--models]",
  async run(argv, io) {
    const { options } = parseArgs(argv)
    const directory = options.directory !== undefined ? String(options.directory) : io.cwd
    if (options.models === true) {
      const report = buildModelChainsReport(io)
      const exitCode = report.config.state === "error" ? 1 : 0
      if (options.json === true) {
        writeJson(io, { ...report, exitCode })
        return exitCode
      }
      for (const line of formatModelChainLines(report)) io.stdout.write(`${line}\n`)
      return exitCode
    }
    const report = await runChecks(io, directory)
    if (options.json === true) {
      writeJson(io, { results: report.results, summary: report.summary, exitCode: report.exitCode, target: TARGET })
      return report.exitCode
    }
    if (options.status === true) {
      writeStatus(io, report.results)
      return report.exitCode
    }
    if (options.verbose === true) {
      writeVerbose(io, report.results)
      return report.exitCode
    }
    writeDefault(io, report.results, report.exitCode)
    return report.exitCode
  },
}

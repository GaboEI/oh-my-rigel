// Pure N19 model-unavailable diagnostics. It lists every declared rung in
// order, derives missingProviders from the live inventory, and distinguishes
// a disconnected provider, a connected provider missing that model id, and a
// rung filtered by task.allowedProviders or exclude_models.
import { isModelAvailable, parseModel } from "./rigel-v2-native-model-chains.mjs"
import { isExcludedModel } from "./rigel-v2-native-excluded-models.mjs"
import { isProviderAllowed } from "./rigel-v2-native-allowed-providers.mjs"

function parseTarget(target) {
  const object = target && typeof target === "object" ? target : undefined
  const raw = typeof target === "string" ? target.trim() : ""
  const category = typeof object?.category === "string" ? object.category.trim() : ""
  const agent = typeof object?.agent === "string" ? object.agent.trim() : ""
  const fromPrefix = raw.startsWith("category:") ? "Category" : (raw.startsWith("agent:") ? "Agent" : "Target")
  const kind = category ? "Category" : (agent ? "Agent" : fromPrefix)
  const name = category || agent || (kind === "Category" ? raw.slice(9) : kind === "Agent" ? raw.slice(6) : raw) || "unknown"
  const trimmedName = name.trim() || "unknown"
  return {
    kind,
    name: trimmedName,
    defaultConfigKey: kind === "Category"
      ? `categories.${trimmedName}.models`
      : (kind === "Agent" ? `agents.${trimmedName}.models` : undefined),
  }
}

function normalizeRung(value) {
  if (typeof value === "string") {
    const parsed = parseModel(value)
    return parsed && {
      providers: parsed.providerID ? [parsed.providerID] : [],
      model: parsed.id,
      ...(parsed.variant ? { variant: parsed.variant } : {}),
    }
  }
  if (!value || typeof value !== "object") return undefined
  const model = typeof value.model === "string" ? value.model.trim() : (typeof value.id === "string" ? value.id.trim() : "")
  if (!model) return undefined
  const rawProviders = Array.isArray(value.providers) ? value.providers : [value.providerID ?? value.provider]
  return {
    providers: rawProviders.filter((provider) => typeof provider === "string" && provider.trim()).map((provider) => provider.trim()),
    model,
    ...(typeof value.variant === "string" && value.variant ? { variant: value.variant } : {}),
  }
}

function normalizeChain(chain) {
  return (Array.isArray(chain) ? chain : []).map(normalizeRung).filter(Boolean)
}

function parseInventoryRow(value) {
  if (typeof value === "string") return parseModel(value)
  if (!value || typeof value !== "object" || value.enabled === false) return undefined
  const providerID = value.providerID ?? value.provider
  const id = value.id ?? value.modelID
  if (typeof providerID === "string" && providerID && typeof id === "string" && id) return { providerID, id }
  return parseModel(value)
}

function inventoryContext({ availableModels, excludeModels, allowedProviders }) {
  if (!Array.isArray(availableModels)) {
    return { readable: false, rows: undefined, connected: undefined, usableRows: undefined }
  }
  const rows = availableModels.map(parseInventoryRow).filter(Boolean)
  const usableRows = rows.filter((row) => (
    (allowedProviders === undefined || isProviderAllowed(row.providerID, allowedProviders))
    && !isExcludedModel(`${row.providerID}/${row.id}`, excludeModels)
  ))
  return { readable: true, rows, connected: new Set(rows.map((row) => row.providerID)), usableRows }
}

function providerCause({ provider, model, inventory, excludeModels, allowedProviders }) {
  if (allowedProviders !== undefined && !isProviderAllowed(provider, allowedProviders)) return "allowed"
  if (isExcludedModel(`${provider}/${model}`, excludeModels)) return "excluded"
  if (!inventory.readable) return "inventory"
  if (!inventory.connected.has(provider)) return "disconnected"
  if (!isModelAvailable(`${provider}/${model}`, inventory.rows)) return "unlisted"
  return isModelAvailable(`${provider}/${model}`, inventory.usableRows) ? "available" : "filtered"
}

function bareRungCause({ model, inventory, excludeModels, allowedProviders }) {
  if (isExcludedModel(model, excludeModels)) return "excluded"
  if (!inventory.readable) return "inventory"
  if (!isModelAvailable(model, inventory.rows)) return "unlisted"
  if (isModelAvailable(model, inventory.usableRows)) return "available"
  // A bare-id rung has no provider to test directly, so classify the matched
  // inventory rows: an allow-list that drops them is "allowed"; otherwise they
  // vanished only through exclude_models.
  const matched = inventory.rows.filter((row) => isModelAvailable(model, [row]))
  if (allowedProviders !== undefined && matched.some((row) => !isProviderAllowed(row.providerID, allowedProviders))) return "allowed"
  return "excluded"
}

function rungLabel(rung) {
  return rung.providers.length > 0 ? `${rung.model} (${rung.providers.join(" or ")})` : rung.model
}

function describeAllowedProviders(allowedProviders) {
  if (!Array.isArray(allowedProviders)) return "none"
  const providers = allowedProviders
    .filter((entry) => typeof entry === "string" && entry.trim())
    .map((entry) => entry.trim().split("/")[0])
    .filter(Boolean)
  return providers.length > 0 ? providers.join(", ") : "none"
}

function analyzeChain({ chain, availableModels, excludeModels, allowedProviders }) {
  const rungs = normalizeChain(chain)
  const inventory = inventoryContext({ availableModels, excludeModels, allowedProviders })
  const missingProviders = []
  const causes = { allowed: [], excluded: [], unlisted: [], inventory: false, available: false, filtered: false }
  const rungCauses = []
  const record = (cause, rung, provider) => {
    const label = rungLabel(rung)
    if (cause === "allowed") {
      if (!causes.allowed.includes(label)) causes.allowed.push(label)
    } else if (cause === "excluded") {
      if (!causes.excluded.includes(label)) causes.excluded.push(label)
    } else if (cause === "unlisted") {
      const target = provider ? `${provider}/${rung.model}` : rung.model
      if (!causes.unlisted.includes(target)) causes.unlisted.push(target)
    } else if (cause === "inventory") causes.inventory = true
    else if (cause === "available") causes.available = true
    else if (cause === "filtered") causes.filtered = true
  }
  for (const rung of rungs) {
    if (rung.providers.length === 0) {
      const cause = bareRungCause({ model: rung.model, inventory, excludeModels, allowedProviders })
      rungCauses.push([cause])
      record(cause, rung)
      continue
    }
    const causesForRung = []
    for (const provider of rung.providers) {
      const cause = providerCause({ provider, model: rung.model, inventory, excludeModels, allowedProviders })
      causesForRung.push(cause)
      if (cause === "disconnected" && !missingProviders.includes(provider)) missingProviders.push(provider)
      record(cause, rung, provider)
    }
    rungCauses.push(causesForRung)
  }
  return { rungs, missingProviders, causes, inventory, rungCauses }
}

function chainReasonText({ causes, missingProviders, inventory }) {
  const parts = []
  if (causes.allowed.length > 0) {
    parts.push(`rungs filtered by task.allowedProviders (allowed: ${describeAllowedProviders(inventory.allowedProviders)}): ${causes.allowed.join(", ")}`)
  }
  if (causes.excluded.length > 0) parts.push(`rungs filtered by exclude_models: ${causes.excluded.join(", ")}`)
  if (missingProviders.length > 0) parts.push(`providers not connected: ${missingProviders.join(", ")}`)
  if (causes.unlisted.length > 0) parts.push(`providers connected but the inventory does not list the rung model ids: ${causes.unlisted.join(", ")}`)
  if (causes.inventory) parts.push("the live model inventory could not be read")
  if (parts.length === 0) parts.push(causes.filtered ? "every rung is filtered out" : "no rung is reachable in the live inventory")
  return parts.join("; ")
}

function configKeyOf(parsedTarget, configKey) {
  if (typeof configKey === "string" && configKey.trim()) return configKey.trim()
  return parsedTarget.defaultConfigKey
}

function chainFixText({ configKey, causes, missingProviders }) {
  const keyText = configKey ? `set ${configKey} in ~/.omo/omo.jsonc` : "set the target's model chain"
  const options = []
  if (missingProviders.length > 0) options.push("connect one of those providers")
  if (causes.allowed.length > 0) options.push("adjust task.allowedProviders")
  if (causes.excluded.length > 0) options.push("remove it from exclude_models")
  options.push(`${keyText} to a model you already run`)
  return options.join(", or ")
}

export function describeChainUnavailable({ target, chain, availableModels, excludeModels, allowedProviders, configKey } = {}) {
  const parsedTarget = parseTarget(target)
  const resolvedConfigKey = configKeyOf(parsedTarget, configKey)
  const analysis = analyzeChain({ chain, availableModels, excludeModels, allowedProviders })
  analysis.inventory.allowedProviders = allowedProviders
  const reason = chainReasonText({ causes: analysis.causes, missingProviders: analysis.missingProviders, inventory: analysis.inventory })
  const labels = analysis.rungs.map(rungLabel)
  const fix = chainFixText({ configKey: resolvedConfigKey, causes: analysis.causes, missingProviders: analysis.missingProviders })
  const text = `${parsedTarget.kind} "${parsedTarget.name}" has no usable model: ${reason}. Chain, in order: ${labels.join(", ") || "none"}. Fix: ${fix}. No child was spawned.`
  return { text, attemptedChain: analysis.rungs, missingProviders: analysis.missingProviders, configKey: resolvedConfigKey }
}

export function chainUnavailableText(options) {
  return describeChainUnavailable(options).text
}

function formatDefaultRoute(route) {
  if (typeof route === "string" && route.trim()) return route.trim()
  if (!route || typeof route !== "object") return undefined
  const provider = route.providerID ?? route.provider
  const id = route.id ?? route.modelID ?? route.modelId ?? route.model
  if (typeof provider === "string" && provider && typeof id === "string" && id) return `${provider}/${id}`
  return typeof id === "string" && id ? id : undefined
}

function pinnedReasonText({ rung, cause, inventory }) {
  const provider = rung.providers[0]
  if (cause === "allowed") return `which is blocked by task.allowedProviders (allowed: ${describeAllowedProviders(inventory.allowedProviders)})`
  if (cause === "excluded") return "which exclude_models keeps out"
  if (cause === "inventory") return "which could not be checked because the live model inventory could not be read"
  if (cause === "disconnected") {
    return provider
      ? `which this machine's model registry does not serve: provider "${provider}" is not connected`
      : "which this machine's model registry does not serve: its provider is not connected"
  }
  if (cause === "unlisted") {
    return provider
      ? `which this machine's model registry does not serve: provider "${provider}" is connected but does not list that model id`
      : "which this machine's model registry does not serve: its provider is connected but does not list that model id"
  }
  return "which this machine's model registry does not serve"
}

export function describePinnedModelUnavailable({ target, model, availableModels, excludeModels, allowedProviders, configKey, defaultRoute } = {}) {
  const parsedTarget = parseTarget(target)
  const resolvedConfigKey = configKeyOf(parsedTarget, configKey)
  const display = typeof model === "string" ? model.trim() : (model && typeof model === "object" ? JSON.stringify(model) : String(model ?? ""))
  const parsed = parseModel(model)
  const rung = parsed
    ? {
        providers: parsed.providerID ? [parsed.providerID] : [],
        model: parsed.id,
        ...(parsed.variant ? { variant: parsed.variant } : {}),
      }
    : { providers: [], model: display || "unknown" }
  const analysis = analyzeChain({ chain: [rung], availableModels, excludeModels, allowedProviders })
  analysis.inventory.allowedProviders = allowedProviders
  const safeRung = analysis.rungs[0] ?? { providers: [], model: display || "unknown" }
  const cause = analysis.rungCauses[0]?.[0] ?? "filtered"
  const reason = pinnedReasonText({ rung: safeRung, cause, inventory: analysis.inventory })
  const keyText = resolvedConfigKey ? `re-pick ${resolvedConfigKey} in ~/.omo/omo.jsonc` : "re-pick the configured model"
  const fixByCause = {
    allowed: `adjust task.allowedProviders, or ${keyText}`,
    excluded: `remove it from exclude_models, or ${keyText}`,
    disconnected: `connect the provider, or ${keyText}`,
  }
  const fix = fixByCause[cause] ?? `retry with a connected provider, or ${keyText}`
  const route = formatDefaultRoute(defaultRoute)
  const routeText = route ? ` The child would otherwise start on the default route ${route}.` : ""
  const text = `${parsedTarget.kind} "${parsedTarget.name}" is pinned to "${display}", ${reason}. Chain, in order: ${rungLabel(safeRung)}. Fix: ${fix}.${routeText} No child was spawned.`
  return { text, attemptedChain: analysis.rungs, missingProviders: analysis.missingProviders, configKey: resolvedConfigKey }
}

export function pinnedModelUnavailableText(options) {
  return describePinnedModelUnavailable(options).text
}

export function attachModelUnavailableDiagnostic(error, diagnostic) {
  if (!error || typeof error !== "object" || !diagnostic) return error
  if (Array.isArray(diagnostic.attemptedChain)) error.attemptedChain = diagnostic.attemptedChain
  if (Array.isArray(diagnostic.missingProviders)) error.missingProviders = diagnostic.missingProviders
  if (typeof diagnostic.configKey === "string" && diagnostic.configKey) error.configKey = diagnostic.configKey
  if (typeof diagnostic.text === "string" && diagnostic.text) error.modelUnavailableText = diagnostic.text
  return error
}

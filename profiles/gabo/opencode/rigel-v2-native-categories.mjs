/**
 * Native V2 category resolution for Oh My Rigel.
 *
 * Category definitions are a frozen data export of the matching OmO revision.
 * This module deliberately does not import the V1 delegate-task runtime: it
 * resolves the currently available V2 models and produces a V2 ModelRef.
 *
 * An explicit user category (`model`/`models` in `omo.jsonc`) uses ONLY the
 * user's ordered chain, filtered by `task.allowedProviders`, `exclude_models`
 * and the live inventory. The canonical chain
 * (`rigel-v2-native-model-chains.mjs`) applies only to non-explicit categories.
 */
import manifest from "./rigel-v2-category-manifest.mjs"
import { categoryChain, resolveFallbackModel } from "./rigel-v2-native-model-chains.mjs"
import { isExcludedModel } from "./rigel-v2-native-excluded-models.mjs"
import { allowedProvidersBlockedError, isModelProviderAllowed, isProviderAllowed } from "./rigel-v2-native-allowed-providers.mjs"
import { attachModelUnavailableDiagnostic, describeChainUnavailable } from "./rigel-v2-native-model-error-text.mjs"

function dataOf(response) {
  return Array.isArray(response) ? response : (response?.data ?? [])
}

function modelKey(model) {
  if (!model || typeof model !== "object") return undefined
  const providerID = model.providerID ?? model.provider
  const id = model.id ?? model.modelID
  return typeof providerID === "string" && typeof id === "string" ? `${providerID}/${id}` : undefined
}

function parseModel(value) {
  if (typeof value !== "string") return undefined
  const match = /^([^/]+)\/(.+?)(?:\(([^)]+)\))?$/.exec(value.trim())
  if (!match) return undefined
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) }
}

function comparable(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
}

function findAvailable(configured, available) {
  const exact = available.find((row) => modelKey(row) === `${configured.providerID}/${configured.id}`)
  if (exact) return exact
  // Providers sometimes publish a harmless suffix/punctuation variant.  We
  // only accept a match inside the same provider, never cross-route a model.
  return available.find((row) => {
    const key = modelKey(row)
    if (!key) return false
    const parsed = parseModel(key)
    return parsed?.providerID === configured.providerID && comparable(parsed.id) === comparable(configured.id)
  })
}

export async function listV2Models(client, location) {
  const api = client?.v2?.model ?? client?.model
  if (typeof api?.list !== "function") {
    throw new Error("OpenCode V2 model.list is unavailable")
  }
  const result = await api.list({ location })
  return dataOf(result).filter((row) => modelKey(row) !== undefined && row.enabled !== false)
}

/**
 * Resolve the V2 model inventory from the first client that can answer it.
 * Setup and tool-execution clients expose different endpoint subsets, so a
 * total miss is a real error the caller decides how to surface.
 */
export async function listV2ModelsFromClients(clients, location) {
  const diagnostics = []
  for (const client of (Array.isArray(clients) ? clients : []).filter(Boolean)) {
    try {
      return await listV2Models(client, location)
    } catch (error) {
      diagnostics.push(error instanceof Error ? error.message : String(error))
    }
  }
  throw new Error(`OpenCode V2 model inventory is unavailable: ${diagnostics.join("; ")}`)
}

export async function resolveCategoryFromClients(clients, location, categoryName, options = {}) {
  const diagnostics = []
  for (const client of clients.filter(Boolean)) {
    try {
      return await resolveCategory(client, location, categoryName, options)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A semantic category error must not be hidden by probing another
      // client. Only endpoint-shape failures justify trying the next client.
      if (!/model\.list is unavailable/i.test(message)) throw error
      diagnostics.push(message)
    }
  }
  throw new Error(`OpenCode V2 category model inventory is unavailable: ${diagnostics.join("; ")}`)
}

/**
 * Merge the built-in category set with the user's `pluginConfig.categories`,
 * mirroring V1 `mergeCategories` (`packages/omo-opencode/src/shared/merge-categories.ts`):
 * a user entry overrides the built-in of the same name, a user-only entry is
 * added, and a `disable: true` entry is dropped from the enabled set. The
 * built-in manifest stays the source of the description/guidance/prompt text
 * and the primary lane; a user entry may override any of those fields.
 */
export function mergeCategories(userCategories) {
  const merged = userCategories && typeof userCategories === "object" && !Array.isArray(userCategories)
    ? { ...manifest.categories, ...userCategories }
    : { ...manifest.categories }
  return Object.fromEntries(
    Object.entries(merged).filter(([, config]) => !config?.disable),
  )
}

export function availableCategoryNames(userCategories) {
  return Object.keys(mergeCategories(userCategories)).sort()
}

function manifestLane(config, available, allowedProviders) {
  const configured = parseModel(config.model)
  if (!configured || !isModelProviderAllowed(configured, allowedProviders)) return undefined
  const row = findAvailable(configured, available)
  const selected = row ? parseModel(modelKey(row)) : undefined
  return selected && isModelProviderAllowed(selected, allowedProviders)
    ? { ...selected, ...(config.variant ? { variant: config.variant } : {}) }
    : undefined
}

function filterChainRungs(chain, excludeModels, allowedProviders) {
  if (!Array.isArray(chain)) return chain
  const excluded = Array.isArray(excludeModels) && excludeModels.length > 0
  const restricted = allowedProviders !== undefined
  if (!excluded && !restricted) return chain
  return chain.flatMap((rung) => {
    if (!rung || typeof rung.model !== "string") return restricted ? [] : [rung]
    const providers = Array.isArray(rung.providers) ? rung.providers : []
    if (providers.length === 0) return restricted || isExcludedModel(rung.model, excludeModels) ? [] : [rung]
    const allowed = providers
      .filter((id) => !excluded || !isExcludedModel(`${id}/${rung.model}`, excludeModels))
      .filter((id) => !restricted || isProviderAllowed(id, allowedProviders))
    return allowed.length === 0 ? [] : [allowed.length === providers.length ? rung : { ...rung, providers: allowed }]
  })
}

function mergeChainRungs(primary, secondary) {
  const seen = new Set()
  return [...(Array.isArray(primary) ? primary : []), ...(Array.isArray(secondary) ? secondary : [])].filter((rung) => {
    if (!rung) return false
    const providers = Array.isArray(rung.providers) ? rung.providers.map((id) => String(id).trim().toLowerCase()).sort().join("|") : ""
    const key = `${providers}::${String(rung.model ?? "").trim().toLowerCase()}::${rung.variant ?? ""}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function firstBlockedTarget(chain, explicitModel) {
  const rung = Array.isArray(chain) ? chain[0] : undefined
  const parsed = rung ? undefined : parseModel(explicitModel)
  const provider = rung ? rung.providers?.[0] : parsed?.providerID
  const model = rung ? rung.model : (parsed?.id ?? explicitModel)
  return provider ? { provider, model } : { model }
}

export async function resolveCategory(client, location, categoryName, options = {}) {
  const name = String(categoryName ?? "").trim()
  const userCategories = options?.userCategories
  const enabled = mergeCategories(userCategories)
  const config = enabled[name]
  if (!config) {
    // V1-equivalent tolerant resolution error: name the requested category and
    // the full enabled set (built-ins plus user categories) instead of an
    // opaque failure, so the caller can correct the request.
    throw new Error(`Unknown category: "${name}". Available: ${Object.keys(enabled).sort().join(", ")}`)
  }
  const available = await listV2Models(client, location)
  const userConfig = userCategories && typeof userCategories === "object" ? userCategories[name] : undefined
  const allowedProviders = options?.allowedProviders
  const excludeModels = options?.excludeModels
  // Upstream 5a9bb74a4: an EXPLICIT user model suppresses the built-in canonical
  // chain entirely. A user `models` chain or a single `model` is the only
  // selection; when there is none, the built-in chain stays the source of truth.
  // `fallback_models` is the user's retry chain and replaces the built-in chain
  // whether or not the model was pinned (V1 `configuredFallbackChain`).
  const userChain = Array.isArray(userConfig?.models) && userConfig.models.length > 0
    ? userConfig.models.map((entry) => normalizeUserChainEntry(entry)).filter(Boolean)
    : undefined
  const fallbackModels = normalizeUserChain(userConfig?.fallback_models)
  const fallbackChain = filterChainRungs(userChain ? mergeChainRungs(userChain, fallbackModels) : fallbackModels, excludeModels, allowedProviders)
  const explicitModel = typeof userConfig?.model === "string" && userConfig.model.trim() ? userConfig.model.trim() : undefined
  const explicit = Boolean(explicitModel || userChain?.length > 0)
  let selected
  if (explicit) {
    // The user's own model(s) are the ONLY selection; the built-in chain is never
    // consulted. Filtering happens BEFORE walking so disallowed rungs cannot rotate.
    const permittedUserChain = userChain ? filterChainRungs(userChain, excludeModels, allowedProviders) : undefined
    const singleRung = explicitModel ? normalizeUserChainEntry(explicitModel) : undefined
    const permittedSingle = singleRung ? filterChainRungs([{ ...singleRung, ...(userConfig?.variant ? { variant: userConfig.variant } : {}) }], excludeModels, allowedProviders) : undefined
    selected = permittedUserChain?.length > 0
      ? resolveFallbackModel({ chain: permittedUserChain, availableModels: available, excludeModels, allowedProviders })
      : (userChain ? undefined : manifestLane({ model: explicitModel, variant: userConfig?.variant }, available, allowedProviders))
    if (!selected) {
      const requested = userChain?.map((entry) => entry.model).filter(Boolean).join(", ") || explicitModel
      const declaredRungs = userChain ?? (singleRung ? [singleRung] : [])
      const permittedRungs = userChain ? permittedUserChain : permittedSingle
      if (declaredRungs.length > 0 && permittedRungs?.length === 0) {
        const declaredChainForError = userChain
          ? mergeChainRungs(userChain, fallbackModels)
          : singleRung
            ? [{ ...singleRung, ...(userConfig?.variant ? { variant: userConfig.variant } : {}) }, ...(fallbackModels ?? [])]
            : (fallbackModels ?? [])
        const errorConfigKey = userChain
          ? `categories.${name}.models`
          : explicitModel
            ? `categories.${name}.model`
            : `categories.${name}.fallback_models`
        const diagnostic = describeChainUnavailable({
          target: `category:${name}`,
          chain: declaredChainForError,
          availableModels: available,
          excludeModels,
          allowedProviders,
          configKey: errorConfigKey,
        })
        if (allowedProviders !== undefined) {
          const blocked = allowedProvidersBlockedError({ ...firstBlockedTarget(declaredRungs, explicitModel), allowedProviders })
          blocked.message = `${blocked.message} ${diagnostic.text}`
          throw attachModelUnavailableDiagnostic(blocked, diagnostic)
        }
        const error = Object.assign(new Error(`Category "${name}" declared model(s) (${requested}) are all excluded by exclude_models.`), { code: "model_unavailable" })
        error.message = `${error.message} ${diagnostic.text}`
        throw attachModelUnavailableDiagnostic(error, diagnostic)
      }
      throw new Error(`Category "${name}" was pinned to the user model(s) (${requested}), none of which is available in this OpenCode V2 location. Available models: ${available.map(modelKey).filter(Boolean).sort().join(", ")}`)
    }
  } else {
    // First reachable rung of the canonical chain, provider-scoped per rung.
    // `sameProviderAs` is intentionally omitted: category resolution runs before
    // V2 selects the provider, so choosing a rung on another provider is
    // legitimate here and is not the post-selection misroute the HTTP hook
    // guards against. A category with no canonical chain falls back to its
    // manifest lane.
    const chain = categoryChain(name)
    selected = Array.isArray(chain) && chain.length > 0
      ? resolveFallbackModel({ chain, availableModels: available, excludeModels, allowedProviders })
      : manifestLane(config, available, allowedProviders)
    if (!selected) {
      const visible = available.map(modelKey).filter(Boolean).sort()
      const required = Array.isArray(chain) && chain.length > 0
        ? chain.map((entry) => entry.model).join(", ")
        : config.model
      throw new Error(`Category "${name}" requires one of its canonical fallback models (${required}), none of which is available in this OpenCode V2 location. Available models: ${visible.join(", ")}`)
    }
  }
  return {
    name,
    description: userConfig?.description ?? manifest.descriptions[name],
    callerGuidance: userConfig?.caller_guidance ?? manifest.guidance[name],
    promptAppend: userConfig?.prompt_append ?? manifest.prompts[name] ?? "",
    model: selected,
    configuredModel: config.model,
    explicit,
    fallbackChain,
  }
}

/**
 * Normalize one user category chain entry into the `{ providers, model, variant }`
 * shape `resolveFallbackModel` walks. A bare string is `provider/model` (or a
 * bare id); an object may carry `model`, `variant`, and `providers`.
 *
 * Both forms name a provider the same way: a `model` string containing "/" is
 * parsed with `parseModel`, so `{ model: "anthropic/claude-opus-5-5" }` yields
 * providers `["anthropic"]` and model `"claude-opus-5-5"`. An explicit
 * `providers` array / `providerID` on the object overrides the prefix. A model
 * without "/" keeps its id verbatim, and an entry that names no provider at all
 * stays provider-less so the resolver matches the id on any provider, which is
 * the V1 user-chain behaviour.
 */
export function normalizeUserChainEntry(entry) {
  if (typeof entry === "string") {
    const parsed = parseModel(entry)
    return parsed ? { providers: parsed.providerID ? [parsed.providerID] : [], model: parsed.id, ...(parsed.variant ? { variant: parsed.variant } : {}) } : undefined
  }
  if (!entry || typeof entry !== "object") return undefined
  const raw = typeof entry.model === "string" ? entry.model : undefined
  if (!raw) return undefined
  const parsed = parseModel(raw)
  const declaredProviders = Array.isArray(entry.providers)
    ? entry.providers.filter((providerID) => typeof providerID === "string" && providerID)
    : (typeof entry.providerID === "string" && entry.providerID ? [entry.providerID] : [])
  const providers = declaredProviders.length > 0
    ? declaredProviders
    : (parsed?.providerID ? [parsed.providerID] : [])
  const variant = typeof entry.variant === "string" && entry.variant ? entry.variant : parsed?.variant
  const reasoning = typeof entry.reasoning === "string" && entry.reasoning.trim() ? entry.reasoning.trim() : undefined
  return { providers, model: parsed?.id ?? raw, ...(variant ? { variant } : {}), ...(reasoning ? { reasoning } : {}) }
}

/**
 * Normalize a user `fallback_models` list into the `{ providers, model, variant, reasoning? }`
 * chain `resolveFallbackModel` walks, or `undefined` when the list is absent or
 * empty. Reuses the same entry shape as the category `models` chain.
 */
export function normalizeUserChain(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return undefined
  const chain = entries.map((entry) => normalizeUserChainEntry(entry)).filter(Boolean)
  return chain.length > 0 ? chain : undefined
}

export function categoryTaskPrompt(prompt, category) {
  const appendix = category.promptAppend ? `\n\n${category.promptAppend}` : ""
  return `${prompt}${appendix}`
}

/**
 * `task.allowedProviders` contract for delegated V2 children.
 *
 * A provider is the text before the first `/` of a model reference
 * (`opengateway/deepseek/deepseek-v4-pro` -> `opengateway`). An unset
 * allow-list keeps the historical behavior; an empty or malformed list allows
 * nothing (fail-closed). Pure helpers shared by config, the model resolver and
 * the delegation entry points.
 */

export const ALLOWED_PROVIDERS_PATH = "task.allowedProviders"

function providerPrefix(value) {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const slash = trimmed.indexOf("/")
  const prefix = (slash === -1 ? trimmed : trimmed.slice(0, slash)).trim()
  return prefix || undefined
}

/** Provider id of a model reference (string or `{ providerID, id }`), or undefined. */
export function providerOfModel(value) {
  if (value && typeof value === "object") {
    const provider = value.providerID ?? value.provider
    return typeof provider === "string" ? providerPrefix(provider) : undefined
  }
  if (typeof value !== "string") return undefined
  const slash = value.indexOf("/")
  if (slash <= 0) return undefined
  return providerPrefix(value.slice(0, slash))
}

/** Model id of a model reference (string or `{ id }`), or undefined. */
export function modelIdOf(value) {
  if (value && typeof value === "object") {
    const id = value.id ?? value.modelID
    return typeof id === "string" && id.trim() ? id.trim() : undefined
  }
  if (typeof value !== "string") return undefined
  const slash = value.indexOf("/")
  return (slash === -1 ? value : value.slice(slash + 1)).trim() || undefined
}

/**
 * Validate a declared `task.allowedProviders` value. Accepts a `string[]` of
 * non-empty provider references and normalizes each entry to its provider
 * prefix. Anything else is malformed.
 */
export function normalizeAllowedProviders(value) {
  if (!Array.isArray(value)) {
    return { ok: false, reason: `${ALLOWED_PROVIDERS_PATH} is not a string list` }
  }
  const providers = []
  for (const entry of value) {
    if (typeof entry !== "string") {
      return { ok: false, reason: `${ALLOWED_PROVIDERS_PATH} contains a non-string entry` }
    }
    const provider = providerPrefix(entry)
    if (!provider) {
      return { ok: false, reason: `${ALLOWED_PROVIDERS_PATH} contains an empty or invalid provider` }
    }
    if (!providers.includes(provider)) providers.push(provider)
  }
  return { ok: true, providers }
}

/** Whether one provider is allowed. `undefined` means the list is unset. */
export function isProviderAllowed(providerID, allowedProviders) {
  if (allowedProviders === undefined) return true
  if (!Array.isArray(allowedProviders)) return false
  if (typeof providerID !== "string" || !providerID.trim()) return false
  const wanted = providerID.trim()
  return allowedProviders.some((entry) => typeof entry === "string" && providerPrefix(entry) === wanted)
}

/** Whether a model reference names a provider allowed by the allow-list. */
export function isModelProviderAllowed(model, allowedProviders) {
  if (allowedProviders === undefined) return true
  return isProviderAllowed(providerOfModel(model), allowedProviders)
}

function describeAllowed(allowedProviders) {
  if (!Array.isArray(allowedProviders)) return "none"
  const providers = allowedProviders
    .map((entry) => (typeof entry === "string" ? providerPrefix(entry) : undefined))
    .filter(Boolean)
  return providers.length > 0 ? providers.join(", ") : "none"
}

/** Typed `model_unavailable` error naming the provider, model and allow-list. */
export function allowedProvidersBlockedError({ provider, model, allowedProviders } = {}) {
  const target = provider && model
    ? `Model "${provider}/${model}" uses provider "${provider}"`
    : provider
      ? `Provider "${provider}"`
      : "Delegated model"
  const error = new Error(
    `${target} is blocked by ${ALLOWED_PROVIDERS_PATH} (allowed: ${describeAllowed(allowedProviders)}).`,
  )
  error.code = "model_unavailable"
  return error
}

/** Return the typed error when a concrete model reference is outside the allow-list. */
export function blockedModelErrorIfDisallowed(model, allowedProviders) {
  if (allowedProviders === undefined) return undefined
  const provider = providerOfModel(model)
  const id = modelIdOf(model)
  if (!provider || !id) return undefined
  if (isProviderAllowed(provider, allowedProviders)) return undefined
  return allowedProvidersBlockedError({ provider, model: id, allowedProviders })
}

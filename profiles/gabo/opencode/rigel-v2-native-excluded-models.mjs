/**
 * `exclude_models` matching for the native V2 runtime.
 *
 * Exact port of `packages/omo-config-core/src/models/excluded-models.ts`:
 * an entry with a `/` matches the whole `provider/model` selector or any
 * tail after a `/` of a nested gateway id, while an entry without a `/`
 * matches tails only (the model id served by any provider). `*` matches any
 * run of characters (including `/`), comparison ignores case, and blank
 * entries match nothing.
 */

function patternExpression(pattern) {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${escaped}$`, "i")
}

function selectorTails(model) {
  const tails = []
  for (let index = model.indexOf("/"); index !== -1; index = model.indexOf("/", index + 1)) {
    tails.push(model.slice(index + 1))
  }
  return tails.length === 0 ? [model] : tails
}

/**
 * Return the first pattern that keeps `model` out, or `undefined`.
 * `model` is a `provider/model` selector or a bare model id.
 */
export function excludedModelPattern(model, patterns) {
  if (typeof model !== "string" || patterns === undefined || patterns === null || patterns.length === 0) return undefined
  const tails = selectorTails(model)
  for (const raw of patterns) {
    if (typeof raw !== "string") continue
    const pattern = raw.trim()
    if (pattern.length === 0) continue
    const expression = patternExpression(pattern)
    const subjects = pattern.includes("/") ? [model, ...tails] : tails
    if (subjects.some((subject) => expression.test(subject))) return raw
  }
  return undefined
}

/** Whether any pattern keeps `model` out. */
export function isExcludedModel(model, patterns) {
  return excludedModelPattern(model, patterns) !== undefined
}

/**
 * N56 quota continue loop: per-session state, failure classification, dedupe
 * and the structured decision line for the native OpenCode V2 reactive
 * fallback.
 *
 * The V2 runtime switches the session model reactively but leaves the session
 * paused. This module owns the quota-side bookkeeping that lets the runtime
 * send the literal `continue` prompt to the same session on the next model,
 * bounded to six accepted dispatches per session and independent of Goal,
 * background tasks, subagents or `session.idle`.
 *
 * Pure module: no imports outside the pinned V1 error taxonomy, no I/O, no
 * timers. The runtime owns `session.prompt` and the transcript stop notice.
 */
import {
  classifyRuntimeFallbackError,
  getRuntimeFallbackErrorName,
  getRuntimeFallbackErrorMessage,
  isRetryableModelError,
  isTerminalQuotaError,
} from "./rigel-v2-background-error.mjs"

export const QUOTA_CONTINUE_LIMIT = 6
export const QUOTA_CONTINUE_TEXT = "continue"

const NON_QUOTA_CLASSIFICATIONS = new Set([
  "abort",
  "context_overflow",
  "missing_api_key",
  "invalid_api_key",
])

function isReadableError(value) {
  if (typeof value === "string") return value.trim().length > 0
  if (!value || typeof value !== "object") return false
  if (typeof value.name === "string" && value.name) return true
  if (typeof value.message === "string" && value.message) return true
  if (typeof value.type === "string" && value.type) return true
  const data = value.data
  if (data && typeof data === "object" && (data.message || data.type)) return true
  if (value.error && typeof value.error === "object") return isReadableError(value.error)
  return false
}

/**
 * Read the error carried by a `session.error` or `session.execution.failed`
 * event across the host's payload shapes (top-level, `data.error`, properties).
 */
export function extractFailureError(event) {
  if (!event || typeof event !== "object") return undefined
  const candidates = [
    event.error,
    event.data?.error,
    event.properties?.error,
    event.properties?.data?.error,
    event.data?.error?.error,
  ]
  for (const candidate of candidates) {
    if (isReadableError(candidate)) return candidate
  }
  return undefined
}

function normalizeModelKey(value) {
  if (typeof value === "string" && value.trim()) return value.trim()
  if (!value || typeof value !== "object") return undefined
  const provider = typeof value.providerID === "string"
    ? value.providerID
    : (typeof value.provider === "string" ? value.provider : "")
  const id = typeof value.id === "string"
    ? value.id
    : (typeof value.modelID === "string"
      ? value.modelID
      : (typeof value.model === "string" ? value.model : ""))
  if (!id) return undefined
  return provider ? `${provider}/${id}` : id
}

/**
 * Read the failing model carried by a failure event, when the host includes it.
 * The runtime falls back to the session's active model when the event has none.
 */
export function extractFailureModel(event) {
  if (!event || typeof event !== "object") return undefined
  const candidates = [
    event.model,
    event.data?.model,
    event.properties?.model,
    event.properties?.data?.model,
  ]
  for (const candidate of candidates) {
    const key = normalizeModelKey(candidate)
    if (key) return key
  }
  return undefined
}

/**
 * Classify a failure for the continue loop:
 *   "quota"     -> switch model and send `continue`
 *   "non_quota" -> explicitly classified non-quota: switch only
 *   "unknown"   -> unclassifiable: preserve the existing reactive criterion
 *                  (any failure event with a chain available continues)
 */
export function classifyQuotaFailure(error) {
  if (!error) return "unknown"
  if (isTerminalQuotaError(error)) return "quota"
  const classification = classifyRuntimeFallbackError(error)
  if (classification === "quota_exceeded" || classification === "model_not_found") return "quota"
  if (classification && NON_QUOTA_CLASSIFICATIONS.has(classification)) return "non_quota"
  if (isRetryableModelError(error)) return "quota"
  return classification ? "non_quota" : "unknown"
}

export function isQuotaFailure(error) {
  return classifyQuotaFailure(error) === "quota"
}

export function shouldQuotaContinue(error) {
  return classifyQuotaFailure(error) !== "non_quota"
}

function failureFingerprint(error) {
  if (!error) return undefined
  const name = getRuntimeFallbackErrorName(error) ?? ""
  const message = getRuntimeFallbackErrorMessage(error) ?? ""
  const statusCode = typeof error.statusCode === "number"
    ? String(error.statusCode)
    : (typeof error.data?.statusCode === "number" ? String(error.data.statusCode) : "")
  const fingerprint = `${name}|${message}|${statusCode}`
  return fingerprint === "||" ? undefined : fingerprint
}

/**
 * Per-session controller. `beginFailure` accepts a failure generation once:
 * a repeated event type for the same fingerprint starts a new generation, while
 * the complementary event type for the same failure and model (for example
 * `session.error` followed by `session.execution.failed`) is deduplicated.
 * The generation includes the failing model, so a confirmed model switch opens
 * a new generation even when the error text is identical. `inFlight` serializes
 * dispatch so two continue prompts never overlap.
 */
export function createQuotaContinueController({ limit = QUOTA_CONTINUE_LIMIT, log = console.error } = {}) {
  const sessions = new Map()

  function stateFor(sessionID) {
    let state = sessions.get(sessionID)
    if (!state) {
      state = {
        calls: 0,
        inFlight: false,
        lastGeneration: undefined,
        lastModel: undefined,
        lastEventTypes: new Set(),
        stoppedReason: undefined,
      }
      sessions.set(sessionID, state)
    }
    return state
  }

  function continueCount(sessionID) {
    return sessions.get(sessionID)?.calls ?? 0
  }

  return {
    beginFailure(sessionID, { error, eventType, model } = {}) {
      const state = stateFor(sessionID)
      if (state.inFlight) return { status: "in_flight" }
      const modelKey = normalizeModelKey(model) ?? state.lastModel ?? "unknown"
      const errorFingerprint = failureFingerprint(error)
      const generation = errorFingerprint === undefined
        ? (state.lastGeneration ?? `${modelKey}|unclassified`)
        : `${modelKey}|${errorFingerprint}`
      const type = typeof eventType === "string" && eventType ? eventType : "unknown"
      if (state.lastGeneration === generation) {
        if (state.lastEventTypes.has(type)) {
          state.lastEventTypes = new Set([type])
        } else {
          state.lastEventTypes.add(type)
          return { status: "duplicate" }
        }
      } else {
        state.lastGeneration = generation
        state.lastModel = modelKey
        state.lastEventTypes = new Set([type])
      }
      state.inFlight = true
      return { status: "accepted" }
    },
    endFailure(sessionID) {
      const state = sessions.get(sessionID)
      if (state) state.inFlight = false
    },
    /** Read-only: whether a failure dispatch is currently in flight. */
    isFailureInFlight(sessionID) {
      return sessions.get(sessionID)?.inFlight === true
    },
    continueCount,
    limitReached(sessionID) {
      return continueCount(sessionID) >= limit
    },
    recordContinue(sessionID) {
      const state = stateFor(sessionID)
      state.calls += 1
      return state.calls
    },
    markStopped(sessionID, reason) {
      const state = stateFor(sessionID)
      if (state.stoppedReason) return false
      state.stoppedReason = reason
      return true
    },
    logDecision({ sessionID, attempt, outcome, reason }) {
      const suffix = reason ? `; reason=${reason}` : ""
      log(`[oh-my-rigel] Native V2 quota continue: session=${sessionID}; attempt=${attempt}/${limit}; outcome=${outcome}${suffix}`)
    },
    clear(sessionID) {
      sessions.delete(sessionID)
    },
    clearAll() {
      sessions.clear()
    },
  }
}

export function quotaStopNoticeText(reason, attempt, limit = QUOTA_CONTINUE_LIMIT) {
  if (reason === "limit") {
    return `Quota fallback continuation stopped after ${attempt}/${limit} attempts: session limit reached.`
  }
  return `Quota fallback continuation stopped after ${attempt}/${limit} attempts: no fallback models remain.`
}

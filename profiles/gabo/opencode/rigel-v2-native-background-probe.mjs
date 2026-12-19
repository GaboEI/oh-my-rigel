/**
 * Liveness classifier for background children restored from durable state.
 *
 * The manager injects `probeChild(task)` and only counts a slot after this probe
 * answers. The host contract checked in
 * `.omo/evidence/20261119-background-queue-zombie-slots/host-contract` showed
 * that `session.status` is not a function on the live host, so the status reader
 * is optional: a non-idle status still proves a live child, but the authoritative
 * fallback is `session.get` plus the transcript. A strongly missing session is
 * definitively gone; a terminal outcome, an errored last assistant turn, or a
 * stopped-without-result transcript is an ended child. Anything unreadable is
 * `unknown` and the manager adopts it fail-closed.
 */

import { describeSessionError, getStoppedSessionErrorInfo } from "./rigel-v2-background-stopped.mjs"
import { classifyPresence, isNotFoundError } from "./rigel-v2-native-session-teardown.mjs"

export function normalizeBackgroundProbeStatus(outcome) {
  if (typeof outcome !== "string") return "interrupted"
  const value = outcome.trim().toLowerCase()
  if (value === "succeeded" || value === "success" || value === "completed") return "succeeded"
  if (value === "failed" || value === "error") return "failed"
  if (value === "cancelled" || value === "canceled" || value === "aborted") return "cancelled"
  return "interrupted"
}

export function createRestoredChildProbe({ readStatus, getSession, readContext, report } = {}) {
  return async function probeRestoredChild(task) {
    const sessionID = typeof task?.sessionID === "string" && task.sessionID.length > 0
      ? task.sessionID
      : undefined
    if (sessionID === undefined) return { kind: "unknown" }

    try {
      if (typeof readStatus === "function") {
        const observed = await readStatus(sessionID)
        if (observed?.kind === "value" && typeof observed.status === "string"
          && observed.status.trim().toLowerCase() !== "idle") {
          return { kind: "live" }
        }
      }

      if (typeof getSession !== "function") return { kind: "unknown" }
      let session
      try {
        session = await getSession(sessionID)
      } catch (error) {
        if (isNotFoundError(error)) {
          return { kind: "ended", status: "failed", cause: "child session no longer exists" }
        }
        return { kind: "unknown" }
      }

      const presence = classifyPresence(session)
      if (presence === "absent-strong") {
        return { kind: "ended", status: "failed", cause: "child session no longer exists" }
      }
      if (presence !== "present") return { kind: "unknown" }

      const record = session?.data ?? session
      if (typeof record?.outcome === "string") {
        return { kind: "ended", status: normalizeBackgroundProbeStatus(record.outcome) }
      }
      const clock = record?.time
      if (clock && typeof clock === "object" && clock.idle !== undefined && clock.busy === undefined) {
        return { kind: "ended", status: "succeeded" }
      }

      if (typeof readContext !== "function") return { kind: "unknown" }
      let transcript
      try {
        transcript = await readContext(sessionID)
      } catch (error) {
        if (isNotFoundError(error)) {
          return { kind: "ended", status: "failed", cause: "child session no longer exists" }
        }
        return { kind: "unknown" }
      }
      const messages = Array.isArray(transcript)
        ? transcript
        : (Array.isArray(transcript?.data) ? transcript.data : [])
      const stoppedError = getStoppedSessionErrorInfo(messages)
      if (stoppedError !== undefined) {
        return { kind: "ended", status: "failed", cause: describeSessionError(stoppedError) }
      }
      return { kind: "ended", status: "interrupted", cause: "child session stopped without a terminal result" }
    } catch (error) {
      if (typeof report === "function") report(error, { sessionID, phase: "probe" })
      return { kind: "unknown" }
    }
  }
}

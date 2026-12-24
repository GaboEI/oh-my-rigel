import { expect, test } from "bun:test"
import {
  createNativeContextLimitRecovery,
  createNativeIdleContinuations,
  createNativeIdleGate,
} from "./rigel-v2-native-phase4-events.mjs"
import { createNativeCompactionIncidentRegistry } from "./rigel-v2-native-preemptive-compaction.mjs"

test("context-limit errors request exactly one V2 compaction until the incident closes", async () => {
  const compacted = []
  const recovery = createNativeContextLimitRecovery({ session: { compact: async (input) => { compacted.push(input) } }, log: () => {} })

  await recovery.handle({ type: "session.error", sessionID: "ses_1", error: { message: "prompt is too long for this context length" } })
  await recovery.handle({ type: "session.error", sessionID: "ses_1", error: { message: "prompt is too long for this context length" } })
  await recovery.handle({ type: "session.compacted", sessionID: "ses_1" })
  await recovery.handle({ type: "session.error", sessionID: "ses_1", error: { message: "token limit reached" } })

  expect(compacted).toEqual([{ sessionID: "ses_1" }, { sessionID: "ses_1" }])
})

test("a shared incident registry collapses preemptive and reactive compaction requests", async () => {
  const registry = createNativeCompactionIncidentRegistry()
  const compacted = []
  const recovery = createNativeContextLimitRecovery({
    session: { compact: async (input) => { compacted.push(input) } },
    log: () => {},
    incident: registry,
  })

  // The preemptive trigger already holds the incident: the reactive recovery
  // must not admit a second compaction for the same session.
  registry.begin("ses_1")
  await recovery.handle({ type: "session.error", sessionID: "ses_1", error: { message: "prompt is too long for this context length" } })
  expect(compacted).toEqual([])

  // Once the compaction lands the incident clears, so a fresh token-limit
  // incident is admitted again.
  await recovery.handle({ type: "session.compacted", sessionID: "ses_1" })
  await recovery.handle({ type: "session.error", sessionID: "ses_1", error: { message: "token limit reached" } })
  expect(compacted).toEqual([{ sessionID: "ses_1" }])
})

test("idle gate normalizes idle edges and keeps the 500ms dedupe secondary to the enforcer latch", async () => {
  const times = [1000, 1100, 1200, 1400]
  const gate = createNativeIdleGate({ now: () => times.shift() })

  // Three staggered idle-shaped events for one session with no activity in
  // between collapse to one useful edge (the enforcer's idleEdgeConsumed latch
  // is the primary idempotency; this window is only the secondary guard).
  const accepted = []
  for (const event of [
    { type: "session.status", properties: { sessionID: "ses_1", status: "idle" } },
    { type: "session.idle", properties: { sessionID: "ses_1" } },
    { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
  ]) {
    const normalized = gate.accept(event)
    if (normalized) accepted.push(normalized)
  }
  expect(accepted).toEqual([{ type: "session.idle", sessionID: "ses_1" }])

  // Activity in between (represented by clearing the gate's recent-edge memory)
  // opens a fresh edge for the same session.
  gate.clear("ses_1")
  const afterActivity = gate.accept({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
  expect(afterActivity).toEqual({ type: "session.idle", sessionID: "ses_1" })
})

test("session.execution.failed token-limit errors request compaction like session.error", async () => {
  const compacted = []
  const recovery = createNativeContextLimitRecovery({ session: { compact: async (input) => { compacted.push(input) } }, log: () => {} })

  await recovery.handle({ type: "session.error", sessionID: "ses_error", error: { message: "prompt is too long for this context length" } })
  await recovery.handle({ type: "session.execution.failed", sessionID: "ses_failed", error: { message: "maximum context length exceeded" } })
  await recovery.handle({ type: "session.execution.failed", sessionID: "ses_other", error: { message: "provider unavailable" } })

  expect(compacted).toEqual([{ sessionID: "ses_error" }, { sessionID: "ses_failed" }])
})

test("a pending compaction incident blocks a second execution.failed until a compaction terminal closes it", async () => {
  const compacted = []
  const recovery = createNativeContextLimitRecovery({ session: { compact: async (input) => { compacted.push(input) } }, log: () => {} })

  await recovery.handle({ type: "session.execution.failed", sessionID: "ses_1", error: { message: "prompt is too long" } })
  await recovery.handle({ type: "session.execution.failed", sessionID: "ses_1", error: { message: "prompt is too long" } })
  expect(compacted).toEqual([{ sessionID: "ses_1" }])

  await recovery.handle({ type: "session.compaction.failed", sessionID: "ses_1" })
  await recovery.handle({ type: "session.execution.failed", sessionID: "ses_1", error: { message: "prompt is too long" } })
  expect(compacted).toEqual([{ sessionID: "ses_1" }, { sessionID: "ses_1" }])
})

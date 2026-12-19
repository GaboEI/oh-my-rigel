import { expect, test } from "bun:test"
import { createRestoredChildProbe, normalizeBackgroundProbeStatus } from "./rigel-v2-native-background-probe.mjs"

const SESSION = "ses_restored_child"
const task = () => ({ sessionID: SESSION })

function notFound() {
  const error = new Error("Session not found")
  error.name = "Session.NotFoundError"
  return error
}

test("a non-idle resolved status proves the restored child is live", async () => {
  const probe = createRestoredChildProbe({
    readStatus: async () => ({ kind: "value", status: "busy" }),
    getSession: () => { throw new Error("must not be called") },
  })
  expect(await probe(task())).toEqual({ kind: "live" })
})

test("a strongly missing session ends the restored child with a cause", async () => {
  const probe = createRestoredChildProbe({
    readStatus: async () => ({ kind: "value", status: "idle" }),
    getSession: async () => { throw notFound() },
  })
  expect(await probe(task())).toEqual({
    kind: "ended",
    status: "failed",
    cause: "child session no longer exists",
  })
})

test("a terminal session outcome ends the restored child without re-creating it", async () => {
  const probe = createRestoredChildProbe({
    getSession: async () => ({ data: { id: SESSION, outcome: "succeeded" } }),
  })
  expect(await probe(task())).toEqual({ kind: "ended", status: "succeeded" })
})

test("an idle clock with no busy turn ends the restored child", async () => {
  const probe = createRestoredChildProbe({
    getSession: async () => ({ data: { id: SESSION, time: { created: 1, idle: 2 } } }),
  })
  expect(await probe(task())).toEqual({ kind: "ended", status: "succeeded" })
})

test("an errored last assistant turn ends the restored child with its cause", async () => {
  const probe = createRestoredChildProbe({
    getSession: async () => ({ data: { id: SESSION, time: { created: 1, busy: 2 } } }),
    readContext: async () => ({
      data: [
        { type: "user", text: "work" },
        { type: "assistant", error: { type: "ProviderError", message: "upstream refused" } },
        { type: "idle", outcome: "failed" },
      ],
    }),
  })
  expect(await probe(task())).toEqual({
    kind: "ended",
    status: "failed",
    cause: "ProviderError: upstream refused",
  })
})

test("a stopped turn without terminal evidence ends as interrupted", async () => {
  const probe = createRestoredChildProbe({
    getSession: async () => ({ data: { id: SESSION, time: { created: 1, busy: 2 } } }),
    readContext: async () => ({ data: [{ type: "user", text: "work" }] }),
  })
  expect(await probe(task())).toEqual({
    kind: "ended",
    status: "interrupted",
    cause: "child session stopped without a terminal result",
  })
})

test("unreadable probes are unknown so the manager adopts the slot fail-closed", async () => {
  const reported = []
  const probe = createRestoredChildProbe({
    getSession: async () => { throw new Error("host unavailable") },
    report: (error, info) => reported.push({ message: error.message, ...info }),
  })
  expect(await probe(task())).toEqual({ kind: "unknown" })
  expect(reported).toEqual([])
})

test("no probe seams and no session id are unknown", async () => {
  expect(await createRestoredChildProbe()({ sessionID: SESSION })).toEqual({ kind: "unknown" })
  expect(await createRestoredChildProbe({ getSession: async () => ({}) })({})).toEqual({ kind: "unknown" })
})

test("outcome tokens map to terminal handoff statuses", () => {
  expect(normalizeBackgroundProbeStatus("succeeded")).toBe("succeeded")
  expect(normalizeBackgroundProbeStatus("failed")).toBe("failed")
  expect(normalizeBackgroundProbeStatus("cancelled")).toBe("cancelled")
  expect(normalizeBackgroundProbeStatus("something-new")).toBe("interrupted")
})

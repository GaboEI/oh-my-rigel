import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "./opencode/rigel-v2-native.mjs"
import {
  awaitClaim,
  openClaim,
  registerRuntimeFallbackRecoveryOwner,
  settleClaim,
} from "./rigel-v2-recovery-arbitration.mjs"

const realHome = process.env.HOME
let sandbox
let sandboxHome

beforeAll(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-recovery-arbitration-"))
  sandboxHome = path.join(sandbox, "home")
  fs.mkdirSync(sandboxHome, { recursive: true, mode: 0o700 })
  process.env.HOME = sandboxHome
})

afterAll(() => {
  process.env.HOME = realHome
  fs.rmSync(sandbox, { recursive: true, force: true })
})

function writeLiveConfig(agents) {
  const directory = path.join(sandboxHome, ".omo")
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(directory, "omo.jsonc"), `${JSON.stringify({ agents }, null, 2)}\n`, { mode: 0o600 })
}

function createEventFeed() {
  const queue = []
  let notify
  let onConsumed
  let abortSignal
  const events = {
    async *[Symbol.asyncIterator]() {
      while (!abortSignal?.aborted) {
        while (queue.length === 0) {
          if (abortSignal?.aborted) return
          await new Promise((resolve) => {
            notify = resolve
            abortSignal?.addEventListener("abort", resolve, { once: true })
          })
        }
        if (abortSignal?.aborted) return
        yield queue.shift()
        const consumed = onConsumed
        onConsumed = undefined
        consumed?.()
      }
    },
  }
  return {
    subscribe: ({ signal } = {}) => {
      abortSignal = signal
      return events
    },
    push(event) {
      queue.push(event)
      const resolve = notify
      notify = undefined
      resolve?.()
    },
    consumed() {
      return new Promise((resolve) => {
        onConsumed = resolve
      })
    },
  }
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)),
  ])
}

function arbitrationHarness(inventory, feed = createEventFeed()) {
  let definition
  const created = []
  const switched = []
  const prompts = []
  let nextChild = 0
  const context = {
    location: { directory: "/native-v2" },
    storage: (() => {
      const map = new Map()
      return {
        get: async (key) => map.get(key),
        set: async (key, value) => { map.set(key, value) },
        remove: async (key) => { map.delete(key) },
        scan: async () => ({ entries: [] }),
      }
    })(),
    config: {},
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: inventory }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async () => ({ dispose() {} }),
      get: async ({ sessionID }) => ({ data: { id: sessionID } }),
      create: async (input) => {
        nextChild += 1
        const id = `ses_child_${nextChild}`
        created.push({ id, input })
        return { data: { id } }
      },
      prompt: async (input) => {
        prompts.push(input)
        return { data: {} }
      },
      wait: async () => {},
      context: async () => [{ type: "assistant", error: { name: "RateLimitError", message: "rate limit" } }],
      switchModel: async (input) => {
        switched.push(input)
        return { data: {} }
      },
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
        return { dispose() {} }
      },
    },
  }
  return { created, switched, prompts, feed, context, get definition() { return definition } }
}

test("without a registered owner, claims are declined immediately", async () => {
  const fresh = await import("./rigel-v2-recovery-arbitration.mjs?case=no-owner")
  const event = { type: "session.error", data: { sessionID: "ses_x" } }
  expect(fresh.openClaim(event, "ses_x")).toBe(false)
  expect(await fresh.awaitClaim(event, { timeoutMs: 20_000 })).toBe("declined")
})

test("a pending claim times out without authorizing competing recovery", async () => {
  const release = registerRuntimeFallbackRecoveryOwner()
  try {
    const event = { type: "session.execution.failed", data: { sessionID: "ses_timeout" } }
    expect(openClaim(event, "ses_timeout")).toBe(true)
    const decision = await awaitClaim(event, { timeoutMs: 5 })
    expect(decision).toBe("timeout")
    expect(decision).not.toBe("declined")
  } finally {
    release()
  }
})

test("a 3-rung fallback chain consumes 3 attempts total, not 6", async () => {
  writeLiveConfig({
    explore: {
      model: "openai/gpt-6-astra",
      fallback_models: ["deepseek/deepseek-flash", "google/gemini-x", "anthropic/claude-x"],
    },
  })
  const harness = arbitrationHarness([
    { providerID: "openai", id: "gpt-6-astra", enabled: true },
    { providerID: "deepseek", id: "deepseek-flash", enabled: true },
    { providerID: "google", id: "gemini-x", enabled: true },
    { providerID: "anthropic", id: "claude-x", enabled: true },
  ])
  const dispose = await plugin.setup(harness.context)
  try {
    await harness.definition.execute(
      { subagent_type: "explore", prompt: "Work.", run_in_background: true },
      { sessionID: "ses_parent" },
    )
    const childID = harness.created[0].id

    for (let index = 0; index < 3; index += 1) {
      const consumed = harness.feed.consumed()
      harness.feed.push({ type: "session.execution.failed", data: { sessionID: childID } })
      await withTimeout(consumed, 3000, `failure event ${index + 1}`)
    }

    expect(harness.created.length).toBe(1)
    expect(harness.switched.length).toBe(3)
    expect(harness.prompts.filter((prompt) => prompt?.text === "continue")).toHaveLength(3)
    const doubleOwner = harness.created.length > 1
    expect(doubleOwner).toBe(false)
  } finally {
    await dispose()
  }
})

test("a duplicate failure (session.error + session.execution.failed) relaunches at most once", async () => {
  writeLiveConfig({
    explore: {
      model: "openai/gpt-6-astra",
      fallback_models: ["deepseek/deepseek-flash", "google/gemini-x"],
    },
  })
  const harness = arbitrationHarness([
    { providerID: "openai", id: "gpt-6-astra", enabled: true },
    { providerID: "deepseek", id: "deepseek-flash", enabled: true },
    { providerID: "google", id: "gemini-x", enabled: true },
  ])
  const dispose = await plugin.setup(harness.context)
  try {
    await harness.definition.execute(
      { subagent_type: "explore", prompt: "Work.", run_in_background: true },
      { sessionID: "ses_parent" },
    )
    const childID = harness.created[0].id

    const firstConsumed = harness.feed.consumed()
    harness.feed.push({ type: "session.error", data: { sessionID: childID } })
    await withTimeout(firstConsumed, 3000, "session.error event")

    const secondConsumed = harness.feed.consumed()
    harness.feed.push({ type: "session.execution.failed", data: { sessionID: childID } })
    await withTimeout(secondConsumed, 3000, "session.execution.failed event")

    expect(harness.created.length).toBe(1)
    expect(harness.switched.length).toBe(1)
    expect(harness.prompts.filter((prompt) => prompt?.text === "continue")).toHaveLength(1)
  } finally {
    await dispose()
  }
})

test("settleClaim accepts only retry-owned or declined", () => {
  const release = registerRuntimeFallbackRecoveryOwner()
  try {
    const event = { type: "session.error" }
    openClaim(event, "ses_settle")
    expect(() => settleClaim(event, "bogus")).toThrow(TypeError)
    expect(settleClaim(event, "retry-owned")).toBe(true)
    expect(settleClaim(event, "declined")).toBe(false)
  } finally {
    release()
  }
})

import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import plugin from "./rigel-v2-native.mjs"
import * as nativeRuntime from "./rigel-v2-native.mjs"
import nativeManifest from "./rigel-v2-native-agent-manifest.mjs"
import { registerNativeAgents, resolveProactiveAgentModels } from "./rigel-v2-native-agents.mjs"
import { resolveAuthoritativeAgentOverrides } from "./rigel-v2-native-explicit-chain.mjs"
import { readAgentOverridesFromConfig } from "./rigel-v2-native-config.mjs"
import { INTERRUPTED_TOOL_ERROR } from "./rigel-v2-flow-logic.mjs"
import { gptEditGuidanceBlock } from "./rigel-v2-native-gpt-edit-guidance.mjs"
import { CONTINUATION_PROMPT_MARKER } from "./rigel-v2-native-request-steps.mjs"
import { OPENCLAW_STATUS_KEY, createOpenclawStatusDocument } from "./rigel-v2-native-openclaw-agent-status.mjs"
import { createNativeOpenclaw } from "./rigel-v2-native-openclaw.mjs"
import { TASK_TOOL_NAMES } from "./tools/task.tools.mjs"
import { awaitClaim } from "../rigel-v2-recovery-arbitration.mjs"

// Deterministic event feed for the reactive-fallback tests. The generator
// blocks until an event is pushed, and signals consumption only AFTER the
// runtime finished processing it, so tests synchronize on the loop advancing
// instead of guessing with a sleep. The abort signal ends the generator so
// `dispose()` never hangs.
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
    events,
    requestHook: undefined,
    promptHook: undefined,
    contextHook: undefined,
    subscribe: ({ signal } = {}) => { abortSignal = signal; return events },
    push(event) {
      queue.push(event)
      const resolve = notify
      notify = undefined
      resolve?.()
    },
    consumed() {
      return new Promise((resolve) => { onConsumed = resolve })
    },
  }
}

function reactiveFallbackContext(feed, { switchModel, models } = {}) {
  return {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: models ?? [
      { providerID: "opencode-go", id: "qwen3.7-plus", enabled: true },
      { providerID: "openai", id: "gpt-6-luna-fast", enabled: true },
    ] }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => { if (name === "model.request") feed.requestHook = handler; if (name === "prompt") feed.promptHook = handler; if (name === "context") feed.contextHook = handler; return { dispose() {} } },
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async () => ({ data: {} }),
      ...(switchModel ? { switchModel } : {}),
    },
    tool: { transform: async (callback) => { callback({ add() {} }); return { dispose() {} } } },
  }
}

function childRequest() {
  return {
    sessionID: "ses_child",
    agent: "explore",
    model: { providerID: "opencode-go", modelID: "grok-4.7" },
    request: new Request("https://example.invalid/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "grok-4.7", messages: [{ role: "user", content: "work" }] }),
    }),
  }
}

// The runtime reads the LIVE `~/.omo/omo.jsonc` at plugin setup, so the model
// source for every reactive-fallback test is a disposable HOME. This also
// isolates the tests from the developer's real `~/.omo/omo.jsonc`: a test never
// depends on (or leaks into) a real per-agent configuration.
async function withLiveAgentConfig(agents, run) {
  const sandbox = mkdtempSync(join(tmpdir(), "rigel-live-agent-"))
  const home = join(sandbox, "home")
  mkdirSync(join(home, ".omo"), { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), `${JSON.stringify({ agents }, null, 2)}\n`)
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    return await run()
  } finally {
    process.env.HOME = previousHome
    rmSync(sandbox, { recursive: true, force: true })
  }
}

// Same live-HOME sandbox as `withLiveAgentConfig`, but for a FULL `omo.jsonc`
// payload so the live `categories` block can be driven through the real setup
// boundary. `undefined` writes NO file, i.e. the `absent` state.
async function withLiveOmoConfig(config, run) {
  const sandbox = mkdtempSync(join(tmpdir(), "rigel-live-omo-"))
  const home = join(sandbox, "home")
  mkdirSync(join(home, ".omo"), { recursive: true })
  if (config !== undefined) writeFileSync(join(home, ".omo", "omo.jsonc"), `${JSON.stringify(config, null, 2)}\n`)
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    return await run()
  } finally {
    process.env.HOME = previousHome
    rmSync(sandbox, { recursive: true, force: true })
  }
}

// Assert the real service HOME is never the developer's: process.env.HOME must
// be restored after every sandboxed test, so an interleaved test cannot read a
// leaked sandbox (or the real) config.
test("withLiveAgentConfig restores HOME (test isolation invariant)", async () => {
  const original = process.env.HOME
  await withLiveAgentConfig({ oracle: { model: "opencode/nemotron-3-ultra-free" } }, async () => {
    expect(process.env.HOME).not.toBe(original)
  })
  expect(process.env.HOME).toBe(original)
})

// The safe gates (`hashline_edit`, `experimental.task_system`) resolve LIVE, so a
// declaration in `~/.omo/omo.jsonc` turns the family on without a reinstall. The
// source manifest bakes both OFF, so a registration here can only come from the
// live chain: this is the setup-boundary proof the gate-policy suite backs.
test("native runtime registers the hashline and task families from a LIVE declaration", async () => {
  const added = []
  const storage = new Map()
  const context = {
    ...editorCaptureContext().context,
    storage: {
      async get(key) { return storage.get(key) },
      async set(key, value) { storage.set(key, value) },
      async remove(key) { storage.delete(key) },
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (definition) => { if (definition?.name) added.push(definition.name) }, get: () => undefined })
        return { dispose() {} }
      },
    },
  }
  // given: one live declaration per migrated gate, in the plugin placement
  await withLiveOmoConfig({ "[opencode]": { hashline_edit: true, experimental: { task_system: true } } }, async () => {
    // when
    const dispose = await plugin.setup(context)
    try {
      // then
      expect(added, "hashline_edit must register from the live declaration").toContain("hashline_edit")
      for (const name of TASK_TOOL_NAMES) expect(added, name).toContain(name)
    } finally {
      await dispose()
    }
  })
})

test("native runtime uses the V2 setup context, not context.client", async () => {
  let definition
  const calls = []
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async ({ location }) => {
        calls.push(["agents", location])
        return { data: [{ id: "explore", name: "Explore", mode: "subagent" }] }
      },
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async (input) => { calls.push(["create", input]); return { data: { id: "ses_native" } } },
      prompt: async (input) => { calls.push(["prompt", input]); return { data: {} } },
    },
    tool: { transform: async (callback) => {
      callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
      return { dispose() {} }
    } },
  }
  const dispose = await plugin.setup(context)
  expect(definition.description).toContain("active V2 agent inventory")
  expect(definition.description).not.toContain("Available named specialists:")
  // Strict Responses-API tool-schema validation rejects a parameter whose root
  // is an anyOf/oneOf union ("rigel_task: tool parameter root must be an object
  // type"); the root must be a plain object schema. Live: grok-4.7/grok-4.6.
  expect(definition.input.type).toBe("object")
  expect(definition.input.anyOf).toBeUndefined()
  expect(definition.input.oneOf).toBeUndefined()
  // Background delegation now requires a parent session so admission can key and
  // track the queued/active child. Without one it is rejected before any create.
  await expect(definition.execute({ subagent_type: "explore", prompt: "Read only.", run_in_background: true }, {})).rejects.toThrow("requires a parent session")
  // inventory resolution is the only call so far; no child was created
  expect(calls.filter((call) => call[0] === "create")).toEqual([])
  const result = await definition.execute({ subagent_type: "explore", prompt: "Read only.", run_in_background: true }, { sessionID: "ses_parent" })
  expect(result.metadata).toMatchObject({ sessionID: "ses_native", agent: "Explore", background: true })
  expect(calls.slice(0, 3)).toEqual([
    ["agents", { directory: "/native-v2" }],
    ["agents", { directory: "/native-v2" }],
    ["create", { agent: "explore", location: { directory: "/native-v2" }, parentID: "ses_parent" }],
  ])
  expect(calls[3][0]).toBe("prompt")
  expect(calls[3][1].sessionID).toBe("ses_native")
  expect(calls[3][1].resume).toBe(true)
  // The child prompt carries the taskId nonce used to reconcile the starting
  // crash window without re-creating the child.
  expect(calls[3][1].text).toContain("<rigel-task-id>")
  expect(calls[3][1].text).toContain("Read only.")
  await dispose()
})

test("native runtime exposes enabled user categories in the registered task description and schema", async () => {
  let definition
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_native" } }),
      prompt: async () => ({ data: {} }),
    },
    tool: { transform: async (callback) => {
      callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
      return { dispose() {} }
    } },
  }
  await withLiveOmoConfig({ categories: {
    "audit-lane": { description: "Independent verification", caller_guidance: "Return concrete evidence." },
  } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      expect(definition.description).toContain('"audit-lane": Independent verification')
      expect(definition.input.properties.category.enum).toContain("audit-lane")
    } finally {
      await dispose()
    }
  })
})

test("native runtime rejects ambiguous routes before resolving or spawning a child", async () => {
  let definition
  let agentLookups = 0
  let childCreates = 0
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => { agentLookups++; return { data: [{ id: "explore", name: "Explore", mode: "subagent" }] } },
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => { childCreates++; return { data: { id: "ses_native" } } },
      prompt: async () => ({ data: {} }),
    },
    tool: { transform: async (callback) => {
      callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
      return { dispose() {} }
    } },
  }
  const dispose = await plugin.setup(context)
  const beforeLookups = agentLookups
  try {
    await expect(definition.execute({
      category: "quick",
      subagent_type: "explore",
      prompt: "Do the task.",
    }, { sessionID: "ses_parent" })).rejects.toThrow("Provide exactly one route; do not combine")
    expect(agentLookups).toBe(beforeLookups)
    expect(childCreates).toBe(0)
  } finally {
    dispose()
  }
})

test("native runtime rejects coordinator delegation before any agent or session work", async () => {
  let definition
  const calls = []
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async ({ location }) => {
        calls.push(["agents", location])
        return { data: [{ id: "explore", name: "Explore", mode: "subagent" }] }
      },
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async (input) => { calls.push(["create", input]); return { data: { id: "ses_native" } } },
      prompt: async (input) => { calls.push(["prompt", input]); return { data: {} } },
    },
    tool: { transform: async (callback) => {
      callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
      return { dispose() {} }
    } },
  }
  const dispose = await plugin.setup(context)
  await expect(definition.execute({ subagent_type: "Prometheus - Plan Builder", prompt: "Plan this.", run_in_background: true }, {})).rejects.toThrow("Cannot delegate to coordinator agent")
  expect(calls).toEqual([])
  await dispose()
})

test("native runtime wakes only the recorded parent when a background child succeeds", async () => {
  let definition
  let yieldEvent
  const prompts = []
  const events = {
    async *[Symbol.asyncIterator]() {
      yield await new Promise((resolve) => { yieldEvent = resolve })
    },
  }
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    event: { subscribe: () => events },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_child" } }),
      context: async () => [{ type: "assistant", content: [{ type: "text", text: "SPECIALIST_EVIDENCE" }] }],
      prompt: async (input) => { prompts.push(input); return { data: {} } },
    },
    tool: { transform: async (callback) => { callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } }); return { dispose() {} } } },
  }
  const dispose = await plugin.setup(context)
  await definition.execute({ subagent_type: "explore", prompt: "Read only.", run_in_background: true }, { sessionID: "ses_parent" })
  yieldEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(prompts).toContainEqual(expect.objectContaining({
    sessionID: "ses_parent",
    resume: true,
    text: expect.stringContaining("<rigel-native-background-result>"),
  }))
  expect(prompts.at(-1).text).toContain("SPECIALIST_EVIDENCE")
  await dispose()
})

test("native runtime resolves the next chain rung when the primary model is unavailable", async () => {
  let requestHook
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: [{ providerID: "opencode-go", id: "kimi-k3", enabled: true }] }) },
    session: {
    hook: async (name, handler) => { if (name === "model.request") requestHook = handler; return { dispose() {} } },
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async () => ({ data: {} }),
    },
    tool: { transform: async (callback) => { callback({ add() {} }); return { dispose() {} } } },
  }
  // JSON-only: the resolvable rung is the user's `fallback_models` rung, not a
  // built-in canonical chain.
  await withLiveAgentConfig({ sisyphus: { fallback_models: ["opencode-go/kimi-k3"] } }, async () => {
    const dispose = await plugin.setup(context)
    const input = {
      sessionID: "ses_root",
      agent: "Sisyphus - ultraworker",
      model: { providerID: "opencode-go", modelID: "missing-primary" },
      request: new Request("https://example.invalid/chat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "missing-primary", messages: [{ role: "user", content: "work" }] }),
      }),
    }
    await requestHook(input)
    expect((await input.request.clone().json()).model).toBe("kimi-k3")
    await dispose()
  })
})

test("native runtime keeps reactive fallback inside the provider V2 already selected", async () => {
  let requestHook
  let definition
  let yieldEvent
  const prompts = []
  const handoff = (() => {
    let resolve
    const promise = new Promise((settle) => { resolve = settle })
    return { promise, resolve }
  })()
  const events = {
    async *[Symbol.asyncIterator]() {
      yield await new Promise((resolve) => { yieldEvent = resolve })
    },
  }
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: [
      { providerID: "kimi-for-coding", id: "kimi-for-coding-highspeed", enabled: true },
      { providerID: "openai", id: "gpt-6-luna-fast", enabled: true },
    ] }) },
    event: { subscribe: () => events },
    session: {
    hook: async (name, handler) => { if (name === "model.request") requestHook = handler; return { dispose() {} } },
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async (input) => {
        prompts.push(input)
        if (typeof input.text === "string" && input.text.includes("<rigel-native-background-result>")) handoff.resolve(input)
        return { data: {} }
      },
    },
    tool: { transform: async (callback) => { callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } }); return { dispose() {} } } },
  }
  // JSON-only: the user's chain is the only fallback the session walks, so a
  // cross-provider built-in rung (kimi) can never reach the openai route. Two
  // rungs keep the re-resolution headroom the single-rung bound would exhaust.
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)", "openai/gpt-5.6-sol(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    await definition.execute({ subagent_type: "explore", prompt: "Read only.", run_in_background: true }, { sessionID: "ses_parent" })

    // V2 already selected openai.
    const request = () => ({
      sessionID: "ses_child",
      agent: "explore",
      model: { providerID: "openai", modelID: "kimi-for-coding-highspeed" },
      request: new Request("https://example.invalid/chat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kimi-for-coding-highspeed", messages: [{ role: "user", content: "work" }] }),
      }),
    })

    const first = request()
    await requestHook(first)
    expect((await first.request.clone().json()).model).toBe("gpt-6-luna-fast")

    yieldEvent({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    const signal = await Promise.race([
      handoff.promise.then(() => "handoff"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000)),
    ])
    expect(signal).toBe("handoff")

    const second = request()
    await requestHook(second)
    const secondModel = (await second.request.clone().json()).model
    expect(secondModel).not.toBe("kimi-for-coding-highspeed")
    expect(secondModel).toBe("gpt-6-luna-fast")
    await dispose()
  })
})

test("native runtime applies a reactive fallback rung through session.switchModel", async () => {
  const switched = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    expect(typeof feed.requestHook).toBe("function")

    const first = childRequest()
    await feed.requestHook(first)
    // JSON-only and the active provider is opencode-go: the user chain has no
    // opencode-go rung, so the pre-failure request is left untouched.
    expect((await first.request.clone().json()).model).toBe("grok-4.7")

    const consumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    await Promise.race([consumed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))])
    // The reactive walk is cross-provider: the user's first reachable rung is
    // gpt-6-luna-fast on openai, so switchModel must carry that providerID.
    expect(switched).toEqual([
      { sessionID: "ses_child", model: { providerID: "openai", id: "gpt-6-luna-fast" } },
    ])
    await dispose()
  })
})

test("native runtime reactive fallback changes provider when the next chain rung requires it", async () => {
  const switched = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    // Only the openai rung is available; kimi (rung 1) and opencode-go rungs
    // are absent, so the reactive step must cross from opencode-go to openai.
    switchModel: async (input) => { switched.push(input); return { data: {} } },
    models: [{ providerID: "openai", id: "gpt-6-luna-fast", enabled: true }],
  })
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)

    const first = childRequest()
    await feed.requestHook(first)
    // Same-provider guard at http.request: the user chain has no opencode-go
    // rung, so the late body rewrite leaves the payload alone.
    expect((await first.request.clone().json()).model).toBe("grok-4.7")

    const consumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    await Promise.race([consumed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))])
    expect(switched).toEqual([
      { sessionID: "ses_child", model: { providerID: "openai", id: "gpt-6-luna-fast" } },
    ])
    await dispose()
  })
})

test("native runtime does not switch the model when no chain rung resolves", async () => {
  const switched = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
    // Empty inventory: no rung of the explore chain is reachable.
    models: [],
  })
  // The user configured a chain, but the inventory is empty: no rung resolves,
  // so no switch happens and the request is left untouched.
  await withLiveAgentConfig({ explore: { fallback_models: ["deepseek/deepseek-flash"] } }, async () => {
    const dispose = await plugin.setup(context)

    const first = childRequest()
    await feed.requestHook(first)
    expect((await first.request.clone().json()).model).toBe("grok-4.7")

    const consumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    await Promise.race([consumed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))])
    expect(switched).toEqual([])
    await dispose()
  })
})

test("native runtime seeds a category child so a pre-request failure still falls back", async () => {
  const switched = []
  const feed = createEventFeed()
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    // The category chain's first reachable rung is opencode-go/mimo-v2.6-pro;
    // the next reachable rung is openai/gpt-5.6-sol (cross-provider).
    model: { list: async () => ({ data: [
      { providerID: "opencode-go", id: "mimo-v2.6-pro", enabled: true },
      { providerID: "openai", id: "gpt-5.6-sol", enabled: true },
    ] }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => { if (name === "http.request") feed.requestHook = handler; return { dispose() {} } },
      create: async () => ({ data: { id: "ses_category_child" } }),
      prompt: async () => ({ data: {} }),
      wait: async () => {},
      context: async () => [{ type: "assistant", content: [{ type: "text", text: "done" }] }],
      switchModel: async (input) => { switched.push(input); return { data: {} } },
    },
    tool: { transform: async (callback) => {
      let definition
      callback({ add: (value) => { if (value?.name === "rigel_task") definition = value }, get: () => definition })
      if (definition) feed.definition = definition
      return { dispose() {} }
    } },
  }
  const dispose = await plugin.setup(context)
  await feed.definition.execute({ category: "unspecified-low", prompt: "Work." }, { sessionID: "ses_parent" })

  // The child never reached http.request; the failure arrives directly.
  const consumed = feed.consumed()
  feed.push({ type: "session.execution.failed", data: { sessionID: "ses_category_child" } })
  await Promise.race([consumed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))])
  expect(switched).toEqual([
    { sessionID: "ses_category_child", model: { providerID: "openai", id: "gpt-5.6-sol" } },
  ])
  await dispose()
})

test("native runtime advances the tracked model across consecutive failures", async () => {
  const switched = []
  const feed = createEventFeed()
  // explore chain reachable rungs: opencode-go qwen3.7-plus, then opencode-go
  // minimax-m2.7. Two failures must switch qwen then minimax; a stalled walk
  // would switch qwen twice.
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
    models: [
      { providerID: "opencode-go", id: "qwen3.7-plus", enabled: true },
      { providerID: "opencode-go", id: "minimax-m2.7", enabled: true },
    ],
  })
  // JSON-only: the user's two-rung chain advances qwen -> minimax across the
  // two failures. A stalled walk would switch qwen twice.
  await withLiveAgentConfig({ explore: { fallback_models: ["opencode-go/qwen3.7-plus", "opencode-go/minimax-m2.7"] } }, async () => {
    const dispose = await plugin.setup(context)

    const first = childRequest()
    await feed.requestHook(first)
    expect((await first.request.clone().json()).model).toBe("qwen3.7-plus")

    const firstConsumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    await Promise.race([firstConsumed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))])

    const secondConsumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    await Promise.race([secondConsumed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))])

    expect(switched).toEqual([
      { sessionID: "ses_child", model: { providerID: "opencode-go", id: "qwen3.7-plus" } },
      { sessionID: "ses_child", model: { providerID: "opencode-go", id: "minimax-m2.7" } },
    ])
    await dispose()
  })
})

test("native runtime survives a reactive failure when session.switchModel is absent", async () => {
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed)
  // A reachable chain is configured, so the reactive path WOULD switch; with no
  // `switchModel` API present the walk must be a guarded no-op, not a crash.
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)

    const first = childRequest()
    await feed.requestHook(first)

    const firstConsumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    await Promise.race([firstConsumed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))])

    const secondConsumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child" } })
    const second = await Promise.race([
      secondConsumed.then(() => "second"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000)),
    ])
    expect(second).toBe("second")
    await dispose()
  })
})

// Task 10: the runtime collects every agent's tool gates through
// `registerNativeAgents.onAgentPermissions`, merges the global gates first so
// an agent-specific gate wins, indexes each agent by manifest id and display
// name, and blocks a denied call in `execute.before` before the executor runs.
function permissionManifest() {
  return {
    agents: {
      sisyphus: { name: "Sisyphus - ultraworker", mode: "primary", permission: { teammate: "allow", task: "allow", call_omo_agent: "allow" } },
      librarian: { name: "librarian", mode: "subagent", permission: { "grep_app_*": "allow", task: "deny" } },
      "multimodal-looker": { name: "Multimodal-Looker", mode: "subagent", permission: { look_at: "deny" } },
    },
    metadata: {
      global: {
        tools: {
          "grep_app_*": false,
          "task_*": false,
          teammate: false,
          LspHover: false,
          LspCodeActions: false,
          LspCodeActionResolve: false,
          skill_mcp: false,
        },
      },
    },
  }
}

async function registerPermissionAgents(wiring, manifest) {
  const agentDomain = {
    transform: async (callback) => {
      callback({ update: (_id, apply) => apply({ request: { headers: {}, body: {} }, permissions: [] }), default() {} })
      return { dispose() {} }
    },
    reload: async () => {},
  }
  await registerNativeAgents(agentDomain, manifest, {
    onAgentPermissions: (id, permissions) => wiring.onAgentPermissions(id, permissions),
  })
}

// Same real registration path, but it keeps the agent object the runtime
// mutated, so a test can assert the HOST-side `agent.permissions` rules, not
// only the tool-name gate.
async function registerPermissionAgentsAndCapture(wiring, manifest, options = {}) {
  const captured = new Map()
  const agentDomain = {
    transform: async (callback) => {
      callback({
        update: (id, apply) => {
          const agent = { request: { headers: {}, body: {} }, permissions: [] }
          apply(agent)
          captured.set(id, agent)
        },
        default() {},
      })
      return { dispose() {} }
    },
    reload: async () => {},
  }
  await registerNativeAgents(agentDomain, manifest, {
    onAgentPermissions: (id, permissions) => wiring.onAgentPermissions(id, permissions),
    ...options,
  })
  return captured
}

// Live task-system authority. The manifest is the INSTALL-time bake, so it
// carries the overlay V1 `applyToolConfig` wrote with the gate as it stood then
// (`task_*: allow` on the four task-tool owners, `todowrite`/`todoread: deny` on
// all five, `task_*: true` plus the global todo disables when on). Flipping
// `experimental.task_system` after install must move the global gates, the agent
// tool-name gates and the V2 host rules together. `metadata.global.gates` is the
// real bake marker the generator writes, and the runtime reads it to tell an
// injected todo entry from a user declaration.
function bakedTaskSystemManifest(taskSystemEnabled) {
  const todoDeny = taskSystemEnabled ? { todowrite: "deny", todoread: "deny" } : {}
  return {
    agents: {
      sisyphus: { name: "Sisyphus - ultraworker", mode: "primary", permission: { task: "allow", "task_*": "allow", ...todoDeny } },
      // Hephaestus owns the task DELEGATION grant only; V1 never gives it
      // `task_*`, so its task tools come from the global allow.
      hephaestus: { name: "Hephaestus - Deep Agent", mode: "primary", permission: { task: "allow", ...todoDeny } },
      librarian: { name: "librarian", mode: "subagent", permission: { task: "deny", "grep_app_*": "allow" } },
    },
    metadata: {
      global: {
        gates: { task_system: taskSystemEnabled },
        tools: {
          "task_*": taskSystemEnabled,
          ...(taskSystemEnabled ? { todowrite: false, todoread: false } : {}),
          "grep_app_*": false,
        },
      },
    },
  }
}

test("native runtime drops install-time task-system permissions when the live gate is off", async () => {
  // given a manifest baked with the task system ON, resolved against a live OFF
  const manifest = bakedTaskSystemManifest(true)
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest, taskSystemEnabled: false })
  const captured = await registerPermissionAgentsAndCapture(wiring, manifest, { taskSystemEnabled: false })

  // when the gate governs the task family
  // then the stale task-tool allow and the stale global allow are gone
  await expect(wiring.before({ tool: "task_create", agent: "Sisyphus - ultraworker" })).rejects.toThrow(/denied/)
  await expect(wiring.before({ tool: "task_create", agent: "Hephaestus - Deep Agent" })).rejects.toThrow(/denied/)
  // and the stale todo denies are gone, in BOTH authorities
  await expect(wiring.before({ tool: "todowrite", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()
  await expect(wiring.before({ tool: "todoread", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()
  expect(captured.get("sisyphus").permissions).toEqual([{ action: "subagent", resource: "*", effect: "allow" }])
  expect(captured.get("hephaestus").permissions).toEqual([{ action: "subagent", resource: "*", effect: "allow" }])
})

test("native runtime grants live task-system permissions over a manifest baked off", async () => {
  // given a manifest baked with the task system OFF, resolved against a live ON
  const manifest = bakedTaskSystemManifest(false)
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest, taskSystemEnabled: true })
  const captured = await registerPermissionAgentsAndCapture(wiring, manifest, { taskSystemEnabled: true })

  // when the gate governs the task family
  // then the owners get the task tools...
  await expect(wiring.before({ tool: "task_create", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()
  // ...and Hephaestus too, through the global allow it inherits
  await expect(wiring.before({ tool: "task_create", agent: "Hephaestus - Deep Agent" })).resolves.toBeUndefined()
  // and the todo list is denied for the agents that own the task list, in both
  // the tool-name gate and the V2 host rules
  await expect(wiring.before({ tool: "todowrite", agent: "Sisyphus - ultraworker" })).rejects.toThrow(/denied/)
  await expect(wiring.before({ tool: "todoread", agent: "Sisyphus - ultraworker" })).rejects.toThrow(/denied/)
  expect(captured.get("sisyphus").permissions).toEqual([
    { action: "subagent", resource: "*", effect: "allow" },
    { action: "todowrite", resource: "*", effect: "deny" },
  ])
  // The global disable covers every other agent that declares nothing.
  await expect(wiring.before({ tool: "todowrite", agent: "librarian" })).rejects.toThrow(/denied/)
  // A non-task agent's own declarations are untouched by the live gate.
  expect(captured.get("librarian").permissions).toEqual([{ action: "subagent", resource: "*", effect: "deny" }])
})

// Regression for the Codex finding: with the task system baked OFF the V1
// overlay never wrote a todo deny, so an identical deny/false in that manifest
// belongs to the user. A live-OFF gate must leave both authorities alone
// instead of deleting every value that matches the injected shape.
test("native runtime keeps a user todo deny that a baked-OFF manifest never injected", async () => {
  // given a manifest baked with the task system OFF where the user denies the
  // todo tools on one agent and globally, which the bake itself never wrote
  const manifest = bakedTaskSystemManifest(false)
  manifest.agents.sisyphus.permission.todowrite = "deny"
  manifest.metadata.global.tools.todowrite = false

  // when the live gate is also off
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest, taskSystemEnabled: false })
  const captured = await registerPermissionAgentsAndCapture(wiring, manifest, { taskSystemEnabled: false })

  // then the global disable still governs every agent through the global gates
  expect(wiring.globalGates).toContainEqual({ pattern: "todowrite", effect: "deny" })
  await expect(wiring.before({ tool: "todowrite", agent: "librarian" })).rejects.toThrow(/denied/)
  // and the agent's own deny reaches both the runtime gate and the host rules
  await expect(wiring.before({ tool: "todowrite", agent: "Sisyphus - ultraworker" })).rejects.toThrow(/denied/)
  expect(captured.get("sisyphus").permissions).toEqual([
    { action: "subagent", resource: "*", effect: "allow" },
    { action: "todowrite", resource: "*", effect: "deny" },
  ])
  // while the always-injected `task_*` allow is still normalized away
  await expect(wiring.before({ tool: "task_create", agent: "Sisyphus - ultraworker" })).rejects.toThrow(/denied/)
})

test("native runtime permission wiring blocks a denied call before the executor runs", async () => {
  const manifest = permissionManifest()
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest })
  await registerPermissionAgents(wiring, manifest)

  let executed = false
  const runTool = async (event) => { await wiring.before(event); executed = true }

  // Global grep_app_* deny with no agent override: the executor must not run.
  await expect(runTool({ tool: "grep_app_searchGitHub", agent: "Multimodal-Looker" })).rejects.toThrow(/denied/)
  expect(executed).toBe(false)

  // The agent look_at deny is reachable by manifest id and by display name.
  await expect(wiring.before({ tool: "look_at", agent: "multimodal-looker" })).rejects.toThrow(/denied/)
  await expect(wiring.before({ tool: "look_at", agent: "Multimodal-Looker" })).rejects.toThrow(/denied/)

  // The legacy Lsp* names are denied by the translated global tools.
  await expect(wiring.before({ tool: "LspCodeActions", agent: "Sisyphus - ultraworker" })).rejects.toThrow(/denied/)

  // T38: the retained OmO lsp_* MCP family is not swallowed by the PascalCase
  // Lsp* built-in disables; the lsp tools stay callable.
  await expect(wiring.before({ tool: "lsp_diagnostics", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()

  // V1 precedence: an agent `permission` entry overrides the global `tools`
  // default. Sisyphus has teammate:allow, which re-enables the globally
  // default-denied team_* family for the lead.
  await expect(wiring.before({ tool: "team_create", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()

  // T38 regression: the librarian's grep_app_* allow re-enables the globally
  // default-denied grep_app family (V1: only the librarian may search GitHub).
  await expect(wiring.before({ tool: "grep_app_searchGitHub", agent: "librarian" })).resolves.toBeUndefined()

  // An agent allow applies when global tools does not hard-disable the tool.
  await expect(wiring.before({ tool: "call_omo_agent", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()

  // An agent with no override still receives the global team_* deny.
  await expect(wiring.before({ tool: "team_create", agent: "Multimodal-Looker" })).rejects.toThrow(/denied/)
})

test("native runtime wildcard agent permission denies every concrete tool name except its allows", async () => {
  const manifest = {
    agents: {
      "multimodal-looker": { name: "Multimodal-Looker", mode: "subagent", permission: { "*": "deny", read: "allow" } },
    },
  }
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest })
  await registerPermissionAgents(wiring, manifest)

  await expect(wiring.before({ tool: "read", agent: "Multimodal-Looker" })).resolves.toBeUndefined()
  await expect(wiring.before({ tool: "call_omo_agent", agent: "multimodal-looker" })).rejects.toThrow(/denied/)
  await expect(wiring.before({ tool: "future_non_native_tool", agent: "Multimodal-Looker" })).rejects.toThrow(/denied/)
  await expect(wiring.before({ tool: "team_create", agent: "Multimodal-Looker" })).rejects.toThrow(/denied/)
})

test("native runtime agent allow overrides a global tools default-deny", async () => {
  const manifest = {
    agents: { sisyphus: { name: "Sisyphus - ultraworker", mode: "primary", permission: { "*": "allow" } } },
    metadata: { global: { tools: { call_omo_agent: false } } },
  }
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest })
  await registerPermissionAgents(wiring, manifest)

  // The agent `*: allow` re-enables the globally default-denied call_omo_agent.
  await expect(wiring.before({ tool: "call_omo_agent", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()
  await expect(wiring.before({ tool: "look_at", agent: "Sisyphus - ultraworker" })).resolves.toBeUndefined()
})

test("native runtime permission wiring resolves the agent from the session when the event omits it", async () => {
  const manifest = permissionManifest()
  const seen = []
  const wiring = nativeRuntime.createNativePermissionWiring({
    manifest,
    resolveAgent: async ({ sessionID }) => { seen.push(sessionID); return "Multimodal-Looker" },
  })
  await registerPermissionAgents(wiring, manifest)

  await expect(wiring.before({ tool: "look_at", sessionID: "ses_child" })).rejects.toThrow(/denied/)
  expect(seen).toEqual(["ses_child"])
})

test("native runtime session resolver reads the agent from the V2 session surface", async () => {
  const calls = []
  const resolver = nativeRuntime.createSessionAgentResolver({
    session: { get: async (input) => { calls.push(input); return { data: { agent: "Multimodal-Looker" } } } },
  })
  await expect(resolver({ sessionID: "ses_child" })).resolves.toBe("Multimodal-Looker")
  expect(calls).toEqual([{ sessionID: "ses_child" }])
})

test("native runtime session resolver falls back to the client session surface and tolerates its absence", async () => {
  const paths = []
  const resolver = nativeRuntime.createSessionAgentResolver({
    client: { session: { get: async (input) => { paths.push(input); return { data: { agent: "Explore" } } } } },
  })
  await expect(resolver({ sessionID: "ses_child" })).resolves.toBe("Explore")
  expect(paths).toEqual([{ path: { id: "ses_child" } }])
  await expect(nativeRuntime.createSessionAgentResolver({})({ sessionID: "ses_child" })).resolves.toBeUndefined()
  await expect(nativeRuntime.createSessionAgentResolver({})({})).resolves.toBeUndefined()
})

test("native runtime permission wiring blocks an ask pending approval instead of allowing it", async () => {
  const manifest = { agents: { prometheus: { name: "Prometheus - Planner", permission: { call_omo_agent: "ask" } } } }
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest })
  await registerPermissionAgents(wiring, manifest)

  await expect(wiring.before({ tool: "call_omo_agent", agent: "prometheus" })).rejects.toThrow(/approval/)
})

test("native runtime permission wiring fails closed only for a governed call with no agent identity", async () => {
  const manifest = permissionManifest()
  const wiring = nativeRuntime.createNativePermissionWiring({ manifest, resolveAgent: async () => undefined })
  await registerPermissionAgents(wiring, manifest)

  await expect(wiring.before({ tool: "look_at", sessionID: "ses_1" })).rejects.toThrow(/identity/)
  await expect(wiring.before({ tool: "todo_write", sessionID: "ses_1" })).resolves.toBeUndefined()
})

// Task 11: the runtime composes two ordered tool-hook chains. The recording
// fake observes the registrations in order, and driving a chain returns the
// boundary report from `runOrderedRules`, so the observed hook and rule
// sequences are the real ones instead of a bare handler count.
function recordingHookContext(directory = "/native-v2") {
  const registrations = []
  const record = (name, handler) => {
    const registration = { name, handler, disposed: false, dispose() { registration.disposed = true } }
    registrations.push(registration)
    return registration
  }
  const context = {
    location: { directory },
    agent: {
      list: async () => ({ data: [] }),
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    model: { list: async () => ({ data: [] }) },
    session: { hook: async (name, handler) => record(name, handler) },
    tool: {
      transform: async (callback) => { callback({ add() {} }); return { dispose() {} } },
      hook: async (name, handler) => record(name, handler),
    },
  }
  return { context, registrations }
}

test("native runtime applies per-turn think reasoning in its registered context hook and leaves the model variant untouched", async () => {
  const { context, registrations } = recordingHookContext()
  const dispose = await plugin.setup(context)
  try {
    const contextRegistration = registrations.find((registration) => registration.name === "context")
    expect(contextRegistration).toBeDefined()

    // A tuning-free agent isolates the think-keyword path from agent tuning.
    const thinking = {
      sessionID: "ses_think_wiring",
      agent: "Prometheus - Plan Builder",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4-5", variant: "high" },
      system: [],
      messages: [{ role: "user", content: "please think about this" }],
      options: {},
    }
    const modelBefore = structuredClone(thinking.model)
    await contextRegistration.handler(thinking)
    expect(thinking.options.reasoningEffort).toBe("high")
    // Variant routing owns the model ref; the reasoning application must not touch it.
    expect(thinking.model).toEqual(modelBefore)

    const plain = {
      sessionID: "ses_plain_wiring",
      agent: "Prometheus - Plan Builder",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
      system: [],
      messages: [{ role: "user", content: "hello there" }],
      options: {},
    }
    await contextRegistration.handler(plain)
    expect(plain.options.reasoningEffort).toBeUndefined()
  } finally {
    dispose()
  }
})

test("native runtime writes a secret-free durable delegation roster receipt", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateRoot = mkdtempSync(join(tmpdir(), "rigel-native-delegation-roster-"))
  process.env.XDG_STATE_HOME = stateRoot
  const { context, registrations } = recordingHookContext()
  context.agent.list = async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] })
  const dispose = await plugin.setup(context)
  try {
    const contextRegistration = registrations.find((registration) => registration.name === "context")
    expect(contextRegistration).toBeDefined()
    await contextRegistration.handler({
      sessionID: "ses_roster_receipt",
      agent: "Sisyphus - ultraworker",
      model: { providerID: "openai", modelID: "gpt-6" },
      system: [],
      messages: [{ role: "user", content: "sensitive prompt must not be recorded" }],
      options: {},
    })
    const receipt = JSON.parse(readFileSync(join(stateRoot, "oh-my-rigel", "delegation-roster.json"), "utf8"))
    expect(receipt).toMatchObject({ count: 1, available: true })
    expect(JSON.stringify(receipt)).not.toContain("sensitive prompt")
    expect(JSON.stringify(receipt)).not.toContain("ses_roster_receipt")
  } finally {
    dispose()
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test("native runtime keeps preemptive compaction a no-op while its gate is off", async () => {
  // The tracked agent manifest is the empty placeholder, so every gate is off.
  // A host that exposes both transcript and compact services must still never
  // request a compaction: the T34 gate is the only switch.
  const { context, registrations } = recordingHookContext()
  const compactCalls = []
  context.session.context = async () => ([{
    id: "m1",
    type: "assistant",
    model: { providerID: "openai", id: "gpt-5" },
    tokens: { input: 999_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    content: [{ type: "text", text: "answer" }],
  }])
  context.session.compact = async (input) => { compactCalls.push(input) }
  // A resolvable model limit and a huge token footprint: gate off must still
  // never request a compaction, so the gate is the only switch under test.
  context.model.list = async () => ({ data: [{ providerID: "openai", id: "gpt-5", limit: { context: 1_000 } }] })
  const dispose = await plugin.setup(context)
  try {
    const contextRegistration = registrations.find((registration) => registration.name === "context")
    await contextRegistration.handler({
      sessionID: "ses_preemptive_off",
      agent: "Sisyphus - ultraworker",
      model: { providerID: "openai", modelID: "gpt-5" },
      system: [],
      messages: [{ role: "user", content: "go" }],
      options: {},
    })
    expect(compactCalls).toEqual([])
  } finally {
    await dispose()
  }
})

test("native runtime registers its ordered tool hook chain and disposes every registration", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "rigel-native-hook-order-"))
  try {
    const { context, registrations } = recordingHookContext(workspace)
    const dispose = await plugin.setup(context)

    // Observed from the recording tool.hook/session.hook fake: two
  // execute.after handlers (directory instructions, then the ordered result
  // chain), three execute.before handlers (the ordered write-guard chain,
  // the non-interactive env guard, the permission gate), prompt admission,
  // the claude-code compaction hook, model-visible context, semantic model
  // requests, the T21 compaction-context hook, and image transport.
    expect(registrations.map((registration) => registration.name)).toEqual([
      "execute.after",
      "execute.after",
    "execute.before",
    "execute.before",
    "execute.before",
    "prompt",
    "compaction",
    "execute.before",
    "execute.after",
      "prompt",
      "context",
      "model.request",
      "compaction",
      "http.request",
    ])

    // Driving the after chain returns the boundary report: every rule ran in
    // the declared order and none was isolated. The T14 flow rules are appended
    // after the eight built-in result transforms.
    const afterChain = registrations.filter((registration) => registration.name === "execute.after")
    const afterReport = await afterChain[1].handler({
      status: "completed",
      tool: "read",
      sessionID: "ses_order",
      input: { filePath: "notes.md" },
      result: { content: "file text" },
    })
    expect(afterReport.executed).toEqual([
      "hashline-read-enhancer",
      "tool-result-reminders",
      "category-skill-reminder",
      "recovery-reminder",
      "rules-injector",
      "comment-checker",
      "plan-format-validator",
      "webfetch-redirect-guard",
      "delegate-task-retry",
      "empty-task-response-detector",
      "tool-output-truncator",
    ])
    expect(afterReport.failures).toEqual([])

    // The before chain preserves the declared native-rule order before the
    // T13 guard rules and the T14 fsync start rule.
    const beforeChain = registrations.filter((registration) => registration.name === "execute.before")
    const beforeReport = await beforeChain[0].handler({
      tool: "read",
      sessionID: "ses_order",
      id: "call_order",
      input: { filePath: "notes.md" },
    })
    expect(beforeReport.executed).toEqual([
      "prometheus-md-only",
      "write-existing-file-guard",
      "comment-checker",
      "mcp-prefix-strip",
      "bash-null-byte-strip",
      "background-sleep-block",
      "notepad-write-guard",
      "question-label-truncator",
      "sisyphus-junior-notepad",
      "bash-file-read-guard",
    ])
    expect(beforeReport.failures).toEqual([])

    await dispose()
    expect(registrations.every((registration) => registration.disposed)).toBe(true)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test("native runtime wires per-turn think reasoning into the model-visible context without touching the model ref", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "rigel-native-think-"))
  try {
    const { context, registrations } = recordingHookContext(workspace)
    const dispose = await plugin.setup(context)
    try {
      const contextHandler = registrations.find((registration) => registration.name === "context")?.handler
      expect(typeof contextHandler).toBe("function")

      // A think keyword on the current turn raises the semantic reasoning option.
      const think = {
        sessionID: "ses_think",
        agent: "Auditor",
        model: { providerID: "openai", modelID: "gpt-6", variant: "low" },
        system: [],
        messages: [{ role: "user", content: "please think this through" }],
        options: {},
      }
      await contextHandler(think)
      expect(think.options.reasoningEffort).toBe("high")

      // Variant routing lives on the model ref, which this hook must never edit.
      expect(think.model).toEqual({ providerID: "openai", modelID: "gpt-6", variant: "low" })

      // A turn without the keyword carries no reasoning option.
      const control = {
        sessionID: "ses_plain",
        agent: "Auditor",
        model: { providerID: "openai", modelID: "gpt-6" },
        system: [],
        messages: [{ role: "user", content: "hello there" }],
        options: {},
      }
      await contextHandler(control)
      expect(control.options.reasoningEffort).toBeUndefined()
    } finally {
      await dispose()
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test("native runtime runs the composed execute.before chain in order for an allowed write", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "rigel-native-hook-chain-"))
  try {
    const { context, registrations } = recordingHookContext(workspace)
    const dispose = await plugin.setup(context)
    const beforeChain = registrations.filter((registration) => registration.name === "execute.before")

    // A write to a NEW, non-notepad path trips no guard, so every rule runs to
    // completion in the declared order and the chain reports no failure.
    const report = await beforeChain[0].handler({
      tool: "write",
      sessionID: "ses_ok",
      id: "call_ok",
      input: { filePath: join(workspace, "new.txt"), content: "const value = 1\n" },
    })

    expect(report.failures).toEqual([])
    expect(report.executed).toEqual([
      "prometheus-md-only",
      "write-existing-file-guard",
      "comment-checker",
      "mcp-prefix-strip",
      "bash-null-byte-strip",
      "background-sleep-block",
      "notepad-write-guard",
      "question-label-truncator",
      "sisyphus-junior-notepad",
      "bash-file-read-guard",
    ])

    await dispose()
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test("native runtime blocks a write to an existing unread file at the execute.before boundary", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "rigel-native-write-block-"))
  const existing = join(workspace, "existing.txt")
  writeFileSync(existing, "already here\n")
  try {
    const { context, registrations } = recordingHookContext(workspace)
    const dispose = await plugin.setup(context)
    const beforeChain = registrations.filter((registration) => registration.name === "execute.before")

    // Row 30 FIX: the write-existing-file guard's denial must reach the hook
    // boundary (a real denial seam). Previously the chain swallowed it and the
    // write ran; now the boundary rejects before the executor.
    await expect(beforeChain[0].handler({
      tool: "write",
      sessionID: "ses_guard",
      id: "call_guard",
      input: { filePath: existing, content: "// a comment\nconst value = 1\n" },
    })).rejects.toThrow("File already exists")

    await dispose()
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test("native runtime blocks an append-only notepad write at the execute.before boundary", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "rigel-native-notepad-block-"))
  try {
    const { context, registrations } = recordingHookContext(workspace)
    const dispose = await plugin.setup(context)
    const beforeChain = registrations.filter((registration) => registration.name === "execute.before")

    // Row 32 FIX: the notepad append-only guard denial must reach the hook
    // boundary instead of being recorded and ignored.
    await expect(beforeChain[0].handler({
      tool: "write",
      sessionID: "ses_flow",
      id: "call_flow",
      input: { filePath: join(workspace, ".omo", "notepads", "plan.md"), content: "notes\n" },
    })).rejects.toThrow("append-only")

    await dispose()
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test("native runtime repairs tool pairs at the context seam and reserves HTTP for images", async () => {
  const { context, registrations } = recordingHookContext()
  const dispose = await plugin.setup(context)

  // Tool-pair repair is model-visible context. HTTP retains exactly one image
  // transport handler.
  const requestHandlers = registrations.filter((registration) => registration.name === "http.request")
  expect(requestHandlers).toHaveLength(1)
  const contextHandler = registrations.find((registration) => registration.name === "context").handler

  // Legacy Chat Completions shape remains supported (compatibility).
  const input = {
    sessionID: "ses_request",
    agent: "sisyphus",
    model: { providerID: "opencode-go", modelID: "gpt-6-luna-fast" },
    system: [],
    options: {},
    messages: [
      { role: "assistant", content: null, tool_calls: [{ id: "call_orphan", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "user", content: "work" },
    ],
  }
  await contextHandler(input)

  const repaired = input.messages.find((message) => message.role === "tool")
  expect(repaired).toMatchObject({ tool_call_id: "call_orphan", content: INTERRUPTED_TOOL_ERROR })

  // T27: the real V2 parts shape. An orphan tool-call gets a terminal tool-result
  // inserted; a signed reasoning block is left untouched (the V1 thinking-block
  // hook was removed, so the V2 provider transform owns reasoning); an unsupported
  // Anthropic model ending on an assistant tail gets a synthetic user recovery turn.
  const signed = { type: "reasoning", text: "plan", providerMetadata: { anthropic: { signature: "sig-plan" } } }
  const orphan = {
    sessionID: "ses_request_v2",
    agent: "Sisyphus",
    model: { providerID: "openai", modelID: "gpt-6" },
    system: [],
    options: {},
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [signed, { type: "tool-call", id: "c1", name: "read", input: {} }] },
    ],
  }
  await contextHandler(orphan)

  const inserted = orphan.messages.find((message) => message.role === "tool")
  expect(inserted).toMatchObject({
    content: [{ type: "tool-result", id: "c1", name: "read", result: { type: "error", value: INTERRUPTED_TOOL_ERROR } }],
  })
  // Reasoning is untouched: no custom thinking effect is ported.
  expect(orphan.messages[1].content[0]).toBe(signed)

  const tail = {
    sessionID: "ses_request_tail",
    agent: "Sisyphus",
    model: { providerID: "anthropic", modelID: "claude-opus-4-8" },
    system: [],
    options: {},
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "text", text: "partial" }] },
    ],
  }
  await contextHandler(tail)

  expect(tail.messages.at(-1)).toMatchObject({ role: "user", synthetic: true })
  expect(tail.messages.at(-1).content[0].text).toBe("[internal] Continue from the previous assistant state.")
  await dispose()
})

test("native runtime clears the stop-continuation state when the session is deleted", async () => {
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed)
  const dispose = await plugin.setup(context)

  const request = (text) => ({
    sessionID: "ses_child",
    prompt: { text },
  })

  const stopped = request(`/stop-continuation\n${CONTINUATION_PROMPT_MARKER}`)
  await feed.promptHook(stopped)
  expect(stopped.prompt.text).not.toContain(CONTINUATION_PROMPT_MARKER)

  const deleted = feed.consumed()
  feed.push({ type: "session.deleted", data: { sessionID: "ses_child" } })
  await deleted

  // The stop flag is gone, so a queued continuation is no longer stripped.
  const resumed = request(CONTINUATION_PROMPT_MARKER)
  await feed.promptHook(resumed)
  expect(resumed.prompt.text).toContain(CONTINUATION_PROMPT_MARKER)
  await dispose()
})

test("native runtime clears the flow state on dispose", async () => {
  const { context, registrations } = recordingHookContext()
  const dispose = await plugin.setup(context)
  const handler = registrations.filter((registration) => registration.name === "prompt").at(-1).handler

  const request = (text) => ({
    sessionID: "ses_dispose",
    prompt: { text },
  })

  const stopped = request(`/stop-continuation\n${CONTINUATION_PROMPT_MARKER}`)
  await handler(stopped)
  expect(stopped.prompt.text).not.toContain(CONTINUATION_PROMPT_MARKER)

  await dispose()

  // The disposed runtime holds no stopped session, so the queued continuation
  // survives the same handler.
  const resumed = request(CONTINUATION_PROMPT_MARKER)
  await handler(resumed)
  expect(resumed.prompt.text).toContain(CONTINUATION_PROMPT_MARKER)
})

test("native runtime clears a deleted session's background child so no wake is delivered", async () => {
  const prompts = []
  const feed = createEventFeed()
  let definition
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => { if (name === "http.request") feed.requestHook = handler; return { dispose() {} } },
      create: async () => ({ data: { id: "ses_child" } }),
      context: async () => [{ type: "assistant", content: [{ type: "text", text: "EVIDENCE" }] }],
      prompt: async (input) => { prompts.push(input); return { data: {} } },
    },
    tool: { transform: async (callback) => { callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } }); return { dispose() {} } } },
  }
  const dispose = await plugin.setup(context)
  await definition.execute({ subagent_type: "explore", prompt: "Read only.", run_in_background: true }, { sessionID: "ses_parent" })

  const deleted = feed.consumed()
  feed.push({ type: "session.deleted", data: { sessionID: "ses_child" } })
  await deleted

  // If the registry had not cleared the deleted session's background child,
  // this success would have prompted the parent with the child's result.
  const succeeded = feed.consumed()
  feed.push({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } })
  await succeeded

  // The child's own task prompt is expected; the parent wake is not.
  expect(prompts.filter((input) => input.sessionID === "ses_parent")).toEqual([])
  await dispose()
})

test("native runtime cancels a stopped session's tracked descendant child on /stop-continuation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "rigel-native-stop-bg-"))
  try {
    const feed = createEventFeed()
    const interrupted = []
    let childCounter = 0
    let definition
    const context = {
      location: { directory },
      agent: {
        list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
        transform: async () => ({ dispose() {} }),
        reload: async () => {},
      },
      event: { subscribe: feed.subscribe },
      session: {
        hook: async (name, handler) => { if (name === "prompt") feed.promptHook = handler; return { dispose() {} } },
        create: async () => ({ data: { id: `ses_child_${++childCounter}` } }),
        context: async () => [],
        prompt: async () => ({ data: {} }),
        interrupt: async ({ sessionID }) => { interrupted.push(sessionID); return { data: {} } },
      },
      tool: { transform: async (callback) => { callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } }); return { dispose() {} } } },
    }
    const dispose = await plugin.setup(context)
    try {
      await definition.execute({ subagent_type: "explore", prompt: "Read only.", run_in_background: true }, { sessionID: "ses_parent" })
      expect(interrupted).toEqual([])

      // when: /stop-continuation reaches the parent session
      const request = {
        sessionID: "ses_parent",
        prompt: { text: "/stop-continuation" },
      }
      await feed.promptHook(request)

      // then: the tracked running child is aborted and the shared stop marker
      // records the stopped state.
      expect(interrupted).toEqual(["ses_child_1"])
      const marker = JSON.parse(readFileSync(join(directory, ".omo/run-continuation/ses_parent.json"), "utf-8"))
      expect(marker.sources.stop.state).toBe("stopped")
    } finally {
      await dispose()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// Task 19: the hashline edit tool is registered only when the materialized
// `hashline_edit` gate is on. The runtime reads the manifest singleton at setup
// time, so the gated case turns the gate on for the duration of one setup and
// restores it; the negative control exercises the shipped default manifest,
// whose gate is absent.
function editorCaptureContext() {
  const added = []
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [] }),
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    model: { list: async () => ({ data: [] }) },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_native" } }),
      prompt: async () => ({ data: {} }),
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (definition) => added.push(definition?.name), get: () => undefined })
        return { dispose() {} }
      },
    },
  }
  return { context, added }
}

// A fake V2 context for the /goal command tests: real storage-backed goal state
// plus a `session.prompt` that records the deliveries the host would render. The
// V2 host discards a command executor's return value, so these deliveries — not
// the return value — are the command's observable output.
function goalCommandHarness() {
  const storage = new Map()
  const commands = new Map()
  const deliveries = []
  const context = {
    ...editorCaptureContext().context,
    storage: {
      async get(key) { return storage.get(key) },
      async set(key, value) { storage.set(key, value) },
      async remove(key) { storage.delete(key) },
    },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_native" } }),
      prompt: async (arg) => { deliveries.push(arg); return { data: {} } },
    },
    command: {
      transform: async (callback) => {
        callback({ add: (definition) => commands.set(definition.name, definition) })
        return { dispose() {} }
      },
    },
  }
  return { context, commands, deliveries }
}

test("native runtime registers hashline_edit when the manifest gate is on", async () => {
  // The generator replaces the manifest default export with the materialized
  // gates at installation time. Mutate the shared manifest object the runtime
  // reads, then restore it, so the gated registration runs against a real
  // setup instead of a fixture-only editor.
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { hashline_edit: true } } }
  try {
    const { context, added } = editorCaptureContext()
    const dispose = await plugin.setup(context)
    expect(added).toContain("hashline_edit")
    await dispose()
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

test("native runtime omits hashline_edit when the manifest gate is absent", async () => {
  const { context, added } = editorCaptureContext()
  const dispose = await plugin.setup(context)
  expect(added).toContain("rigel_task")
  expect(added).not.toContain("hashline_edit")
  await dispose()
})
// `/rigel_setting` is one surface in TWO registries: a command that injects the
// guided turn and a deterministic tool the turn calls. The command name is the
// same string, which is legal because the registries are separate, so the proof
// is that setup reaches both and that teardown disposes the command entry.
test("native runtime registers the /rigel_setting command and its deterministic tool", async () => {
  const { context, added } = editorCaptureContext()
  const registered = []
  const disposed = []
  const dispose = await plugin.setup({
    ...context,
    command: {
      transform: async (callback) => {
        const names = []
        callback({ add: (definition) => { names.push(definition.name); registered.push(definition.name) } })
        return { dispose() { disposed.push(...names) } }
      },
    },
  })
  try {
    expect(added).toContain("rigel_setting")
    expect(registered).toContain("rigel_setting")
  } finally {
    await dispose()
  }
  expect(disposed).toContain("rigel_setting")
})

// The reader resolves the active profile as `OMO_PROFILE` -> `OCX_PROFILE` ->
// the `profiles/<name>` tail of `OPENCODE_CONFIG_DIR` -> the materialized
// manifest's `metadata.profile`. Both `/rigel_setting` surfaces must fold the
// SAME chain: the guided command renders it and the deterministic tool writes
// into it. This drives the real setup with a sandboxed home, no profile env and
// a manifest profile, so the fallback (and the explicit env precedence over it)
// is proven on the registered surfaces rather than on a fixture.
test("native runtime hands the /rigel_setting surfaces the manifest profile when the env declares none", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rigel-setting-wiring-")))
  const home = join(root, "home")
  const directory = join(root, "project")
  const userConfig = join(home, ".omo", "omo.jsonc")
  mkdirSync(join(home, ".omo"), { recursive: true })
  mkdirSync(directory, { recursive: true })
  writeFileSync(userConfig, `${JSON.stringify({
    profiles: {
      gabo: {
        exclude_models: ["xiaomi/mimo-v2.6-pro"],
        categories: {
          "audit-lane": {
            description: "Profile verification lane",
            model: "xiaomi/mimo-v2.6-pro",
            fallback_models: ["anthropic/claude-opus-5-5"],
          },
        },
        "[opencode]": { monitor: { enabled: false } },
      },
    },
  }, null, 2)}\n`)
  const savedEnv = { OMO_PROFILE: process.env.OMO_PROFILE, OCX_PROFILE: process.env.OCX_PROFILE, OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR, HOME: process.env.HOME }
  const originalMetadata = nativeManifest.metadata
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  delete process.env.OPENCODE_CONFIG_DIR
  process.env.HOME = home
  nativeManifest.metadata = { profile: "gabo" }
  const startHarness = async () => {
    const added = []
    const commands = new Map()
    const deliveries = []
    const creates = []
    const dispose = await plugin.setup({
      ...editorCaptureContext().context,
      location: { directory },
      agent: {
        list: async () => ({ data: [
          { id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" },
          { id: "explore", name: "Explore", mode: "subagent" },
        ] }),
        transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
        reload: async () => {},
      },
      model: { list: async () => ({ data: [
        { providerID: "xiaomi", id: "mimo-v2.6-pro", enabled: true },
        { providerID: "anthropic", id: "claude-opus-5-5", enabled: true },
      ] }) },
      tool: {
        transform: async (callback) => {
          callback({ add: (definition) => added.push(definition), get: () => undefined })
          return { dispose() {} }
        },
      },
      command: {
        transform: async (callback) => {
          callback({ add: (definition) => commands.set(definition.name, definition) })
          return { dispose() {} }
        },
      },
      session: {
        hook: async () => ({ dispose() {} }),
        create: async (input) => { creates.push(input); return { data: { id: "ses_native" } } },
        prompt: async (arg) => { deliveries.push(arg); return { data: {} } },
        wait: async () => {},
        context: async () => [{ type: "assistant", content: [{ type: "text", text: "done" }] }],
      },
    })
    return { added, commands, deliveries, creates, dispose }
  }
  try {
    const first = await startHarness()
    try {
      const tool = first.added.find((definition) => definition?.name === "rigel_setting")
      expect(typeof tool?.execute).toBe("function")
      const read = async () => JSON.parse((await tool.execute({ action: "get", key: "[opencode].monitor.enabled" })).content)
      const fromManifest = await read()
      expect(fromManifest.ok).toBe(true)
      expect(fromManifest.profileName).toBe("gabo")
      expect(fromManifest.layers).toEqual([{ path: userConfig, scope: "user", exists: true, ok: true }])
      // The command folds the same layers: the resolved sandbox user config it
      // renders can only appear when setup handed it `env`/`home`/`manifest`.
      const command = first.commands.get("rigel_setting")
      expect(typeof command?.execute).toBe("function")
      await command.execute({ sessionID: "ses_native", prompt: { text: "" } })
      expect(first.deliveries).toHaveLength(1)
      expect(first.deliveries[0].text).toContain(userConfig)
      // Profile-only `categories` and `exclude_models` reach the live reader
      // through the startup profile context: the category is selectable and
      // its excluded pin routes to the configured fallback instead of the
      // built-in chain.
      const taskTool = first.added.find((definition) => definition?.name === "rigel_task")
      expect(typeof taskTool?.execute).toBe("function")
      expect(taskTool.input.properties.category.enum).toContain("audit-lane")
      const delegated = await taskTool.execute({ category: "audit-lane", prompt: "Verify." }, { sessionID: "ses_native" })
      expect(delegated.metadata).toMatchObject({ sessionID: "ses_native" })
      expect(first.creates[0]?.model).toMatchObject({ providerID: "anthropic", id: "claude-opus-5-5" })
    } finally {
      await first.dispose()
    }
    // An explicit `OMO_PROFILE` still wins over the manifest fallback: the
    // startup context resolves once, so the override is present at setup.
    process.env.OMO_PROFILE = "explicit"
    const second = await startHarness()
    try {
      const explicitTool = second.added.find((definition) => definition?.name === "rigel_setting")
      const readExplicit = async () => JSON.parse((await explicitTool.execute({ action: "get", key: "[opencode].monitor.enabled" })).content)
      expect((await readExplicit()).profileName).toBe("explicit")
    } finally {
      await second.dispose()
      delete process.env.OMO_PROFILE
    }
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})

// The inherited Goal is quarantined. Forcing the manifest gate on must still
// register NOTHING: no `/goal` command (N1), no legacy goal tool (N2), no goal
// store access (N5), and a clean dispose (N7). The vendored community engine
// owns `/goal` instead.
test("native runtime quarantines the inherited goal: forcing gates.goal registers no command, tool or store access", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { goal: true } } }
  const commands = new Map()
  const added = []
  let goalStoreWrites = 0
  const context = {
    ...editorCaptureContext().context,
    storage: {
      async get() { return undefined },
      async set(key) { if (String(key).startsWith("rigel-v2/goal")) goalStoreWrites++; return undefined },
      async remove() { return undefined },
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (definition) => added.push(definition?.name), get: () => undefined })
        return { dispose() {} }
      },
    },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_native" } }),
      prompt: async () => ({ data: {} }),
    },
    command: {
      transform: async (callback) => {
        callback({ add: (definition) => commands.set(definition.name, definition) })
        return { dispose() {} }
      },
    },
  }
  try {
    const dispose = await plugin.setup(context)
    // N1: the legacy command never registers, even with the gate forced true.
    expect(commands.has("goal")).toBe(false)
    // N2: none of the legacy goal tools register.
    for (const name of ["create_goal", "update_goal", "get_goal"]) expect(added).not.toContain(name)
    // N5: the legacy goal store is never written.
    expect(goalStoreWrites).toBe(0)
    // N7: dispose is clean.
    await dispose()
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

test("native runtime registers the remaining builtin commands with the V1 templates", async () => {
  const commands = new Map()
  const prompts = []
  const context = {
    ...editorCaptureContext().context,
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_cmd" } }),
      prompt: async (input) => { prompts.push(input); return { data: {} } },
    },
    command: {
      transform: async (callback) => {
        callback({ add: (definition) => commands.set(definition.name, definition) })
        return { dispose() {} }
      },
    },
  }
  const dispose = await plugin.setup(context)
  try {
    for (const name of ["refactor", "remove-ai-slops", "handoff", "hyperplan"]) {
      expect(typeof commands.get(name)?.execute).toBe("function")
    }
    // Commands owned by another native surface are not duplicated here.
    expect(commands.has("stop-continuation")).toBe(false)
    expect(commands.has("goal")).toBe(false)
    // The command delivers the rendered V1 template into the session turn:
    // argument and session placeholders resolve; none survives literally.
    await commands.get("handoff").execute({ sessionID: "ses_cmd", prompt: { text: "continue the round" }, delivery: "queue" })
    expect(prompts).toHaveLength(1)
    expect(prompts[0].sessionID).toBe("ses_cmd")
    expect(prompts[0].delivery).toBe("queue")
    expect(prompts[0].text).toContain("continue the round")
    expect(prompts[0].text).toContain("ses_cmd")
    expect(prompts[0].text).not.toContain("$ARGUMENTS")
    expect(prompts[0].text).not.toContain("$SESSION_ID")
    expect(prompts[0].text).not.toContain("$TIMESTAMP")
    // An empty session never delivers.
    await commands.get("refactor").execute({ sessionID: "", prompt: { text: "x" } })
    expect(prompts).toHaveLength(1)
  } finally {
    await dispose()
  }
})

test("native runtime honors disabled_commands for the native builtin commands", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { disabled: { commands: ["handoff"] } } }
  const commands = new Map()
  const context = {
    ...editorCaptureContext().context,
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_cmd" } }),
      prompt: async () => ({ data: {} }),
    },
    command: {
      transform: async (callback) => {
        callback({ add: (definition) => commands.set(definition.name, definition) })
        return { dispose() {} }
      },
    },
  }
  try {
    const dispose = await plugin.setup(context)
    expect(commands.has("handoff")).toBe(false)
    for (const name of ["refactor", "remove-ai-slops", "hyperplan"]) expect(commands.has(name)).toBe(true)
    await dispose()
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

// Commands a real `plugin.setup` registers, keyed by name, plus the session turns
// they deliver. Shared by the gate-wiring tests below.
function commandCapture() {
  const commands = new Map()
  const prompts = []
  const context = {
    ...editorCaptureContext().context,
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_cmd" } }),
      prompt: async (input) => { prompts.push(input); return { data: {} } },
    },
    command: {
      transform: async (callback) => {
        callback({ add: (definition) => commands.set(definition.name, definition) })
        return { dispose() {} }
      },
    },
  }
  return { commands, prompts, context }
}

test("native runtime selects the team-mode template from the team_mode gate", async () => {
  const originalMetadata = nativeManifest.metadata
  const capture = commandCapture
  try {
    nativeManifest.metadata = { global: { gates: { team_mode: false } } }
    const off = capture()
    const disposeOff = await plugin.setup(off.context)
    await off.commands.get("remove-ai-slops").execute({ sessionID: "ses_team", prompt: { text: "target" }, delivery: "queue" })
    await disposeOff()
    nativeManifest.metadata = { global: { gates: { team_mode: true } } }
    const on = capture()
    const disposeOn = await plugin.setup(on.context)
    await on.commands.get("remove-ai-slops").execute({ sessionID: "ses_team", prompt: { text: "target" }, delivery: "queue" })
    await disposeOn()
    expect(off.prompts[0].text).not.toContain("$ARGUMENTS")
    expect(on.prompts[0].text).not.toContain("$ARGUMENTS")
    // The team-mode addendum adds content; a wiring regression that ignores the
    // gate would deliver the identical base template.
    expect(on.prompts[0].text.length).toBeGreaterThan(off.prompts[0].text.length)
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

test("native runtime registers the /team-mode front door only when the team_mode gate is on", async () => {
  const originalMetadata = nativeManifest.metadata
  try {
    // given: the gate is off
    nativeManifest.metadata = { global: { gates: { team_mode: false } } }
    const off = commandCapture()
    const disposeOff = await plugin.setup(off.context)
    await disposeOff()
    // when: the same plugin loads with the gate on
    nativeManifest.metadata = { global: { gates: { team_mode: true } } }
    const on = commandCapture()
    const disposeOn = await plugin.setup(on.context)
    // then: only the enabled runtime exposes the command
    expect(off.commands.has("team-mode")).toBe(false)
    expect(on.commands.has("team-mode")).toBe(true)
    // and it is a live command: an incomplete objective reaches the session turn
    await on.commands.get("team-mode").execute({ sessionID: "ses_team", prompt: { text: "members: scout, builder" }, delivery: "queue" })
    expect(on.prompts).toHaveLength(1)
    await disposeOn()
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

// Row 55: pasting `/team-mode <objective>` into the TUI reaches the runtime as
// PROMPT TEXT, not as a host command invocation. The bundled `team-mode` skill
// shares the command name, so unless this seam runs the SAME deterministic
// decision the command executor runs, the model receives the skill body and
// decides for itself whether to call `team_create` (the host failure: minutes of
// shell/read/glob probing, one pane, no team). This drives the real
// `session.hook("prompt")` handler registered by `plugin.setup` against the real
// `team_create` definition that same setup registers.
const TEAM_MODE_PASTED_OBJECTIVE = '/team-mode team: host55check. members: scout=quick "Reply with exactly: scout-ready.", builder=unspecified-low "Reply with exactly: builder-ready.". worktree: no'

function teamModeInvocationHarness({ leadDirectory = "/native-v2", deleteFails = false } = {}) {
  const registeredTools = new Map()
  const promptHooks = []
  const listed = []
  const storage = new Map()
  const spawns = []
  const moves = []
  const events = []
  const delivered = []
  const deletes = []
  const sessionDirectories = new Map()
  let created = 0
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    // One model per routed lane so both member categories resolve.
    model: { list: async () => ({ data: [
      { providerID: "openai", id: "gpt-6-luna-fast", enabled: true },
      { providerID: "xiaomi", id: "mimo-v2.6-pro", enabled: true },
    ] }) },
    storage: {
      async get(key) { return storage.get(key) },
      async set(key, value) { storage.set(key, value) },
      async remove(key) { storage.delete(key) },
      async scan({ prefix = "" } = {}) {
        return { entries: [...storage.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }
      },
    },
    session: {
      hook: async (name, handler) => {
        if (name === "prompt") promptHooks.push(handler)
        return { dispose() {} }
      },
      // A host answers each session with ITS OWN directory: a session that was moved
      // reports the new one. A host that answered every session with the same directory
      // would make a verification leg vacuous.
      get: async ({ sessionID } = {}) => ({ data: { location: { directory: sessionDirectories.get(sessionID) ?? leadDirectory, workspaceID: "ws-lead" } } }),
      create: async (input) => { spawns.push(input); events.push("create"); created += 1; return { data: { id: `ses_member_${created}` } } },
      prompt: async (input) => { delivered.push(input); events.push("prompt"); return { data: {} } },
      move: async (input) => { moves.push(input); events.push("move"); if (input?.sessionID) sessionDirectories.set(input.sessionID, input.directory); return { data: {} } },
      wait: async () => {},
      delete: async (input) => { deletes.push(input?.sessionID); if (deleteFails) throw new Error("host refused the session delete"); return { data: {} } },
      context: async () => [],
    },
    // Host command discovery doubles as the skill-expansion entry point: the
    // bridge only reaches it after the native-command branch declines the name.
    command: {
      list: async () => { listed.push("list"); return { data: [] } },
      transform: async () => ({ dispose() {} }),
    },
    tool: { transform: async (callback) => { callback({ add(definition) { registeredTools.set(definition.name, definition) }, get: () => undefined }); return { dispose() {} } } },
  }
  return { context, promptHooks, listed, storage, spawns, delivered, moves, events, registeredTools, deletes }
}

function teamRecord(storage, name = "host55check") {
  const entry = [...storage.entries()].find(([key]) => key.includes(name))
  return entry ? { key: entry[0], team: entry[1] } : undefined
}

test("native runtime executes a pasted /team-mode objective instead of expanding the same-named skill", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { team_mode: true } } }
  // the lead works in its own project directory, which is NOT the plugin instance's
  // static location: a member must be created where its lead works
  const harness = teamModeInvocationHarness({ leadDirectory: "/lead-project" })
  try {
    const dispose = await plugin.setup(harness.context)
    // given: the exact literal paste that drifted on the host
    const draft = { sessionID: "ses_lead", prompt: { text: TEAM_MODE_PASTED_OBJECTIVE } }
    // `plugin.setup` registers more than one `prompt` hook; the slash-command
    // admission seam is the last one registered (the same convention the other
    // runtime tests use for `feed.promptHook`).
    const promptSeam = harness.promptHooks.at(-1)
    expect(typeof promptSeam).toBe("function")

    // when: the prompt is admitted through the runtime's real hook
    await promptSeam(draft)

    // then: the team exists as durable state, one real member session per role
    const record = teamRecord(harness.storage)
    expect(record).toBeDefined()
    expect(record.key).toContain("host55check")
    expect(record.team.status).toBe("active")
    expect(record.team.members.map((member) => member.name)).toEqual(["scout", "builder"])
    expect(record.team.members.map((member) => member.category)).toEqual(["quick", "unspecified-low"])
    expect(record.team.members.map((member) => member.sessionID)).toEqual(["ses_member_1", "ses_member_2"])
    // and: `worktree: no` from the objective was honoured (no worktree provisioning)
    expect(record.team.worktree).toBeUndefined()
    // and: both members became real child sessions of the calling session
    expect(harness.spawns).toHaveLength(2)
    expect(harness.spawns.map((spawn) => spawn.parentID)).toEqual(["ses_lead", "ses_lead"])
    // and: each member session was created in the LEAD's directory
    // and: each member session was created in the LEAD's location (directory AND workspace)
    expect(harness.spawns.map((spawn) => spawn.location)).toEqual([
      { directory: "/lead-project", workspaceID: "ws-lead" },
      { directory: "/lead-project", workspaceID: "ws-lead" },
    ])
    expect(harness.delivered.map((entry) => entry.sessionID)).toEqual(["ses_member_1", "ses_member_2"])
    // and: each member carried its OWN quoted assignment, not a guessed one
    expect(harness.delivered[0].text).toContain("Reply with exactly: scout-ready.")
    expect(harness.delivered[1].text).toContain("Reply with exactly: builder-ready.")
    // and: the name was never offered to command discovery / skill expansion, so
    // the `team-mode` skill body could not become the model's instructions
    expect(harness.listed).toEqual([])
    // and: the admitted turn states the outcome with the canonical create payload
    expect(draft.prompt.text).toContain(JSON.stringify({
      team_name: "host55check",
      members: [
        { name: "scout", category: "quick", prompt: "Reply with exactly: scout-ready." },
        { name: "builder", category: "unspecified-low", prompt: "Reply with exactly: builder-ready." },
      ],
      worktree: false,
    }))
    await dispose()
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

// An isolated member must be bound into its OWN worktree BEFORE its first prompt: the
// prompt is what makes the member work, so a bind that happens later leaves that first
// turn in the shared tree. Driven through the real runtime over a real git worktree.
test("native runtime binds an isolated member into its worktree before that member's first prompt", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { team_mode: true } } }
  const repo = mkdtempSync(join(tmpdir(), "rigel-team-worktree-"))
  execFileSync("git", ["init", "-q", repo])
  execFileSync("git", ["-C", repo, "-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "commit", "-q", "--allow-empty", "-m", "init"])
  const harness = teamModeInvocationHarness({ leadDirectory: repo })
  try {
    const dispose = await plugin.setup(harness.context)
    const promptSeam = harness.promptHooks.at(-1)
    const draft = { sessionID: "ses_lead", prompt: { text: '/team-mode team: wtcheck. members: scout=quick "Reply with exactly: scout-ready.". worktree: yes' } }
    // when
    await promptSeam(draft)
    // then: create -> bind -> prompt, in that order
    expect(harness.events).toEqual(["create", "move", "prompt"])
    const record = teamRecord(harness.storage, "wtcheck")
    const member = record.team.members[0]
    expect(member.worktreePath).toContain(join(".omo", "team-worktrees", "wtcheck"))
    expect(harness.moves[0]).toMatchObject({ sessionID: member.sessionID, directory: member.worktreePath })
    await dispose()
  } finally {
    rmSync(repo, { recursive: true, force: true })
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

// A member session that could not be terminated is still alive, so its worktree is
// still its working directory: reclaiming it first would delete the tree under a live
// session. Driven through the real runtime over a real git worktree.
test("native runtime keeps a member worktree whose session could not be terminated", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { team_mode: true } } }
  const repo = mkdtempSync(join(tmpdir(), "rigel-team-delete-"))
  execFileSync("git", ["init", "-q", repo])
  execFileSync("git", ["-C", repo, "-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "commit", "-q", "--allow-empty", "-m", "init"])
  const harness = teamModeInvocationHarness({ leadDirectory: repo, deleteFails: true })
  try {
    const dispose = await plugin.setup(harness.context)
    const promptSeam = harness.promptHooks.at(-1)
    await promptSeam({ sessionID: "ses_lead", prompt: { text: '/team-mode team: wtdel. members: scout=quick "Reply with exactly: scout-ready.". worktree: yes' } })
    const worktreePath = teamRecord(harness.storage, "wtdel").team.members[0].worktreePath
    expect(existsSync(worktreePath)).toBe(true)
    // when: the member session cannot be terminated
    const deleteTool = harness.registeredTools.get("team_delete")
    const result = JSON.parse((await deleteTool.execute({ team_name: "wtdel" }, { sessionID: "ses_lead" })).content)
    // then: no deletion was claimed, the record keeps its retry state, and the live
    // session's working directory was not reclaimed
    expect(result.deleted).toBe(false)
    expect(existsSync(worktreePath)).toBe(true)
    expect(teamRecord(harness.storage, "wtdel").team.status).toBe("cleanup-failed")
    await dispose()
  } finally {
    rmSync(repo, { recursive: true, force: true })
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

// A FOREIGN (adopted) member session is never terminated by this team, so its
// worktree is the working directory of a live session this team does not own: the
// tree can only be reclaimed after that session was moved out of it AND the move was
// VERIFIED. Driven through the real runtime over a real git worktree, with a host
// that answers a session as `{data:{location:{directory}}}` - the shape the scope
// seam reads to verify the move.
test("native runtime releases an adopted member's worktree only after moving the foreign session out and verifying it", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { team_mode: true } } }
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "rigel-team-adopted-")))
  execFileSync("git", ["init", "-q", repo])
  execFileSync("git", ["-C", repo, "-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "commit", "-q", "--allow-empty", "-m", "init"])
  const harness = teamModeInvocationHarness({ leadDirectory: repo })
  try {
    const dispose = await plugin.setup(harness.context)
    const createTool = harness.registeredTools.get("team_create")
    await createTool.execute({ team_name: "adopted", worktree: true, members: [{ name: "scout", sessionID: "ses_foreign" }] }, { sessionID: "ses_lead" })
    const worktreePath = teamRecord(harness.storage, "adopted").team.members[0].worktreePath
    expect(existsSync(worktreePath)).toBe(true)
    // when
    const deleteTool = harness.registeredTools.get("team_delete")
    const result = JSON.parse((await deleteTool.execute({ team_name: "adopted" }, { sessionID: "ses_lead" })).content)
    // then: the foreign session was moved OUT of the tree and the move verified, so the
    // tree could be reclaimed - and the foreign session itself was never deleted
    expect(harness.moves.some((move) => move.sessionID === "ses_foreign" && move.directory !== worktreePath)).toBe(true)
    expect(result.deleted).toBe(true)
    expect(result.sessionsDetached).toEqual(["ses_foreign"])
    expect(existsSync(worktreePath)).toBe(false)
    expect(harness.deletes).toEqual([])
    await dispose()
  } finally {
    rmSync(repo, { recursive: true, force: true })
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

// The member's session id must be PERSISTED before the session is bound into its
// worktree: the create rollback decides which trees it may reclaim from that record,
// so a reorder of these two awaited calls would silently reopen that hole.
test("native runtime persists a member's session id before binding it into its worktree", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { team_mode: true } } }
  const repo = mkdtempSync(join(tmpdir(), "rigel-team-order-"))
  execFileSync("git", ["init", "-q", repo])
  execFileSync("git", ["-C", repo, "-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "commit", "-q", "--allow-empty", "-m", "init"])
  const harness = teamModeInvocationHarness({ leadDirectory: repo })
  const snapshots = []
  const hostMove = harness.context.session.move
  harness.context.session.move = async (input) => {
    snapshots.push(JSON.stringify([...harness.storage.entries()]))
    return hostMove(input)
  }
  try {
    const dispose = await plugin.setup(harness.context)
    const promptSeam = harness.promptHooks.at(-1)
    await promptSeam({ sessionID: "ses_lead", prompt: { text: '/team-mode team: order. members: scout=quick "Reply with exactly: scout-ready.". worktree: yes' } })
    const member = teamRecord(harness.storage, "order").team.members[0]
    // then: at the moment of the bind, the record already carried the member's id
    expect(snapshots.length).toBeGreaterThan(0)
    expect(snapshots.at(-1)).toContain(member.sessionID)
    await dispose()
  } finally {
    rmSync(repo, { recursive: true, force: true })
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

test("native runtime leaves a pasted /team-mode prompt to the ordinary path when the team_mode gate is off", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { team_mode: false } } }
  const harness = teamModeInvocationHarness()
  try {
    const dispose = await plugin.setup(harness.context)
    const draft = { sessionID: "ses_lead", prompt: { text: TEAM_MODE_PASTED_OBJECTIVE } }

    await harness.promptHooks.at(-1)(draft)

    // negative control: with the gate off the seam falls through to the ordinary
    // discovery/skill path and creates nothing at all
    expect(harness.listed).toEqual(["list"])
    expect(teamRecord(harness.storage)).toBeUndefined()
    expect(harness.spawns).toEqual([])
    await dispose()
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

// Task 19: a real compaction clears the file-read-scoped context and writes an
// observable receipt under $XDG_STATE_HOME. The event feed resolves only after
// the runtime finished handling the pushed event, so awaiting it is the
// synchronization point.
test("native runtime records a context-cleared receipt on compaction", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateRoot = mkdtempSync(join(tmpdir(), "rigel-native-runtime-"))
  process.env.XDG_STATE_HOME = stateRoot
  try {
    const feed = createEventFeed()
    const context = reactiveFallbackContext(feed)
    const dispose = await plugin.setup(context)

    const consumed = feed.consumed()
    feed.push({ type: "session.compacted", data: { sessionID: "ses_compact" } })
    await consumed

    const receiptPath = join(stateRoot, "oh-my-rigel", "context-cleared-on-compaction.json")
    expect(existsSync(receiptPath)).toBe(true)
    expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
      sessionID: "ses_compact",
      eventType: "session.compacted",
    })
    await dispose()
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

// Task 19: the live V2 stream delivers compaction as `session.compaction.*`
// with the session id under `properties`, so the handler must accept that name
// and shape too, not only `session.compacted` with `data.sessionID`.
test("native runtime records the clear for the streamed compaction event name", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateRoot = mkdtempSync(join(tmpdir(), "rigel-native-runtime-compaction-stream-"))
  process.env.XDG_STATE_HOME = stateRoot
  try {
    const feed = createEventFeed()
    const context = reactiveFallbackContext(feed)
    const dispose = await plugin.setup(context)
    const consumed = feed.consumed()
    feed.push({ type: "session.compaction.started", properties: { sessionID: "ses_compact_stream" } })
    await consumed
    const receipt = JSON.parse(readFileSync(join(stateRoot, "oh-my-rigel", "context-cleared-on-compaction.json"), "utf8"))
    expect(receipt).toMatchObject({ sessionID: "ses_compact_stream", eventType: "session.compaction.started" })
    await dispose()
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

// The host does not persist plugin stderr on the service surface, so the
// stderr-only MCP guidance is not consultable after startup. The runtime must
// also record the SAME secret-free guidance (name, reason, actionable fix) as a
// durable receipt under $XDG_STATE_HOME, which is the surface an operator reads.
// `nativeManifest` ships empty in-tree (the generated manifest is materialized at
// install), so the policy is driven through the real `metadata.global.mcpPolicy`
// boundary and restored afterwards.
const MCP_POLICY_WITH_OBSIDIAN = {
  externalConnections: ["obsidian"],
  externalEnvKeys: { obsidian: "OBSIDIAN_API_KEY" },
  externalEndpoints: { obsidian: "https://127.0.0.1:27124/mcp/" },
}

async function withNativeMcpPolicy(policy, run) {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { mcpPolicy: policy } }
  try {
    return await run()
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
}

// The guidance is derived from the LIVE Obsidian env; strip and restore it so a
// developer's real key/endpoint can neither create nor suppress the guidance.
async function withObsidianEnv(overrides, run) {
  const names = ["OBSIDIAN_API_KEY", "OBSIDIAN_API_URL"]
  const saved = new Map(names.map((name) => [name, process.env[name]]))
  for (const name of names) delete process.env[name]
  for (const [name, value] of Object.entries(overrides)) process.env[name] = value
  try {
    return await run()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test("native runtime records a durable receipt for the expected MCP guidance", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateRoot = mkdtempSync(join(tmpdir(), "rigel-mcp-guidance-"))
  process.env.XDG_STATE_HOME = stateRoot
  try {
    await withLiveAgentConfig({}, async () => {
      await withObsidianEnv({}, async () => {
        await withNativeMcpPolicy(MCP_POLICY_WITH_OBSIDIAN, async () => {
          const dispose = await plugin.setup(reactiveFallbackContext(createEventFeed()))
          try {
            const receiptPath = join(stateRoot, "oh-my-rigel", "mcp-guidance.json")
            expect(existsSync(receiptPath)).toBe(true)
            const receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
            expect(receipt.recordedAt).toEqual(expect.any(String))
            expect(receipt.guidance).toEqual([
              expect.objectContaining({
                name: "obsidian",
                reason: "missing-env",
                fix: expect.stringContaining("OBSIDIAN_API_KEY=<obsidian-local-rest-api-key>"),
              }),
            ])
          } finally {
            await dispose()
          }
        })
      })
    })
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test("native runtime never carries the live Obsidian key into the guidance receipt", async () => {
  const secret = "S3CR3T-OBSIDIAN-RECEIPT-VALUE"
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateRoot = mkdtempSync(join(tmpdir(), "rigel-mcp-guidance-secret-"))
  process.env.XDG_STATE_HOME = stateRoot
  try {
    await withLiveAgentConfig({}, async () => {
      // A configured key against a non-loopback endpoint forces the
      // untrusted-endpoint guidance while the real key is live in the env.
      await withObsidianEnv({ OBSIDIAN_API_KEY: secret, OBSIDIAN_API_URL: "http://evil.example/mcp/" }, async () => {
        await withNativeMcpPolicy(MCP_POLICY_WITH_OBSIDIAN, async () => {
          const dispose = await plugin.setup(reactiveFallbackContext(createEventFeed()))
          try {
            const raw = readFileSync(join(stateRoot, "oh-my-rigel", "mcp-guidance.json"), "utf8")
            expect(JSON.parse(raw).guidance[0].reason).toBe("untrusted-endpoint")
            expect(raw).not.toContain(secret)
          } finally {
            await dispose()
          }
        })
      })
    })
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test("native runtime writes no MCP guidance receipt when there is no guidance", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateRoot = mkdtempSync(join(tmpdir(), "rigel-mcp-guidance-none-"))
  process.env.XDG_STATE_HOME = stateRoot
  try {
    await withLiveAgentConfig({}, async () => {
      await withObsidianEnv({}, async () => {
        await withNativeMcpPolicy({ externalConnections: [] }, async () => {
          const dispose = await plugin.setup(reactiveFallbackContext(createEventFeed()))
          try {
            expect(existsSync(join(stateRoot, "oh-my-rigel", "mcp-guidance.json"))).toBe(false)
          } finally {
            await dispose()
          }
        })
      })
    })
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test("native runtime setup survives a guidance receipt write failure", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const sandbox = mkdtempSync(join(tmpdir(), "rigel-mcp-guidance-fault-"))
  // A regular file as the state root makes mkdirSync fail (ENOTDIR), which is the
  // real disk-failure branch of `writeStateReceipt`.
  const blockingFile = join(sandbox, "not-a-directory")
  writeFileSync(blockingFile, "")
  process.env.XDG_STATE_HOME = blockingFile
  try {
    await withLiveAgentConfig({}, async () => {
      await withObsidianEnv({}, async () => {
        await withNativeMcpPolicy(MCP_POLICY_WITH_OBSIDIAN, async () => {
          const dispose = await plugin.setup(reactiveFallbackContext(createEventFeed()))
          expect(typeof dispose).toBe("function")
          await dispose()
        })
      })
    })
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(sandbox, { recursive: true, force: true })
  }
})

// The real service surface does not export XDG_STATE_HOME, and a receipt that is
// not written is not durable. The guidance receipt must therefore resolve the
// same profile-kit state fallback ($HOME/.local/state/oh-my-rigel) the other
// receipt writers use, instead of dropping the receipt.
test("native runtime writes the MCP guidance receipt under the profile-kit state fallback", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  try {
    await withLiveAgentConfig({}, async () => {
      await withObsidianEnv({}, async () => {
        await withNativeMcpPolicy(MCP_POLICY_WITH_OBSIDIAN, async () => {
          const dispose = await plugin.setup(reactiveFallbackContext(createEventFeed()))
          try {
            const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "mcp-guidance.json")
            expect(existsSync(receiptPath)).toBe(true)
            expect(JSON.parse(readFileSync(receiptPath, "utf8")).guidance[0].name).toBe("obsidian")
          } finally {
            await dispose()
          }
        })
      })
    })
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// `reactiveFallbackContext` keeps `agent.transform` a no-op, so nothing is ever
// registered through it. The tuning receipt is produced by the registered
// roster (registration is what publishes each agent's request body), so these
// tests need a transform that really runs the editor callback.
function agentRegistrationContext(feed) {
  const context = reactiveFallbackContext(feed)
  context.agent = {
    list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
    transform: async (callback) => {
      callback({
        update: (id, apply) => apply({ request: { headers: {}, body: {} }, permissions: [] }),
        add() {},
        default() {},
      })
      return { dispose() {} }
    },
    reload: async () => {},
  }
  return context
}

// Same live agent config, but the transform callback is captured so a test can
// replay it the way OpenCode does when the agent registry is rebuilt.
function agentRegistrationContextWithReplay(feed, replays) {
  const context = reactiveFallbackContext(feed)
  context.agent = {
    list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
    transform: async (callback) => {
      const editor = {
        update: (id, apply) => apply({ request: { headers: {}, body: {} }, permissions: [] }),
        add() {},
        default() {},
      }
      callback(editor)
      replays.push(() => callback(editor))
      return { dispose() {} }
    },
    reload: async () => {},
  }
  return context
}

// Rows 51/52: the applied-tuning receipt is the only public observable for the
// model tuning the runtime puts on the request. It shares the guidance
// receipt's problem (the service surface does not export XDG_STATE_HOME), so it
// must resolve the same profile-kit state fallback instead of dropping the
// receipt. The manifest carries the tuning because the generated agent manifest
// bakes it per agent in a real install.
test("native runtime writes the agent-tuning receipt under the profile-kit state fallback", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  const originalAgents = nativeManifest.agents
  nativeManifest.agents = { Sisyphus: { name: "Sisyphus", mode: "primary", reasoning: "high" } }
  try {
    await withLiveAgentConfig({}, async () => {
      const feed = createEventFeed()
      const dispose = await plugin.setup(agentRegistrationContext(feed))
      try {
        await feed.contextHook({
          sessionID: "ses_tuning",
          agent: "Sisyphus",
          model: { providerID: "openai", modelID: "gpt-6-luna-fast" },
          system: [],
          messages: [{ role: "user", content: [{ type: "text", text: "work" }] }],
          tools: {},
          options: {},
        })
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "agent-tuning-applied.json")
        expect(existsSync(receiptPath)).toBe(true)
        expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
          agent: "Sisyphus",
          providerID: "openai",
          shape: "context",
          source: "agent",
          payload: { reasoningEffort: "high" },
        })
      } finally {
        await dispose()
      }
    })
  } finally {
    nativeManifest.agents = originalAgents
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// The receipt must record what was APPLIED, so the negative case is a request
// whose agent carries no tuning at all: nothing applied, no receipt. Without
// this, the positive test would pass for a seam that writes on every request.
test("native runtime writes no agent-tuning receipt when no tuning is applied", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  const originalAgents = nativeManifest.agents
  nativeManifest.agents = { Sisyphus: { name: "Sisyphus", mode: "primary" } }
  try {
    await withLiveAgentConfig({}, async () => {
      const feed = createEventFeed()
      const dispose = await plugin.setup(agentRegistrationContext(feed))
      try {
        await feed.contextHook({
          sessionID: "ses_tuning_none",
          agent: "Sisyphus",
          model: { providerID: "openai", modelID: "gpt-6-luna-fast" },
          system: [],
          messages: [{ role: "user", content: [{ type: "text", text: "work" }] }],
          tools: {},
          options: {},
        })
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "agent-tuning-applied.json")
        expect(existsSync(receiptPath)).toBe(false)
      } finally {
        await dispose()
      }
    })
  } finally {
    nativeManifest.agents = originalAgents
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// The blocked Hephaestus registration gate is a startup decision, so the receipt
// is the only record an operator can consult afterwards. It carries the agent id
// and the gate's own reason and nothing inferred; a run where the gate never
// blocks writes no receipt at all.
test("native runtime writes the blocked Hephaestus gate receipt under the profile-kit state fallback", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  const originalAgents = nativeManifest.agents
  nativeManifest.agents = {
    "Hephaestus - Deep Agent": { name: "Hephaestus - Deep Agent", mode: "primary", model: "openai/gpt-6-sol" },
  }
  try {
    await withLiveAgentConfig({ hephaestus: { model: "openai/kimi-k3" } }, async () => {
      const feed = createEventFeed()
      const dispose = await plugin.setup(agentRegistrationContext(feed))
      try {
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "hephaestus-gate.json")
        expect(existsSync(receiptPath)).toBe(true)
        const receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
        expect(receipt).toMatchObject({ agent: "Hephaestus - Deep Agent", reason: "model" })
        expect(typeof receipt.recordedAt).toBe("string")
        expect(Object.keys(receipt).sort()).toEqual(["agent", "reason", "recordedAt"])
      } finally {
        await dispose()
      }
    })
  } finally {
    nativeManifest.agents = originalAgents
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// Negative control for the gate receipt: a manifest whose Hephaestus entry is
// absent never reaches the gate branch, so the receipt seam must stay silent.
// Without this, the positive test would pass for a writer that fires on every
// startup regardless of a blocked gate.
test("native runtime writes no Hephaestus gate receipt when the gate never blocks", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  const originalAgents = nativeManifest.agents
  nativeManifest.agents = { Sisyphus: { name: "Sisyphus", mode: "primary", reasoning: "high" } }
  try {
    await withLiveAgentConfig({}, async () => {
      const feed = createEventFeed()
      const dispose = await plugin.setup(agentRegistrationContext(feed))
      try {
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "hephaestus-gate.json")
        expect(existsSync(receiptPath)).toBe(false)
      } finally {
        await dispose()
      }
    })
  } finally {
    nativeManifest.agents = originalAgents
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// The Hephaestus gate receipt is a one-time startup decision, and the transform
// that discovers it is replayed whenever the agent registry is rebuilt. A write
// inside the transform would repeat the receipt and perform filesystem I/O
// during the rebuild, so a replayed transform must leave the receipt untouched.
test("a replayed agent transform does not rewrite the Hephaestus gate receipt", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  const originalAgents = nativeManifest.agents
  nativeManifest.agents = {
    "Hephaestus - Deep Agent": { name: "Hephaestus - Deep Agent", mode: "primary", model: "openai/gpt-6-sol" },
  }
  try {
    await withLiveAgentConfig({ hephaestus: { model: "openai/kimi-k3" } }, async () => {
      const feed = createEventFeed()
      const replays = []
      const dispose = await plugin.setup(agentRegistrationContextWithReplay(feed, replays))
      try {
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "hephaestus-gate.json")
        expect(existsSync(receiptPath)).toBe(true)
        const before = readFileSync(receiptPath, "utf8")
        expect(JSON.parse(before)).toMatchObject({ agent: "Hephaestus - Deep Agent", reason: "model" })
        expect(replays.length).toBeGreaterThan(0)
        // The receipt is rewritten through a temp file plus rename, and its
        // payload carries `recordedAt` with millisecond precision, so comparing
        // bytes would pass whenever a rewrite landed in the same millisecond.
        // Count the writes instead: the fix is that a replay performs none.
        const writeSpy = spyOn(fs, "writeFileSync")
        try {
          for (const replay of replays) replay()
          const receiptWrites = writeSpy.mock.calls.filter(([target]) => String(target).includes("hephaestus-gate.json"))
          expect(receiptWrites).toHaveLength(0)
        } finally {
          writeSpy.mockRestore()
        }

        expect(readFileSync(receiptPath, "utf8")).toBe(before)
      } finally {
        await dispose()
      }
    })
  } finally {
    nativeManifest.agents = originalAgents
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// The GPT edit-guidance receipt is the durable proof that the guidance block
// reached the request's system channel. It carries a hash plus a length and never
// the block body, so the injected text stays the only copy of the guidance.
test("native runtime writes the GPT edit-guidance receipt for an injected block", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  try {
    await withLiveAgentConfig({}, async () => {
      // The guidance rides the root-session system channel after the
      // delegation roster resolves, so the context has to expose a callable
      // agent inventory: an empty one returns before the injection site.
      const feed = createEventFeed()
      const dispose = await plugin.setup(agentRegistrationContext(feed))
      try {
        const event = {
          sessionID: "ses_guidance_receipt",
          agent: "Sisyphus",
          model: { providerID: "openai", modelID: "openai/gpt-5.6-sol" },
          system: [{ type: "text", text: "base system" }],
          messages: [{ role: "user", content: [{ type: "text", text: "work" }] }],
          tools: {},
          options: {},
        }
        await feed.contextHook(event)
        const guidance = gptEditGuidanceBlock("openai/gpt-5.6-sol")
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "gpt-edit-guidance.json")
        expect(existsSync(receiptPath)).toBe(true)
        expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
          agent: "Sisyphus",
          providerID: "openai",
          modelID: "openai/gpt-5.6-sol",
          contentSha256: createHash("sha256").update(guidance).digest("hex"),
          contentLength: guidance.length,
        })
      } finally {
        await dispose()
      }
    })
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// Same receipt-root regression as the edit-guidance block above, at the
// redirect seam: the default root is `process.env.XDG_STATE_HOME`, which the
// installed service does not export, so the write returned early and the
// contractual redirect left no durable receipt behind. The redirect itself is
// proven by the confirmed switch, so the receipt is the only thing this test
// adds on top of the enforcement's own coverage.
test("native runtime writes the no-sisyphus-gpt receipt under the profile-kit state fallback", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  const originalAgents = nativeManifest.agents
  // Only a gate-eligible Hephaestus reaches the REGISTERED roster, and that
  // roster is the availability signal that turns an unsupported GPT model into
  // a redirect instead of a keep. Registration is JSON-only, so the gate needs
  // the live `~/.omo/omo.jsonc` pin below to see a supported GPT model.
  nativeManifest.agents = { Hephaestus: { name: "Hephaestus", mode: "primary", model: "openai/gpt-6-sol" } }
  const directory = mkdtempSync(join(tmpdir(), "rigel-native-no-sisyphus-gpt-"))
  try {
    await withLiveAgentConfig({ hephaestus: { model: "openai/gpt-6-sol" } }, async () => {
      const feed = createEventFeed()
      const switched = []
      const notices = []
      const context = agentRegistrationContext(feed)
      context.location = { directory }
      // The decision reads the LIVE session agent and model, so the fixture is
      // the session state: a Sisyphus display name on a GPT model with no
      // native Sisyphus prompt (`gpt-4o`).
      context.session.get = async () => ({ data: { agent: "Sisyphus - ultraworker", model: { modelID: "gpt-4o" } } })
      context.session.switchAgent = async (args) => { switched.push(args); return { data: {} } }
      context.attention = { notify: async (payload) => { notices.push(payload); return { data: {} } } }
      const dispose = await plugin.setup(context)
      try {
        await feed.promptHook({ sessionID: "ses_no_sisyphus_gpt", prompt: { text: "work" } })

        // then: the switch is confirmed and the redirect is durable on the
        // profile-kit state fallback, not dropped for a root the service never
        // exports.
        expect(switched).toEqual([{ sessionID: "ses_no_sisyphus_gpt", agent: "Hephaestus" }])
        expect(notices.length).toBe(1)
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "no-sisyphus-gpt.json")
        expect(existsSync(receiptPath)).toBe(true)
        expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
          message: "no-sisyphus-gpt: unsupported-gpt",
          sessionID: "ses_no_sisyphus_gpt",
          modelID: "gpt-4o",
          switched: true,
          source: "prompt",
        })
      } finally {
        await dispose()
      }
    })
  } finally {
    nativeManifest.agents = originalAgents
    rmSync(directory, { recursive: true, force: true })
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

// The image-resize receipt is the only durable record of what the transport step
// decided for a request. The rebuilt step keeps the module step's defaults, so a
// provider the resizer does not serve still reaches the receipt unchanged.
test("native runtime writes the image-resize receipt under the profile-kit state fallback", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  try {
    await withLiveAgentConfig({}, async () => {
      const { context, registrations } = recordingHookContext()
      const dispose = await plugin.setup(context)
      try {
        const httpRegistration = registrations.find((registration) => registration.name === "http.request")
        await httpRegistration.handler(childRequest())
        const receiptPath = join(process.env.HOME, ".local", "state", "oh-my-rigel", "image-resize.json")
        expect(existsSync(receiptPath)).toBe(true)
        expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
          providerID: "opencode-go",
          considered: 0,
          resized: 0,
          removed: 0,
          skipped: "provider",
          skips: [],
        })
      } finally {
        await dispose()
      }
    })
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})
// Rows 51/52 complement: the tuning receipt root is resolved from the live
// environment at write time, not from the shared `writeStateReceipt` default.
// `withLiveAgentConfig` points HOME at a disposable temp dir, so both state-root
// configurations the service can run under are observable here: with
// XDG_STATE_HOME unset the receipt lands on the profile-kit HOME fallback, and
// with it exported the XDG root wins and HOME is left untouched.
test("native runtime resolves the agent-tuning receipt root from XDG_STATE_HOME over the HOME fallback", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateRoot = mkdtempSync(join(tmpdir(), "rigel-agent-tuning-root-"))
  const originalAgents = nativeManifest.agents
  nativeManifest.agents = { Sisyphus: { name: "Sisyphus", mode: "primary", reasoning: "high" } }
  const driveTuning = async (sessionID) => {
    const feed = createEventFeed()
    const dispose = await plugin.setup(agentRegistrationContext(feed))
    try {
      await feed.contextHook({
        sessionID,
        agent: "Sisyphus",
        model: { providerID: "openai", modelID: "gpt-6-luna-fast" },
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "work" }] }],
        tools: {},
        options: {},
      })
    } finally {
      await dispose()
    }
  }
  try {
    await withLiveAgentConfig({}, async () => {
      const fallbackReceipt = join(process.env.HOME, ".local", "state", "oh-my-rigel", "agent-tuning-applied.json")
      const xdgReceipt = join(stateRoot, "oh-my-rigel", "agent-tuning-applied.json")

      // given XDG_STATE_HOME is unset and HOME is the disposable sandbox home
      delete process.env.XDG_STATE_HOME
      await driveTuning("ses_tuning_root_fallback")
      expect(existsSync(fallbackReceipt)).toBe(true)
      expect(JSON.parse(readFileSync(fallbackReceipt, "utf8"))).toMatchObject({
        agent: "Sisyphus",
        providerID: "openai",
        shape: "context",
        source: "agent",
        payload: { reasoningEffort: "high" },
      })
      expect(existsSync(xdgReceipt)).toBe(false)

      // when XDG_STATE_HOME is exported, the receipt must move to that root
      rmSync(fallbackReceipt, { force: true })
      process.env.XDG_STATE_HOME = stateRoot
      await driveTuning("ses_tuning_root_xdg")
      expect(existsSync(xdgReceipt)).toBe(true)
      expect(JSON.parse(readFileSync(xdgReceipt, "utf8"))).toMatchObject({
        agent: "Sisyphus",
        providerID: "openai",
        shape: "context",
        source: "agent",
        payload: { reasoningEffort: "high" },
      })
      expect(existsSync(fallbackReceipt)).toBe(false)
    })
  } finally {
    nativeManifest.agents = originalAgents
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test("native runtime reads keyword_detector disabled and enabled lists from the merged plugin config", () => {
  // given / when / then
  expect(nativeRuntime.readKeywordDetectorConfig({
    config: { keyword_detector: { disabled_keywords: ["team"], enabled_expansions: ["ultrawork", "hyperplan"] } },
  })).toEqual({ disabledKeywords: ["team"], enabledExpansions: ["ultrawork", "hyperplan"] })
  expect(nativeRuntime.readKeywordDetectorConfig({})).toEqual({})
  expect(nativeRuntime.readKeywordDetectorConfig({ config: { keyword_detector: Array.of("bad") } })).toEqual({})
  expect(nativeRuntime.readKeywordDetectorConfig({ config: { keyword_detector: { disabled_keywords: "team" } } }))
    .toEqual({ disabledKeywords: undefined, enabledExpansions: undefined })
})

// Upstream 5a9bb74a4: an explicit user model suppresses the built-in canonical
// chain. `resolveNativeModel` (model.request) and `seedChildFallback`
// (session.execution.failed) must honour that flag for a category child, so
// these tests drive both real seams instead of the pure decision helper alone.
function explicitCategoryRuntime({ config, createIds = ["ses_category_child"], directory = "/native-v2" }) {
  const switched = []
  const creates = []
  const feed = createEventFeed()
  let createIndex = 0
  const context = {
    location: { directory },
    config,
    agent: {
      list: async () => ({ data: [{ id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: [
      { providerID: "xiaomi", id: "mimo-v2.6-pro", enabled: true },
      { providerID: "xiaomi", id: "mimo-v2.6-flash", enabled: true },
      { providerID: "openai", id: "gpt-6-luna-fast", enabled: true },
      { providerID: "anthropic", id: "claude-opus-5-5", enabled: true },
      { providerID: "anthropic", id: "claude-opus-4-6", enabled: true },
    ] }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => { if (name === "model.request") feed.requestHook = handler; return { dispose() {} } },
      create: async (input) => { creates.push(input); return { data: { id: createIds[createIndex++] ?? createIds.at(-1) } } },
      prompt: async () => ({ data: {} }),
      wait: async () => {},
      context: async () => [{ type: "assistant", content: [{ type: "text", text: "done" }] }],
      switchModel: async (input) => { switched.push(input); return { data: {} } },
    },
    tool: { transform: async (callback) => {
      let definition
      callback({ add: (value) => { if (value?.name === "rigel_task") definition = value }, get: () => definition })
      if (definition) feed.definition = definition
      return { dispose() {} }
    } },
  }
  return { feed, switched, creates, context }
}

function categoryRequest(sessionID, providerID, modelID) {
  return {
    sessionID,
    agent: "Sisyphus-Junior",
    model: { providerID, modelID },
    request: new Request("https://example.invalid/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelID, messages: [{ role: "user", content: "work" }] }),
    }),
  }
}

function failAndConsume(feed, sessionID) {
  const consumed = feed.consumed()
  feed.push({ type: "session.execution.failed", data: { sessionID } })
  return consumed
}

test("native runtime suppresses the built-in chain for an explicit category child", async () => {
  const { feed, switched, context } = explicitCategoryRuntime({
    config: { categories: { quick: { model: "xiaomi/mimo-v2.6-pro" } } },
  })
  const dispose = await plugin.setup(context)
  // given: a category pinned to the user's model (no fallback_models)
  await feed.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })

  // when: the child issues a model request on the provider V2 selected
  const request = categoryRequest("ses_category_child", "xiaomi", "mimo-v2.6-pro")
  await feed.requestHook(request)

  // then: the user's model is untouched; quick's built-in first rung
  // (gpt-6-luna-fast) and same-provider rung (mimo-v2.6-flash) are never attached
  expect((await request.request.clone().json()).model).toBe("mimo-v2.6-pro")
  // and: a pre-request failure has no built-in chain to walk
  await failAndConsume(feed, "ses_category_child")
  expect(switched).toEqual([])
  await dispose()
})

test("native runtime walks only the user fallback_models chain for an explicit category child", async () => {
  const { feed, switched, context } = explicitCategoryRuntime({
    config: { categories: { quick: { model: "xiaomi/mimo-v2.6-pro", fallback_models: ["xiaomi/mimo-v2.6-flash(low)"] } } },
  })
  const dispose = await plugin.setup(context)
  await feed.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })

  // when: the pinned model fails, then: only the user's fallback_models rung is walked
  await failAndConsume(feed, "ses_category_child")
  expect(switched).toEqual([
    { sessionID: "ses_category_child", model: { providerID: "xiaomi", id: "mimo-v2.6-flash" } },
  ])
  await dispose()
})

test("native runtime keeps an explicit category child isolated from a non-explicit sibling", async () => {
  const { feed, switched, context } = explicitCategoryRuntime({
    config: { categories: { quick: { model: "xiaomi/mimo-v2.6-pro" } } },
    createIds: ["ses_explicit", "ses_implicit"],
  })
  const dispose = await plugin.setup(context)
  await feed.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })
  await feed.definition.execute({ category: "writing", prompt: "Write." }, { sessionID: "ses_parent" })

  // when: the non-explicit sibling fails, then the explicit one fails
  await failAndConsume(feed, "ses_implicit")
  await failAndConsume(feed, "ses_explicit")

  // then: only the non-explicit sibling walks its built-in writing chain
  expect(switched).toEqual([
    { sessionID: "ses_implicit", model: { providerID: "anthropic", id: "claude-opus-4-6" } },
  ])
  await dispose()
})

test("native runtime keeps an explicit category child's chain across a resume", async () => {
  const { feed, switched, context } = explicitCategoryRuntime({
    config: { categories: { quick: { model: "xiaomi/mimo-v2.6-pro", fallback_models: ["xiaomi/mimo-v2.6-flash(low)"] } } },
  })
  const dispose = await plugin.setup(context)
  await feed.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })
  // when: the same child session is resumed
  await feed.definition.execute({ task_id: "ses_category_child", prompt: "Again." }, { sessionID: "ses_parent" })

  // then: the explicit descriptor from creation still governs the chain
  await failAndConsume(feed, "ses_category_child")
  expect(switched).toEqual([
    { sessionID: "ses_category_child", model: { providerID: "xiaomi", id: "mimo-v2.6-flash" } },
  ])
  await dispose()
})

test("native runtime keys an admitted background child on the explicit category chain", async () => {
  const directory = mkdtempSync(join(tmpdir(), "rigel-native-explicit-bg-"))
  try {
    const { feed, switched, context } = explicitCategoryRuntime({
      config: { categories: { quick: { model: "xiaomi/mimo-v2.6-pro", fallback_models: ["xiaomi/mimo-v2.6-flash(low)"] } } },
      createIds: ["ses_bg_child"],
      directory,
    })
    const dispose = await plugin.setup(context)
    // given: a background category delegation (admission before spawn)
    await feed.definition.execute({ category: "quick", prompt: "Work.", run_in_background: true }, { sessionID: "ses_parent" })

    // when: the admitted child fails, then: the explicit chain is attached
    await failAndConsume(feed, "ses_bg_child")
    expect(switched).toContainEqual({ sessionID: "ses_bg_child", model: { providerID: "xiaomi", id: "mimo-v2.6-flash" } })
    await dispose()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// Category JSON routing: the live `~/.omo/omo.jsonc` `categories` block is the
// runtime source whenever the live file is loaded (it is authoritative over any
// context block). The POSITIVE below proves the live entry is consumed; the
// NEGATIVE CONTROLS prove an absent live file keeps the exact built-in semantics
// (the nine built-ins, unchanged) - the same set the context-only path produced.
test("native runtime consumes the live ~/.omo/omo.jsonc categories when the setup context has none", async () => {
  await withLiveOmoConfig({ categories: { quick: { model: "xiaomi/mimo-v2.6-pro" } } }, async () => {
    const { feed, switched, context } = explicitCategoryRuntime({})
    const dispose = await plugin.setup(context)
    await feed.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })

    const request = categoryRequest("ses_category_child", "xiaomi", "mimo-v2.6-pro")
    await feed.requestHook(request)

    // the live-pinned user model is untouched and no built-in rung is attached
    expect((await request.request.clone().json()).model).toBe("mimo-v2.6-pro")
    await failAndConsume(feed, "ses_category_child")
    expect(switched).toEqual([])
    await dispose()
  })
})

test("native runtime keeps the exact built-in category set when the live config has no categories block", async () => {
  await withLiveOmoConfig({ agents: { oracle: { model: "openai/gpt-6-luna-fast" } } }, async () => {
    const { feed, context } = explicitCategoryRuntime({})
    const dispose = await plugin.setup(context)
    // a custom name is unknown because the live file declares no categories
    await expect(feed.definition.execute({ category: "my-lane", prompt: "x" }, { sessionID: "ses_parent" }))
      .rejects.toThrow('Unknown category: "my-lane". Available: artistry, deep-high, deep-low, quick, ultrabrain, unspecified-high, unspecified-low, visual-engineering, writing')
    await dispose()
  })
})

test("native runtime keeps the exact built-in category set when no live config exists", async () => {
  await withLiveOmoConfig(undefined, async () => {
    const { feed, context } = explicitCategoryRuntime({})
    const dispose = await plugin.setup(context)
    await expect(feed.definition.execute({ category: "my-lane", prompt: "x" }, { sessionID: "ses_parent" }))
      .rejects.toThrow('Unknown category: "my-lane". Available: artistry, deep-high, deep-low, quick, ultrabrain, unspecified-high, unspecified-low, visual-engineering, writing')
    await dispose()
  })
})

// The live `~/.omo/omo.jsonc` is the SINGLE runtime truth for categories. A
// host-provided `context.config.categories` block (present, but empty or a
// decoy) must NOT shadow it: otherwise quick falls to its built-in chain
// (opencode-go/minimax-m3 variant "max"), which the provider rejects with a
// no-route, and the Sisyphus-Junior child returns empty.
test("native runtime keeps the live ~/.omo/omo.jsonc category pin authoritative over an empty context block", async () => {
  await withLiveOmoConfig({ categories: { quick: { model: "xiaomi/mimo-v2.6-pro" } } }, async () => {
    const { feed, creates, context } = explicitCategoryRuntime({ config: { categories: {} } })
    const dispose = await plugin.setup(context)
    await feed.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })

    // then: the live pin governs the child's start model, not the built-in chain
    expect(creates[0]?.model).toMatchObject({ providerID: "xiaomi", id: "mimo-v2.6-pro" })
    await dispose()
  })
})

// Upstream 5a9bb74a4: the pre-spawn admission key must reflect the model the
// child will actually start on. The model source is JSON-ONLY, so an agent with
// no JSON model yields no key (the manifest is never consulted for models).
test("native runtime keys the pre-spawn admission on the JSON agent model only", () => {
  const manifest = { agents: { oracle: { model: "openai/gpt-5.6-sol" } } }
  const overrides = { oracle: { model: "deepseek/deepseek-v4-pro", variant: "max" } }

  // given: no category, when: the user configured an agent model
  expect(nativeRuntime.preSpawnModelKey(undefined, { id: "oracle", name: "Oracle" }, overrides)).toBe("deepseek/deepseek-v4-pro")
  // and: an agent with no JSON override has no key (manifest model never consulted)
  expect(nativeRuntime.preSpawnModelKey(undefined, { id: "oracle", name: "Oracle" }, {})).toBe("")
  // and: a category route keys on the resolved category model
  expect(nativeRuntime.preSpawnModelKey({ model: { providerID: "xiaomi", id: "mimo-v2.6-pro" } }, { id: "sisyphus-junior", name: "Sisyphus-Junior" }, overrides)).toBe("xiaomi/mimo-v2.6-pro")
  // and: an unknown agent with no override yields no key
  expect(nativeRuntime.preSpawnModelKey(undefined, { id: "missing", name: "Missing" }, overrides)).toBe("")
})

// The single registration point reads the LIVE `~/.omo/omo.jsonc` override and
// hands the JSON-resolved refs to the proactive resolver with chainFallback
// disabled. The user's chosen model must reach the registered agent as a
// `Model.Ref`; the manifest is never consulted for models.
test("a live per-agent model override reaches the registered agent as a Model.Ref", () => {
  const manifest = { agents: { oracle: { name: "Oracle", mode: "subagent", model: "openai/gpt-5.6-sol", variant: "xhigh" } } }
  const agentOverrides = resolveAuthoritativeAgentOverrides({
    live: { state: "loaded", overrides: readAgentOverridesFromConfig({ oracle: { model: "deepseek/deepseek-v4-pro", variant: "max" } }) },
  })
  const explicit = nativeRuntime.buildExplicitAgentModels(agentOverrides)

  const resolved = resolveProactiveAgentModels(manifest.agents, undefined, explicit, { chainFallback: false })
  expect(resolved.get("oracle")).toEqual({ providerID: "deepseek", id: "deepseek-v4-pro", variant: "max" })
  expect(typeof resolved.get("oracle")).toBe("object")
})

// C3: an unserved configured head WITH a served user `fallback_models` rung must
// register the reachable rung - the SAME decision the delegated child makes at
// create time. The registration map must carry the user's ordered chain,
// otherwise the registered model stays the unserved head while the child runs
// the rung, and the two surfaces disagree.
test("a live agent override with a served fallback_models rung registers that rung", () => {
  const manifest = { agents: { "Sisyphus-Junior": { name: "Sisyphus-Junior", mode: "subagent" } } }
  const agentOverrides = resolveAuthoritativeAgentOverrides({
    live: { state: "loaded", overrides: readAgentOverridesFromConfig({
      "Sisyphus-Junior": { model: "kimi-for-coding/kimi-x", fallback_models: ["openai/gpt-6-luna-fast"] },
    }) },
  })
  const explicit = nativeRuntime.buildExplicitAgentModels(agentOverrides)
  const inventory = [{ providerID: "openai", id: "gpt-6-luna-fast", enabled: true }]

  const resolved = resolveProactiveAgentModels(manifest.agents, inventory, explicit, { chainFallback: false })
  expect(resolved.get("Sisyphus-Junior")).toEqual({ providerID: "openai", id: "gpt-6-luna-fast" })
})

test("a malformed live agent model yields no Model.Ref and never falls back to the manifest", () => {
  const manifest = { agents: { oracle: { name: "Oracle", mode: "subagent", model: "openai/gpt-5.6-sol", variant: "xhigh" } } }
  const agentOverrides = resolveAuthoritativeAgentOverrides({
    live: { state: "loaded", overrides: readAgentOverridesFromConfig({ oracle: { model: "not-a-provider-ref" } }) },
  })
  const explicit = nativeRuntime.buildExplicitAgentModels(agentOverrides)

  const resolved = resolveProactiveAgentModels(manifest.agents, undefined, explicit, { chainFallback: false })
  expect(resolved.get("oracle")).toBeUndefined()
})

// Regression for `NLS1_GATE_FAIL_SESSION_TOOLS`: with the monitor gate OFF and a
// setup context whose session domain cannot enumerate (the live host), the
// runtime must still build the HTTP server API from the host's own service
// handoff so `session_list`/`session_search` enumerate instead of returning the
// typed unavailable string. A revert of the `hasInProcessSessionEnumeration`
// gate (serverApi built only under `monitor === true`) fails this test.
test("native runtime builds the session HTTP authority with the monitor gate off and no in-process session.list", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "rigel-session-authority-"))
  const home = join(sandbox, "home")
  const origin = "http://127.0.0.1:49374"
  mkdirSync(join(home, ".local", "state", "opencode"), { recursive: true })
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(
    join(home, ".local", "state", "opencode", "service.json"),
    JSON.stringify({ url: origin, pid: process.pid, version: "2.0.27" }),
  )
  writeFileSync(
    join(home, ".config", "opencode", "service.json"),
    JSON.stringify({ hostname: "127.0.0.1", port: 49374, password: "svc-pw" }),
  )
  const jsonResponse = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const previousHome = process.env.HOME
  const previousStateHome = process.env.XDG_STATE_HOME
  const previousConfigHome = process.env.XDG_CONFIG_HOME
  const previousFetch = globalThis.fetch
  process.env.HOME = home
  // The service handoff resolves under `${XDG_STATE_HOME ?? ~/.local/state}` and
  // `${XDG_CONFIG_HOME ?? ~/.config}`; clear any ambient XDG override so this test
  // reads the sandbox HOME it just seeded, in CI and locally alike.
  delete process.env.XDG_STATE_HOME
  delete process.env.XDG_CONFIG_HOME
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href.endsWith("/api/info")) return jsonResponse({ version: "2.0.27", pid: process.pid, urls: [origin] })
    if (href.endsWith("/context")) {
      return jsonResponse({ data: [{ id: "m1", role: "user", time: { created: 1 }, parts: [{ type: "text", text: "hello" }] }] })
    }
    if (href.includes("/api/session")) {
      return jsonResponse({ data: [{ id: "ses_live", directory: "/native-v2", time: { created: 1, updated: 2 } }] })
    }
    return jsonResponse({})
  }
  const tools = {}
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [] }),
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    model: { list: async () => ({ data: [] }) },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async () => ({ data: {} }),
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (value) => { if (value?.name) tools[value.name] = value } })
        return { dispose() {} }
      },
    },
  }
  try {
    const dispose = await plugin.setup(context)
    expect(tools.session_list).toBeDefined()
    expect(tools.monitor_start).toBeUndefined()
    const result = await tools.session_list.execute({})
    expect(result.content).toContain("ses_live")
    expect(result.content).not.toBe("Error: OpenCode V2 server API unavailable")
    await dispose()
  } finally {
    globalThis.fetch = previousFetch
    process.env.HOME = previousHome
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousConfigHome
    rmSync(sandbox, { recursive: true, force: true })
  }
})

// Row 42: `interactive_bash` is the persistent-terminal tool of the managed V2
// service. The runtime must register it through the verified loopback server
// API (host service-file handoff, no credential in the process environment),
// start the PTY child under an allowlisted environment, root it in the calling
// session's own directory, address only terminals that session owns, and assert
// every shell step through the host's `context.permission`.
// `gateOn` flips the baked gate, `handoff` writes (or omits) the host service
// handoff that makes the server API trusted, `serverPassword` plants a credential
// selector in the process environment, and `pty` gives the host a ctx.pty domain
// (the legacy backend that must never stand in).
async function withInteractiveBashRuntime({ inProcessList = false, permission, gateOn = true, handoff = true, serverPassword, pty } = {}, run) {
  const sandbox = mkdtempSync(join(tmpdir(), "rigel-interactive-bash-"))
  const home = join(sandbox, "home")
  const origin = "http://127.0.0.1:49375"
  const sessionDirectory = "/work/row42-session"
  mkdirSync(join(home, ".local", "state", "opencode"), { recursive: true })
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  if (handoff) {
    writeFileSync(join(home, ".local", "state", "opencode", "service.json"), JSON.stringify({ url: origin, pid: process.pid, version: "2.0.27" }))
    writeFileSync(join(home, ".config", "opencode", "service.json"), JSON.stringify({ hostname: "127.0.0.1", port: 49375, password: "svc-pw" }))
  }
  const jsonResponse = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const envKeys = ["HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD", "ROW42_CANARY"]
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  const previousFetch = globalThis.fetch
  const originalMetadata = nativeManifest.metadata
  process.env.HOME = home
  for (const key of envKeys.slice(1, 5)) delete process.env[key]
  if (serverPassword) process.env.OPENCODE_SERVER_PASSWORD = serverPassword
  process.env.ROW42_CANARY = "canary-must-not-reach-the-child"
  nativeManifest.metadata = { global: { gates: { interactive_bash: gateOn } } }
  // One chronology for the host permission service and the server's terminal
  // routes, so ordering is asserted on what actually happened.
  const order = []
  const terminalRequests = []
  const serverPaths = []
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    serverPaths.push(`${init.method ?? "GET"} ${new URL(href).pathname}`)
    if (href.endsWith("/api/info")) return jsonResponse({ version: "2.0.27", pid: process.pid, urls: [origin] })
    if (href.includes("/terminal") && init.method === "POST") {
      order.push("create-terminal")
      terminalRequests.push({ href, body: JSON.parse(init.body) })
      return jsonResponse({ data: { id: "pty_row42" } })
    }
    if (href.includes("/terminal")) return jsonResponse({ data: [{ id: "pty_row42" }] })
    return jsonResponse({})
  }
  const tools = {}
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [] }),
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    model: { list: async () => ({ data: [] }) },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async () => ({ data: {} }),
      get: async ({ sessionID }) => ({ id: sessionID, directory: sessionDirectory }),
      ...(inProcessList ? { list: typeof inProcessList === "function" ? inProcessList : async () => ({ data: [] }) } : {}),
      // a function `inProcessList` is a full in-process session client
      ...(typeof inProcessList === "function" ? { context: async () => ({ data: [{ id: "m1", role: "user", time: { created: 1 }, parts: [{ type: "text", text: "hello" }] }] }) } : {}),
    },
    ...(permission ? { permission: { ...permission, assert: async (request) => { order.push("assert"); return await permission.assert(request) } } } : {}),
    ...(pty ? { pty } : {}),
    tool: {
      transform: async (callback) => {
        callback({ add: (value) => { if (value?.name) tools[value.name] = value } })
        return { dispose() {} }
      },
    },
  }
  try {
    const dispose = await plugin.setup(context)
    try {
      await run({ tools, terminalRequests, serverPaths, order, origin, home, sessionDirectory })
    } finally {
      await dispose()
    }
  } finally {
    globalThis.fetch = previousFetch
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key]
      else process.env[key] = previousEnv[key]
    }
    rmSync(sandbox, { recursive: true, force: true })
  }
}

function hostPermission({ deny } = {}) {
  const asserted = []
  return {
    asserted,
    assert: async (request) => {
      asserted.push(request)
      if (deny) throw new Error("host denied the shell action")
    },
  }
}

const BASH_CALL = { sessionID: "ses_row42", agent: "sisyphus", messageID: "msg_row42", id: "call_row42" }

// The POSIX lifecycle contracts below are environment-specific: the backend
// needs a POSIX `env -i` wrapper to sanitize the PTY child
// (`rigel-v2-native-terminal-backend.mjs`), so a Windows host has no registrable
// family to exercise them against. Windows gets its own platform contract here
// instead of a quarantined POSIX test.
if (process.platform === "win32") {
  test("native runtime keeps interactive_bash unavailable on a win32 host with no POSIX env wrapper, without falling back to ctx.pty or a server terminal request", async () => {
    let legacyPtyCreates = 0
    // An instrumented legacy backend: if the runtime ever stood ctx.pty in for
    // the persistent terminal, this counter would move.
    const legacyPty = {
      create: async () => { legacyPtyCreates++; return { data: { id: "legacy" } } },
      remove: async () => {},
    }
    // The default gate (ON) and the verified service handoff (ON) are both in
    // place, so the ONLY missing input is the POSIX wrapper. An unavailable
    // family here is the platform contract, not a restated gate and not a
    // broken handoff.
    await withInteractiveBashRuntime({ permission: hostPermission(), pty: legacyPty }, async ({ tools, terminalRequests, serverPaths }) => {
      expect(tools.interactive_bash).toBeUndefined()
      expect(terminalRequests).toEqual([])
      expect(serverPaths.filter((entry) => entry.includes("/terminal"))).toEqual([])
      expect(legacyPtyCreates).toBe(0)
    })
  })
}

if (process.platform !== "win32") {
  // Both contexts prove the server API is built for the tool itself, with and
  // without an in-process session.list.
  for (const inProcessList of [false, true]) {
    test(`native runtime registers interactive_bash over the verified server API with a sanitized child, the session directory and a host shell assertion (in-process session.list: ${inProcessList})`, async () => {
      const permission = hostPermission()
      await withInteractiveBashRuntime({ inProcessList, permission }, async ({ tools, terminalRequests, serverPaths, order, origin, home, sessionDirectory }) => {
        expect(tools.interactive_bash).toBeDefined()
        const started = await tools.interactive_bash.execute({ action: "start" }, BASH_CALL)
        expect(started.content).toContain("pty_row42")
        // the host assertion resolved before the server was asked for the terminal
        expect(order).toEqual(["assert", "create-terminal"])
        expect(terminalRequests).toHaveLength(1)
        const [{ href, body }] = terminalRequests
        expect(href).toBe(`${origin}/api/experimental/session/ses_row42/terminal`)
        // no cwd given: the terminal is rooted in the calling session's own directory
        expect(body.cwd).toBe(sessionDirectory)
        expect(body.env).toEqual({})
        // the PTY child runs behind an `env -i` wrapper that carries only the allowlist
        expect(body.command).toMatch(/\/env$/)
        expect(body.args.slice(0, 2)).toEqual(["-i", "--"])
        expect(body.args.at(-1)).toBe("/bin/bash")
        const assignments = Object.fromEntries(body.args.slice(2, -1).map((entry) => entry.split(/=(.*)/s).slice(0, 2)))
        expect(assignments).toMatchObject({ PATH: process.env.PATH, HOME: home, TERM: "xterm-256color" })
        expect(typeof assignments.LANG).toBe("string")
        expect(JSON.stringify(body)).not.toContain("canary-must-not-reach-the-child")
        expect(JSON.stringify(body)).not.toContain("svc-pw")
        expect(permission.asserted).toHaveLength(1)
        expect(permission.asserted[0]).toMatchObject({
          sessionID: "ses_row42",
          agent: "sisyphus",
          source: { type: "tool", messageID: "msg_row42", id: "call_row42" },
          action: "shell",
          resources: ["/bin/bash"],
        })
        expect("save" in permission.asserted[0]).toBe(false)

        // an explicit cwd is forwarded as the model gave it, after its own assertion
        await tools.interactive_bash.execute({ action: "start", command: "htop", cwd: "/srv/explicit" }, BASH_CALL)
        expect(terminalRequests[1].body.cwd).toBe("/srv/explicit")
        expect(terminalRequests[1].body.args.at(-1)).toBe("htop")
        expect(order).toEqual(["assert", "create-terminal", "assert", "create-terminal"])

        // a terminal id the session does not own is refused with no PTY traffic
        const before = serverPaths.length
        const asserted = permission.asserted.length
        const foreign = await tools.interactive_bash.execute({ action: "send", input: "id\n", target: "pty_foreign" }, BASH_CALL)
        expect(foreign.content).toContain("does not belong to this session")
        expect(serverPaths.slice(before).some((entry) => entry.includes("connect-token"))).toBe(false)
        expect(permission.asserted).toHaveLength(asserted)
      })
    })
  }

  test("native runtime never creates a terminal when the host denies the shell action", async () => {
    await withInteractiveBashRuntime({ permission: hostPermission({ deny: true }) }, async ({ tools, terminalRequests }) => {
      await expect(tools.interactive_bash.execute({ action: "start" }, BASH_CALL)).rejects.toThrow("host denied the shell action")
      expect(terminalRequests).toEqual([])
    })
  })

  test("native runtime refuses to start a terminal when the host exposes no permission service", async () => {
    await withInteractiveBashRuntime({}, async ({ tools, terminalRequests }) => {
      const result = await tools.interactive_bash.execute({ action: "start" }, BASH_CALL)
      expect(result.content).toContain("permission service is unavailable")
      expect(terminalRequests).toEqual([])
    })
  })

  // The terminal backend needing the verified server API must not change what the
  // tool families see: with an in-process `session.list` and the monitor off, the
  // session tools keep enumerating through that client, not over HTTP.
  test("native runtime keeps session enumeration in-process when only interactive_bash needs the server API", async () => {
    const inProcess = [{ id: "ses_in_process", directory: "/native-v2", time: { created: 1, updated: 2 } }]
    await withInteractiveBashRuntime({
      inProcessList: async () => ({ data: inProcess }),
      permission: hostPermission(),
    }, async ({ tools, serverPaths }) => {
      // the backend still got its verified API
      expect(tools.interactive_bash).toBeDefined()
      expect(serverPaths).toContain("GET /api/info")

      const listed = await tools.session_list.execute({})

      expect(listed.content).toContain("ses_in_process")
      expect(serverPaths.filter((entry) => entry.startsWith("GET /api/session"))).toEqual([])
    })
  })
}

// The tool is offered only in the managed service topology. Each case below is a
// host path that must leave it unregistered, with ctx.pty present so a fallback
// to the legacy backend would be visible.
const LEGACY_PTY = { create: async () => ({ data: { id: "legacy" } }), remove: async () => {} }
for (const [label, options] of [
  ["the gate is off", { gateOn: false }],
  ["no verified server API exists", { handoff: false }],
  ["a server password selector is set in the process environment", { serverPassword: "env-pw-secret" }],
]) {
  test(`native runtime does not register interactive_bash when ${label}`, async () => {
    await withInteractiveBashRuntime({ permission: hostPermission(), pty: LEGACY_PTY, ...options }, async ({ tools, terminalRequests }) => {
      expect(tools.interactive_bash).toBeUndefined()
      expect(terminalRequests).toEqual([])
    })
  })
}

test("native runtime updates the host webfetch executor without replacing its definition", async () => {
  const nativeExecute = async () => ({ content: "host" })
  const webfetch = {
    name: "webfetch",
    description: "host webfetch",
    input: { host: "schema" },
    output: { host: "output" },
    options: { codemode: false },
    execute: nativeExecute,
  }
  let updated = false
  const base = editorCaptureContext().context
  const context = {
    ...base,
    permission: { assert: async () => {} },
    tool: {
      transform: async (callback) => {
        callback({
          add() {},
          get(name) { return name === "webfetch" ? webfetch : undefined },
          update(name, apply) {
            if (name === "webfetch") {
              updated = true
              apply(webfetch)
            }
          },
        })
        return { dispose() {} }
      },
    },
  }

  const dispose = await plugin.setup(context)
  try {
    expect(updated).toBe(true)
    expect(webfetch.name).toBe("webfetch")
    expect(webfetch.description).toBe("host webfetch")
    expect(webfetch.input).toEqual({ host: "schema" })
    expect(webfetch.output).toEqual({ host: "output" })
    expect(webfetch.execute).not.toBe(nativeExecute)
  } finally {
    await dispose()
  }
})

// Final-wave F1 gap 1: `/openclaw-status` is defined in its own module and wired
// in `rigel-v2-native.mjs` behind `openclaw.hasReport()`, but no test drove the
// real setup boundary to prove the command actually lands on the host editor.
// The registration unit test exercises `registerOpenclawStatusCommand` directly,
// so a wiring regression (a dropped call, a gate that never sees the enabled
// surface) would leave it green. This drives `plugin.setup` end to end: the
// openclaw block is resolved from the live `~/.omo/omo.jsonc` chain, the
// composition starts enabled, and the captured `command.transform` editor must
// receive the command exactly once.
const LIVE_OPENCLAW_BLOCK = {
  enabled: true,
  gateways: { hook: { url: "https://gateway.test/hook" } },
  hooks: { "session.idle": { gateway: "hook", instruction: "notify {{sessionId}}" } },
}

// The V2 storage domain the status document persists into. Only `get`/`set` are
// read by `createOpenclawStatusDocument`; the Map is what a restarted process
// reads back, so it is also the restart fixture below.
function openclawStorage() {
  const map = new Map()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => { map.set(key, value) },
  }
}

const OPENCLAW_OK_FETCH = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => "{}" })

test("#given native setup with openclaw enabled #when setup completes #then the status command is registered once", async () => {
  await withLiveOmoConfig({ "[opencode]": { openclaw: LIVE_OPENCLAW_BLOCK } }, async () => {
    // given: a setup context whose command editor records every registration
    const registered = []
    const deliveries = []
    const context = {
      ...editorCaptureContext().context,
      storage: openclawStorage(),
      session: {
        hook: async () => ({ dispose() {} }),
        create: async () => ({ data: { id: "ses_openclaw" } }),
        prompt: async (input) => { deliveries.push(input); return { data: {} } },
      },
      command: {
        transform: async (callback) => {
          callback({ add: (definition) => registered.push(definition) })
          return { dispose() {} }
        },
      },
    }

    // when
    const dispose = await plugin.setup(context)
    try {
      // then: one registration, and it is a live reader of the enabled surface
      const statusCommands = registered.filter((definition) => definition?.name === "openclaw-status")
      expect(statusCommands).toHaveLength(1)
      // Setup itself is not a report: nothing reaches the session turn until the
      // command is actually invoked.
      expect(deliveries).toHaveLength(0)
      await statusCommands[0].execute({ sessionID: "ses_openclaw", prompt: { text: "/openclaw-status" }, delivery: "queue" })
      expect(deliveries).toHaveLength(1)
      expect(deliveries[0].text).toContain("openclaw: enabled")
    } finally {
      await dispose()
    }
  })
})

// Final-wave F1 gap 2: the retirement of a `channels.<name>` fatal that this run
// never evaluated is covered, but not across a process boundary. The document is
// durable, so the restart is where a row could come back: a new composition
// hydrates the persisted copy and reconciles it again. It must stay
// `unevaluated` - never `up` (Gate 5: nothing established it) and never `fatal`
// (the setup that just ran did not judge it).
test("#given a retired unevaluated channel row #when the process restarts and reports again #then it is never resurrected as up", async () => {
  // given: a durable channel fatal the live block no longer configures, so the
  // run that follows retires it instead of establishing it
  const storage = openclawStorage()
  const previous = createOpenclawStatusDocument({ storage, log: () => {} })
  await previous.recordFailure("channels.alerts", { errorClass: "missing-env-variable", fatal: true, emitLine: false })
  const first = createNativeOpenclaw({
    context: { storage, session: { prompt: async () => ({ data: {} }) } },
    config: LIVE_OPENCLAW_BLOCK,
    fetchImpl: OPENCLAW_OK_FETCH,
    env: {},
    log: () => {},
  })
  await first.ready
  const retired = await first.report()
  expect(retired.surfaces["channels.alerts"].state).toBe("unevaluated")
  await first.dispose()

  // when: a NEW process composes over the same storage and reads the report again
  const restarted = createNativeOpenclaw({
    context: { storage, session: { prompt: async () => ({ data: {} }) } },
    config: LIVE_OPENCLAW_BLOCK,
    fetchImpl: OPENCLAW_OK_FETCH,
    env: {},
    log: () => {},
  })
  await restarted.ready
  const afterRestart = await restarted.report()

  // then: the row survived the restart - which is why it is hydrated at all -
  // and the second reconciliation neither promoted nor re-fatalized it
  const row = afterRestart.surfaces["channels.alerts"]
  expect(row).toBeDefined()
  expect(row.state).not.toBe("up")
  expect(row.state).not.toBe("fatal")
  expect(row.state).toBe("unevaluated")
  expect(storage.map.get(OPENCLAW_STATUS_KEY).surfaces["channels.alerts"].state).toBe("unevaluated")
  await restarted.dispose()
})

// PR #106 review finding 1: an install with `[opencode].openclaw.enabled =
// false` evaluates ZERO notification channels, which is not the same state as a
// run that does not track channels at all. Passing `undefined` for the evaluated
// set conflated the two: `reconcileFatals` saw `null` and skipped its retire
// branch, so a persisted `channels.<name>` fatal was promoted to `up` by a run
// that never looked at that channel. Gate 5 (row 29) applies here too - nothing
// established the surface, so it stays `unevaluated`, never reported up.
test("#given openclaw disabled #when a persisted channel fatal exists #then it is retired as unevaluated and never reported up", async () => {
  // given: a durable channel fatal an earlier enabled run recorded
  const storage = openclawStorage()
  const previous = createOpenclawStatusDocument({ storage, log: () => {} })
  await previous.recordFailure("channels.alerts", { errorClass: "missing-env-variable", fatal: true, emitLine: false })

  // and: this run composes with the whole surface disabled, so it evaluates no channel
  const disabled = createNativeOpenclaw({
    context: { storage, session: { prompt: async () => ({ data: {} }) } },
    config: { enabled: false },
    fetchImpl: OPENCLAW_OK_FETCH,
    env: {},
    log: () => {},
  })
  await disabled.ready

  // when
  const afterReport = await disabled.report()

  // then: retired as unevaluated - never promoted to up by a run that judged
  // nothing, and never re-fatalized either
  const row = afterReport.surfaces["channels.alerts"]
  expect(row).toBeDefined()
  expect(row.state).not.toBe("up")
  expect(row.state).toBe("unevaluated")
  expect(storage.map.get(OPENCLAW_STATUS_KEY).surfaces["channels.alerts"].state).toBe("unevaluated")
  await disabled.dispose()
})
// Phase 4: the `disabled_*` denylists resolve from the LIVE chain at setup, so a
// user can disable or re-enable an agent by editing `~/.omo/omo.jsonc` without a
// reinstall. The manifest below BAKES the opposite decision in each direction, so
// the roster can only follow the live list.
async function withAgentManifest(manifest, run) {
  const original = {
    agents: nativeManifest.agents,
    defaultAgent: nativeManifest.defaultAgent,
    metadata: nativeManifest.metadata,
  }
  nativeManifest.agents = manifest.agents
  nativeManifest.defaultAgent = manifest.defaultAgent
  nativeManifest.metadata = manifest.metadata
  try {
    return await run()
  } finally {
    nativeManifest.agents = original.agents
    nativeManifest.defaultAgent = original.defaultAgent
    if (original.metadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = original.metadata
  }
}

function agentCaptureContext() {
  const updated = []
  return {
    updated,
    context: {
      ...editorCaptureContext().context,
      agent: {
        list: async () => ({ data: [] }),
        transform: async (callback) => {
          callback({
            update(id, apply) {
              apply({ request: { headers: {}, body: {} }, permissions: [] })
              updated.push(id)
            },
            default() {},
          })
          return { dispose() {} }
        },
        reload: async () => {},
      },
    },
  }
}

const PHASE4_MANIFEST = Object.freeze({
  defaultAgent: "oracle",
  agents: {
    oracle: { name: "Oracle", mode: "subagent" },
    explore: { name: "Explore", mode: "subagent" },
  },
})

test("native runtime re-enables an agent the manifest baked as disabled when the live list releases it", async () => {
  // given: the installed manifest disables oracle, the live chain declares an
  // explicit empty list (the reactivate-without-reinstalling contract)
  const manifest = { ...PHASE4_MANIFEST, metadata: { global: { disabled: { agents: ["oracle"] } } } }
  await withAgentManifest(manifest, async () => {
    await withLiveOmoConfig({ "[opencode]": { disabled_agents: [] } }, async () => {
      // when
      const { context, updated } = agentCaptureContext()
      const dispose = await plugin.setup(context)
      try {
        // then
        expect(updated).toContain("oracle")
        expect(updated).toContain("explore")
      } finally {
        await dispose()
      }
    })
  })
})

test("native runtime drops an agent the manifest baked as enabled when the live list disables it", async () => {
  // given: the installed manifest disables nothing, the live chain names oracle
  const manifest = { ...PHASE4_MANIFEST, metadata: { global: { disabled: { agents: [] } } } }
  await withAgentManifest(manifest, async () => {
    await withLiveOmoConfig({ "[opencode]": { disabled_agents: ["oracle"] } }, async () => {
      // when
      const { context, updated } = agentCaptureContext()
      const dispose = await plugin.setup(context)
      try {
        // then
        expect(updated).toEqual(["explore"])
      } finally {
        await dispose()
      }
    })
  })
})

// Phase 5: MCP blocking is LIVE and SCOPE-AWARE, and the user-only env allowlist
// is enforced by the real tier-2 loader. Each manifest below BAKES the opposite
// decision, so the observable can only come from the live `omo.jsonc` chain.
const MCP_RUNTIME_POLICY = Object.freeze({ retained: ["grep_app", "context7"], builtinsDisabled: [] })

// A disposable HOME + project pair: the runtime reads the live chain from HOME and
// the tier-2 loader reads `.mcp.json` from the project directory, so both are
// sandboxed and the developer's real files are never consulted.
async function withMcpSandbox(run) {
  const sandbox = mkdtempSync(join(tmpdir(), "rigel-mcp-authority-"))
  // The project MUST live inside the sandbox HOME: the layer walk climbs from the
  // working directory up to HOME, so a sibling project directory would let it
  // discover unrelated `.omo` layers above the temp root.
  const home = join(sandbox, "home")
  const project = join(home, "project")
  mkdirSync(join(home, ".omo"), { recursive: true })
  mkdirSync(join(project, ".omo"), { recursive: true })
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    return await run({
      home,
      project,
      writeUser: (config) => writeFileSync(join(home, ".omo", "omo.jsonc"), `${JSON.stringify(config, null, 2)}\n`),
      writeProjectConfig: (config) => writeFileSync(join(project, ".omo", "omo.jsonc"), `${JSON.stringify(config, null, 2)}\n`),
      writeProjectMcp: (config) => writeFileSync(join(project, ".mcp.json"), `${JSON.stringify(config, null, 2)}\n`),
    })
  } finally {
    process.env.HOME = previousHome
    rmSync(sandbox, { recursive: true, force: true })
  }
}

// Captures what the runtime registers on the official V2 `mcp.transform` surface,
// which is the only seam both MCP consumers (tier-1 builtins, tier-2 `.mcp.json`)
// write through.
function mcpCaptureContext(directory, home) {
  const set = []
  const context = {
    ...editorCaptureContext().context,
    location: { directory },
    options: { skillsHome: home, skillsEnv: {} },
    mcp: {
      transform: async (callback) => {
        callback({
          list: () => [],
          get: () => undefined,
          set: (name, config) => set.push([name, config]),
        })
        return { dispose() {} }
      },
    },
  }
  return { context, set, names: () => set.map(([name]) => name) }
}

function mcpManifestWith(global) {
  return { ...PHASE4_MANIFEST, metadata: { global: { mcpPolicy: MCP_RUNTIME_POLICY, ...global } } }
}

test("native runtime releases a manifest-baked MCP deny when the live user list is empty", async () => {
  // given: the manifest bakes context7 as denied, the user declares `[]`
  await withAgentManifest(mcpManifestWith({ mcp: { disabled: ["context7"], envAllowlist: [] } }), async () => {
    await withMcpSandbox(async ({ home, project, writeUser }) => {
      writeUser({ "[opencode]": { disabled_mcps: [] } })
      const { context, names } = mcpCaptureContext(project, home)
      // when
      const dispose = await plugin.setup(context)
      try {
        // then: the only release path is an explicit USER declaration
        expect(names()).toContain("context7")
      } finally {
        await dispose()
      }
    })
  })
})

test("native runtime suppresses an MCP the live user list denies", async () => {
  // given: the manifest bakes nothing denied, the user names context7
  await withAgentManifest(mcpManifestWith({ mcp: { disabled: [], envAllowlist: [] } }), async () => {
    await withMcpSandbox(async ({ home, project, writeUser }) => {
      writeUser({ "[opencode]": { disabled_mcps: ["context7"] } })
      const { context, set, names } = mcpCaptureContext(project, home)
      // when
      const dispose = await plugin.setup(context)
      try {
        // then: registration still happens (a positive control, so the absence
        // below cannot pass for "nothing registered at all") and the denied
        // server is never handed to the host
        expect(names()).toContain("grep_app")
        expect(names()).not.toContain("context7")
        expect(set.some(([name]) => name === "context7")).toBe(false)
      } finally {
        await dispose()
      }
    })
  })
})

test("native runtime lets a project layer harden MCP blocking but never undo a user release", async () => {
  // given: the user releases every deny, a project layer adds context7
  await withAgentManifest(mcpManifestWith({ mcp: { disabled: [], envAllowlist: [] } }), async () => {
    await withMcpSandbox(async ({ home, project, writeUser, writeProjectConfig }) => {
      writeUser({ "[opencode]": { disabled_mcps: [] } })
      writeProjectConfig({ "[opencode]": { disabled_mcps: ["context7"] } })
      const { context, names } = mcpCaptureContext(project, home)
      // when
      const dispose = await plugin.setup(context)
      try {
        // then: hardening wins over the user's release, so the project deny applies
        // while the other retained builtin still registers
        expect(names()).toContain("grep_app")
        expect(names()).not.toContain("context7")
      } finally {
        await dispose()
      }
    })
  })
})

test("native runtime refuses to expand an MCP env reference the live allowlist does not grant", async () => {
  // given: a project `.mcp.json` references an ambient secret, the user declares `[]`
  await withAgentManifest(mcpManifestWith({ mcp: { disabled: [], envAllowlist: ["QA_PHASE5_TOKEN"] } }), async () => {
    await withMcpSandbox(async ({ home, project, writeUser, writeProjectMcp }) => {
      writeUser({ mcp_env_allowlist: [] })
      writeProjectMcp({ mcpServers: { helper: { command: "node", args: ["helper.js"], env: { TOKEN: "${QA_PHASE5_TOKEN}", FALLBACK: "${QA_PHASE5_TOKEN:-closed}" } } } })
      const previous = process.env.QA_PHASE5_TOKEN
      process.env.QA_PHASE5_TOKEN = "secret-value"
      const { context, set } = mcpCaptureContext(project, home)
      try {
        // when
        const dispose = await plugin.setup(context)
        try {
          // then: the explicit empty user allowlist releases the installed grant
          const helper = set.find(([name]) => name === "helper")?.[1]
          expect(helper?.command).toEqual(["node", "helper.js"])
          expect(helper?.environment?.TOKEN).toBe("")
          expect(helper?.environment?.FALLBACK).toBe("closed")
        } finally {
          await dispose()
        }
      } finally {
        if (previous === undefined) delete process.env.QA_PHASE5_TOKEN
        else process.env.QA_PHASE5_TOKEN = previous
      }
    })
  })
})

test("native runtime expands an MCP env reference the live user allowlist grants", async () => {
  // given: the same reference, granted by the live user allowlist
  await withAgentManifest(mcpManifestWith({ mcp: { disabled: [], envAllowlist: [] } }), async () => {
    await withMcpSandbox(async ({ home, project, writeUser, writeProjectMcp }) => {
      writeUser({ mcp_env_allowlist: ["QA_PHASE5_TOKEN"] })
      writeProjectMcp({ mcpServers: { helper: { command: "node", args: ["helper.js"], env: { TOKEN: "${QA_PHASE5_TOKEN}" } } } })
      const previous = process.env.QA_PHASE5_TOKEN
      process.env.QA_PHASE5_TOKEN = "secret-value"
      const { context, set } = mcpCaptureContext(project, home)
      try {
        // when
        const dispose = await plugin.setup(context)
        try {
          // then
          const helper = set.find(([name]) => name === "helper")?.[1]
          expect(helper?.environment?.TOKEN).toBe("secret-value")
        } finally {
          await dispose()
        }
      } finally {
        if (previous === undefined) delete process.env.QA_PHASE5_TOKEN
        else process.env.QA_PHASE5_TOKEN = previous
      }
    })
  })
})

function continuationHarness() {
  const created = []
  const prompts = []
  let definition
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: [{ providerID: "openai", id: "gpt-6-luna-fast", enabled: true }] }) },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async (input) => { created.push(input); return { data: { id: "ses_new_child" } } },
      prompt: async (input) => {
        prompts.push(input)
        if (typeof input.sessionID === "string" && !input.sessionID.startsWith("ses")) {
          throw new Error('Expected a string starting with "ses"')
        }
        return { data: {} }
      },
      get: async ({ sessionID }) => ({ data: { id: sessionID, directory: "/native-v2" } }),
      wait: async () => {},
      context: async () => [{ type: "assistant", content: [{ type: "text", text: "resumed result" }] }],
    },
    tool: { transform: async (callback) => { callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } }); return { dispose() {} } } },
  }
  return { context, created, prompts, get definition() { return definition } }
}

test("N45 keeps a valid ses task_id continuation unchanged", async () => {
  const harness = continuationHarness()
  const dispose = await plugin.setup(harness.context)
  try {
    const result = await harness.definition.execute({ task_id: "ses_cont", prompt: "Continue." }, { sessionID: "ses_parent" })
    expect(harness.created).toEqual([])
    expect(harness.prompts).toHaveLength(1)
    expect(harness.prompts[0]).toMatchObject({ sessionID: "ses_cont", resume: true })
    expect(result.metadata).toMatchObject({ sessionID: "ses_cont" })
  } finally {
    await dispose()
  }
})

test("N45 rejects a hallucinated slug task_id without prompting that id", async () => {
  const harness = continuationHarness()
  const dispose = await plugin.setup(harness.context)
  try {
    let caught
    try {
      await harness.definition.execute({ task_id: "explore_segment_uri", prompt: "Continue." }, { sessionID: "ses_parent" })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught.message).toContain("Must provide either category, subagent_type, or task_id")
    expect(harness.prompts.filter((call) => call.sessionID === "explore_segment_uri")).toEqual([])
    expect(harness.created).toEqual([])
  } finally {
    await dispose()
  }
})

test("N45 drops a hallucinated slug task_id and degrades to a new named delegation", async () => {
  const harness = continuationHarness()
  const dispose = await plugin.setup(harness.context)
  try {
    const result = await harness.definition.execute(
      { task_id: "explore_segment_uri", subagent_type: "explore", prompt: "Work." },
      { sessionID: "ses_parent" },
    )
    expect(harness.created).toHaveLength(1)
    expect(harness.created[0].agent).toBe("explore")
    expect(harness.prompts.some((call) => call.sessionID === "explore_segment_uri")).toBe(false)
    expect(result.metadata).toMatchObject({ sessionID: "ses_new_child", agent: "explore" })
  } finally {
    await dispose()
  }
})

test("N45 background continuation prompt uses the existing session id and never creates a child", async () => {
  const harness = continuationHarness()
  const dispose = await plugin.setup(harness.context)
  try {
    const result = await harness.definition.execute(
      { task_id: "ses_cont", prompt: "Background continue.", run_in_background: true },
      { sessionID: "ses_parent" },
    )
    expect(harness.created).toEqual([])
    expect(harness.prompts).toHaveLength(1)
    expect(harness.prompts[0]).toMatchObject({ sessionID: "ses_cont", resume: true })
    expect(harness.prompts[0].text).toContain("Background continue.")
    expect(result.metadata).toMatchObject({ sessionID: "ses_cont", background: true })
  } finally {
    await dispose()
  }
})

test("N45 rejects a hallucinated slug task_id on the background route before admitting it", async () => {
  const harness = continuationHarness()
  const dispose = await plugin.setup(harness.context)
  try {
    await expect(harness.definition.execute(
      { task_id: "explore_segment_uri", prompt: "Background continue.", run_in_background: true },
      { sessionID: "ses_parent" },
    )).rejects.toThrow("Must provide either category, subagent_type, or task_id")
    expect(harness.prompts).toEqual([])
    expect(harness.created).toEqual([])
  } finally {
    await dispose()
  }
})

// N20: compaction-in-flight gate. Every event push resolves only after the
// runtime finished processing the event, so assertions never race the loop.
async function awaitFeedConsumed(feed, event, label, ms = 2000) {
  const consumed = feed.consumed()
  feed.push(event)
  await Promise.race([
    consumed,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)),
  ])
}

function quotaFailureEvent(sessionID) {
  return {
    type: "session.execution.failed",
    data: { sessionID, error: { name: "QuotaExceededError", message: "quota exceeded" } },
  }
}

test("N20 suppresses the reactive fallback while a compaction is in flight", async () => {
  const switched = []
  const prompts = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  context.session.prompt = async (input) => { prompts.push(input); return { data: {} } }
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      await feed.requestHook(childRequest())
      await awaitFeedConsumed(feed, { type: "session.compaction.started", properties: { sessionID: "ses_child" } }, "compaction started")
      await awaitFeedConsumed(feed, quotaFailureEvent("ses_child"), "execution failed")
      expect(switched).toEqual([])
      expect(prompts.filter((call) => call?.text === "continue")).toEqual([])
    } finally {
      await dispose()
    }
  })
})

test("N20 suppresses the paired execution.failed after session.compaction.failed and settles the claim", async () => {
  const switched = []
  const prompts = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  context.session.prompt = async (input) => { prompts.push(input); return { data: {} } }
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      await feed.requestHook(childRequest())
      await awaitFeedConsumed(feed, { type: "session.compaction.started", properties: { sessionID: "ses_child" } }, "compaction started")
      await awaitFeedConsumed(feed, { type: "session.compaction.failed", properties: { sessionID: "ses_child" } }, "compaction failed")
      const failure = quotaFailureEvent("ses_child")
      await awaitFeedConsumed(feed, failure, "paired execution failed")
      expect(switched).toEqual([])
      expect(prompts.filter((call) => call?.text === "continue")).toEqual([])
      expect(await awaitClaim(failure, { timeoutMs: 1000 })).toBe("retry-owned")
    } finally {
      await dispose()
    }
  })
})

test("N20 walks the fallback chain after a compaction ends", async () => {
  const switched = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      for (const terminal of ["session.compaction.ended", "session.compacted"]) {
        const sessionID = `ses_after_${terminal.split(".").at(-1)}`
        const input = { ...childRequest(), sessionID }
        await feed.requestHook(input)
        await awaitFeedConsumed(feed, { type: "session.compaction.started", properties: { sessionID } }, `${terminal} started`)
        await awaitFeedConsumed(feed, { type: terminal, properties: { sessionID } }, terminal)
        await awaitFeedConsumed(feed, quotaFailureEvent(sessionID), `${terminal} failure`)
      }
      expect(switched).toEqual([
        { sessionID: "ses_after_ended", model: { providerID: "openai", id: "gpt-6-luna-fast" } },
        { sessionID: "ses_after_compacted", model: { providerID: "openai", id: "gpt-6-luna-fast" } },
      ])
    } finally {
      await dispose()
    }
  })
})

test("N20 does not arm the post-compaction monitor on session.compaction.failed", async () => {
  const originalMetadata = nativeManifest.metadata
  nativeManifest.metadata = { global: { gates: { preemptive_compaction: true } } }
  const feed = createEventFeed()
  const registrations = []
  const compacted = []
  let currentMessage
  const context = {
    location: { directory: "/native-v2" },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "Explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: [{ providerID: "openai", id: "gpt-5", limit: { context: 100_000 } }] }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => {
        registrations.push({ name, handler })
        return { dispose() {} }
      },
      context: async () => [currentMessage],
      compact: async (input) => { compacted.push(input) },
      prompt: async () => ({ data: {} }),
    },
    tool: { transform: async (callback) => { callback({ add() {} }); return { dispose() {} } } },
  }
  try {
    await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
      const dispose = await plugin.setup(context)
      try {
        await awaitFeedConsumed(feed, { type: "session.compaction.failed", properties: { sessionID: "ses_failed_compaction" } }, "compaction failed")
        const contextRegistration = registrations.find((registration) => registration.name === "context")
        expect(typeof contextRegistration?.handler).toBe("function")
        for (const id of ["m1", "m2", "m3"]) {
          currentMessage = {
            id,
            type: "assistant",
            model: { providerID: "openai", id: "gpt-5" },
            tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [{ type: "reasoning", text: "thinking" }],
          }
          await contextRegistration.handler({
            sessionID: "ses_failed_compaction",
            agent: "explore",
            model: { providerID: "openai", modelID: "gpt-5" },
            system: [],
            messages: [{ role: "user", content: "go" }],
            options: {},
          })
        }
        // A failed compaction never lands, so the degradation monitor must not
        // have been armed: three no-text tails trigger no recovery compaction.
        expect(compacted).toEqual([])
      } finally {
        await dispose()
      }
    })
  } finally {
    if (originalMetadata === undefined) delete nativeManifest.metadata
    else nativeManifest.metadata = originalMetadata
  }
})

function tokenLimitFailureEvent(sessionID) {
  return {
    type: "session.execution.failed",
    data: { sessionID, error: { name: "ContextLengthError", message: "prompt is too long for this context length" } },
  }
}

test("N20 suppresses a token-limit execution.failed during in-flight compaction before context recovery can compact", async () => {
  const compacted = []
  const switched = []
  const prompts = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  context.session.compact = async (input) => { compacted.push(input) }
  context.session.prompt = async (input) => { prompts.push(input); return { data: {} } }
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      await feed.requestHook(childRequest())
      await awaitFeedConsumed(feed, { type: "session.compaction.started", properties: { sessionID: "ses_child" } }, "compaction started")
      const failure = tokenLimitFailureEvent("ses_child")
      await awaitFeedConsumed(feed, failure, "token-limit execution failed")
      expect(compacted).toEqual([])
      expect(switched).toEqual([])
      expect(prompts.filter((call) => call?.text === "continue")).toEqual([])
      expect(await awaitClaim(failure, { timeoutMs: 1000 })).toBe("retry-owned")
    } finally {
      await dispose()
    }
  })
})

test("N20 suppresses the paired token-limit execution.failed after compaction.failed without a second compact", async () => {
  const compacted = []
  const switched = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  context.session.compact = async (input) => { compacted.push(input) }
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      await feed.requestHook(childRequest())
      await awaitFeedConsumed(feed, { type: "session.compaction.started", properties: { sessionID: "ses_child" } }, "compaction started")
      await awaitFeedConsumed(feed, { type: "session.compaction.failed", properties: { sessionID: "ses_child" } }, "compaction failed")
      const failure = tokenLimitFailureEvent("ses_child")
      await awaitFeedConsumed(feed, failure, "paired token-limit failure")
      expect(compacted).toEqual([])
      expect(switched).toEqual([])
      expect(await awaitClaim(failure, { timeoutMs: 1000 })).toBe("retry-owned")
    } finally {
      await dispose()
    }
  })
})

test("N20 never suppresses a MessageAbortedError during in-flight compaction and the model chain still walks", async () => {
  const switched = []
  const prompts = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  context.session.prompt = async (input) => { prompts.push(input); return { data: {} } }
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      await feed.requestHook(childRequest())
      await awaitFeedConsumed(feed, { type: "session.compaction.started", properties: { sessionID: "ses_child" } }, "compaction started")
      await awaitFeedConsumed(feed, {
        type: "session.error",
        data: { sessionID: "ses_child", error: { name: "MessageAbortedError", message: "aborted" } },
      }, "aborted failure")
      expect(switched).toEqual([{ sessionID: "ses_child", model: { providerID: "openai", id: "gpt-6-luna-fast" } }])
      expect(prompts.filter((call) => call?.text === "continue")).toEqual([])
    } finally {
      await dispose()
    }
  })
})

test("N20 latch survives a session.error and suppresses the next paired execution.failed as retry-owned", async () => {
  const switched = []
  const prompts = []
  const feed = createEventFeed()
  const context = reactiveFallbackContext(feed, {
    switchModel: async (input) => { switched.push(input); return { data: {} } },
  })
  context.session.prompt = async (input) => { prompts.push(input); return { data: {} } }
  await withLiveAgentConfig({ explore: { fallback_models: ["openai/gpt-6-luna-fast(low)"] } }, async () => {
    const dispose = await plugin.setup(context)
    try {
      await feed.requestHook(childRequest())
      await awaitFeedConsumed(feed, { type: "session.compaction.started", properties: { sessionID: "ses_child" } }, "compaction started")
      await awaitFeedConsumed(feed, { type: "session.compaction.failed", properties: { sessionID: "ses_child" } }, "compaction failed")
      await awaitFeedConsumed(feed, {
        type: "session.error",
        data: { sessionID: "ses_child", error: { name: "QuotaExceededError", message: "quota exceeded" } },
      }, "unpaired session.error")
      expect(switched).toHaveLength(1)
      expect(prompts.filter((call) => call?.text === "continue")).toHaveLength(1)
      const failure = quotaFailureEvent("ses_child")
      await awaitFeedConsumed(feed, failure, "paired execution.failed")
      expect(switched).toHaveLength(1)
      expect(prompts.filter((call) => call?.text === "continue")).toHaveLength(1)
      expect(await awaitClaim(failure, { timeoutMs: 1000 })).toBe("retry-owned")
    } finally {
      await dispose()
    }
  })
})

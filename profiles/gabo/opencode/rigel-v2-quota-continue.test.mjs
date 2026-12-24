import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "./rigel-v2-native.mjs"
import { createQuotaContinueController } from "./rigel-v2-quota-continue.mjs"

// Deterministic event feed, identical in behavior to the runtime test helper:
// the generator blocks until an event is pushed and signals consumption only
// after the runtime requested the next event, so no test depends on a sleep.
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

const QUOTA_ERROR = { name: "QuotaExceededError", message: "quota exceeded" }

function rungModels(count, providerID = "openai") {
  return [
    { providerID: "opencode-go", id: "grok-4.7", enabled: true },
    ...Array.from({ length: count }, (_, index) => ({
      providerID,
      id: `quota-rung-${index + 1}`,
      enabled: true,
    })),
  ]
}

function fallbackSelectors(models) {
  return models
    .filter((model) => model.id.startsWith("quota-rung-"))
    .map((model) => `${model.providerID}/${model.id}`)
}

function quotaContext(feed, options = {}) {
  const promptCalls = []
  const switchCalls = []
  const syntheticCalls = []
  let childIndex = 0
  const childIDs = options.childIDs ?? ["ses_child"]
  const storage = (() => {
    const map = new Map()
    return {
      get: async (key) => map.get(key),
      set: async (key, value) => { map.set(key, value) },
      remove: async (key) => { map.delete(key) },
      scan: async () => ({ entries: [] }),
    }
  })()
  const session = {
    hook: async (name, handler) => {
      if (name === "model.request") feed.requestHook = handler
      if (name === "prompt") feed.promptHook = handler
      if (name === "context") feed.contextHook = handler
      return { dispose() {} }
    },
    create: async () => {
      const id = childIDs[Math.min(childIndex, childIDs.length - 1)]
      childIndex += 1
      return { data: { id } }
    },
    prompt: async (input) => {
      promptCalls.push(input)
      return { data: {} }
    },
    get: async ({ sessionID }) => ({ data: { id: sessionID } }),
    list: async () => ({ data: [] }),
    wait: async () => {},
    context: typeof options.context === "function"
      ? options.context
      : async () => [{ type: "assistant", content: [{ type: "text", text: "done" }] }],
  }
  if (options.switchModel !== false) {
    session.switchModel = async (input) => {
      switchCalls.push(input)
      if (typeof options.switchModel === "function") return await options.switchModel(input)
      return { data: {} }
    }
  }
  if (options.synthetic === true) {
    session.synthetic = async (input) => {
      syntheticCalls.push(input)
      return { data: {} }
    }
  }
  if (typeof options.context === "function") session.context = options.context
  const context = {
    location: { directory: "/native-v2" },
    config: options.config ?? {},
    storage,
    agent: {
      list: async () => ({
        data: options.agents ?? [
          { id: "explore", name: "explore", mode: "subagent" },
          { id: "oracle", name: "oracle", mode: "subagent" },
          { id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" },
        ],
      }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: options.models ?? [] }) },
    event: { subscribe: feed.subscribe },
    session,
    tool: {
      transform: async (callback) => {
        let definition
        callback({
          add: (value) => { if (value?.name === "rigel_task") definition = value },
          get: () => definition,
        })
        if (definition) feed.definition = definition
        return { dispose() {} }
      },
    },
  }
  return { context, promptCalls, switchCalls, syntheticCalls }
}

async function withLiveConfig(config, run) {
  const sandbox = mkdtempSync(join(tmpdir(), "rigel-quota-continue-"))
  const home = join(sandbox, "home")
  mkdirSync(join(home, ".omo"), { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), `${JSON.stringify(config, null, 2)}\n`)
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    return await run()
  } finally {
    process.env.HOME = previousHome
    rmSync(sandbox, { recursive: true, force: true })
  }
}

function requestFor(sessionID, agent) {
  return {
    sessionID,
    agent,
    model: { providerID: "opencode-go", modelID: "grok-4.7" },
    request: new Request("https://example.invalid/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "grok-4.7", messages: [{ role: "user", content: "work" }] }),
    }),
  }
}

function quotaEvent(sessionID, { error = QUOTA_ERROR, type = "session.error" } = {}) {
  return { type, data: { sessionID, error } }
}

function toward(promise, label, ms = 3000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)),
  ])
}

async function pushAndAwait(feed, event, label) {
  const consumed = feed.consumed()
  feed.push(event)
  await toward(consumed, label)
}

function continuePrompts(promptCalls, sessionID) {
  return promptCalls.filter((call) => call?.sessionID === sessionID && call?.text === "continue")
}

test("main session sends exactly six literal continue prompts on consecutive quota errors", async () => {
  // given: a main session tracked through model.request (not child seeding), no
  // Goal, background task, idle or succeeded event, and a seven-rung chain
  const models = rungModels(7)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models, synthetic: true })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_main", "explore"))

      // when: eight quota errors arrive for the same main session
      for (let index = 0; index < 8; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_main"), `quota error ${index + 1}`)
      }

      // then: exactly six literal continue prompts to the same session
      expect(harness.promptCalls).toHaveLength(6)
      for (const call of harness.promptCalls) {
        expect(call.sessionID).toBe("ses_main")
        expect(call.text).toBe("continue")
        expect(call.resume).toBe(true)
      }
      expect(harness.syntheticCalls.length).toBeGreaterThanOrEqual(1)
      expect(harness.syntheticCalls[0].sessionID).toBe("ses_main")
      expect(typeof harness.syntheticCalls[0].text).toBe("string")
      expect(harness.syntheticCalls[0].text.length).toBeGreaterThan(0)
    } finally {
      await dispose()
    }
  })
})

test("a chain of four models stops before six continues and leaves a visible notice", async () => {
  // given: four fallback rungs and a session with a visible synthetic surface
  const models = rungModels(4)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models, synthetic: true })
  const logs = []
  const originalError = console.error
  console.error = (...args) => { logs.push(args.map((value) => (typeof value === "string" ? value : String(value))).join(" ")) }
  try {
    await withLiveConfig(config, async () => {
      const dispose = await plugin.setup(harness.context)
      try {
        await feed.requestHook(requestFor("ses_chain4", "explore"))

        // when: six quota errors exceed the four-rung chain
        for (let index = 0; index < 6; index += 1) {
          await pushAndAwait(feed, quotaEvent("ses_chain4"), `chain4 error ${index + 1}`)
        }

        // then: four continues, one visible stop notice, and the structured stop log
        expect(continuePrompts(harness.promptCalls, "ses_chain4")).toHaveLength(4)
        expect(harness.syntheticCalls).toHaveLength(1)
        expect(harness.syntheticCalls[0].sessionID).toBe("ses_chain4")
        expect(typeof harness.syntheticCalls[0].text).toBe("string")
        expect(harness.syntheticCalls[0].text.length).toBeGreaterThan(0)
        expect(logs.some((line) => line.includes("Native V2 quota continue") && line.includes("outcome=stopped") && line.includes("reason=models_exhausted"))).toBe(true)
      } finally {
        await dispose()
      }
    })
  } finally {
    console.error = originalError
  }
})

test("a named agent quota failure continues its own session", async () => {
  // given: a named agent with four fallback rungs
  const models = rungModels(4)
  const config = { agents: { oracle: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_named", "oracle"))

      // when
      for (let index = 0; index < 3; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_named"), `named error ${index + 1}`)
      }

      // then
      expect(continuePrompts(harness.promptCalls, "ses_named")).toHaveLength(3)
      expect(continuePrompts(harness.promptCalls, "ses_parent")).toHaveLength(0)
    } finally {
      await dispose()
    }
  })
})

test("a category child quota failure continues the same session", async () => {
  // given: a category child seeded with the user's chain
  const models = rungModels(4)
  const config = {
    categories: {
      "unspecified-low": { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) },
    },
  }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models, childIDs: ["ses_category_child"] })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.definition.execute({ category: "unspecified-low", prompt: "Work." }, { sessionID: "ses_parent" })

      // when
      for (let index = 0; index < 2; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_category_child"), `category error ${index + 1}`)
      }

      // then
      expect(continuePrompts(harness.promptCalls, "ses_category_child")).toHaveLength(2)
    } finally {
      await dispose()
    }
  })
})

test("a background child quota failure continues its own session", async () => {
  // given: an admitted background child
  const models = rungModels(4)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models, childIDs: ["ses_bg_child"] })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.definition.execute(
        { subagent_type: "explore", prompt: "Work.", run_in_background: true },
        { sessionID: "ses_parent" },
      )

      // when
      for (let index = 0; index < 2; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_bg_child"), `background error ${index + 1}`)
      }

      // then
      expect(continuePrompts(harness.promptCalls, "ses_bg_child")).toHaveLength(2)
      expect(harness.switchCalls.filter((call) => call.sessionID === "ses_bg_child")).toHaveLength(2)
    } finally {
      await dispose()
    }
  })
})

test("terminal_quota_exhausted enters the quota continue loop", async () => {
  // given: a seven-rung chain and a permanent terminal quota error
  const models = rungModels(7)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models })
  const terminalError = { data: { type: "terminal_quota_exhausted", message: "terminal quota exhausted" } }
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_terminal", "explore"))

      // when
      for (let index = 0; index < 7; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_terminal", { error: terminalError }), `terminal error ${index + 1}`)
      }

      // then
      expect(continuePrompts(harness.promptCalls, "ses_terminal")).toHaveLength(6)
    } finally {
      await dispose()
    }
  })
})

test("hard billing limit enters the quota continue loop", async () => {
  // given: a seven-rung chain and a hard billing limit error message
  const models = rungModels(7)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models })
  const billingError = { message: "hard billing limit reached" }
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_billing", "explore"))

      // when
      for (let index = 0; index < 7; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_billing", { error: billingError }), `billing error ${index + 1}`)
      }

      // then
      expect(continuePrompts(harness.promptCalls, "ses_billing")).toHaveLength(6)
    } finally {
      await dispose()
    }
  })
})

test("ProviderModelNotFoundError enters the quota continue loop", async () => {
  // given: a seven-rung chain and a missing model error
  const models = rungModels(7)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_model_missing", "explore"))

      // when
      for (let index = 0; index < 7; index += 1) {
        await pushAndAwait(
          feed,
          quotaEvent("ses_model_missing", { error: { name: "ProviderModelNotFoundError" } }),
          `model missing error ${index + 1}`,
        )
      }

      // then
      expect(continuePrompts(harness.promptCalls, "ses_model_missing")).toHaveLength(6)
    } finally {
      await dispose()
    }
  })
})

test("session.error and session.execution.failed for one failure consume one continue", async () => {
  // given: a session seeded with a four-rung chain
  const models = rungModels(4)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_duplicate", "explore"))

      // when: the same failure is reported first with an error and then without
      await pushAndAwait(feed, quotaEvent("ses_duplicate"), "first failure event")
      await pushAndAwait(
        feed,
        { type: "session.execution.failed", data: { sessionID: "ses_duplicate" } },
        "duplicate failure event",
      )

      // then: one switch and one continue for that single failure
      expect(continuePrompts(harness.promptCalls, "ses_duplicate")).toHaveLength(1)
      expect(harness.switchCalls.filter((call) => call.sessionID === "ses_duplicate")).toHaveLength(1)
    } finally {
      await dispose()
    }
  })
})

test("a throwing switchModel sends no continue and consumes no quota attempt", async () => {
  // given: a long chain whose first two switches fail
  const models = rungModels(10)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  let rejectSwitch = true
  const harness = quotaContext(feed, {
    models,
    switchModel: async () => {
      if (rejectSwitch) throw new Error("switch rejected")
      return { data: {} }
    },
  })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_switch_throw", "explore"))

      // when: two failures hit a throwing switchModel, then the switch recovers
      for (let index = 0; index < 2; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_switch_throw"), `throwing error ${index + 1}`)
      }
      expect(continuePrompts(harness.promptCalls, "ses_switch_throw")).toHaveLength(0)
      rejectSwitch = false
      for (let index = 0; index < 6; index += 1) {
        await pushAndAwait(feed, quotaEvent("ses_switch_throw"), `recovering error ${index + 1}`)
      }

      // then: none of the six attempts was lost to the two failed switches
      expect(continuePrompts(harness.promptCalls, "ses_switch_throw")).toHaveLength(6)
    } finally {
      await dispose()
    }
  })
})

test("an absent switchModel sends no continue", async () => {
  // given: a session whose context exposes no switchModel API
  const models = rungModels(4)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models, switchModel: false })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_no_switch", "explore"))

      // when
      await pushAndAwait(feed, quotaEvent("ses_no_switch"), "no-switch error")
      await pushAndAwait(feed, quotaEvent("ses_no_switch"), "no-switch second error")

      // then
      expect(continuePrompts(harness.promptCalls, "ses_no_switch")).toHaveLength(0)
    } finally {
      await dispose()
    }
  })
})

test("failed switchModel attempts do not consume chain rungs before six continues", async () => {
  // given: a six-rung chain whose first two switches fail
  const models = rungModels(6)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  let rejectSwitch = true
  const harness = quotaContext(feed, {
    models,
    switchModel: async () => {
      if (rejectSwitch) throw new Error("switch rejected")
      return { data: {} }
    },
  })
  const logs = []
  const originalError = console.error
  console.error = (...args) => { logs.push(args.map((value) => (typeof value === "string" ? value : String(value))).join(" ")) }
  try {
    await withLiveConfig(config, async () => {
      const dispose = await plugin.setup(harness.context)
      try {
        await feed.requestHook(requestFor("ses_chain_tx", "explore"))

        // when: two failures hit throwing switches, then the switch recovers six times
        for (let index = 0; index < 2; index += 1) {
          await pushAndAwait(feed, quotaEvent("ses_chain_tx"), `throwing error ${index + 1}`)
        }
        expect(continuePrompts(harness.promptCalls, "ses_chain_tx")).toHaveLength(0)
        rejectSwitch = false
        for (let index = 0; index < 6; index += 1) {
          await pushAndAwait(feed, quotaEvent("ses_chain_tx"), `tx error ${index + 1}`)
        }

        // then: all six continues land and no models_exhausted stop is logged
        expect(continuePrompts(harness.promptCalls, "ses_chain_tx")).toHaveLength(6)
        expect(logs.some((line) => line.includes("Native V2 quota continue") && line.includes("reason=models_exhausted"))).toBe(false)
      } finally {
        await dispose()
      }
    })
  } finally {
    console.error = originalError
  }
})

test("a confirmed model switch opens a new dedupe generation for identical error text", async () => {
  // given: a four-rung chain seeded on grok
  const models = rungModels(4)
  const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
  const feed = createEventFeed()
  const harness = quotaContext(feed, { models })
  await withLiveConfig(config, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.requestHook(requestFor("ses_mixed_types", "explore"))

      // when: failure 1 is execution.failed on grok, failure 2 is session.error
      // on the switched model with the same error, then its complementary event
      await pushAndAwait(
        feed,
        { type: "session.execution.failed", data: { sessionID: "ses_mixed_types", error: QUOTA_ERROR, model: "opencode-go/grok-4.7" } },
        "failure 1 execution.failed",
      )
      expect(continuePrompts(harness.promptCalls, "ses_mixed_types")).toHaveLength(1)
      await pushAndAwait(
        feed,
        { type: "session.error", data: { sessionID: "ses_mixed_types", error: QUOTA_ERROR, model: "openai/quota-rung-1" } },
        "failure 2 session.error",
      )
      expect(continuePrompts(harness.promptCalls, "ses_mixed_types")).toHaveLength(2)
      await pushAndAwait(
        feed,
        { type: "session.execution.failed", data: { sessionID: "ses_mixed_types", error: QUOTA_ERROR, model: "openai/quota-rung-1" } },
        "failure 2 complement execution.failed",
      )

      // then: two continues for two failures, and the complement stays deduplicated
      expect(continuePrompts(harness.promptCalls, "ses_mixed_types")).toHaveLength(2)
    } finally {
      await dispose()
    }
  })
})

for (const nonQuotaCase of [
  { label: "MessageAbortedError", error: { name: "MessageAbortedError" } },
  { label: "context_overflow", error: { name: "ContextOverflowError" } },
]) {
  test(`a non-quota ${nonQuotaCase.label} failure switches the model without sending continue`, async () => {
    // given: a four-rung chain and a session with a visible synthetic surface
    const models = rungModels(4)
    const config = { agents: { explore: { model: "opencode-go/grok-4.7", fallback_models: fallbackSelectors(models) } } }
    const feed = createEventFeed()
    const sessionID = `ses_non_quota_${nonQuotaCase.label}`
    const harness = quotaContext(feed, { models, synthetic: true })
    await withLiveConfig(config, async () => {
      const dispose = await plugin.setup(harness.context)
      try {
        await feed.requestHook(requestFor(sessionID, "explore"))

        // when: a non-quota failure arrives with a chain available
        await pushAndAwait(feed, quotaEvent(sessionID, { error: nonQuotaCase.error }), `${nonQuotaCase.label} failure`)

        // then: the reactive switch still happens, no continue is prompted, and
        // no quota stop notice is written
        expect(harness.switchCalls.filter((call) => call.sessionID === sessionID).length).toBeGreaterThanOrEqual(1)
        expect(continuePrompts(harness.promptCalls, sessionID)).toHaveLength(0)
        expect(harness.syntheticCalls.filter((call) => call.sessionID === sessionID)).toHaveLength(0)
      } finally {
        await dispose()
      }
    })
  })
}

test("models_distribution round_robin rotates reactive fallback rungs per target while controls hold", async () => {
  // Unique targets keep the module-level distributeModels cursor isolated.
  const rrAgent = "quota-rr-agent"
  const seqAgent = "quota-seq-agent"
  const n51Agent = "quota-n51-agent"
  const limitAgent = "quota-limit-agent"

  // Control 1: round_robin alternates the same target while sequential stays fixed.
  {
    const models = rungModels(2)
    const selectors = fallbackSelectors(models)
    const feed = createEventFeed()
    const harness = quotaContext(feed, { models })
    await withLiveConfig({
      agents: {
        [rrAgent]: { model: "opencode-go/grok-4.7", fallback_models: selectors, models_distribution: "round_robin" },
        [seqAgent]: { model: "opencode-go/grok-4.7", fallback_models: selectors, models_distribution: "sequential" },
      },
    }, async () => {
      const dispose = await plugin.setup(harness.context)
      try {
        await feed.requestHook(requestFor("ses_rr_1", rrAgent))
        await feed.requestHook(requestFor("ses_rr_2", rrAgent))
        await feed.requestHook(requestFor("ses_seq_1", seqAgent))
        await feed.requestHook(requestFor("ses_seq_2", seqAgent))
        await pushAndAwait(feed, quotaEvent("ses_rr_1"), "round_robin first session")
        await pushAndAwait(feed, quotaEvent("ses_rr_2"), "round_robin second session")
        await pushAndAwait(feed, quotaEvent("ses_seq_1"), "sequential first session")
        await pushAndAwait(feed, quotaEvent("ses_seq_2"), "sequential second session")
        const switchedFor = (sessionID) => harness.switchCalls
          .filter((call) => call.sessionID === sessionID)
          .map((call) => call.model.id)
        expect(switchedFor("ses_rr_1")).toEqual(["quota-rung-1"])
        expect(switchedFor("ses_rr_2")).toEqual(["quota-rung-2"])
        expect(switchedFor("ses_seq_1")).toEqual(["quota-rung-1"])
        expect(switchedFor("ses_seq_2")).toEqual(["quota-rung-1"])
      } finally {
        await dispose()
      }
    })
  }

  // Control 2 (N51): round_robin only reorders the chain already filtered by
  // exclude_models / allowedProviders, so the disallowed rung never wins.
  {
    const models = [
      { providerID: "opencode-go", id: "grok-4.7", enabled: true },
      { providerID: "openai", id: "quota-rung-1", enabled: true },
      { providerID: "deepseek", id: "quota-rung-2", enabled: true },
    ]
    const feed = createEventFeed()
    const harness = quotaContext(feed, { models })
    await withLiveConfig({
      exclude_models: ["openai/quota-rung-1"],
      task: { allowedProviders: ["deepseek"] },
      agents: {
        [n51Agent]: {
          model: "opencode-go/grok-4.7",
          fallback_models: ["openai/quota-rung-1", "deepseek/quota-rung-2"],
          models_distribution: "round_robin",
        },
      },
    }, async () => {
      const dispose = await plugin.setup(harness.context)
      try {
        await feed.requestHook(requestFor("ses_n51_1", n51Agent))
        await feed.requestHook(requestFor("ses_n51_2", n51Agent))
        await pushAndAwait(feed, quotaEvent("ses_n51_1"), "N51 first session")
        await pushAndAwait(feed, quotaEvent("ses_n51_2"), "N51 second session")
        const switchedFor = (sessionID) => harness.switchCalls
          .filter((call) => call.sessionID === sessionID)
          .map((call) => call.model.id)
        expect(switchedFor("ses_n51_1")).toEqual(["quota-rung-2"])
        expect(switchedFor("ses_n51_2")).toEqual(["quota-rung-2"])
      } finally {
        await dispose()
      }
    })
  }

  // Control 3: round_robin does not raise or bypass the six-continue cap.
  {
    const models = rungModels(7)
    const feed = createEventFeed()
    const harness = quotaContext(feed, { models, synthetic: true })
    await withLiveConfig({
      agents: {
        [limitAgent]: {
          model: "opencode-go/grok-4.7",
          fallback_models: fallbackSelectors(models),
          models_distribution: "round_robin",
        },
      },
    }, async () => {
      const dispose = await plugin.setup(harness.context)
      try {
        await feed.requestHook(requestFor("ses_limit", limitAgent))
        for (let index = 0; index < 7; index += 1) {
          await pushAndAwait(feed, quotaEvent("ses_limit"), `limit failure ${index + 1}`)
        }
        expect(continuePrompts(harness.promptCalls, "ses_limit")).toHaveLength(6)
      } finally {
        await dispose()
      }
    })
  }
})

test("quota continue exposes whether a failure dispatch is in flight without creating state", () => {
  const controller = createQuotaContinueController({ log: () => {} })
  expect(controller.isFailureInFlight("ses_absent")).toBe(false)

  const admitted = controller.beginFailure("ses_active", {
    error: { name: "QuotaExceededError", message: "quota exceeded" },
    eventType: "session.error",
    model: "openai/rung",
  })
  expect(admitted.status).toBe("accepted")
  expect(controller.isFailureInFlight("ses_active")).toBe(true)

  controller.endFailure("ses_active")
  expect(controller.isFailureInFlight("ses_active")).toBe(false)
})

test("reactive round_robin resolves a display-name hook agent to the same proactive target cursor", async () => {
  const models = rungModels(2)
  const selectors = fallbackSelectors(models)
  const feed = createEventFeed()
  const harness = quotaContext(feed, {
    models,
    childIDs: ["ses_delegated"],
    agents: [{ id: "quota-display", name: "Quota-display - worker", mode: "subagent" }],
  })
  await withLiveConfig({
    agents: {
      "quota-display": {
        model: "opencode-go/grok-4.7",
        fallback_models: selectors,
        models_distribution: "round_robin",
      },
    },
  }, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      // Proactive delegation resolves through the inventory id and advances
      // the shared `agent:quota-display` cursor once.
      await feed.definition.execute(
        { subagent_type: "Quota-display - worker", prompt: "Work." },
        { sessionID: "ses_parent" },
      )
      // The request hook carries the display name for a second session.
      await feed.requestHook(requestFor("ses_display", "Quota-display - worker"))

      await pushAndAwait(feed, quotaEvent("ses_display"), "display-name failure")
      await pushAndAwait(feed, quotaEvent("ses_delegated"), "delegated failure")

      const switchedFor = (sessionID) => harness.switchCalls
        .filter((call) => call.sessionID === sessionID)
        .map((call) => call.model.id)
      expect(switchedFor("ses_display")).toEqual(["quota-rung-2"])
      expect(switchedFor("ses_delegated")).toEqual(["quota-rung-1"])
    } finally {
      await dispose()
    }
  })
})

test("reactive round_robin follows the category distribution policy and target", async () => {
  const models = rungModels(2)
  const categoryName = "quota-rr-category"
  const feed = createEventFeed()
  const harness = quotaContext(feed, {
    models,
    childIDs: ["ses_cat_a", "ses_cat_b"],
    agents: [{ id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" }],
  })
  await withLiveConfig({
    categories: {
      [categoryName]: {
        model: "opencode-go/grok-4.7",
        fallback_models: fallbackSelectors(models),
        models_distribution: "round_robin",
      },
    },
  }, async () => {
    const dispose = await plugin.setup(harness.context)
    try {
      await feed.definition.execute({ category: categoryName, prompt: "Work A." }, { sessionID: "ses_parent" })
      await feed.definition.execute({ category: categoryName, prompt: "Work B." }, { sessionID: "ses_parent" })

      await pushAndAwait(feed, quotaEvent("ses_cat_a"), "category A failure")
      await pushAndAwait(feed, quotaEvent("ses_cat_b"), "category B failure")

      const switchedFor = (sessionID) => harness.switchCalls
        .filter((call) => call.sessionID === sessionID)
        .map((call) => call.model.id)
      expect(switchedFor("ses_cat_a")).toEqual(["quota-rung-1"])
      expect(switchedFor("ses_cat_b")).toEqual(["quota-rung-2"])
    } finally {
      await dispose()
    }
  })
})

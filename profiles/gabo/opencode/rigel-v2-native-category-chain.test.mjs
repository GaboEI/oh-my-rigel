/**
 * Bloque 14: explicit category chains are JSON-only.
 *
 * `categories.<name>.models` declared in `~/.omo/omo.jsonc` is the ONLY
 * authoritative chain for an explicit category. It is filtered by
 * `task.allowedProviders`, `exclude_models` and the live inventory and walked
 * in the order the user wrote. It must NEVER be replaced by the canonical
 * `CATEGORY_MODEL_CHAINS` manifest chain or by `agents["Sisyphus-Junior"].models`.
 * When nothing declared survives, the child fails closed with a typed
 * `model_unavailable` error before `session.create`.
 *
 * The 9 categories below mirror a representative operator `omo.jsonc`
 * category.models layout (fixture data only; no host path).
 */
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "./rigel-v2-native.mjs"
import { resolveCategory } from "./rigel-v2-native-categories.mjs"
import { resolveEffectiveChain } from "./rigel-v2-native-explicit-chain.mjs"

const REAL_CATEGORIES = {
  "visual-engineering": {
    models: [
      "openai/gpt-6-luna",
      "opencode-go/deepseek-v4.1-flash",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  artistry: {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "openai/gpt-6-luna",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  "deep-low": {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "openai/gpt-6-luna",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  "deep-high": {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "openai/gpt-5.6-sol",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  ultrabrain: {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "openai/gpt-6-luna",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  quick: {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "openai/gpt-6-luna",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  writing: {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "openai/gpt-6-luna",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  "unspecified-low": {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "openai/gpt-6-luna",
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
  "unspecified-high": {
    models: [
      "opencode-go/deepseek-v4.1-flash",
      "zai-coding-plan/glm-5.3-flash",
      "openai/gpt-5.6-sol",
      { model: "anthropic/claude-sonnet-5-5", reasoning: "medium" },
      "go-pool/iceman-contributor-free",
      "opencode-go/beam-free",
      "openrouter/z-ai/glm-5.3-flash",
    ],
  },
}

const CATEGORY_NAMES = Object.keys(REAL_CATEGORIES)

const DECLARED_INVENTORY = [
  "openai/gpt-6-luna",
  "opencode-go/deepseek-v4.1-flash",
  "go-pool/iceman-contributor-free",
  "opencode-go/beam-free",
  "openrouter/z-ai/glm-5.3-flash",
  "openai/gpt-5.6-sol",
  "zai-coding-plan/glm-5.3-flash",
  "anthropic/claude-sonnet-5-5",
]

// Decoys from CATEGORY_MODEL_CHAINS (plus a few neighbouring canonical rungs).
// The inventory SERVES them so a manifest fallback would be selected if the
// guard regressed; no session.create may pick one unless the user explicitly
// declared that exact id at the winning position.
const DECOY_INVENTORY = [
  "opencode-go/kimi-k3",
  "openai/gpt-6-astra",
  "openai/gpt-6.1-sol",
  "zai-coding-plan/glm-5.3",
  "openai/gpt-6-luna-fast",
  "anthropic/claude-fable-5-2",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-sonnet-5",
  "deepseek/deepseek-flash",
  "opencode-go/minimax-m3",
  "opencode-go/minimax-m2.7",
]

const DECOY_IDS = ["kimi-k3", "gpt-6-astra", "gpt-6.1-sol", "glm-5.3-flash", "glm-5.3"]

const SCENARIOS = [
  {
    label: "openai excluded",
    allowedProviders: ["openrouter", "opencode-go", "zai-coding-plan", "google"],
    expected: {
      "visual-engineering": "opencode-go/deepseek-v4.1-flash",
      artistry: "opencode-go/deepseek-v4.1-flash",
      "deep-low": "opencode-go/deepseek-v4.1-flash",
      "deep-high": "opencode-go/deepseek-v4.1-flash",
      ultrabrain: "opencode-go/deepseek-v4.1-flash",
      quick: "opencode-go/deepseek-v4.1-flash",
      writing: "opencode-go/deepseek-v4.1-flash",
      "unspecified-low": "opencode-go/deepseek-v4.1-flash",
      "unspecified-high": "opencode-go/deepseek-v4.1-flash",
    },
  },
  {
    label: "opencode-go excluded",
    allowedProviders: ["openai", "openrouter", "zai-coding-plan", "google"],
    expected: {
      "visual-engineering": "openai/gpt-6-luna",
      artistry: "openai/gpt-6-luna",
      "deep-low": "openai/gpt-6-luna",
      "deep-high": "openai/gpt-5.6-sol",
      ultrabrain: "openai/gpt-6-luna",
      quick: "openai/gpt-6-luna",
      writing: "openai/gpt-6-luna",
      "unspecified-low": "openai/gpt-6-luna",
      "unspecified-high": "zai-coding-plan/glm-5.3-flash",
    },
  },
]

function modelRow(selector) {
  const slash = selector.indexOf("/")
  return { providerID: selector.slice(0, slash), id: selector.slice(slash + 1), enabled: true }
}

function selectorOf(model) {
  return model?.providerID && model?.id ? `${model.providerID}/${model.id}` : undefined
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
    requestHook: undefined,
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

function runtimeHarness({ inventory, directory }) {
  const createdSessions = []
  const switchCalls = []
  const promptCalls = []
  const feed = createEventFeed()
  let definition
  let createIndex = 0
  const context = {
    location: { directory },
    agent: {
      list: async () => ({
        data: [
          { id: "explore", name: "explore", mode: "subagent" },
          { id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" },
          { id: "multimodal-looker", name: "multimodal-looker", mode: "subagent" },
        ],
      }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: inventory }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => {
        if (name === "model.request") feed.requestHook = handler
        return { dispose() {} }
      },
      create: async (input) => {
        createdSessions.push(input)
        createIndex += 1
        return { data: { id: `ses_child_${createIndex}` } }
      },
      prompt: async (input) => {
        promptCalls.push(input)
        return { data: {} }
      },
      get: async ({ sessionID }) => ({ data: { id: sessionID } }),
      list: async () => ({ data: [] }),
      wait: async () => {},
      context: async () => [{ type: "assistant", content: [{ type: "text", text: "done" }] }],
      switchModel: async (input) => {
        switchCalls.push(input)
        return { data: {} }
      },
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
        return { dispose: async () => {} }
      },
    },
  }
  return {
    context,
    createdSessions,
    switchCalls,
    promptCalls,
    feed,
    get definition() { return definition },
  }
}

async function withRuntime({ config, inventory, run }) {
  const root = mkdtempSync(join(tmpdir(), "rigel-bloque14-"))
  const home = join(root, "home")
  const work = join(root, "work")
  mkdirSync(join(home, ".omo"), { recursive: true })
  mkdirSync(work, { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), `${JSON.stringify(config, null, 2)}\n`)
  const previousHome = process.env.HOME
  process.env.HOME = home
  const harness = runtimeHarness({ inventory: inventory.map(modelRow), directory: work })
  const dispose = await plugin.setup(harness.context)
  try {
    return await run(harness)
  } finally {
    await dispose()
    process.env.HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  }
}

async function captureError(promise) {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

for (const scenario of SCENARIOS) {
  for (const name of CATEGORY_NAMES) {
    test(`explicit category "${name}" walks its declared JSON chain (${scenario.label})`, async () => {
      const expectedSelector = scenario.expected[name]
      await withRuntime({
        config: {
          task: { allowedProviders: scenario.allowedProviders },
          categories: REAL_CATEGORIES,
        },
        inventory: [...DECLARED_INVENTORY, ...DECOY_INVENTORY],
        run: async (harness) => {
          await harness.definition.execute({ category: name, prompt: "Work." }, { sessionID: "ses_parent" })
          expect(harness.createdSessions).toHaveLength(1)
          const model = harness.createdSessions[0].model
          expect(selectorOf(model)).toBe(expectedSelector)
          // The winning model must be a model the USER declared in this
          // category, never a canonical manifest substitution. `glm-5.3-flash`
          // is declared by unspecified-high, so it is the sole allowed match.
          const declaredSelectors = REAL_CATEGORIES[name].models.map((entry) => (typeof entry === "string" ? entry : entry.model))
          expect(declaredSelectors).toContain(selectorOf(model))
          for (const decoy of DECOY_IDS) {
            if (decoy === model.id) {
              expect(declaredSelectors).toContain(expectedSelector)
              continue
            }
            expect(model.id).not.toBe(decoy)
          }
        },
      })
    })
  }
}

test("explicit category whose declared chain is fully blocked by allowedProviders fails model_unavailable with zero session.create", async () => {
  const error = await withRuntime({
    config: {
      task: { allowedProviders: ["google"] },
      categories: {
        quick: { models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"] },
      },
    },
    inventory: [...DECLARED_INVENTORY, ...DECOY_INVENTORY, "google/gemini-3.1-pro"],
    run: async (harness) => {
      const caught = await captureError(harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" }))
      expect(harness.createdSessions).toHaveLength(0)
      return caught
    },
  })
  expect(error).toBeInstanceOf(Error)
  expect(error.code).toBe("model_unavailable")
  expect(error.message).toContain("task.allowedProviders")
  expect(error.message).toContain("openai")
})

test("explicit category models absent from inventory fail closed without manifest substitution or spurious model_unavailable", async () => {
  const error = await withRuntime({
    config: {
      task: { allowedProviders: ["openai", "opencode-go", "openrouter"] },
      categories: {
        quick: { models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"] },
      },
    },
    inventory: [...DECOY_INVENTORY, "opencode-go/beam-free", "openrouter/z-ai/glm-5.3-flash"],
    run: async (harness) => {
      const caught = await captureError(harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" }))
      expect(harness.createdSessions).toHaveLength(0)
      return caught
    },
  })
  expect(error).toBeInstanceOf(Error)
  expect(error.code).not.toBe("model_unavailable")
  expect(error.message).toContain("pinned to the user model(s)")
  expect(error.message).not.toContain("canonical fallback models")
})

test("resolveCategory filters the declared chain by allowedProviders and returns the next declared rung", async () => {
  const client = {
    model: { list: async () => ({ data: [...DECLARED_INVENTORY, ...DECOY_INVENTORY].map(modelRow) }) },
  }
  const result = await resolveCategory(client, { directory: "/project" }, "quick", {
    userCategories: REAL_CATEGORIES,
    allowedProviders: ["openai", "opencode-go", "openrouter", "zai-coding-plan", "google"],
  })
  expect(result.explicit).toBe(true)
  expect(result.model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })
  expect(result.fallbackChain).toEqual([
    { providers: ["opencode-go"], model: "deepseek-v4.1-flash" },
    { providers: ["openai"], model: "gpt-6-luna" },
    { providers: ["opencode-go"], model: "beam-free" },
    { providers: ["openrouter"], model: "z-ai/glm-5.3-flash" },
  ])
})

test("resolveCategory filters the declared chain by allowedProviders when openai is out", async () => {
  const client = {
    model: { list: async () => ({ data: [...DECLARED_INVENTORY, ...DECOY_INVENTORY].map(modelRow) }) },
  }
  const result = await resolveCategory(client, { directory: "/project" }, "visual-engineering", {
    userCategories: REAL_CATEGORIES,
    allowedProviders: ["openrouter", "opencode-go", "zai-coding-plan", "google"],
  })
  expect(result.model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })
  expect(result.fallbackChain.map((rung) => rung.providers)).toEqual([
    ["opencode-go"],
    ["opencode-go"],
    ["openrouter"],
  ])
  expect(result.fallbackChain.map((rung) => rung.model)).toEqual([
    "deepseek-v4.1-flash",
    "beam-free",
    "z-ai/glm-5.3-flash",
  ])
})

test("resolveCategory filters the declared chain by excludeModels and allowedProviders together", async () => {
  const client = {
    model: { list: async () => ({ data: [...DECLARED_INVENTORY, ...DECOY_INVENTORY].map(modelRow) }) },
  }
  const result = await resolveCategory(client, { directory: "/project" }, "quick", {
    userCategories: {
      quick: {
        models: [
          "openai/gpt-6-luna",
          "opencode-go/deepseek-v4.1-flash",
          "openrouter/z-ai/glm-5.3-flash",
        ],
      },
    },
    allowedProviders: ["opencode-go", "openrouter"],
    excludeModels: ["opencode-go/deepseek-v4.1-flash"],
  })
  expect(result.model).toEqual({ providerID: "openrouter", id: "z-ai/glm-5.3-flash" })
  expect(result.fallbackChain).toEqual([
    { providers: ["openrouter"], model: "z-ai/glm-5.3-flash" },
  ])
})

test("resolveCategory deduplicates user models with fallback_models when both coexist", async () => {
  const client = {
    model: { list: async () => ({ data: [...DECLARED_INVENTORY, ...DECOY_INVENTORY].map(modelRow) }) },
  }
  const result = await resolveCategory(client, { directory: "/project" }, "quick", {
    userCategories: {
      quick: {
        models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"],
        fallback_models: ["opencode-go/deepseek-v4.1-flash", "openrouter/z-ai/glm-5.3-flash"],
      },
    },
    allowedProviders: ["opencode-go", "openrouter"],
  })
  expect(result.model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })
  expect(result.fallbackChain).toEqual([
    { providers: ["opencode-go"], model: "deepseek-v4.1-flash" },
    { providers: ["openrouter"], model: "z-ai/glm-5.3-flash" },
  ])
})

test("resolveCategory fails typed model_unavailable when an explicit single model provider is disallowed", async () => {
  const client = {
    model: { list: async () => ({ data: [modelRow("openai/gpt-6-luna"), modelRow("opencode-go/deepseek-v4.1-flash")] }) },
  }
  const error = await captureError(resolveCategory(client, { directory: "/project" }, "quick", {
    userCategories: { quick: { model: "openai/gpt-6-luna" } },
    allowedProviders: ["opencode-go"],
  }))
  expect(error).toBeInstanceOf(Error)
  expect(error.code).toBe("model_unavailable")
  expect(error.message).toContain("task.allowedProviders")
})

test("resolveCategory fails typed model_unavailable when every declared chain rung is filtered out", async () => {
  const client = {
    model: { list: async () => ({ data: [modelRow("openai/gpt-6-luna"), modelRow("opencode-go/deepseek-v4.1-flash")] }) },
  }
  const error = await captureError(resolveCategory(client, { directory: "/project" }, "quick", {
    userCategories: { quick: { models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"] } },
    allowedProviders: ["google"],
  }))
  expect(error).toBeInstanceOf(Error)
  expect(error.code).toBe("model_unavailable")
  expect(error.message).toContain("task.allowedProviders")
})

test("resolveCategory non-explicit category keeps categoryChain and propagates allowedProviders", async () => {
  const client = {
    model: { list: async () => ({ data: [modelRow("openai/gpt-6-luna-fast"), modelRow("deepseek/deepseek-flash")] }) },
  }
  const result = await resolveCategory(client, { directory: "/project" }, "quick", {
    userCategories: {},
    allowedProviders: ["deepseek"],
  })
  expect(result.explicit).toBe(false)
  expect(result.model).toEqual({ providerID: "deepseek", id: "deepseek-flash", variant: "off" })
})

test("non-explicit category runtime still walks categoryChain with allowedProviders", async () => {
  await withRuntime({
    config: { task: { allowedProviders: ["deepseek"] }, categories: {} },
    inventory: ["openai/gpt-6-luna-fast", "deepseek/deepseek-flash"],
    run: async (harness) => {
      await harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })
      expect(harness.createdSessions[0].model).toEqual({ providerID: "deepseek", id: "deepseek-flash", variant: "off" })
    },
  })
})

test("named agent JSON-only control: its declared chain still resolves with allowedProviders", async () => {
  await withRuntime({
    config: {
      task: { allowedProviders: ["opencode-go"] },
      agents: {
        explore: {
          model: "openai/gpt-6-luna-fast",
          fallback_models: ["opencode-go/kimi-k3"],
        },
      },
    },
    inventory: ["openai/gpt-6-luna-fast", "opencode-go/kimi-k3"],
    run: async (harness) => {
      await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })
      expect(harness.createdSessions[0].model).toEqual({ providerID: "opencode-go", id: "kimi-k3" })
    },
  })
})

test("named agent JSON-only control: an exhausted allowed provider scope fails model_unavailable with zero session.create", async () => {
  const error = await withRuntime({
    config: {
      task: { allowedProviders: ["anthropic"] },
      agents: {
        explore: {
          model: "openai/gpt-6-luna-fast",
          fallback_models: ["opencode-go/kimi-k3"],
        },
      },
    },
    inventory: ["openai/gpt-6-luna-fast", "opencode-go/kimi-k3", "anthropic/claude-opus-5-5"],
    run: async (harness) => {
      const caught = await captureError(harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" }))
      expect(harness.createdSessions).toHaveLength(0)
      return caught
    },
  })
  expect(error).toBeInstanceOf(Error)
  expect(error.code).toBe("model_unavailable")
  expect(error.message).toContain("task.allowedProviders")
})

test("main session resolution is untouched: no descriptor/agent yields an empty chain (inherits global)", () => {
  expect(resolveEffectiveChain({
    agentOverrides: {},
    userCategories: REAL_CATEGORIES,
    allowedProviders: ["opencode-go"],
  })).toEqual([])
  expect(resolveEffectiveChain({
    agent: "sisyphus",
    agentOverrides: {},
    userCategories: REAL_CATEGORIES,
    allowedProviders: ["opencode-go"],
  })).toEqual([])
})

test("exclude_models runtime composition walks the next declared category model", async () => {
  await withRuntime({
    config: {
      exclude_models: ["openai/gpt-6-luna"],
      categories: {
        quick: { models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash", "openrouter/z-ai/glm-5.3-flash"] },
      },
    },
    inventory: [...DECLARED_INVENTORY, ...DECOY_INVENTORY],
    run: async (harness) => {
      await harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })
      expect(harness.createdSessions[0].model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })
    },
  })
})

test("round_robin advances once per spawn over the declared category models without manifest substitution", async () => {
  await withRuntime({
    config: {
      task: { allowedProviders: ["opencode-go", "openrouter"] },
      categories: {
        "bloque14-round-robin-lane": {
          models: [
            "opencode-go/deepseek-v4.1-flash",
            "openrouter/z-ai/glm-5.3-flash",
          ],
          models_distribution: "round_robin",
        },
      },
    },
    inventory: [...DECLARED_INVENTORY, ...DECOY_INVENTORY],
    run: async (harness) => {
      for (let index = 0; index < 4; index += 1) {
        await harness.definition.execute({ category: "bloque14-round-robin-lane", prompt: `Work ${index}.` }, { sessionID: "ses_parent" })
      }
      expect(harness.createdSessions).toHaveLength(4)
      const selectors = harness.createdSessions.map((session) => selectorOf(session.model))
      expect(selectors).toEqual([
        "opencode-go/deepseek-v4.1-flash",
        "openrouter/z-ai/glm-5.3-flash",
        "opencode-go/deepseek-v4.1-flash",
        "openrouter/z-ai/glm-5.3-flash",
      ])
      for (const decoy of DECOY_IDS) {
        expect(harness.createdSessions.some((session) => session.model?.id === decoy)).toBe(false)
      }
    },
  })
})

test("N56 quota continue switches to the next declared category rung and sends continue", async () => {
  await withRuntime({
    config: {
      task: { allowedProviders: ["opencode-go", "openrouter"] },
      categories: {
        quick: {
          models: [
            "openai/gpt-6-luna",
            "opencode-go/deepseek-v4.1-flash",
            "openrouter/z-ai/glm-5.3-flash",
          ],
        },
      },
    },
    inventory: [...DECLARED_INVENTORY, ...DECOY_INVENTORY],
    run: async (harness) => {
      await harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })
      const child = harness.createdSessions[0]
      expect(child.model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })
      const childSessionID = "ses_child_1"
      await harness.feed.requestHook({
        sessionID: childSessionID,
        agent: "Sisyphus-Junior",
        model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
        request: new Request("https://example.invalid/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "work" }] }),
        }),
      })
      const consumed = harness.feed.consumed()
      harness.feed.push({
        type: "session.error",
        data: { sessionID: childSessionID, error: { name: "QuotaExceededError", message: "quota exceeded" } },
      })
      let timer
      await Promise.race([
        consumed,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("quota failure was never consumed")), 3000)
        }),
      ])
      clearTimeout(timer)
      expect(harness.switchCalls[0].model).toEqual({ providerID: "openrouter", id: "z-ai/glm-5.3-flash" })
      expect(harness.promptCalls.some((call) => call.sessionID === childSessionID && call.text === "continue")).toBe(true)
    },
  })
})

test("N19 explicit category blocked by allowedProviders carries every rung, missingProviders and configKey", async () => {
  const error = await withRuntime({
    config: {
      task: { allowedProviders: ["anthropic"] },
      categories: {
        quick: { models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"] },
      },
    },
    inventory: [...DECLARED_INVENTORY, ...DECOY_INVENTORY, "anthropic/claude-opus-5-5"],
    run: async (harness) => {
      const caught = await captureError(harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" }))
      expect(harness.createdSessions).toHaveLength(0)
      return caught
    },
  })
  expect(error).toBeInstanceOf(Error)
  expect(error.code).toBe("model_unavailable")
  expect(error.configKey).toBe("categories.quick.models")
  expect(error.attemptedChain).toEqual([
    { providers: ["openai"], model: "gpt-6-luna" },
    { providers: ["opencode-go"], model: "deepseek-v4.1-flash" },
  ])
  expect(error.missingProviders).toEqual([])
  expect(error.message).toContain("gpt-6-luna (openai)")
  expect(error.message).toContain("deepseek-v4.1-flash (opencode-go)")
  expect(error.message.indexOf("gpt-6-luna")).toBeLessThan(error.message.indexOf("deepseek-v4.1-flash"))
  expect(error.message).toContain("categories.quick.models")
  expect(error.message).toContain("task.allowedProviders")
  expect(error.message).toContain("No child was spawned.")
  expect(error.message).not.toContain("not connected")
})

test("N19 explicit category excluded by exclude_models names the filter instead of claiming disconnected providers", async () => {
  const error = await withRuntime({
    config: {
      exclude_models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"],
      categories: {
        quick: { models: ["openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"] },
      },
    },
    inventory: [...DECLARED_INVENTORY, ...DECOY_INVENTORY],
    run: async (harness) => {
      const caught = await captureError(harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" }))
      expect(harness.createdSessions).toHaveLength(0)
      return caught
    },
  })
  expect(error).toBeInstanceOf(Error)
  expect(error.code).toBe("model_unavailable")
  expect(error.configKey).toBe("categories.quick.models")
  expect(error.attemptedChain).toEqual([
    { providers: ["openai"], model: "gpt-6-luna" },
    { providers: ["opencode-go"], model: "deepseek-v4.1-flash" },
  ])
  expect(error.missingProviders).toEqual([])
  expect(error.message).toContain("gpt-6-luna (openai)")
  expect(error.message).toContain("deepseek-v4.1-flash (opencode-go)")
  expect(error.message).toContain("exclude_models")
  expect(error.message).not.toContain("not connected")
  expect(error.message).toContain("No child was spawned.")
})

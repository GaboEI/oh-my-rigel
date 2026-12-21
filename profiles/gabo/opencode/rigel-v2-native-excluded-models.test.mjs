import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readLiveAgentOverridesSource, resolveNativePluginConfig } from "./rigel-v2-native-config.mjs"
import { resolveProfileContext } from "./rigel-v2-native-profile.mjs"
import { agentOverrideChain, resolveAgentDelegationModel, resolveEffectiveChain } from "./rigel-v2-native-explicit-chain.mjs"
import { excludedModelPattern, isExcludedModel } from "./rigel-v2-native-excluded-models.mjs"
import { resolveFallbackModel } from "./rigel-v2-native-model-chains.mjs"
import plugin, { buildExplicitAgentModels, preSpawnModelKey } from "./rigel-v2-native.mjs"

const created = []
const realHome = process.env.HOME

afterEach(() => {
  process.env.HOME = realHome
  while (created.length > 0) rmSync(created.pop(), { recursive: true, force: true })
})

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

function writeLiveConfig(home, config) {
  const dir = join(home, ".omo")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "omo.jsonc")
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
  return file
}

function modelRow(providerID, id, enabled = true) {
  return { providerID, id, enabled }
}

function createEventFeed() {
  const queue = []
  let notify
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
      }
    },
  }
  return { subscribe: ({ signal } = {}) => { abortSignal = signal; return events } }
}

function runtimeHarness({ inventory, directory }) {
  const createdSessions = []
  const feed = createEventFeed()
  let definition
  let resolveCreated
  const createdPromise = new Promise((resolve) => { resolveCreated = resolve })
  const context = {
    location: { directory },
    agent: {
      list: async () => ({
        data: [
          { id: "explore", name: "explore", mode: "subagent" },
          { id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" },
        ],
      }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: inventory }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async (input) => {
        createdSessions.push(input)
        resolveCreated(input)
        return { data: { id: `ses_child_${createdSessions.length}` } }
      },
      prompt: async () => ({ data: {} }),
      wait: async () => {},
      context: async () => [{ type: "assistant", content: [{ type: "text", text: "done" }] }],
      switchModel: async () => ({ data: {} }),
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
        return { dispose() {} }
      },
    },
  }
  return { context, createdSessions, createdPromise, get definition() { return definition } }
}

describe("excludedModelPattern / isExcludedModel", () => {
  test("a bare entry excludes the model id on every provider", () => {
    const patterns = ["claude-fable-5-1"]
    expect(excludedModelPattern("anthropic/claude-fable-5-1", patterns)).toBe("claude-fable-5-1")
    expect(isExcludedModel("github-copilot/claude-fable-5-1", patterns)).toBe(true)
    expect(isExcludedModel("anthropic/claude-opus-5-5", patterns)).toBe(false)
  })

  test("a provider-scoped entry only excludes that provider's copy", () => {
    const patterns = ["opencode/claude-fable-5-1"]
    expect(isExcludedModel("opencode/claude-fable-5-1", patterns)).toBe(true)
    expect(isExcludedModel("anthropic/claude-fable-5-1", patterns)).toBe(false)
  })

  test("wildcards are case-insensitive and span the whole family", () => {
    const patterns = ["Claude-Fable-*"]
    expect(isExcludedModel("anthropic/claude-fable-5-1", patterns)).toBe(true)
    expect(isExcludedModel("anthropic-subscription/claude-fable-5", patterns)).toBe(true)
    expect(isExcludedModel("anthropic/claude-opus-5-5", patterns)).toBe(false)
  })

  test("nested gateway selectors match the whole selector and each tail", () => {
    const nested = "openrouter/anthropic/claude-fable-5-1"
    expect(isExcludedModel(nested, ["claude-fable-*"])).toBe(true)
    expect(isExcludedModel(nested, ["anthropic/claude-fable-5-1"])).toBe(true)
    expect(isExcludedModel(nested, ["openrouter/anthropic/claude-fable-5-1"])).toBe(true)
    expect(isExcludedModel(nested, ["openrouter/claude-fable-5-1"])).toBe(false)
    expect(isExcludedModel(nested, ["anthropic"])).toBe(false)
  })

  test("regex metacharacters are literal and blank entries or absent lists match nothing", () => {
    const patterns = ["  ", "gpt-6.1-sol"]
    expect(isExcludedModel("openai/gpt-6.1-sol", patterns)).toBe(true)
    expect(isExcludedModel("openai/gpt-6x1-sol", patterns)).toBe(false)
    expect(isExcludedModel("openai/gpt-6.1-sol", [" "])).toBe(false)
    expect(isExcludedModel("openai/gpt-6.1-sol", undefined)).toBe(false)
  })
})

describe("exclude_models config resolution", () => {
  test("the live source carries the profile and top-level list as a layer union", () => {
    const home = tempDir("rigel-exclude-home-")
    const project = join(home, "project")
    mkdirSync(join(project, ".omo"), { recursive: true })
    const file = writeLiveConfig(home, {
      exclude_models: ["gpt-5.6-terra"],
      profiles: {
        gabo: {
          exclude_models: ["claude-fable-*"],
          "[opencode]": { exclude_models: ["openai/gpt-6.1-sol"] },
        },
      },
    })
    writeFileSync(join(project, ".omo", "omo.jsonc"), JSON.stringify({ exclude_models: ["grok-4.7"] }))
    const before = readFileSync(file)

    const source = readLiveAgentOverridesSource({
      home,
      env: { HOME: home, USERPROFILE: home, OMO_PROFILE: "gabo" },
    })
    expect(source.state).toBe("loaded")
    expect([...source.exclude_models].sort()).toEqual(["gpt-5.6-terra", "claude-fable-*", "openai/gpt-6.1-sol"].sort())

    const view = resolveNativePluginConfig({
      directory: project,
      env: { HOME: home, USERPROFILE: home, OMO_PROFILE: "gabo" },
    })
    expect([...view.exclude_models].sort()).toEqual([
      "gpt-5.6-terra",
      "claude-fable-*",
      "openai/gpt-6.1-sol",
      "grok-4.7",
    ].sort())
    expect(readFileSync(file).equals(before)).toBe(true)
  })

  test("a manifest-selected profile applies its exclude_models without OMO_PROFILE", () => {
    const home = tempDir("rigel-exclude-manifest-")
    const project = join(home, "project")
    mkdirSync(join(project, ".omo"), { recursive: true })
    writeLiveConfig(home, {
      profiles: {
        gabo: {
          exclude_models: ["claude-fable-*"],
          "[opencode]": { exclude_models: ["openai/gpt-6.1-sol"] },
        },
      },
    })
    writeFileSync(join(project, ".omo", "omo.jsonc"), JSON.stringify({ exclude_models: ["grok-4.7"] }))
    const env = { HOME: home, USERPROFILE: home }
    const manifest = { metadata: { profile: "gabo" } }
    const profileContext = resolveProfileContext({ env, manifest })

    const source = readLiveAgentOverridesSource({ home, env, manifest, profileContext })
    expect(source.state).toBe("loaded")
    expect([...source.exclude_models].sort()).toEqual(["claude-fable-*", "openai/gpt-6.1-sol"].sort())

    const view = resolveNativePluginConfig({ directory: project, env, manifest, profileContext })
    expect([...view.exclude_models].sort()).toEqual(["claude-fable-*", "openai/gpt-6.1-sol", "grok-4.7"].sort())
  })

  test("a config without the key resolves exclude_models to an empty list", () => {
    const home = tempDir("rigel-exclude-empty-")
    const view = resolveNativePluginConfig({
      directory: home,
      env: { HOME: home, USERPROFILE: home },
    })
    expect(view.exclude_models).toEqual([])
  })
})

describe("exclude_models in model selection", () => {
  const inventory = [
    modelRow("openai", "gpt-5.6-terra"),
    modelRow("anthropic", "claude-opus-5-5"),
  ]

  test("resolveFallbackModel drops an excluded current pin and a chain rung for the next available rung", () => {
    const chain = [
      { providers: ["openai"], model: "gpt-5.6-terra" },
      { providers: ["anthropic"], model: "claude-opus-5-5" },
    ]
    expect(resolveFallbackModel({ chain, availableModels: inventory, currentModel: "openai/gpt-5.6-terra", excludeModels: ["gpt-5.6-terra"] }))
      .toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    expect(resolveFallbackModel({ chain, availableModels: inventory, currentModel: "missing", excludeModels: ["gpt-5.6-terra"] }))
      .toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
  })

  test("resolveAgentDelegationModel drops an excluded explicit pin and resolves the next rung", () => {
    const override = {
      model: "openai/gpt-5.6-terra",
      fallback_models: ["anthropic/claude-opus-5-5"],
    }
    expect(resolveAgentDelegationModel(override, inventory, ["gpt-5.6-terra"]))
      .toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    expect(agentOverrideChain(override, ["gpt-5.6-terra"])).toEqual([
      { providers: ["anthropic"], model: "claude-opus-5-5" },
    ])
  })

  test("resolveEffectiveChain filters excluded canonical and user fallback rungs", () => {
    expect(resolveEffectiveChain({
      descriptor: { name: "artistry", explicit: false },
      agent: "Sisyphus-Junior",
      userCategories: {},
      excludeModels: ["claude-fable-*"],
    })[0].model).not.toBe("claude-fable-5-1")

    expect(resolveEffectiveChain({
      agent: "explore",
      agentOverrides: {
        explore: {
          model: "openai/gpt-5.6-terra",
          fallback_models: ["openai/gpt-5.6-terra", "anthropic/claude-opus-5-5"],
        },
      },
      excludeModels: ["gpt-5.6-terra"],
    })).toEqual([{ providers: ["anthropic"], model: "claude-opus-5-5" }])
  })

  test("preSpawnModelKey and buildExplicitAgentModels follow the next non-excluded rung", () => {
    const overrides = {
      explore: {
        model: "openai/gpt-5.6-terra",
        fallback_models: ["anthropic/claude-opus-5-5"],
      },
    }
    expect(preSpawnModelKey(undefined, { id: "explore", name: "explore" }, overrides, ["gpt-5.6-terra"]))
      .toBe("anthropic/claude-opus-5-5")
    const explicit = buildExplicitAgentModels(overrides, ["gpt-5.6-terra"])
    expect(explicit.get("explore")).toEqual({ model: "anthropic/claude-opus-5-5" })
  })
})

describe("native runtime applies exclude_models", () => {
  test("a foreground agent explicit pin kept out by exclude_models falls to the next rung", async () => {
    const home = tempDir("rigel-exclude-rt-home-")
    const work = tempDir("rigel-exclude-rt-work-")
    writeLiveConfig(home, {
      exclude_models: ["gpt-5.6-terra"],
      agents: {
        explore: {
          model: "openai/gpt-5.6-terra",
          fallback_models: ["anthropic/claude-opus-5-5"],
        },
      },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-5.6-terra"), modelRow("anthropic", "claude-opus-5-5")],
      directory: work,
    })
    const dispose = await plugin.setup(harness.context)
    await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })
    expect(harness.createdSessions[0].model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    await dispose()
  })

  test("a category explicit pin kept out by exclude_models falls to the next configured rung", async () => {
    const home = tempDir("rigel-exclude-cat-home-")
    const work = tempDir("rigel-exclude-cat-work-")
    writeLiveConfig(home, {
      exclude_models: ["gpt-5.6-terra"],
      categories: {
        quick: {
          model: "openai/gpt-5.6-terra",
          fallback_models: ["anthropic/claude-opus-5-5"],
        },
      },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-5.6-terra"), modelRow("anthropic", "claude-opus-5-5")],
      directory: work,
    })
    const dispose = await plugin.setup(harness.context)
    await harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })
    expect(harness.createdSessions[0].model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    await dispose()
  })

  test("without exclude_models the explicit pin still wins", async () => {
    const home = tempDir("rigel-exclude-none-home-")
    const work = tempDir("rigel-exclude-none-work-")
    writeLiveConfig(home, {
      agents: {
        explore: {
          model: "openai/gpt-5.6-terra",
          fallback_models: ["anthropic/claude-opus-5-5"],
        },
      },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-5.6-terra"), modelRow("anthropic", "claude-opus-5-5")],
      directory: work,
    })
    const dispose = await plugin.setup(harness.context)
    await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })
    expect(harness.createdSessions[0].model).toEqual({ providerID: "openai", id: "gpt-5.6-terra" })
    await dispose()
  })

  test("a background child and a restored queued respawn never select the excluded pin", async () => {
    const home = tempDir("rigel-exclude-bg-home-")
    const work = tempDir("rigel-exclude-bg-work-")
    writeLiveConfig(home, {
      exclude_models: ["gpt-5.6-terra"],
      agents: {
        explore: {
          model: "openai/gpt-5.6-terra",
          fallback_models: ["anthropic/claude-opus-5-5"],
        },
      },
    })
    process.env.HOME = home
    const inventory = [modelRow("openai", "gpt-5.6-terra"), modelRow("anthropic", "claude-opus-5-5")]

    const backgroundHarness = runtimeHarness({ inventory, directory: work })
    const disposeBackground = await plugin.setup(backgroundHarness.context)
    await backgroundHarness.definition.execute({ subagent_type: "explore", prompt: "Work.", run_in_background: true }, { sessionID: "ses_parent" })
    expect(backgroundHarness.createdSessions[0].model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    await disposeBackground()

    const stateDir = join(work, ".omo", "background")
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, "ses_respawn_parent.json"), JSON.stringify({
      schema: 1,
      parentSessionID: "ses_respawn_parent",
      parentDirectory: work,
      updatedAt: "2026-01-01T00:00:00.000Z",
      tasks: [{
        taskId: "task-respawn",
        status: "queued",
        route: "subagent",
        agent: { name: "explore" },
        category: null,
        subagentType: null,
        model: "openai/gpt-5.6-terra",
        modelRef: { providerID: "openai", id: "gpt-5.6-terra" },
        key: "openai/gpt-5.6-terra",
        limit: 1,
        sessionID: null,
        prompt: "Work.",
        loadSkills: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      }],
      wakes: [],
    }))
    const respawnHarness = runtimeHarness({ inventory, directory: work })
    const disposeRespawn = await plugin.setup(respawnHarness.context)
    let timer
    await Promise.race([
      respawnHarness.createdPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("restored background child was never created")), 5000)
      }),
    ])
    clearTimeout(timer)
    expect(respawnHarness.createdSessions[0].model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    await disposeRespawn()
  })
})

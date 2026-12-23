import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readLiveAllowedProvidersSource, resolveNativeAllowedProviders, resolveNativePluginConfig } from "./rigel-v2-native-config.mjs"
import {
  agentOverrideChain,
  resolveAgentDelegationModel,
  resolveEffectiveChain,
  resolveExplicitPinForDelegation,
} from "./rigel-v2-native-explicit-chain.mjs"
import { resolveFallbackModel } from "./rigel-v2-native-model-chains.mjs"
import plugin from "./rigel-v2-native.mjs"
import { runLookAtSession } from "./tools/look-at.tools.mjs"
import { createTeamTools } from "./tools/team.tools.mjs"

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

function runtimeHarness({ inventory, directory, agents } = {}) {
  const createdSessions = []
  const switchCalls = []
  const promptCalls = []
  const feed = createEventFeed()
  let definition
  let resolveCreated
  const createdPromise = new Promise((resolve) => { resolveCreated = resolve })
  const context = {
    location: { directory },
    agent: {
      list: async () => ({
        data: agents ?? [
          { id: "explore", name: "explore", mode: "subagent" },
          { id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" },
          { id: "multimodal-looker", name: "multimodal-looker", mode: "subagent" },
        ],
      }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: inventory ?? [] }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => {
        if (name === "model.request") feed.requestHook = handler
        return { dispose() {} }
      },
      create: async (input) => {
        createdSessions.push(input)
        resolveCreated(input)
        return { data: { id: `ses_child_${createdSessions.length}` } }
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
        return { dispose() {} }
      },
    },
  }
  return { context, createdSessions, createdPromise, switchCalls, promptCalls, feed, get definition() { return definition } }
}

function memoryStorage() {
  const map = new Map()
  return {
    map,
    async get(key) { return map.has(key) ? map.get(key) : undefined },
    async set(key, value) { map.set(key, value) },
    async remove(key) { map.delete(key) },
    async scan({ prefix = "" } = {}) {
      return { entries: [...map.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }
    },
  }
}

describe("task.allowedProviders live authority", () => {
  test("unset in the user config leaves delegation unrestricted", () => {
    const home = tempDir("rigel-allowed-unset-")
    writeLiveConfig(home, { agents: { explore: { model: "openai/gpt-6-luna-fast" } } })

    const source = readLiveAllowedProvidersSource({ home, env: { HOME: home, USERPROFILE: home } })
    const resolved = resolveNativeAllowedProviders({ home, env: { HOME: home, USERPROFILE: home } })

    expect(source.state).toBe("unset")
    expect(resolved.allowedProviders).toBeUndefined()
  })

  test("a valid user list is normalized to provider prefixes before the first slash", () => {
    const home = tempDir("rigel-allowed-valid-")
    writeLiveConfig(home, { task: { allowedProviders: ["openai", "opengateway/deepseek/deepseek-v4-pro"] } })

    const source = readLiveAllowedProvidersSource({ home, env: { HOME: home, USERPROFILE: home } })

    expect(source.state).toBe("restricted")
    expect(source.providers).toEqual(["openai", "opengateway"])
  })

  test("an empty list is a restrictive fail-closed allow-list", () => {
    const home = tempDir("rigel-allowed-empty-")
    writeLiveConfig(home, { task: { allowedProviders: [] } })

    const source = readLiveAllowedProvidersSource({ home, env: { HOME: home, USERPROFILE: home } })
    const resolved = resolveNativeAllowedProviders({ home, env: { HOME: home, USERPROFILE: home } })

    expect(source.state).toBe("restricted")
    expect(source.providers).toEqual([])
    expect(resolved.allowedProviders).toEqual([])
    expect(resolved.diagnostics.some((line) => line.includes("task.allowedProviders"))).toBe(true)
  })

  test("malformed values fail closed with a typed diagnostic", () => {
    for (const value of ["openai", [""], ["openai", 7], null]) {
      const home = tempDir("rigel-allowed-malformed-")
      writeLiveConfig(home, { task: { allowedProviders: value } })
      const env = { HOME: home, USERPROFILE: home }

      const source = readLiveAllowedProvidersSource({ home, env })
      const resolved = resolveNativeAllowedProviders({ home, env })

      expect(source.state).toBe("error")
      expect(source.providers).toEqual([])
      expect(resolved.allowedProviders).toEqual([])
      expect(resolved.diagnostics.some((line) => line.includes("task.allowedProviders") && line.includes("fail-closed"))).toBe(true)
    }
  })

  test("an unreadable user config fails closed instead of silently allowing everything", () => {
    const home = tempDir("rigel-allowed-unreadable-")
    const dir = join(home, ".omo")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "omo.jsonc"), "{ not valid json")
    const env = { HOME: home, USERPROFILE: home }

    const source = readLiveAllowedProvidersSource({ home, env })
    const resolved = resolveNativeAllowedProviders({ home, env })

    expect(source.state).toBe("error")
    expect(source.providers).toEqual([])
    expect(resolved.allowedProviders).toEqual([])
    expect(resolved.diagnostics.some((line) => line.includes("fail-closed"))).toBe(true)
  })

  test("the user file is the sole authority: a project file cannot widen or redefine the list", () => {
    const home = tempDir("rigel-allowed-user-only-")
    const project = join(home, "project")
    writeLiveConfig(home, { task: { allowedProviders: ["openai"] } })
    mkdirSync(join(project, ".omo"), { recursive: true })
    writeFileSync(join(project, ".omo", "omo.jsonc"), JSON.stringify({ task: { allowedProviders: ["anthropic"] } }))
    const env = { HOME: home, USERPROFILE: home }

    const source = readLiveAllowedProvidersSource({ home, env, directory: project })

    expect(source.state).toBe("restricted")
    expect(source.providers).toEqual(["openai"])
  })

  test("a project-only allow-list is ignored when the user config does not declare it", () => {
    const home = tempDir("rigel-allowed-project-only-")
    const project = join(home, "project")
    writeLiveConfig(home, { agents: {} })
    mkdirSync(join(project, ".omo"), { recursive: true })
    writeFileSync(join(project, ".omo", "omo.jsonc"), JSON.stringify({ task: { allowedProviders: ["anthropic"] } }))
    const env = { HOME: home, USERPROFILE: home }

    const source = readLiveAllowedProvidersSource({ home, env, directory: project })

    expect(source.state).toBe("unset")
  })

  test("the plugin view still does not expose the task block", () => {
    const home = tempDir("rigel-allowed-view-")
    writeLiveConfig(home, { task: { allowedProviders: ["openai"] } })

    const view = resolveNativePluginConfig({ directory: home, env: { HOME: home, USERPROFILE: home } })

    expect(Object.prototype.hasOwnProperty.call(view, "task")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(view, "allowedProviders")).toBe(false)
  })
})

describe("allowedProviders in the shared model resolver", () => {
  test("skips a rung on a provider that is not listed", () => {
    const chain = [
      { providers: ["deepseek"], model: "deepseek-v4-pro" },
      { providers: ["openai"], model: "gpt-6-luna-fast" },
    ]
    const inventory = [modelRow("deepseek", "deepseek-v4-pro"), modelRow("openai", "gpt-6-luna-fast")]

    expect(resolveFallbackModel({ chain, availableModels: inventory, currentModel: "missing", allowedProviders: ["openai"] }))
      .toEqual({ providerID: "openai", id: "gpt-6-luna-fast" })
  })

  test("does not keep a current model on a provider that is not listed", () => {
    const chain = [{ providers: ["openai"], model: "gpt-6-luna-fast" }]
    const inventory = [modelRow("deepseek", "deepseek-v4-pro"), modelRow("openai", "gpt-6-luna-fast")]

    expect(resolveFallbackModel({
      chain,
      availableModels: inventory,
      currentModel: "deepseek/deepseek-v4-pro",
      allowedProviders: ["openai"],
    })).toEqual({ providerID: "openai", id: "gpt-6-luna-fast" })
  })

  test("an empty allow-list resolves no model even when a rung is available", () => {
    const chain = [{ providers: ["openai"], model: "gpt-6-luna-fast" }]
    const inventory = [modelRow("openai", "gpt-6-luna-fast")]

    expect(resolveFallbackModel({ chain, availableModels: inventory, currentModel: "missing", allowedProviders: [] }))
      .toBeUndefined()
  })

  test("resolves a composite gateway provider by the prefix before the first slash", () => {
    const chain = [
      { providers: ["deepseek"], model: "deepseek-v4-pro" },
      { providers: ["opengateway"], model: "deepseek/deepseek-v4-pro" },
    ]
    const inventory = [
      modelRow("deepseek", "deepseek-v4-pro"),
      modelRow("opengateway", "deepseek/deepseek-v4-pro"),
    ]

    expect(resolveFallbackModel({
      chain,
      availableModels: inventory,
      currentModel: "missing",
      allowedProviders: ["opengateway"],
    })).toEqual({ providerID: "opengateway", id: "deepseek/deepseek-v4-pro" })
  })

  test("exclude_models, allowedProviders and round_robin compose by intersection", () => {
    const chain = [
      { providers: ["deepseek"], model: "deepseek-v4-pro" },
      { providers: ["anthropic"], model: "claude-opus-5-5" },
      { providers: ["openai"], model: "gpt-6-luna-fast" },
    ]
    const inventory = [
      modelRow("deepseek", "deepseek-v4-pro"),
      modelRow("anthropic", "claude-opus-5-5"),
      modelRow("openai", "gpt-6-luna-fast"),
    ]

    expect(resolveFallbackModel({
      chain,
      availableModels: inventory,
      currentModel: "missing",
      excludeModels: ["openai/gpt-6-luna-fast"],
      allowedProviders: ["anthropic", "openai"],
      distribution: "round_robin",
      target: "allowed-providers-round-robin-owner-test",
    })).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
  })

  test("unset allowedProviders preserves the previous resolution", () => {
    const chain = [{ providers: ["openai"], model: "gpt-6-luna-fast" }]
    const inventory = [modelRow("openai", "gpt-6-luna-fast")]

    expect(resolveFallbackModel({ chain, availableModels: inventory, currentModel: "missing" }))
      .toEqual({ providerID: "openai", id: "gpt-6-luna-fast" })
  })
})

describe("allowedProviders in explicit chains and pins", () => {
  test("resolveEffectiveChain filters category and agent chains to allowed providers", () => {
    const categoryChain = resolveEffectiveChain({
      descriptor: { name: "quick", explicit: false },
      agent: "Sisyphus-Junior",
      userCategories: {},
      allowedProviders: ["deepseek"],
    })
    const agentChain = resolveEffectiveChain({
      agent: "explore",
      agentOverrides: {
        explore: {
          model: "openai/gpt-6-luna-fast",
          fallback_models: ["anthropic/claude-opus-5-5", "deepseek/deepseek-v4-pro"],
        },
      },
      allowedProviders: ["deepseek", "anthropic"],
    })

    expect(categoryChain).toEqual([{ providers: ["deepseek"], model: "deepseek-flash", variant: "off" }])
    expect(agentChain).toEqual([
      { providers: ["anthropic"], model: "claude-opus-5-5" },
      { providers: ["deepseek"], model: "deepseek-v4-pro" },
    ])
  })

  test("agentOverrideChain and resolveAgentDelegationModel skip a disallowed head to an allowed rung", () => {
    const override = {
      model: "openai/gpt-6-luna-fast",
      fallback_models: ["anthropic/claude-opus-5-5"],
    }
    const inventory = [modelRow("openai", "gpt-6-luna-fast"), modelRow("anthropic", "claude-opus-5-5")]

    expect(agentOverrideChain(override, [], ["anthropic"])).toEqual([
      { providers: ["anthropic"], model: "claude-opus-5-5" },
    ])
    expect(resolveAgentDelegationModel(override, inventory, [], { allowedProviders: ["anthropic"] }))
      .toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
  })

  test("resolveAgentDelegationModel fails typed when no configured rung is allowed", () => {
    const override = {
      model: "openai/gpt-6-luna-fast",
      fallback_models: ["openai/gpt-5.6-sol"],
    }
    const inventory = [modelRow("openai", "gpt-6-luna-fast"), modelRow("openai", "gpt-5.6-sol")]

    let caught
    try {
      resolveAgentDelegationModel(override, inventory, [], { allowedProviders: ["anthropic"] })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.message).toContain("openai")
    expect(caught.message).toContain("gpt-6-luna-fast")
    expect(caught.message).toContain("task.allowedProviders")
  })

  test("resolveExplicitPinForDelegation resolves an allowed pin and rejects a disallowed pin typed", () => {
    const inventory = [
      modelRow("openai", "gpt-6-luna-fast"),
      modelRow("opengateway", "deepseek/deepseek-v4-pro"),
    ]
    const allowed = resolveExplicitPinForDelegation({
      pin: "openai/gpt-6-luna-fast",
      availableModels: inventory,
      excludeModels: [],
      agent: { id: "reviewer" },
      allowedProviders: ["openai"],
    })
    const composite = resolveExplicitPinForDelegation({
      pin: "opengateway/deepseek/deepseek-v4-pro",
      availableModels: inventory,
      excludeModels: [],
      agent: { id: "reviewer" },
      allowedProviders: ["opengateway"],
    })
    const rejected = resolveExplicitPinForDelegation({
      pin: "openai/gpt-6-luna-fast",
      availableModels: inventory,
      excludeModels: [],
      agent: { id: "reviewer" },
      allowedProviders: ["opengateway"],
    })

    expect(allowed).toEqual({ kind: "resolved", model: { providerID: "openai", id: "gpt-6-luna-fast" } })
    expect(composite).toEqual({ kind: "resolved", model: { providerID: "opengateway", id: "deepseek/deepseek-v4-pro" } })
    expect(rejected.kind).toBe("error")
    expect(rejected.code).toBe("model_unavailable")
    expect(rejected.message).toContain("openai")
    expect(rejected.message).toContain("gpt-6-luna-fast")
    expect(rejected.message).toContain("task.allowedProviders")
  })
})

describe("allowedProviders enforcement in the native runtime", () => {
  test("unset task.allowedProviders leaves foreground delegation unchanged", async () => {
    const home = tempDir("rigel-allowed-rt-unset-home-")
    const work = tempDir("rigel-allowed-rt-unset-work-")
    writeLiveConfig(home, { agents: { explore: { model: "openai/gpt-6-luna-fast" } } })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-6-luna-fast")],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })

    expect(harness.createdSessions[0].model).toEqual({ providerID: "openai", id: "gpt-6-luna-fast" })
    await dispose()
  })

  test("a category chain skips a provider not listed in task.allowedProviders", async () => {
    const home = tempDir("rigel-allowed-rt-cat-home-")
    const work = tempDir("rigel-allowed-rt-cat-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["anthropic"] },
      categories: {
        quick: {
          model: "openai/gpt-6-luna-fast",
          fallback_models: ["anthropic/claude-opus-5-5"],
        },
      },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-6-luna-fast"), modelRow("anthropic", "claude-opus-5-5")],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    await harness.definition.execute({ category: "quick", prompt: "Work." }, { sessionID: "ses_parent" })

    expect(harness.createdSessions[0].model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    await dispose()
  })

  test("a foreground delegation with an empty allowed provider scope creates no session", async () => {
    const home = tempDir("rigel-allowed-rt-empty-home-")
    const work = tempDir("rigel-allowed-rt-empty-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["anthropic"] },
      agents: { explore: { model: "openai/gpt-6-luna-fast" } },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-6-luna-fast")],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    let caught
    try {
      await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.message).toContain("task.allowedProviders")
    expect(harness.createdSessions).toHaveLength(0)
    await dispose()
  })

  test("an empty task.allowedProviders list blocks delegation before session.create", async () => {
    const home = tempDir("rigel-allowed-rt-listempty-home-")
    const work = tempDir("rigel-allowed-rt-listempty-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: [] },
      agents: { explore: { model: "openai/gpt-6-luna-fast" } },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-6-luna-fast")],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    let caught
    try {
      await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.message).toContain("task.allowedProviders")
    expect(harness.createdSessions).toHaveLength(0)
    await dispose()
  })

  test("a malformed task.allowedProviders value blocks delegation before session.create", async () => {
    const home = tempDir("rigel-allowed-rt-malformed-home-")
    const work = tempDir("rigel-allowed-rt-malformed-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: "openai" },
      agents: { explore: { model: "openai/gpt-6-luna-fast" } },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [modelRow("openai", "gpt-6-luna-fast")],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    let caught
    try {
      await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.message).toContain("task.allowedProviders")
    expect(harness.createdSessions).toHaveLength(0)
    await dispose()
  })

  test("a background delegation enforces the allowed provider scope", async () => {
    const home = tempDir("rigel-allowed-rt-bg-home-")
    const work = tempDir("rigel-allowed-rt-bg-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["anthropic"] },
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
    await harness.definition.execute({ subagent_type: "explore", prompt: "Work.", run_in_background: true }, { sessionID: "ses_parent" })

    expect(harness.createdSessions[0].model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    await dispose()
  })

  test("a restored background respawn re-resolves a disallowed model to an allowed rung", async () => {
    const home = tempDir("rigel-allowed-rt-respawn-home-")
    const work = tempDir("rigel-allowed-rt-respawn-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["anthropic"] },
      agents: {
        explore: {
          model: "openai/gpt-5.6-terra",
          fallback_models: ["anthropic/claude-opus-5-5"],
        },
      },
    })
    process.env.HOME = home
    const inventory = [modelRow("openai", "gpt-5.6-terra"), modelRow("anthropic", "claude-opus-5-5")]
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
    const harness = runtimeHarness({ inventory, directory: work })

    const dispose = await plugin.setup(harness.context)
    let timer
    await Promise.race([
      harness.createdPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("restored background child was never created")), 5000)
      }),
    ])
    clearTimeout(timer)

    expect(harness.createdSessions[0].model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" })
    await dispose()
  })

  test("look_at creates no child when model resolution fails closed", async () => {
    const calls = { create: [], prompt: [] }
    const client = {
      session: {
        create: async (input) => {
          calls.create.push(input)
          return { data: { id: "ses_look" } }
        },
        prompt: async (input) => { calls.prompt.push(input); return { data: {} } },
        wait: async () => {},
        context: async () => ({ data: [{ type: "assistant", content: [{ type: "text", text: "done" }] }] }),
      },
    }
    const blocked = new Error("Provider \"openai\" and model \"gpt-6-luna\" are blocked by task.allowedProviders (anthropic).")
    blocked.code = "model_unavailable"

    let caught
    try {
      await runLookAtSession({
        clients: [client],
        location: { directory: "/work" },
        goal: "g",
        files: [],
        textParts: [],
        resolveModel: async () => { throw blocked },
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.message).toContain("task.allowedProviders")
    expect(calls.create).toHaveLength(0)
  })

  test("team_create rejects a member pin on a disallowed provider before spawning", async () => {
    const storage = memoryStorage()
    const spawnCalls = []
    const tools = createTeamTools({
      storage,
      getSessionID: () => "lead-session",
      allowedProviders: ["anthropic"],
      startMemberSession: async (assignment) => {
        spawnCalls.push(assignment)
        return { sessionID: "ses_member", agent: assignment.agent }
      },
    })

    let caught
    try {
      await tools.team_create.execute({
        team_name: "reviewers",
        worktree: false,
        members: [{ name: "scout", agent: "reviewer", prompt: "Review.", model: "openai/gpt-6-luna-fast" }],
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.message).toContain("openai")
    expect(caught.message).toContain("gpt-6-luna-fast")
    expect(caught.message).toContain("task.allowedProviders")
    expect(spawnCalls).toHaveLength(0)
    expect(storage.map.size).toBe(0)
  })

  test("N56 quota continue switches only to an allowed-provider rung and still continues", async () => {
    const home = tempDir("rigel-allowed-rt-n56-home-")
    const work = tempDir("rigel-allowed-rt-n56-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["openai"] },
      agents: {
        explore: {
          model: "openai/quota-rung-1",
          fallback_models: ["anthropic/claude-opus-5-5", "openai/quota-rung-2"],
        },
      },
    })
    process.env.HOME = home
    const inventory = [
      modelRow("openai", "quota-rung-1"),
      modelRow("anthropic", "claude-opus-5-5"),
      modelRow("openai", "quota-rung-2"),
    ]
    const harness = runtimeHarness({ inventory, directory: work })

    const dispose = await plugin.setup(harness.context)
    await harness.feed.requestHook({
      sessionID: "ses_allowed",
      agent: "explore",
      model: { providerID: "openai", modelID: "quota-rung-1" },
      request: new Request("https://example.invalid/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "quota-rung-1", messages: [{ role: "user", content: "work" }] }),
      }),
    })
    const consumed = harness.feed.consumed()
    harness.feed.push({
      type: "session.error",
      data: { sessionID: "ses_allowed", error: { name: "QuotaExceededError", message: "quota exceeded" } },
    })
    await Promise.race([
      consumed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("quota failure was never consumed")), 3000)),
    ])

    expect(harness.switchCalls[0].model).toEqual({ providerID: "openai", id: "quota-rung-2" })
    expect(harness.promptCalls.some((call) => call.sessionID === "ses_allowed" && call.text === "continue")).toBe(true)
    await dispose()
  })
})

describe("N19 consolidated allowedProviders diagnostics", () => {
  test("a named agent chain fully blocked by task.allowedProviders carries every rung, config key and missingProviders", async () => {
    const home = tempDir("rigel-allowed-rt-n19-home-")
    const work = tempDir("rigel-allowed-rt-n19-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["anthropic"] },
      agents: {
        explore: {
          fallback_models: ["openai/gpt-6-luna-fast", "opencode-go/kimi-k3"],
        },
      },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [
        modelRow("openai", "gpt-6-luna-fast"),
        modelRow("opencode-go", "kimi-k3"),
        modelRow("anthropic", "claude-opus-5-5"),
      ],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    let caught
    try {
      await harness.definition.execute({ subagent_type: "explore", prompt: "Work." }, { sessionID: "ses_parent" })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.configKey).toBe("agents.explore.fallback_models")
    expect(caught.attemptedChain).toEqual([
      { providers: ["openai"], model: "gpt-6-luna-fast" },
      { providers: ["opencode-go"], model: "kimi-k3" },
    ])
    expect(caught.missingProviders).toEqual([])
    expect(caught.message).toContain("gpt-6-luna-fast (openai)")
    expect(caught.message).toContain("kimi-k3 (opencode-go)")
    expect(caught.message).toContain("task.allowedProviders")
    expect(caught.message).toContain("No child was spawned.")
    expect(caught.message).not.toContain("not connected")
    expect(harness.createdSessions).toHaveLength(0)
    await dispose()
  })

  test("a named agent authored with models reports the exact config key for Sisyphus-Junior", async () => {
    const home = tempDir("rigel-allowed-rt-n19-models-sj-home-")
    const work = tempDir("rigel-allowed-rt-n19-models-sj-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["anthropic"] },
      agents: {
        "Sisyphus-Junior": { models: ["openai/gpt-x", "openai/gpt-y"] },
      },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [
        modelRow("openai", "gpt-x"),
        modelRow("openai", "gpt-y"),
        modelRow("anthropic", "claude-opus-5-5"),
      ],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    let caught
    try {
      await harness.definition.execute({ subagent_type: "Sisyphus-Junior", prompt: "Work." }, { sessionID: "ses_parent" })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.configKey).toBe("agents.Sisyphus-Junior.models")
    expect(caught.message).toContain("Fix:")
    const fix = caught.message.slice(caught.message.indexOf("Fix:"))
    expect(fix).toContain("agents.Sisyphus-Junior.models")
    expect(caught.attemptedChain).toEqual([
      { providers: ["openai"], model: "gpt-x" },
      { providers: ["openai"], model: "gpt-y" },
    ])
    expect(harness.createdSessions).toHaveLength(0)
    await dispose()
  })

  test("a display-named agent authored with models reports the exact config key for Momus - Plan Critic", async () => {
    const home = tempDir("rigel-allowed-rt-n19-models-momus-home-")
    const work = tempDir("rigel-allowed-rt-n19-models-momus-work-")
    writeLiveConfig(home, {
      task: { allowedProviders: ["anthropic"] },
      agents: {
        "Momus - Plan Critic": { models: ["openai/gpt-x"] },
      },
    })
    process.env.HOME = home
    const harness = runtimeHarness({
      inventory: [
        modelRow("openai", "gpt-x"),
        modelRow("anthropic", "claude-opus-5-5"),
      ],
      agents: [
        { id: "explore", name: "explore", mode: "subagent" },
        { id: "Sisyphus-Junior", name: "Sisyphus-Junior", mode: "subagent" },
        { id: "momus", name: "Momus - Plan Critic", mode: "subagent" },
      ],
      directory: work,
    })

    const dispose = await plugin.setup(harness.context)
    let caught
    try {
      await harness.definition.execute({ subagent_type: "Momus - Plan Critic", prompt: "Work." }, { sessionID: "ses_parent" })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe("model_unavailable")
    expect(caught.configKey).toBe("agents.Momus - Plan Critic.models")
    expect(caught.message).toContain("Fix:")
    const fix = caught.message.slice(caught.message.indexOf("Fix:"))
    expect(fix).toContain("agents.Momus - Plan Critic.models")
    expect(caught.attemptedChain).toEqual([{ providers: ["openai"], model: "gpt-x" }])
    expect(harness.createdSessions).toHaveLength(0)
    await dispose()
  })
})

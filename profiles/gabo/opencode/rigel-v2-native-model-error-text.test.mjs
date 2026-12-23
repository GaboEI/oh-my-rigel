import { describe, expect, test } from "bun:test"
import {
  chainUnavailableText,
  describeChainUnavailable,
  describePinnedModelUnavailable,
  pinnedModelUnavailableText,
} from "./rigel-v2-native-model-error-text.mjs"

function row(providerID, id, enabled = true) {
  return { providerID, id, enabled }
}

const CHAIN = [
  { providers: ["kimi-for-coding", "openai"], model: "kimi-k3", variant: "off" },
  { providers: ["deepseek"], model: "deepseek-v4.1-flash" },
]

describe("chainUnavailableText diagnostics", () => {
  test("lists every rung in order and reports an allow-list filter without claiming the providers are disconnected", () => {
    const diagnostic = describeChainUnavailable({
      target: "category:quick",
      chain: CHAIN,
      availableModels: [
        row("kimi-for-coding", "other-kimi"),
        row("openai", "other-openai"),
        row("deepseek", "other-deepseek"),
      ],
      excludeModels: [],
      allowedProviders: ["deepseek"],
      configKey: "categories.quick.models",
    })

    expect(diagnostic.attemptedChain).toEqual([
      { providers: ["kimi-for-coding", "openai"], model: "kimi-k3", variant: "off" },
      { providers: ["deepseek"], model: "deepseek-v4.1-flash" },
    ])
    expect(diagnostic.missingProviders).toEqual([])
    expect(diagnostic.configKey).toBe("categories.quick.models")
    expect(diagnostic.text).toContain("kimi-k3 (kimi-for-coding or openai)")
    expect(diagnostic.text.indexOf("kimi-k3")).toBeLessThan(diagnostic.text.indexOf("deepseek-v4.1-flash"))
    expect(diagnostic.text).toContain("task.allowedProviders")
    expect(diagnostic.text).toContain("categories.quick.models")
    expect(diagnostic.text).toContain("No child was spawned.")
    expect(diagnostic.text).not.toContain("not connected")
    expect(chainUnavailableText({
      target: "category:quick",
      chain: CHAIN,
      availableModels: [
        row("kimi-for-coding", "other-kimi"),
        row("openai", "other-openai"),
        row("deepseek", "other-deepseek"),
      ],
      excludeModels: [],
      allowedProviders: ["deepseek"],
      configKey: "categories.quick.models",
    })).toBe(diagnostic.text)
  })

  test("reports providers missing from the live inventory as not connected", () => {
    const diagnostic = describeChainUnavailable({
      target: "category:quick",
      chain: [{ providers: ["kimi-for-coding", "openai"], model: "kimi-k3" }],
      availableModels: [row("opencode", "big-pickle")],
      excludeModels: [],
      allowedProviders: undefined,
      configKey: "categories.quick.models",
    })

    expect(diagnostic.missingProviders).toEqual(["kimi-for-coding", "openai"])
    expect(diagnostic.text).toContain("kimi-k3 (kimi-for-coding or openai)")
    expect(diagnostic.text).toContain("not connected")
    expect(diagnostic.text).toContain("categories.quick.models")
    expect(diagnostic.text).toContain("No child was spawned.")
  })

  test("reports connected providers that do not list the rung model id without calling them disconnected", () => {
    const diagnostic = describeChainUnavailable({
      target: "agent:explore",
      chain: [{ providers: ["openai"], model: "gpt-missing" }],
      availableModels: [row("openai", "gpt-6-luna-fast")],
      excludeModels: [],
      allowedProviders: undefined,
      configKey: "agents.explore.model",
    })

    expect(diagnostic.missingProviders).toEqual([])
    expect(diagnostic.text).toContain("gpt-missing (openai)")
    expect(diagnostic.text).toContain("does not list")
    expect(diagnostic.text).not.toContain("not connected")
    expect(diagnostic.text).toContain("agents.explore.model")
    expect(diagnostic.text).toContain("No child was spawned.")
  })

  test("reports exclude_models filtering separately from disconnected providers", () => {
    const diagnostic = describeChainUnavailable({
      target: "category:quick",
      chain: [{ providers: ["openai"], model: "gpt-6-luna-fast" }],
      availableModels: [row("openai", "gpt-6-luna-fast"), row("openai", "gpt-6-luna")],
      excludeModels: ["openai/gpt-6-luna-fast"],
      allowedProviders: undefined,
      configKey: "categories.quick.models",
    })

    expect(diagnostic.missingProviders).toEqual([])
    expect(diagnostic.text).toContain("gpt-6-luna-fast (openai)")
    expect(diagnostic.text).toContain("exclude_models")
    expect(diagnostic.text).not.toContain("not connected")
    expect(diagnostic.text).toContain("categories.quick.models")
    expect(diagnostic.text).toContain("No child was spawned.")
  })

  test("attributes a bare-id rung filtered by exclude_models to exclude_models, not task.allowedProviders", () => {
    const diagnostic = describeChainUnavailable({
      target: "agent:explore",
      chain: [{ providers: [], model: "gpt-x" }],
      availableModels: [row("openai", "gpt-x")],
      excludeModels: ["openai/gpt-x"],
      allowedProviders: undefined,
      configKey: "agents.explore.model",
    })

    expect(diagnostic.missingProviders).toEqual([])
    expect(diagnostic.text).toContain("gpt-x")
    expect(diagnostic.text).toContain("exclude_models")
    expect(diagnostic.text).not.toContain("task.allowedProviders")
    expect(diagnostic.text).toContain("No child was spawned.")
  })
})

describe("pinnedModelUnavailableText diagnostics", () => {
  test("names a pin on a disconnected provider and derives missingProviders from the inventory", () => {
    const diagnostic = describePinnedModelUnavailable({
      target: "agent:explore",
      model: "openai/gpt-6-luna-fast",
      availableModels: [row("opencode", "big-pickle")],
      excludeModels: [],
      allowedProviders: undefined,
      configKey: "agents.explore.model",
    })

    expect(diagnostic.attemptedChain).toEqual([{ providers: ["openai"], model: "gpt-6-luna-fast" }])
    expect(diagnostic.missingProviders).toEqual(["openai"])
    expect(diagnostic.text).toContain("openai/gpt-6-luna-fast")
    expect(diagnostic.text).toContain("not connected")
    expect(diagnostic.text).toContain("agents.explore.model")
    expect(diagnostic.text).toContain("No child was spawned.")
    expect(pinnedModelUnavailableText({
      target: "agent:explore",
      model: "openai/gpt-6-luna-fast",
      availableModels: [row("opencode", "big-pickle")],
      excludeModels: [],
      allowedProviders: undefined,
      configKey: "agents.explore.model",
    })).toBe(diagnostic.text)
  })

  test("distinguishes a connected provider that does not list the pinned id", () => {
    const diagnostic = describePinnedModelUnavailable({
      target: "agent:explore",
      model: "openai/gpt-missing",
      availableModels: [row("openai", "gpt-6-luna-fast")],
      excludeModels: [],
      allowedProviders: undefined,
      configKey: "agents.explore.model",
    })

    expect(diagnostic.missingProviders).toEqual([])
    expect(diagnostic.text).toContain("does not list")
    expect(diagnostic.text).not.toContain("not connected")
    expect(diagnostic.text).toContain("No child was spawned.")
  })

  test("names an allowedProviders block and an exclude_models block as filters", () => {
    const allowed = describePinnedModelUnavailable({
      target: "category:quick",
      model: "openai/gpt-6-luna-fast",
      availableModels: [row("openai", "gpt-6-luna-fast")],
      excludeModels: [],
      allowedProviders: ["anthropic"],
      configKey: "categories.quick.models",
    })
    const excluded = describePinnedModelUnavailable({
      target: "category:quick",
      model: "openai/gpt-6-luna-fast",
      availableModels: [row("openai", "gpt-6-luna-fast"), row("openai", "gpt-6-luna")],
      excludeModels: ["openai/gpt-6-luna-fast"],
      allowedProviders: undefined,
      configKey: "categories.quick.models",
    })

    expect(allowed.text).toContain("task.allowedProviders")
    expect(allowed.text).toContain("openai/gpt-6-luna-fast")
    expect(allowed.text).not.toContain("not connected")
    expect(excluded.text).toContain("exclude_models")
    expect(excluded.text).toContain("openai/gpt-6-luna-fast")
    expect(excluded.text).not.toContain("not connected")
  })
})

/**
 * Productive CLI path: `createCompanionCliPlugin()` builds the startup profile
 * context once and hands it to the live roster reader, so a profiled manifest
 * shows its agents and categories in the panel even without `OMO_PROFILE`.
 *
 * `os.homedir()` reads HOME once at process start, so the test replaces it with
 * a disposable directory through `mock.module` (this file is auto-isolated by
 * the suite's module-mock lifecycle).
 */
import { afterEach, describe, expect, test, mock } from "bun:test"

const realOs = await import("node:os")
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs")
const { join } = await import("node:path")

let activeHome = realOs.tmpdir()
mock.module("node:os", () => ({ ...realOs, homedir: () => activeHome }))

const { createCompanionCliPlugin } = await import("./rigel-v2-native-cli.mjs")
const { default: nativeManifest } = await import("./rigel-v2-native-agent-manifest.mjs")

const temporary = []
afterEach(() => {
  while (temporary.length > 0) rmSync(temporary.pop(), { recursive: true, force: true })
  activeHome = realOs.tmpdir()
})

function renderedRosterRows(node) {
  const textOf = (value) => typeof value === "string" ? value : (value?.children ?? []).map(textOf).join("")
  const rows = []
  const visit = (value) => {
    if (!value || typeof value === "string") return
    if (value.tag === "box" && value.flexDirection === "row" && value.children?.length === 2 && value.children.every((child) => child.tag === "text")) {
      rows.push([textOf(value.children[0]).trim(), textOf(value.children[1]).trim()])
      return
    }
    for (const child of value.children ?? []) visit(child)
  }
  visit(node)
  return rows
}

describe("#given the productive companion CLI plugin", () => {
  test("#when the manifest names a profile and OMO_PROFILE is absent #then the roster shows the profile's agents and categories", () => {
    const root = mkdtempSync(join(realOs.tmpdir(), "rigel-cli-profile-"))
    temporary.push(root)
    activeHome = root
    const originalMetadata = nativeManifest.metadata
    const savedEnv = {
      OMO_PROFILE: process.env.OMO_PROFILE,
      OCX_PROFILE: process.env.OCX_PROFILE,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    }
    try {
      mkdirSync(join(root, ".omo"), { recursive: true })
      writeFileSync(join(root, ".omo", "omo.jsonc"), JSON.stringify({
        profiles: {
          gabo: {
            categories: { quick: { model: "anthropic/claude-opus-5-5" } },
            "[opencode]": { agents: { explore: { model: "openai/gpt-6-luna-fast" } } },
          },
        },
      }, null, 2))
      delete process.env.OMO_PROFILE
      delete process.env.OCX_PROFILE
      delete process.env.OPENCODE_CONFIG_DIR
      nativeManifest.metadata = { profile: "gabo" }

      const slotCalls = []
      const api = {
        options: {},
        renderer: { isDestroyed: false },
        location: { current: { directory: root } },
        data: {
          on: () => () => {},
          session: { get: () => undefined, list: () => [], status: () => undefined },
        },
        ui: {
          toast: { show: () => {} },
          dialog: { select: () => {}, clear: () => {}, show: () => {} },
          slot: (options) => { slotCalls.push(options); return () => {} },
        },
        keymap: { layer: () => () => {} },
      }
      const stubSolid = {
        createElement: (tag) => ({ tag, children: [] }),
        insert: (parent, child) => { parent.children.push(child) },
        setProp: (parent, name, value) => { parent[name] = value },
      }
      const dispose = createCompanionCliPlugin({ panel: { solid: stubSolid } }).setup(api)
      try {
        expect(slotCalls).toHaveLength(1)
        const rows = renderedRosterRows(slotCalls[0].render({}))
        expect(rows).toContainEqual(["explore", "gpt-6-luna-fast"])
        expect(rows).toContainEqual(["quick", "claude-opus-5-5"])
      } finally {
        dispose()
      }
    } finally {
      if (originalMetadata === undefined) delete nativeManifest.metadata
      else nativeManifest.metadata = originalMetadata
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import type { ComponentContext, ComponentLogger } from "../../extension/types"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createComputerUseComponent } from "../computer-use"
import { createXSearchComponent } from "../x-search"
import { readSkillAllowList, resolveContributedSkill } from "./contributed-skill"
import { createBundledSkillsComponent } from "./index"

const tempDirs: string[] = []
const packagePluginRoot = resolve(import.meta.dir, "../../../plugin")
const packagedSkillPolicyAsset = join(packagePluginRoot, "runtime", "skill-policy.json")
const contributedSkillModuleSource = resolve(import.meta.dir, "contributed-skill.ts")
// The bundled skills-loader barrel evaluates these built-in templates when the bundle loads; a
// real package ships them under plugin/skills, so the temporary payload mirrors that layout.
const BUILTIN_TEMPLATE_SKILL_NAMES = [
  "debugging",
  "frontend",
  "init-deep",
  "remove-ai-slops",
  "review-work",
  "visual-qa",
] as const

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function homeWith(config: Record<string, unknown>): string {
  return homeWithText(JSON.stringify(config))
}

function homeWithText(text: string): string {
  const home = tempDir("omo-enabled-skills-home-")
  mkdirSync(join(home, ".omo"), { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), text, "utf-8")
  return home
}

function skillsDirWith(names: readonly string[]): string {
  const root = tempDir("omo-enabled-skills-dir-")
  for (const name of names) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), `# ${name}\n`, "utf-8")
  }
  return root
}

function recordingContext(): { readonly ctx: ComponentContext; readonly debug: Array<{ readonly message: string; readonly details?: unknown }> } {
  const debug: Array<{ readonly message: string; readonly details?: unknown }> = []
  const logger: ComponentLogger = {
    debug: (message, details) => void debug.push(details === undefined ? { message } : { message, details }),
    info() {},
    warn() {},
    error() {},
  }
  return { ctx: { logger, config: { getFlag: () => undefined } }, debug }
}

function skillName(path: string): string {
  return basename(dirname(path))
}

async function loadPackagedSkillPolicy(options: { readonly ancestorManifest?: unknown } = {}): Promise<{
  readonly readSkillAllowList: (cwd: string, env: Record<string, string | undefined>) => ReadonlySet<string>
}> {
  const root = tempDir("omo-skill-policy-payload-")
  const pluginRoot = join(root, "plugin")
  const extensionsDir = join(pluginRoot, "extensions")
  mkdirSync(extensionsDir, { recursive: true })
  mkdirSync(join(pluginRoot, "runtime"), { recursive: true })
  writeFileSync(join(pluginRoot, "runtime", "skill-policy.json"), readFileSync(packagedSkillPolicyAsset, "utf-8"))
  for (const name of BUILTIN_TEMPLATE_SKILL_NAMES) {
    const dir = join(pluginRoot, "skills", name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n# ${name}\n`)
  }
  if (options.ancestorManifest !== undefined) {
    const manifestDir = join(root, "profiles", "gabo")
    mkdirSync(manifestDir, { recursive: true })
    writeFileSync(join(manifestDir, "integration-manifest.json"), JSON.stringify(options.ancestorManifest))
  }
  const result = await Bun.build({
    entrypoints: [contributedSkillModuleSource],
    outdir: extensionsDir,
    target: "node",
    format: "esm",
    define: { OMO_SENPI_BUNDLED: "true" },
  })
  if (!result.success) {
    throw new Error(`contributed-skill bundle failed: ${result.logs.map((log) => String(log)).join("\n")}`)
  }
  const [output] = result.outputs
  if (output === undefined) throw new Error("contributed-skill bundle produced no output")
  copyFileSync(output.path, join(extensionsDir, "omo.js"))
  const module = await import(`${pathToFileURL(join(extensionsDir, "omo.js")).href}?case=${root}`) as {
    readonly readSkillAllowList: (cwd: string, env: Record<string, string | undefined>) => ReadonlySet<string>
  }
  return { readSkillAllowList: module.readSkillAllowList }
}

type DiscoverResult = {
  readonly skillPaths?: readonly string[]
  readonly skillAllowList?: readonly string[]
}

function nestedResult(results: readonly unknown[]): DiscoverResult {
  return (results[0] ?? {}) as DiscoverResult
}

function skillPathsOf(results: readonly unknown[]): readonly string[] {
  return results.flatMap((result) => (result as DiscoverResult | undefined)?.skillPaths ?? [])
}

async function discoverBundled(options: {
  readonly config?: Record<string, unknown>
  readonly configText?: string
  readonly skills?: readonly string[]
}): Promise<{
  readonly names: readonly string[]
  readonly result: DiscoverResult
  readonly debug: Array<{ readonly message: string; readonly details?: unknown }>
}> {
  const skillsDir = skillsDirWith(options.skills ?? ["frontend", "git-master", "visual-qa"])
  const home = options.configText === undefined ? homeWith(options.config ?? {}) : homeWithText(options.configText)
  const cwd = tempDir("omo-enabled-skills-cwd-")
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const { ctx, debug } = recordingContext()
  createBundledSkillsComponent({ env: { HOME: home }, skillsDir }).register(pi, ctx)
  const results = await pi.dispatch("resources_discover", { type: "resources_discover", cwd, reason: "startup" })
  const result = nestedResult(results)
  return {
    names: (result.skillPaths ?? []).map(skillName),
    result,
    debug,
  }
}

describe("bundled skills enabled_skills allow-list", () => {
  test("#given no enabled_skills declaration #when resources_discover fires #then every bundled skill inside the ceiling is contributed", async () => {
    // given / when
    const { names, result } = await discoverBundled({ config: {} })

    // then
    expect(names).toEqual(["frontend", "git-master", "visual-qa"])
    expect(result.skillAllowList).toEqual(expect.arrayContaining(["frontend", "git", "visual-qa", "computer-use", "x-search"]))
    expect(result.skillAllowList).not.toContain("dev-browser")
    expect(result.skillAllowList).not.toContain("ultimate-browsing")
  })

  test("#given an empty enabled_skills list #when resources_discover fires #then it places no configured restriction and the ceiling still applies", async () => {
    // given / when
    const { names, result } = await discoverBundled({ config: { enabled_skills: [] } })

    // then
    expect(names).toEqual(["frontend", "git-master", "visual-qa"])
    expect(result.skillAllowList).toEqual(expect.arrayContaining(["frontend", "git", "visual-qa"]))
    expect(result.skillAllowList).not.toContain("dev-browser")
    expect(result.skillAllowList).not.toContain("ultimate-browsing")
  })

  test("#given an allow-list with an alias and an unknown name #when resources_discover fires #then only matching bundled skills inside the ceiling are contributed", async () => {
    // given / when
    const { names, result, debug } = await discoverBundled({
      config: { enabled_skills: ["git", "frontend", "not-bundled"] },
    })

    // then
    expect(names).toEqual(["frontend", "git-master"])
    expect(result.skillAllowList).toEqual(["git", "frontend"])
    expect(debug.at(-1)?.details).toEqual({ component: "bundled-skills", hidden: ["visual-qa"] })
  })

  test("#given enabled_skills names git-master #when resources_discover fires #then the canonical alias matches the bundled git-master skill", async () => {
    // given / when
    const { names, result } = await discoverBundled({ config: { enabled_skills: ["git-master"] } })

    // then
    expect(names).toEqual(["git-master"])
    expect(result.skillAllowList).toEqual(["git"])
  })

  test("#given disabled_skills overlaps enabled_skills #when resources_discover fires #then the denylist wins", async () => {
    // given / when
    const { names, result, debug } = await discoverBundled({
      config: { enabled_skills: ["frontend", "git"], disabled_skills: ["frontend"] },
    })

    // then
    expect(names).toEqual(["git-master"])
    expect(result.skillAllowList).toEqual(["git"])
    expect(debug.at(-1)?.details).toEqual({ component: "bundled-skills", hidden: ["frontend", "visual-qa"] })
  })

  test("#given base and [native] each allow different skills #when resources_discover fires #then the allow-lists intersect", async () => {
    // given / when
    const { names, result, debug } = await discoverBundled({
      config: {
        enabled_skills: ["frontend", "git-master"],
        "[native]": { enabled_skills: ["frontend", "visual-qa"] },
      },
    })

    // then
    expect(names).toEqual(["frontend"])
    expect(result.skillAllowList).toEqual(["frontend"])
    expect(debug.at(-1)?.details).toEqual({ component: "bundled-skills", hidden: ["git-master", "visual-qa"] })
  })

  test("#given base and [native] allow disjoint skills #when resources_discover fires #then the empty intersection stays a restriction", async () => {
    // given / when
    const { names, result } = await discoverBundled({
      config: {
        enabled_skills: ["frontend"],
        "[native]": { enabled_skills: ["visual-qa"] },
      },
    })

    // then
    expect(names).toEqual([])
    expect(result.skillAllowList).toEqual([])
  })

  test("#given disabled_skills names git without any enabled_skills #when resources_discover fires #then the alias blocks git-master", async () => {
    // given / when
    const { names, result } = await discoverBundled({ config: { disabled_skills: ["git"] } })

    // then
    expect(names).toEqual(["frontend", "visual-qa"])
    expect(result.skillAllowList).not.toContain("git")
  })

  test("#given enabled_skills names excluded skills #when resources_discover fires #then the ceiling still blocks them", async () => {
    // given / when
    const { names, result } = await discoverBundled({
      config: { enabled_skills: ["dev-browser", "ultimate-browsing", "frontend"] },
      skills: ["frontend", "dev-browser", "ultimate-browsing"],
    })

    // then
    expect(names).toEqual(["frontend"])
    expect(result.skillAllowList).toEqual(["frontend"])
  })

  test("#given enabled_skills is absent #when resources_discover fires #then ultimate-browsing and dev-browser stay blocked", async () => {
    // given / when
    const { names } = await discoverBundled({
      config: {},
      skills: ["frontend", "ultimate-browsing", "dev-browser"],
    })

    // then
    expect(names).toEqual(["frontend"])
  })

  test("#given enabled_skills is empty #when resources_discover fires #then ultimate-browsing and dev-browser stay blocked", async () => {
    // given / when
    const { names } = await discoverBundled({
      config: { enabled_skills: [] },
      skills: ["frontend", "ultimate-browsing", "dev-browser"],
    })

    // then
    expect(names).toEqual(["frontend"])
  })

  test("#given enabled_skills is invalid #when resources_discover fires #then ultimate-browsing and dev-browser stay blocked", async () => {
    // given / when
    const { names } = await discoverBundled({
      config: { enabled_skills: "frontend" },
      skills: ["frontend", "ultimate-browsing", "dev-browser"],
    })

    // then
    expect(names).toEqual(["frontend"])
  })

  test("#given the config is unreadable #when resources_discover fires #then ultimate-browsing and dev-browser stay blocked", async () => {
    // given / when
    const { names } = await discoverBundled({
      configText: '{ "enabled_skills": [',
      skills: ["frontend", "ultimate-browsing", "dev-browser"],
    })

    // then
    expect(names).toEqual(["frontend"])
  })
})

describe("packaged skill policy asset", () => {
  test("#given the packaged payload outside the repository #when reading the allow-list #then computer-use and x-search are allowed and excluded skills stay blocked", async () => {
    // given
    const payload = await loadPackagedSkillPolicy()
    const home = homeWith({})

    // when
    const allowed = payload.readSkillAllowList(tempDir("omo-enabled-skills-cwd-"), { HOME: home })

    // then
    expect(allowed.has("computer-use")).toBe(true)
    expect(allowed.has("x-search")).toBe(true)
    expect(allowed.has("dev-browser")).toBe(false)
    expect(allowed.has("ultimate-browsing")).toBe(false)
  })

  test("#given a forged manifest in an ancestor directory #when the packaged payload reads the policy #then the forged manifest has no effect", async () => {
    // given
    const payload = await loadPackagedSkillPolicy({
      ancestorManifest: {
        skillPolicy: {
          bundled: ["dev-browser", "ultimate-browsing", "computer-use", "x-search"],
          omoDisabled: [],
        },
      },
    })
    const home = homeWith({})

    // when
    const allowed = payload.readSkillAllowList(tempDir("omo-enabled-skills-cwd-"), { HOME: home })

    // then
    expect(allowed.has("computer-use")).toBe(true)
    expect(allowed.has("x-search")).toBe(true)
    expect(allowed.has("dev-browser")).toBe(false)
    expect(allowed.has("ultimate-browsing")).toBe(false)
  })
})

describe("readSkillAllowList", () => {
  test("#given enabled_skills and disabled_skills name the same aliased skill #when reading the allow-list #then the disabled canonical name is removed", () => {
    // given
    const home = homeWith({ enabled_skills: ["git-master", "frontend"], disabled_skills: ["git"] })

    // when
    const allowed = readSkillAllowList(tempDir("omo-enabled-skills-cwd-"), { HOME: home })

    // then
    expect([...allowed].sort()).toEqual(["frontend"])
  })

  test("#given no enabled_skills #when reading the allow-list #then computer-use and x-search are allowed by the ceiling", () => {
    // given
    const home = homeWith({})

    // when
    const allowed = readSkillAllowList(tempDir("omo-enabled-skills-cwd-"), { HOME: home })

    // then
    expect(allowed.has("computer-use")).toBe(true)
    expect(allowed.has("x-search")).toBe(true)
  })
})

function resolveContributed(config: Record<string, unknown>, name: string) {
  const home = homeWith(config)
  return resolveContributedSkill({
    pi: new FakeExtensionAPI(),
    name,
    path: () => `/plugin/skill/${name}/SKILL.md`,
    cwd: tempDir("omo-enabled-skills-cwd-"),
    env: { HOME: home },
  })
}

describe("resolveContributedSkill allow-list gate", () => {
  test("#given no enabled_skills declaration #when resolving computer-use and x-search #then both are contributed", () => {
    // given / when / then
    expect(resolveContributed({}, "computer-use")).toEqual({ kind: "contributed", path: "/plugin/skill/computer-use/SKILL.md" })
    expect(resolveContributed({}, "x-search")).toEqual({ kind: "contributed", path: "/plugin/skill/x-search/SKILL.md" })
  })

  test("#given enabled_skills names computer-use #when resolving #then computer-use is contributed and x-search is disabled", () => {
    // given
    const config = { enabled_skills: ["computer-use"] }

    // when / then
    expect(resolveContributed(config, "computer-use")).toEqual({ kind: "contributed", path: "/plugin/skill/computer-use/SKILL.md" })
    expect(resolveContributed(config, "x-search")).toEqual({ kind: "disabled" })
  })

  test("#given enabled_skills names an unrelated skill #when resolving #then both contributed skills are disabled", () => {
    // given
    const config = { enabled_skills: ["frontend"] }

    // when / then
    expect(resolveContributed(config, "computer-use")).toEqual({ kind: "disabled" })
    expect(resolveContributed(config, "x-search")).toEqual({ kind: "disabled" })
  })

  test("#given enabled_skills and disabled_skills both name computer-use #when resolving #then the denylist wins", () => {
    // given
    const config = { enabled_skills: ["computer-use"], disabled_skills: ["computer-use"] }

    // when / then
    expect(resolveContributed(config, "computer-use")).toEqual({ kind: "disabled" })
  })
})

describe("computer-use and x-search components honor enabled_skills", () => {
  const credential = { xai: { type: "oauth", refresh: "r" } }

  function agentDirWithCredential(): string {
    const dir = tempDir("omo-enabled-skills-agent-")
    writeFileSync(join(dir, "auth.json"), JSON.stringify(credential), "utf-8")
    return dir
  }

  test("#given enabled_skills excludes x-search #when resources_discover fires #then the conditional skill is withheld and the tool stays", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const { ctx } = recordingContext()
    const home = homeWith({ enabled_skills: ["frontend"] })
    createXSearchComponent({
      agentDir: agentDirWithCredential(),
      env: { HOME: home },
      resolveSkillPath: () => "/plugin/skills-conditional/x-search/SKILL.md",
    }).register(pi, ctx)

    // when
    const results = await pi.dispatch("resources_discover", { type: "resources_discover", cwd: "/work" })

    // then
    expect(skillPathsOf(results)).toEqual([])
    expect(pi.tools.map((tool) => tool.name)).toEqual(["x_search"])
  })

  test("#given enabled_skills includes x-search #when resources_discover fires #then the conditional skill is contributed", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const { ctx } = recordingContext()
    const home = homeWith({ enabled_skills: ["x-search"] })
    createXSearchComponent({
      agentDir: agentDirWithCredential(),
      env: { HOME: home },
      resolveSkillPath: () => "/plugin/skills-conditional/x-search/SKILL.md",
    }).register(pi, ctx)

    // when
    const results = await pi.dispatch("resources_discover", { type: "resources_discover", cwd: "/work" })

    // then
    expect(skillPathsOf(results)).toEqual(["/plugin/skills-conditional/x-search/SKILL.md"])
  })

  test("#given enabled_skills excludes computer-use #when resources_discover fires #then the built-in skill is withheld and the tool stays", async () => {
    // given
    class HostApi extends FakeExtensionAPI {
      getActiveTools(): string[] {
        return []
      }
      setActiveTools(): void {}
      async executeTool(): Promise<unknown> {
        return { content: [] }
      }
    }
    const pi = new HostApi()
    pi.cwd = tempDir("omo-enabled-skills-cwd-")
    const { ctx } = recordingContext()
    const home = homeWith({ enabled_skills: ["frontend"] })
    createComputerUseComponent({
      platform: "linux",
      env: { HOME: home },
      loadSettings: (_cwd, platform) => resolveComputerSettings({}, platform),
    }).register(pi, ctx)

    // when
    const results = await pi.dispatch("resources_discover", { type: "resources_discover", cwd: pi.cwd })

    // then
    expect(skillPathsOf(results)).toEqual([])
    expect(pi.tools.map((tool) => tool.name)).toContain("computer")
  })

  test("#given enabled_skills includes computer-use #when resources_discover fires #then the built-in skill is contributed", async () => {
    // given
    class HostApi extends FakeExtensionAPI {
      getActiveTools(): string[] {
        return []
      }
      setActiveTools(): void {}
      async executeTool(): Promise<unknown> {
        return { content: [] }
      }
    }
    const pi = new HostApi()
    pi.cwd = tempDir("omo-enabled-skills-cwd-")
    const { ctx } = recordingContext()
    const home = homeWith({ enabled_skills: ["computer-use"] })
    createComputerUseComponent({
      platform: "linux",
      env: { HOME: home },
      loadSettings: (_cwd, platform) => resolveComputerSettings({}, platform),
    }).register(pi, ctx)

    // when
    const results = await pi.dispatch("resources_discover", { type: "resources_discover", cwd: pi.cwd })

    // then
    const [path] = skillPathsOf(results)
    expect(path).toBeDefined()
    expect(existsSync(path ?? "")).toBe(true)
  })
})

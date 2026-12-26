/**
 * Module contract for the Rigel V2 CLI commands: drives each command's real
 * `run(argv, io)` with a captured io and injected seams, asserting POSITIVE and
 * NEGATIVE behavior per row. The effect lives in these modules (the shipped V2
 * command surface), not in the V1 owners.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { astGrepCommand } from "./ast-grep.mjs"
import { doctorCommand } from "./doctor.mjs"
import { installCommand } from "./install.mjs"
import { refreshModelCapabilitiesCommand } from "./refresh-model-capabilities.mjs"
import { ulwLoopCommand } from "./ulw-loop.mjs"
import { uninstallCommand } from "./uninstall.mjs"
import { versionCommand } from "./version.mjs"
import { worktreeSweepCommand } from "./worktree-sweep.mjs"
import { readLiveAgentOverridesSource } from "../../opencode/rigel-v2-native-config.mjs"
import { resolveProfileContext } from "../../opencode/rigel-v2-native-profile.mjs"

const created = []
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length > 0) rmSync(created.pop(), { recursive: true, force: true })
})

function captureIo(overrides = {}) {
  const out = []
  const err = []
  const io = {
    stdout: { write: (chunk) => out.push(String(chunk)) },
    stderr: { write: (chunk) => err.push(String(chunk)) },
    env: overrides.env ?? {},
    cwd: overrides.cwd ?? process.cwd(),
    home: overrides.home ?? tempDir("rigel-home-"),
    spawn: overrides.spawn ?? (() => ({ status: 0, stdout: "", stderr: "" })),
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key === "env" || key === "cwd" || key === "home" || key === "spawn") continue
    io[key] = value
  }
  io.text = () => out.join("")
  io.errors = () => err.join("")
  return io
}

describe("#given the version command", () => {
  test("#when run #then it prints the product version and --json emits an object", async () => {
    const rootVersion = JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")).version
    const io = captureIo()
    expect(await versionCommand.run([], io)).toBe(0)
    expect(io.text()).toBe(`oh-my-rigel v${rootVersion}\n`)
    const jsonIo = captureIo()
    await versionCommand.run(["--json"], jsonIo)
    expect(JSON.parse(jsonIo.text())).toEqual({ name: "oh-my-rigel", version: rootVersion })
  })
})

describe("#given the doctor command", () => {
  test("#when every category is healthy #then it reports OK and --json emits the four categories", async () => {
    const home = tempDir("rigel-doctor-home-")
    const config = join(tempDir("rigel-doctor-cfg-"), "opencode.json")
    writeFileSync(config, JSON.stringify({ plugin: ["/opt/rigel/rigel-v2-native"], mcp: { lsp: {} } }, null, 2))
    const env = { RIGEL_V2_CONFIG: config, XDG_CACHE_HOME: join(home, "cache") }
    const healthy = () => ({ status: 0, stdout: "2.0.22\n", stderr: "" })
    const io = captureIo({ home, env, spawn: healthy })
    expect(await doctorCommand.run([], io)).toBe(0)
    expect(io.text()).toContain("Rigel V2 doctor: OK")
    const jsonIo = captureIo({ home, env, spawn: healthy })
    expect(await doctorCommand.run(["--json"], jsonIo)).toBe(0)
    const payload = JSON.parse(jsonIo.text())
    expect(payload.results.map((result) => result.name)).toEqual(["SYSTEM", "CONFIG", "TOOLS", "MODELS"])
    expect(payload.exitCode).toBe(0)
    expect(payload.target).toBe("opencode")
  })

  test("#when the binary is missing and the runtime is unregistered #then it exits 1", async () => {
    const io = captureIo({ env: { RIGEL_V2_CONFIG: join(tempDir("rigel-doctor-none-"), "absent.json") }, spawn: () => ({ status: 1, stdout: "", stderr: "not found" }) })
    expect(await doctorCommand.run([], io)).toBe(1)
    expect(io.text()).toContain("SYSTEM: fail")
  })

  test("#when --models is asked #then it prints category and agent chains with exclude_models discard reasons and --json matches", async () => {
    const home = tempDir("rigel-doctor-models-home-")
    const config = join(tempDir("rigel-doctor-models-cfg-"), "opencode.json")
    writeFileSync(config, JSON.stringify({ plugin: ["/opt/rigel/rigel-v2-native"] }, null, 2))
    mkdirSync(join(home, ".omo"), { recursive: true })
    writeFileSync(join(home, ".omo", "omo.jsonc"), JSON.stringify({
      exclude_models: ["gpt-5.6-terra"],
      agents: { explore: { model: "openai/gpt-5.6-terra", fallback_models: ["anthropic/claude-opus-5-5"] } },
      categories: { quick: { model: "openai/gpt-5.6-terra", fallback_models: ["anthropic/claude-opus-5-5"] } },
    }, null, 2))
    mkdirSync(join(home, ".cache", "opencode"), { recursive: true })
    writeFileSync(join(home, ".cache", "opencode", "models.json"), JSON.stringify([
      { providerID: "openai", id: "gpt-5.6-terra", enabled: true },
      { providerID: "anthropic", id: "claude-opus-5-5", enabled: true },
    ]))
    const env = { RIGEL_V2_CONFIG: config, XDG_CACHE_HOME: join(home, ".cache") }
    const healthy = () => ({ status: 0, stdout: "2.0.22\n", stderr: "" })
    const io = captureIo({ home, env, spawn: healthy })
    expect(await doctorCommand.run(["--models"], io)).toBe(0)
    expect(io.text()).toContain("exclude_models: gpt-5.6-terra")
    expect(io.text()).toContain('excluded by exclude_models "gpt-5.6-terra"')
    const jsonIo = captureIo({ home, env, spawn: healthy })
    expect(await doctorCommand.run(["--models", "--json"], jsonIo)).toBe(0)
    const payload = JSON.parse(jsonIo.text())
    expect(payload.exclude_models).toEqual(["gpt-5.6-terra"])
    const quick = payload.categories.find((entry) => entry.name === "quick")
    expect(quick.status).toBe("resolved")
    expect(quick.model).toBe("anthropic/claude-opus-5-5")
    expect(quick.rungs[0]).toMatchObject({ model: "openai/gpt-5.6-terra", state: "excluded", excludedBy: "gpt-5.6-terra" })
    const explore = payload.agents.find((entry) => entry.name === "explore")
    expect(explore.status).toBe("resolved")
    expect(explore.model).toBe("anthropic/claude-opus-5-5")
  })

  test("#when --models runs with a profiled manifest and no OMO_PROFILE #then profile-only exclude_models and categories match runtime and fully excluded chains are blocked", async () => {
    const home = tempDir("rigel-doctor-profile-home-")
    const config = join(tempDir("rigel-doctor-profile-cfg-"), "opencode.json")
    writeFileSync(config, JSON.stringify({ plugin: ["/opt/rigel/rigel-v2-native"] }, null, 2))
    mkdirSync(join(home, ".omo"), { recursive: true })
    writeFileSync(join(home, ".omo", "omo.jsonc"), JSON.stringify({
      profiles: {
        gabo: {
          exclude_models: ["gpt-5.6-terra"],
          categories: {
            quick: { model: "openai/gpt-5.6-terra", fallback_models: ["anthropic/claude-opus-5-5"] },
            "blocked-lane": { model: "openai/gpt-5.6-terra" },
          },
          "[opencode]": {
            agents: {
              explore: { model: "openai/gpt-5.6-terra" },
              librarian: { model: "openai/gpt-5.6-terra", fallback_models: ["anthropic/claude-opus-5-5"] },
            },
          },
        },
      },
    }, null, 2))
    mkdirSync(join(home, ".cache", "opencode"), { recursive: true })
    writeFileSync(join(home, ".cache", "opencode", "models.json"), JSON.stringify([
      { providerID: "openai", id: "gpt-5.6-terra", enabled: true },
      { providerID: "anthropic", id: "claude-opus-5-5", enabled: true },
    ]))
    const env = { RIGEL_V2_CONFIG: config, XDG_CACHE_HOME: join(home, ".cache") }
    const manifest = { metadata: { profile: "gabo" } }
    const healthy = () => ({ status: 0, stdout: "2.0.22\n", stderr: "" })
    const io = captureIo({ home, env, manifest, spawn: healthy })
    expect(await doctorCommand.run(["--models"], io)).toBe(0)
    expect(io.text()).toContain("exclude_models: gpt-5.6-terra")
    expect(io.text()).toContain('configured agent chain is fully excluded by exclude_models "gpt-5.6-terra"')
    const jsonIo = captureIo({ home, env, manifest, spawn: healthy })
    expect(await doctorCommand.run(["--models", "--json"], jsonIo)).toBe(0)
    const payload = JSON.parse(jsonIo.text())
    const profileContext = resolveProfileContext({ env, manifest })
    const runtime = readLiveAgentOverridesSource({ home, env, manifest, profileContext })
    expect(runtime.state).toBe("loaded")
    expect(payload.exclude_models).toEqual(runtime.exclude_models)
    expect(payload.exclude_models).toEqual(["gpt-5.6-terra"])
    const quick = payload.categories.find((entry) => entry.name === "quick")
    expect(quick.status).toBe("resolved")
    expect(quick.model).toBe("anthropic/claude-opus-5-5")
    const blockedLane = payload.categories.find((entry) => entry.name === "blocked-lane")
    expect(blockedLane.status).toBe("blocked")
    expect(blockedLane.reason).toContain('exclude_models "gpt-5.6-terra"')
    const blockedAgent = payload.agents.find((entry) => entry.name === "explore")
    expect(blockedAgent.status).toBe("blocked")
    expect(blockedAgent.reason).toContain('exclude_models "gpt-5.6-terra"')
    const fallbackAgent = payload.agents.find((entry) => entry.name === "librarian")
    expect(fallbackAgent.status).toBe("resolved")
    expect(fallbackAgent.model).toBe("anthropic/claude-opus-5-5")
  })
})

describe("#given the install command", () => {
  test("#when the platform is unknown #then it is refused", async () => {
    expect(await installCommand.run(["--platform=bogus"], captureIo())).toBe(1)
  })

  test("#when native-dev lacks the opt-in flag #then it is refused, and passes with it", async () => {
    expect(await installCommand.run(["--platform=native-dev", "--dry-run"], captureIo({ env: {} }))).toBe(1)
    const ok = captureIo({ env: { OMO_ENABLE_NATIVE_DEV_PLATFORM: "1" } })
    expect(await installCommand.run(["--platform=native-dev", "--dry-run", "--json"], ok)).toBe(0)
    expect(ok.text()).toContain("native-dev")
  })

  test("#when a dry-run opencode plan is requested #then it prints the authorized lab-refresh plan only", async () => {
    const io = captureIo()
    expect(await installCommand.run(["--dry-run"], io)).toBe(0)
    expect(io.text()).toContain("Plan for platform opencode:")
    expect(io.text()).toContain("apply-v2-runtime-service.sh")
    expect(io.text()).not.toContain("OmO Native")
    expect(io.text()).not.toContain("install --platform=native")
    expect(io.text()).not.toContain("migrating-from-opencode")
  })

  test("#when the dry-run plan is requested as JSON #then the plan and steps are emitted with no native-edition hint", async () => {
    const io = captureIo()
    expect(await installCommand.run(["--dry-run", "--json"], io)).toBe(0)
    const payload = JSON.parse(io.text())
    expect(payload.platform).toBe("opencode")
    expect(payload.dryRun).toBe(true)
    expect(payload.steps.map((step) => step.kind)).toEqual(["lab-refresh"])
    expect(payload.steps[0].path).toContain("apply-v2-runtime-service.sh")
    expect(Object.hasOwn(payload, "nativeEditionHint")).toBe(false)
  })

  test("#when the opencode platform is installed #then it runs only the authorized lab refresh wrapper pinned to the lab", async () => {
    const seen = []
    const io = captureIo({ spawn: (command, args, options) => { seen.push([command, args, options]); return { status: 0, stdout: "", stderr: "" } } })
    expect(await installCommand.run(["--platform=opencode"], io)).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0][0]).toBe("bash")
    expect(seen[0][1][0]).toContain("apply-v2-runtime-service.sh")
    expect(seen[0][1][0]).not.toContain("apply-v2-agent-layer")
    expect(seen[0][1][0]).not.toContain("switch-live-plugin")
    expect(seen[0][2].env.RIGEL_V2_LAB_ROOT).toContain("opencode-v2-lab")
    expect(seen[0][2].env.RIGEL_V2_HOME).toContain("opencode-v2-lab")
  })

  test("#when opencode install is given a foreign --home or --config #then it is refused without spawning", async () => {
    const seen = []
    const io = captureIo({ spawn: (command, args) => { seen.push([command, args]); return { status: 0, stdout: "", stderr: "" } } })
    expect(await installCommand.run(["--platform=opencode", "--home=/tmp/elsewhere"], io)).toBe(1)
    expect(await installCommand.run(["--platform=opencode", "--config=/tmp/elsewhere.json"], io)).toBe(1)
    expect(seen).toHaveLength(0)
  })

  test("#when the star courtesy is requested #then the gh command is shown and the runner is invoked", async () => {
    const dry = captureIo()
    await installCommand.run(["--dry-run", "--star"], dry)
    expect(dry.text()).toContain("user/starred")
    const seen = []
    const real = captureIo({ spawn: (cmd, args) => { seen.push([cmd, args]); return { status: 0, stdout: "", stderr: "" } } })
    await installCommand.run(["--star"], real)
    expect(seen.some(([cmd, args]) => cmd === "gh" && args.includes("api"))).toBe(true)
  })

  test("#when the codex platform is installed #then the real adapter is invoked with the codex home", async () => {
    const calls = []
    const io = captureIo({ codexInstall: { runCodexInstaller: async (options) => { calls.push(options); return { ok: true } } } })
    expect(await installCommand.run(["--platform=codex"], io)).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0].codexHome).toContain(".codex")
  })

  test("#when the native platform is installed #then the real senpi installer is invoked", async () => {
    const calls = []
    const io = captureIo({ senpiInstall: { runSenpiInstaller: async (options) => { calls.push(options); return { ok: true } } } })
    expect(await installCommand.run(["--platform=native"], io)).toBe(0)
    expect(calls).toHaveLength(1)
  })
})

describe("#given the uninstall command", () => {
  test("#when the config registers the staged runtime #then it removes the entry and the runtime dir", async () => {
    const labRoot = tempDir("rigel-lab-")
    const runtime = join(labRoot, "rigel", "runtime", "rigel-v2-native")
    mkdirSync(runtime, { recursive: true })
    writeFileSync(join(labRoot, "rigel", "active-trial.json"), "{}")
    mkdirSync(join(labRoot, "config", "opencode"), { recursive: true })
    const config = join(labRoot, "config", "opencode", "opencode.json")
    writeFileSync(config, JSON.stringify({ plugin: ["/other/plugin", runtime] }))
    const io = captureIo({ env: { RIGEL_V2_LAB_ROOT: labRoot } })
    expect(await uninstallCommand.run([], io)).toBe(0)
    expect(JSON.parse(readFileSync(config, "utf8")).plugin).toEqual(["/other/plugin"])
    expect(existsSync(runtime)).toBe(false)
  })

  test("#when the config does not register the staged runtime #then it refuses", async () => {
    const labRoot = tempDir("rigel-lab-")
    mkdirSync(join(labRoot, "config", "opencode"), { recursive: true })
    writeFileSync(join(labRoot, "config", "opencode", "opencode.json"), JSON.stringify({ plugin: ["/foreign"] }))
    expect(await uninstallCommand.run([], captureIo({ env: { RIGEL_V2_LAB_ROOT: labRoot } }))).toBe(1)
  })

  test("#when the codex platform is cleaned #then the real cleanup adapter is invoked", async () => {
    const calls = []
    const io = captureIo({ codexInstall: { cleanupCodexLight: async (options) => { calls.push(options); return { configChanged: false } } } })
    expect(await uninstallCommand.run(["--platform=codex"], io)).toBe(0)
    expect(calls).toHaveLength(1)
  })
})

describe("#given the ulw-loop command", () => {
  test("#when a component bin exists #then it resolves that binary", async () => {
    const binDir = tempDir("rigel-bin-")
    writeFileSync(join(binDir, "omo-ulw-loop"), "#!/bin/sh\n")
    const found = captureIo({ env: { CODEX_LOCAL_BIN_DIR: binDir } })
    expect(await ulwLoopCommand.run([], found)).toBe(0)
    expect(JSON.parse(found.text())).toEqual({ executable: join(binDir, "omo-ulw-loop"), argsPrefix: [] })
  })

  test("#when no component is installed #then it fails without recommending another product", async () => {
    const io = captureIo({
      home: tempDir("rigel-home-"),
      env: {
        CODEX_HOME: tempDir("rigel-codex-home-"),
        CODEX_LOCAL_BIN_DIR: tempDir("rigel-codex-bin-"),
        OMO_ULW_LOOP_DELEGATED: "",
      },
    })
    expect(await ulwLoopCommand.run([], io)).toBe(1)
    expect(io.errors()).toContain("not installed")
    expect(io.errors()).not.toContain("Run:")
    expect(io.errors().toLowerCase()).not.toContain("npx")
    expect(io.errors().toLowerCase()).not.toContain("lazycodex")
  })

  test("#when the delegation sentinel is set #then it is a no-op success", async () => {
    const io = captureIo({ env: { OMO_ULW_LOOP_DELEGATED: "1" } })
    expect(await ulwLoopCommand.run([], io)).toBe(0)
  })
})

describe("#given the refresh-model-capabilities command", () => {
  test("#when the host returns a catalog #then a snapshot is written", async () => {
    const out = join(tempDir("rigel-cap-"), "cap.json")
    const io = captureIo({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "m1" }, { id: "m2" }] }) }) })
    expect(await refreshModelCapabilitiesCommand.run(["--out", out, "--json"], io)).toBe(0)
    expect(JSON.parse(readFileSync(out, "utf8")).modelCount).toBe(2)
  })

  test("#when the host is unreachable #then it fails and writes nothing", async () => {
    const out = join(tempDir("rigel-cap-"), "cap.json")
    const io = captureIo({ fetch: async () => { throw new Error("ECONNREFUSED") } })
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], io)).toBe(1)
    expect(existsSync(out)).toBe(false)
  })

  const catalogA = () => ({ data: [{ id: "m1" }, { id: "m2" }] })
  const catalogB = () => ({ data: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] })
  const ioFor = (catalog) => captureIo({ fetch: async () => ({ ok: true, status: 200, json: async () => catalog }) })
  const stampSentinel = (out) => {
    const snapshot = JSON.parse(readFileSync(out, "utf8"))
    snapshot.generatedAt = "2000-01-01T00:00:00.000Z"
    writeFileSync(out, `${JSON.stringify(snapshot, null, 2)}\n`)
  }

  test("#when the catalog is identical #then the snapshot is not rewritten", async () => {
    const out = join(tempDir("rigel-cap-"), "cap.json")
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogA()))).toBe(0)
    stampSentinel(out)
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogA()))).toBe(0)
    expect(JSON.parse(readFileSync(out, "utf8")).generatedAt).toBe("2000-01-01T00:00:00.000Z")
  })

  test("#when the catalog changes #then the snapshot is rewritten", async () => {
    const out = join(tempDir("rigel-cap-"), "cap.json")
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogA()))).toBe(0)
    stampSentinel(out)
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogA()))).toBe(0)
    expect(JSON.parse(readFileSync(out, "utf8")).generatedAt).toBe("2000-01-01T00:00:00.000Z")
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogB()))).toBe(0)
    const written = JSON.parse(readFileSync(out, "utf8"))
    expect(written.modelCount).toBe(3)
    expect(written.generatedAt).not.toBe("2000-01-01T00:00:00.000Z")
  })

  test("#when the snapshot file is invalid JSON #then it is repaired", async () => {
    const out = join(tempDir("rigel-cap-"), "cap.json")
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogA()))).toBe(0)
    stampSentinel(out)
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogA()))).toBe(0)
    expect(JSON.parse(readFileSync(out, "utf8")).generatedAt).toBe("2000-01-01T00:00:00.000Z")
    writeFileSync(out, "not json")
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], ioFor(catalogA()))).toBe(0)
    expect(JSON.parse(readFileSync(out, "utf8")).modelCount).toBe(2)
  })

  test("#when a write is skipped #then the CLI output contract is unchanged", async () => {
    const out = join(tempDir("rigel-cap-"), "cap.json")
    const firstIo = ioFor(catalogA())
    expect(await refreshModelCapabilitiesCommand.run(["--out", out, "--json"], firstIo)).toBe(0)
    const firstText = readFileSync(out, "utf8")
    expect(firstText).toBe(`${JSON.stringify(JSON.parse(firstText), null, 2)}\n`)
    stampSentinel(out)
    const skippedIo = ioFor(catalogA())
    expect(await refreshModelCapabilitiesCommand.run(["--out", out, "--json"], skippedIo)).toBe(0)
    const json = JSON.parse(skippedIo.text())
    expect(Object.keys(json).sort()).toEqual(["generatedAt", "modelCount", "out", "sourceUrl"])
    expect(json.generatedAt).not.toBe("2000-01-01T00:00:00.000Z")
    expect(new Date(json.generatedAt).toString()).not.toBe("Invalid Date")
    const textIo = ioFor(catalogA())
    expect(await refreshModelCapabilitiesCommand.run(["--out", out], textIo)).toBe(0)
    expect(textIo.text()).toBe(`Model capabilities refreshed: 2 models -> ${out}\n`)
  })
})

describe("#given the ast-grep command", () => {
  test("#when the installer succeeds #then the target is under the omo home", async () => {
    const home = tempDir("rigel-home-")
    const calls = []
    const io = captureIo({ home, astGrepInstall: async (options) => { calls.push(options); return { kind: "succeeded" } } })
    expect(await astGrepCommand.run(["--home", home], io)).toBe(0)
    expect(calls[0].targetDir.startsWith(join(home, ".omo"))).toBe(true)
  })

  test("#when the installer fails #then it reports the reason and exits 1", async () => {
    const io = captureIo({ astGrepInstall: async () => ({ kind: "failed", reason: "no sg" }) })
    expect(await astGrepCommand.run([], io)).toBe(1)
    expect(io.errors()).toContain("no sg")
  })
})

describe("#given the worktree-sweep command", () => {
  test("#when the target is not a git repository #then it fails", async () => {
    const io = captureIo({ spawn: () => ({ status: 128, stdout: "", stderr: "not a git repository" }) })
    expect(await worktreeSweepCommand.run([], io)).toBe(1)
  })
})

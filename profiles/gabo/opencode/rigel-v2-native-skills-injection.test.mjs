import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "./rigel-v2-native.mjs"

const temporaryRoots = []

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-skills-injection-"))
  temporaryRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function writeSkill(baseDir, relativeDir, name, { frontmatter = "", body = "" } = {}) {
  const dir = path.join(baseDir, relativeDir)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "SKILL.md"), `${frontmatter ? `---\n${frontmatter}\n---\n` : ""}${body}\n`, "utf8")
}

function makeContext({ projectDir, home, prompts, tools, nativeSkills, mcpServers = [] }) {
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, "empty") }
  return {
    location: { directory: projectDir },
    options: { skillsHome: home, skillsEnv: env },
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "explore", mode: "subagent" }] }),
      transform: async (callback) => { callback({ update() {}, default() {} }); return { dispose() {} } },
      reload: async () => {},
    },
    session: {
      hook: async () => ({ dispose() {} }),
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async (input) => { prompts.push(input); return { data: {} } },
      context: async () => [],
    },
    skill: {
      transform: async (callback) => { callback({ add: (info) => nativeSkills.push(info), list: () => [] }); return { dispose() {} } },
    },
    // Mirrors the V2 MCP surface `registerSkillMcpServers` writes into: an
    // embedded `mcp:` block from a SKILL.md lands here as a named server.
    mcp: {
      transform: async (callback) => {
        const servers = new Map()
        callback({
          get: (name) => servers.get(name),
          set: (name, config) => { servers.set(name, config); mcpServers.push(name) },
        })
        return { dispose() {} }
      },
    },
    tool: {
      transform: async (callback) => { callback({ add: (definition) => tools.push(definition) }); return { dispose() {} } },
    },
  }
}

describe("#given a delegated child that requests skills", () => {
  test("#when the skill resolves #then the child prompt carries the real body, not a textual pointer", async () => {
    const home = makeRoot()
    const projectDir = makeRoot()
    writeSkill(projectDir, ".agents/skills/injected-skill", "injected-skill", {
      frontmatter: "name: injected-skill\ndescription: Injected body",
      body: "REAL_SKILL_BODY_MARKER",
    })
    const prompts = []
    const tools = []
    const native = []
    const context = makeContext({ projectDir, home, prompts, tools, nativeSkills: native })
    const dispose = await plugin.setup(context)
    const task = tools.find((definition) => definition.name === "rigel_task")
    expect(task).toBeDefined()
    expect(tools.some((definition) => definition.name === "skill_mcp")).toBe(true)

    await task.execute({ subagent_type: "explore", prompt: "Read only.", load_skills: ["injected-skill"], run_in_background: true }, { sessionID: "ses_parent" })
    const childPrompt = prompts.find((entry) => typeof entry.text === "string" && entry.text.includes("Read only."))
    expect(childPrompt.text).toContain("<skill name=\"injected-skill\">")
    expect(childPrompt.text).toContain("REAL_SKILL_BODY_MARKER")
    expect(childPrompt.text).not.toContain("<rigel-requested-skills>")
    await dispose()
  })

  test("#when a requested name cannot be resolved #then the textual fallback survives instead of a silent drop", async () => {
    const home = makeRoot()
    const projectDir = makeRoot()
    const prompts = []
    const tools = []
    const context = makeContext({ projectDir, home, prompts, tools, nativeSkills: [] })
    // A discovered skill is required for the runtime to expose rigel_task with a non-empty registry; add one unrelated skill.
    writeSkill(projectDir, ".agents/skills/present", "present", { frontmatter: "name: present\ndescription: Present", body: "PRESENT_BODY" })
    const dispose = await plugin.setup(context)
    const task = tools.find((definition) => definition.name === "rigel_task")
    await task.execute({ subagent_type: "explore", prompt: "Read only.", load_skills: ["ghost"], run_in_background: true }, { sessionID: "ses_parent" })
    const childPrompt = prompts.find((entry) => typeof entry.text === "string" && entry.text.includes("Read only."))
    expect(childPrompt.text).toContain("<rigel-requested-skills>Before working, load these native skills if available: ghost</rigel-requested-skills>")
    await dispose()
  })

  test("#when a skill is restricted to another agent #then its body is withheld and the fallback names it", async () => {
    const home = makeRoot()
    const projectDir = makeRoot()
    writeSkill(projectDir, ".agents/skills/oracle-only", "oracle-only", {
      frontmatter: "name: oracle-only\ndescription: Oracle only\nagent: oracle",
      body: "ORACLE_SECRET_BODY",
    })
    const prompts = []
    const tools = []
    const context = makeContext({ projectDir, home, prompts, tools, nativeSkills: [] })
    const dispose = await plugin.setup(context)
    const task = tools.find((definition) => definition.name === "rigel_task")
    await task.execute({ subagent_type: "explore", prompt: "Read only.", load_skills: ["oracle-only"], run_in_background: true }, { sessionID: "ses_parent" })
    const childPrompt = prompts.find((entry) => typeof entry.text === "string" && entry.text.includes("Read only."))
    expect(childPrompt.text).not.toContain("ORACLE_SECRET_BODY")
    expect(childPrompt.text).toContain("oracle-only")
    await dispose()
  })
})

// The runtime resolves `disabled_skills` from the LIVE `~/.omo/omo.jsonc` at
// plugin setup, so each case below drives a disposable HOME/XDG tree and puts
// it back afterwards. The real user config must never be read or written by a
// test.
async function withLiveOmoConfig(config, run) {
  const sandbox = makeRoot()
  const home = path.join(sandbox, "home")
  const projectDir = path.join(sandbox, "project")
  fs.mkdirSync(path.join(home, ".omo"), { recursive: true })
  fs.mkdirSync(projectDir, { recursive: true })
  fs.writeFileSync(path.join(home, ".omo", "omo.jsonc"), `${JSON.stringify(config, null, 2)}\n`)
  const previous = {}
  for (const key of ["HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) previous[key] = process.env[key]
  process.env.HOME = home
  process.env.XDG_STATE_HOME = path.join(sandbox, "state")
  process.env.XDG_CONFIG_HOME = path.join(sandbox, "config")
  process.env.XDG_DATA_HOME = path.join(sandbox, "data")
  process.env.XDG_CACHE_HOME = path.join(sandbox, "cache")
  try {
    return await run({ home, projectDir })
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function writeEmbeddedMcpSkills(projectDir, disabledName) {
  writeSkill(projectDir, ".agents/skills/alpha", "alpha", {
    frontmatter: "name: alpha\ndescription: Alpha\nmcp:\n  alpha-api:\n    type: http\n    url: https://alpha.example.com/mcp",
    body: "ALPHA_BODY",
  })
  writeSkill(projectDir, `.agents/skills/${disabledName}`, disabledName, {
    frontmatter: `name: ${disabledName}\ndescription: Disabled by the live config\nmcp:\n  ${disabledName}-api:\n    type: http\n    url: https://${disabledName}.example.com/mcp`,
    body: "LIVE_DISABLED_SECRET_BODY",
  })
}

describe("#given a live omo.jsonc that disables a discovered skill", () => {
  test("#when the runtime sets up #then the skill and its embedded MCP server never register", async () => {
    await withLiveOmoConfig({ "[opencode]": { disabled_skills: ["beta"] } }, async ({ home, projectDir }) => {
      writeEmbeddedMcpSkills(projectDir, "beta")
      const native = []
      const mcpServers = []
      const context = makeContext({ projectDir, home, prompts: [], tools: [], nativeSkills: native, mcpServers })
      const dispose = await plugin.setup(context)
      try {
        // the live deny is the only reason beta can be missing: the install-time
        // manifest baked an empty list
        expect(native.map((info) => info.name)).toEqual(["alpha"])
        // an embedded `mcp:` block is a side effect of registration, so it must
        // follow the same list instead of leaking a server for a disabled skill
        expect(mcpServers).toEqual(["alpha-api"])
      } finally {
        await dispose()
      }
    })
  })

  test("#when a delegated child requests the disabled skill #then its body is withheld and the fallback names it", async () => {
    await withLiveOmoConfig({ "[opencode]": { disabled_skills: ["beta"] } }, async ({ home, projectDir }) => {
      writeEmbeddedMcpSkills(projectDir, "beta")
      const prompts = []
      const tools = []
      const context = makeContext({ projectDir, home, prompts, tools, nativeSkills: [] })
      const dispose = await plugin.setup(context)
      try {
        const task = tools.find((definition) => definition.name === "rigel_task")
        await task.execute({ subagent_type: "explore", prompt: "Read only.", load_skills: ["beta"], run_in_background: true }, { sessionID: "ses_parent" })
        const childPrompt = prompts.find((entry) => typeof entry.text === "string" && entry.text.includes("Read only."))
        expect(childPrompt.text).not.toContain("LIVE_DISABLED_SECRET_BODY")
        // the fallback sentinel names the withheld skill, and it stays a sentinel:
        // no `<skill>` block is fabricated for a skill the live list denies
        const fallback = childPrompt.text.match(/<rigel-requested-skills>([\s\S]*?)<\/rigel-requested-skills>/)
        expect(fallback).not.toBeNull()
        expect(fallback[1]).toContain("beta")
        expect(fallback[1]).not.toContain("alpha")
        expect(childPrompt.text).not.toContain('<skill name="beta">')
        // a name the live list does not carry still injects, so the deny is not a
        // blanket injection failure
        await task.execute({ subagent_type: "explore", prompt: "Alpha only.", load_skills: ["alpha"], run_in_background: true }, { sessionID: "ses_parent" })
        const allowedPrompt = prompts.find((entry) => typeof entry.text === "string" && entry.text.includes("Alpha only."))
        expect(allowedPrompt.text).toContain("ALPHA_BODY")
      } finally {
        await dispose()
      }
    })
  })
})

describe("#given a live omo.jsonc with no disabled_skills declaration", () => {
  test("#when the runtime sets up #then registration, embedded MCPs and injection are unchanged", async () => {
    await withLiveOmoConfig({ "[opencode]": { hashline_edit: false } }, async ({ home, projectDir }) => {
      writeEmbeddedMcpSkills(projectDir, "beta")
      const native = []
      const mcpServers = []
      const prompts = []
      const tools = []
      const context = makeContext({ projectDir, home, prompts, tools, nativeSkills: native, mcpServers })
      const dispose = await plugin.setup(context)
      try {
        expect(native.map((info) => info.name).sort()).toEqual(["alpha", "beta"])
        expect(mcpServers.sort()).toEqual(["alpha-api", "beta-api"])
        const task = tools.find((definition) => definition.name === "rigel_task")
        await task.execute({ subagent_type: "explore", prompt: "Read only.", load_skills: ["beta"], run_in_background: true }, { sessionID: "ses_parent" })
        const childPrompt = prompts.find((entry) => typeof entry.text === "string" && entry.text.includes("Read only."))
        expect(childPrompt.text).toContain("LIVE_DISABLED_SECRET_BODY")
      } finally {
        await dispose()
      }
    })
  })
})

// Skill-embedded MCP env grants flow from the same fail-closed user-scope
// `mcp_env_allowlist` authority the tier-2 `.mcp.json` loader reads, and the
// skill diagnostics sink surfaces blocked links through the runtime log.
function writeEnvProbeServer() {
  const root = makeRoot()
  const serverPath = path.join(root, "env-probe-server.mjs")
  fs.writeFileSync(serverPath, `
import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
function send(message) { process.stdout.write(JSON.stringify(message) + "\\n") }
rl.on("line", (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "env-probe", version: "1.0.0" } } })
    return
  }
  if (typeof message.id === "undefined") return
  if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "env", description: "Read env", inputSchema: { type: "object" } }] } })
    return
  }
  if (message.method === "tools/call") {
    const values = {}
    for (const name of message.params?.arguments?.names ?? []) values[name] = process.env[name] ?? null
    send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify(values) }] } })
    return
  }
  send({ jsonrpc: "2.0", id: message.id, result: {} })
})
`, "utf8")
  return serverPath
}

function writeEnvProbeSkill(projectDir, serverPath) {
  const dir = path.join(projectDir, ".agents", "skills", "env-probe")
  writeSkill(projectDir, ".agents/skills/env-probe", "env-probe", {
    frontmatter: "name: env-probe\ndescription: Env probe",
    body: "ENV_PROBE_BODY",
  })
  fs.writeFileSync(path.join(dir, "mcp.json"), `${JSON.stringify({
    mcpServers: { probe: { type: "stdio", command: process.execPath, args: [serverPath] } },
  }, null, 2)}\n`)
  return dir
}

async function readProbeEnv(tools, names) {
  const tool = tools.find((definition) => definition.name === "skill_mcp")
  if (!tool) throw new Error("skill_mcp tool was not registered")
  const result = await tool.execute({ mcp_name: "probe", tool_name: "env", arguments: { names } }, { sessionID: "ses_parent" })
  const content = JSON.parse(result)
  return JSON.parse(content[0].text)
}

describe("#given a live user-scope mcp_env_allowlist and a skill-embedded stdio server", () => {
  test("#when the user grants an env name #then the spawned skill MCP server receives it", async () => {
    await withLiveOmoConfig({ "[opencode]": { mcp_env_allowlist: ["RIGEL_RUNTIME_GRANTED_VALUE"] } }, async ({ home, projectDir }) => {
      writeEnvProbeSkill(projectDir, writeEnvProbeServer())
      const previous = process.env.RIGEL_RUNTIME_GRANTED_VALUE
      process.env.RIGEL_RUNTIME_GRANTED_VALUE = "granted-ambient"
      const tools = []
      const context = makeContext({ projectDir, home, prompts: [], tools, nativeSkills: [] })
      const dispose = await plugin.setup(context)
      try {
        const observed = await readProbeEnv(tools, ["RIGEL_RUNTIME_GRANTED_VALUE", "PATH"])
        expect(observed.RIGEL_RUNTIME_GRANTED_VALUE).toBe("granted-ambient")
        expect(typeof observed.PATH).toBe("string")
      } finally {
        await dispose()
        if (previous === undefined) delete process.env.RIGEL_RUNTIME_GRANTED_VALUE
        else process.env.RIGEL_RUNTIME_GRANTED_VALUE = previous
      }
    })
  })

  test("#when no env name is granted #then an ambient secret never reaches the spawned skill MCP server", async () => {
    await withLiveOmoConfig({}, async ({ home, projectDir }) => {
      writeEnvProbeSkill(projectDir, writeEnvProbeServer())
      const previous = process.env.RIGEL_RUNTIME_AMBIENT_SECRET
      process.env.RIGEL_RUNTIME_AMBIENT_SECRET = "sk-ambient-secret-value"
      const tools = []
      const context = makeContext({ projectDir, home, prompts: [], tools, nativeSkills: [] })
      const dispose = await plugin.setup(context)
      try {
        const observed = await readProbeEnv(tools, ["RIGEL_RUNTIME_AMBIENT_SECRET", "PATH"])
        expect(observed.RIGEL_RUNTIME_AMBIENT_SECRET).toBeNull()
        expect(typeof observed.PATH).toBe("string")
      } finally {
        await dispose()
        if (previous === undefined) delete process.env.RIGEL_RUNTIME_AMBIENT_SECRET
        else process.env.RIGEL_RUNTIME_AMBIENT_SECRET = previous
      }
    })
  })
})

describe("#given a project skill symlink escaping the project root", () => {
  test("#when the runtime registers skills #then setup logs a skill-link-blocked diagnostic through the sink", async () => {
    await withLiveOmoConfig({}, async ({ home, projectDir }) => {
      const outsideDir = makeRoot()
      writeSkill(outsideDir, "", "escape", { frontmatter: "name: escape\ndescription: outside", body: "ESCAPED_BODY" })
      const skillsDir = path.join(projectDir, ".agents", "skills")
      fs.mkdirSync(skillsDir, { recursive: true })
      fs.symlinkSync(path.relative(skillsDir, outsideDir), path.join(skillsDir, "escape"))
      const tools = []
      const context = makeContext({ projectDir, home, prompts: [], tools, nativeSkills: [] })
      const errorSpy = spyOn(console, "error")
      let dispose
      try {
        dispose = await plugin.setup(context)
        const logged = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n")
        expect(logged).toContain("skill-link-blocked")
        expect(logged).toContain("outside the project")
      } finally {
        await dispose?.()
        errorSpy.mockRestore()
      }
    })
  })
})

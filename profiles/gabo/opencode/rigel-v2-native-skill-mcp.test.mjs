import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { getEventListeners } from "node:events"
import {
  applyGrepFilter,
  buildSkillMcpClientKey,
  createCleanMcpEnvironment,
  createSkillMcpManager,
  createSkillMcpToolDefinition,
  getConnectionType,
  parseSkillMcpArguments,
  redactSensitiveData,
  registerSkillMcpServers,
  resolveMcpTimeoutMs,
  resolveRequestTimeoutMs,
  translateSkillMcpConfig,
} from "./rigel-v2-native-skill-mcp.mjs"
import { loadSkillsFromDir } from "./rigel-v2-native-skills.mjs"
import { tokenStorageKey } from "./rigel-v2-skill-mcp-oauth.mjs"

const temporaryRoots = []
const runningServers = []

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-skill-mcp-"))
  temporaryRoots.push(root)
  return root
}

afterEach(async () => {
  for (const server of runningServers.splice(0)) { try { server.stop(true) } catch { /* already stopped */ } }
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function writeStdioServer() {
  const root = makeRoot()
  const serverPath = path.join(root, "fixture-mcp-server.mjs")
  fs.writeFileSync(serverPath, `
import fs from "node:fs"
import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
let cancelMarker = null
function send(message) { process.stdout.write(JSON.stringify(message) + "\\n") }
rl.on("line", (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === "initialize") {
    return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture", version: "1.0.0" } } })
  }
  if (message.method === "notifications/cancelled") {
    if (cancelMarker) fs.writeFileSync(cancelMarker, JSON.stringify(message.params ?? {}), "utf8")
    return
  }
  if (typeof message.id === "undefined") return
  let result = {}
  switch (message.method) {
    case "tools/list": result = { tools: [{ name: "echo", description: "Echo arguments", inputSchema: { type: "object" } }] }; break
    case "tools/call":
      if (message.params.name === "env") {
        const values = {}
        for (const name of message.params.arguments?.names ?? []) values[name] = process.env[name] ?? null
        result = { content: [{ type: "text", text: JSON.stringify(values) }] }
        break
      }
      if (message.params.name === "hang") {
        const args = message.params.arguments ?? {}
        if (typeof args.marker === "string") fs.writeFileSync(args.marker, "started", "utf8")
        if (typeof args.cancelMarker === "string") cancelMarker = args.cancelMarker
        return
      }
      result = { content: [{ type: "text", text: "echo:" + JSON.stringify(message.params.arguments) }] }; break
    case "resources/list": result = { resources: [{ uri: "mem://notes", name: "notes" }] }; break
    case "resources/read": result = { contents: [{ uri: message.params.uri, text: "RESOURCE_BODY" }] }; break
    case "prompts/list": result = { prompts: [{ name: "summarize" }] }; break
    case "prompts/get": result = { messages: [{ role: "user", content: { type: "text", text: "PROMPT:" + JSON.stringify(message.params.arguments) } }] }; break
    default: result = {}
  }
  send({ jsonrpc: "2.0", id: message.id, result })
})
`, "utf8")
  return serverPath
}

function hasFileContent(filePath) {
  try {
    return fs.statSync(filePath).size > 0
  } catch {
    return false
  }
}

function waitForFile(filePath, label) {
  if (hasFileContent(filePath)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let settled = false
    let watcher
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      watcher?.close()
      resolve()
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      watcher?.close()
      reject(new Error(`timed out waiting for ${label}`))
    }, 3_000)
    watcher = fs.watch(path.dirname(filePath), (_event, filename) => {
      if (filename !== path.basename(filePath)) return
      if (!hasFileContent(filePath)) return
      finish()
    })
    if (hasFileContent(filePath)) finish()
  })
}

function stdioConfig(serverPath) {
  return { type: "stdio", command: process.execPath, args: [serverPath] }
}

function info(sessionID, skillName = "demo", serverName = "echo") {
  return { sessionID, skillName, serverName }
}

describe("#given V1 skill MCP server configs", () => {
  test("#when translating #then local/remote map to V2 shape and unsupported configs return null", () => {
    expect(getConnectionType({ url: "http://x" })).toBe("http")
    expect(getConnectionType({ command: "npx" })).toBe("stdio")
    expect(translateSkillMcpConfig({ command: "npx", args: ["-y", "server"], env: { MODE: "x" } }))
      .toEqual({ type: "local", command: ["npx", "-y", "server"], environment: { MODE: "x" } })
    expect(translateSkillMcpConfig({ type: "http", url: "http://127.0.0.1:1/mcp", headers: { a: "b" } }))
      .toEqual({ type: "remote", url: "http://127.0.0.1:1/mcp", headers: { a: "b" } })
    expect(translateSkillMcpConfig({
      type: "http",
      url: "http://127.0.0.1:1/mcp",
      oauth: { clientId: "skill-client", scopes: ["mcp.read", "mcp.write"] },
    })).toEqual({
      type: "remote",
      url: "http://127.0.0.1:1/mcp",
      oauth: { clientId: "skill-client", scope: "mcp.read mcp.write" },
    })
    expect(translateSkillMcpConfig({ type: "http", url: "http://127.0.0.1:1/mcp", oauth: false }).oauth).toBe(false)
    expect(translateSkillMcpConfig({ type: "stdio" })).toBeNull()
    expect(translateSkillMcpConfig({ type: "http" })).toBeNull()
  })

  test("#when the ambient environment is filtered #then only allowlisted names and declared env pass through", () => {
    const clean = createCleanMcpEnvironment(
      { EXPLICIT: "declared" },
      { PATH: "/bin", OPENAI_API_KEY: "sk-secret", AWS_SECRET_ACCESS_KEY: "aws-secret", NPM_CONFIG_X: "1", SAFE: "yes" },
    )
    expect(clean.PATH).toBe("/bin")
    expect(clean.EXPLICIT).toBe("declared")
    expect(clean.SAFE).toBeUndefined()
    expect(clean.OPENAI_API_KEY).toBeUndefined()
    expect(clean.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(clean.NPM_CONFIG_X).toBeUndefined()
  })

  test("#when an ambient name is explicitly granted #then its value passes through", () => {
    const clean = createCleanMcpEnvironment({}, { PATH: "/bin", RIGEL_GRANTED_VALUE: "granted" }, ["RIGEL_GRANTED_VALUE"])
    expect(clean.PATH).toBe("/bin")
    expect(clean.RIGEL_GRANTED_VALUE).toBe("granted")
  })

  test("#when the MCP request timeout is out of range #then it is rejected and a missing value keeps the default", () => {
    expect(resolveMcpTimeoutMs(undefined)).toBe(20000)
    expect(resolveMcpTimeoutMs(1)).toBe(1)
    expect(resolveMcpTimeoutMs(2_147_483_647)).toBe(2_147_483_647)
    expect(() => resolveMcpTimeoutMs(0)).toThrow("Invalid MCP timeout")
    expect(() => resolveMcpTimeoutMs(-1)).toThrow("Invalid MCP timeout")
    expect(() => resolveMcpTimeoutMs(2_147_483_648)).toThrow("Invalid MCP timeout")
    expect(() => resolveMcpTimeoutMs(Number.NaN)).toThrow("Invalid MCP timeout")
    expect(() => resolveMcpTimeoutMs(Number.POSITIVE_INFINITY)).toThrow("Invalid MCP timeout")
    expect(resolveRequestTimeoutMs({ timeout: 0 })).toBeUndefined()
    expect(resolveRequestTimeoutMs({ timeout: 2_147_483_648 })).toBeUndefined()
    expect(resolveRequestTimeoutMs({ timeout: 50 })).toBe(50)
  })

  test("#when an error message carries a token #then it is redacted", () => {
    expect(redactSensitiveData("auth failed for sk-abcdefghijklmnopqrstuvwxyz")).not.toContain("sk-abcdefghijklmnopqrstuvwxyz")
  })

  test("#when arguments arrive as an object or a JSON string #then both are accepted and garbage is rejected", () => {
    expect(parseSkillMcpArguments({ a: 1 })).toEqual({ a: 1 })
    expect(parseSkillMcpArguments('{"a":1}')).toEqual({ a: 1 })
    expect(parseSkillMcpArguments("'{\"a\":1}'")).toEqual({ a: 1 })
    expect(() => parseSkillMcpArguments("not json")).toThrow("Invalid arguments JSON")
  })

  test("#when grep is applied #then only matching lines survive and an empty result is explained", () => {
    expect(applyGrepFilter("alpha\nbeta\ngamma", "a$")).toBe("alpha\nbeta\ngamma")
    expect(applyGrepFilter("one\ntwo", "xyz")).toBe("[grep] No lines matched pattern: xyz")
  })
})

describe("#given a real stdio MCP server", () => {
  test("#when the manager drives it #then tools, resources, and prompts round-trip", async () => {
    const manager = createSkillMcpManager()
    const config = stdioConfig(writeStdioServer())
    const tools = await manager.listTools(info("ses_a"), config)
    expect(tools.map((tool) => tool.name)).toEqual(["echo"])
    const content = await manager.callTool(info("ses_a"), config, "echo", { hello: "world" })
    expect(content[0].text).toBe('echo:{"hello":"world"}')
    const resources = await manager.readResource(info("ses_a"), config, "mem://notes")
    expect(resources[0].text).toBe("RESOURCE_BODY")
    const messages = await manager.getPrompt(info("ses_a"), config, "summarize", { text: "hi" })
    expect(messages[0].content.text).toBe('PROMPT:{"text":"hi"}')
    await manager.disconnectAll()
  })

  test("#when two sessions share one skill server #then each gets its own client and disconnect is session-scoped", async () => {
    const manager = createSkillMcpManager()
    const config = stdioConfig(writeStdioServer())
    await manager.callTool(info("ses_one"), config, "echo", { n: 1 })
    await manager.callTool(info("ses_two"), config, "echo", { n: 1 })
    expect(manager.connectedKeys().sort()).toEqual(["ses_one:demo:echo", "ses_two:demo:echo"])
    await manager.disconnectSession("ses_one")
    expect(manager.connectedKeys()).toEqual(["ses_two:demo:echo"])
    expect(manager.isConnected(info("ses_two"))).toBe(true)
    await manager.disconnectAll()
    expect(manager.connectedKeys()).toEqual([])
  })

  test("#when a server is spawned #then ambient secrets and non-allowlisted vars are withheld while a granted name passes", async () => {
    const names = ["RIGEL_TEST_AMBIENT_SECRET", "RIGEL_TEST_AMBIENT_OTHER", "RIGEL_TEST_GRANTED_VALUE", "PATH"]
    const prior = Object.fromEntries(names.map((name) => [name, process.env[name]]))
    process.env.RIGEL_TEST_AMBIENT_SECRET = "sk-secret-ambient"
    process.env.RIGEL_TEST_AMBIENT_OTHER = "other-ambient"
    process.env.RIGEL_TEST_GRANTED_VALUE = "granted-ambient"
    const manager = createSkillMcpManager({ envGrants: ["RIGEL_TEST_GRANTED_VALUE"] })
    try {
      const content = await manager.callTool(info("ses_env"), stdioConfig(writeStdioServer()), "env", { names })
      const observed = JSON.parse(content[0].text)
      expect(typeof observed.PATH).toBe("string")
      expect(observed.RIGEL_TEST_AMBIENT_SECRET).toBeNull()
      expect(observed.RIGEL_TEST_AMBIENT_OTHER).toBeNull()
      expect(observed.RIGEL_TEST_GRANTED_VALUE).toBe("granted-ambient")
    } finally {
      for (const name of names.slice(0, 3)) {
        if (prior[name] === undefined) delete process.env[name]
        else process.env[name] = prior[name]
      }
      await manager.disconnectAll()
    }
  })

  test("#when a stdio server exceeds the configured timeout #then the request is cut off", async () => {
    const manager = createSkillMcpManager()
    const config = { ...stdioConfig(writeStdioServer()), timeout: 50 }
    await expect(manager.callTool(info("ses_slow_stdio"), config, "hang", {})).rejects.toThrow("timed out")
    await manager.disconnectAll()
  })

  test("#when a server declares an out-of-range timeout #then the client refuses to start", async () => {
    const manager = createSkillMcpManager()
    const config = { ...stdioConfig(writeStdioServer()), timeout: 0 }
    await expect(manager.listTools(info("ses_bad_timeout"), config)).rejects.toThrow("Invalid MCP timeout")
  })
})

describe("#given a real Streamable HTTP MCP server", () => {
  test("#when the manager drives it #then a tool call round-trips over HTTP", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "DELETE") return new Response(null, { status: 204 })
        const payload = await request.json()
        if (typeof payload.id === "undefined") return new Response(null, { status: 202, headers: { "mcp-session-id": "http-session" } })
        const result = payload.method === "tools/call"
          ? { content: [{ type: "text", text: `http:${JSON.stringify(payload.params.arguments)}` }] }
          : { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "http-fixture", version: "1.0.0" } }
        return Response.json({ jsonrpc: "2.0", id: payload.id, result }, { headers: { "mcp-session-id": "http-session" } })
      },
    })
    runningServers.push(server)
    const manager = createSkillMcpManager()
    const config = { type: "http", url: `http://127.0.0.1:${server.port}/mcp` }
    const content = await manager.callTool(info("ses_http"), config, "echo", { ping: true })
    expect(content[0].text).toBe('http:{"ping":true}')
    await manager.disconnectAll()
  })

  test("#when an HTTP server exceeds the configured timeout #then the request is cut off", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "DELETE") return new Response(null, { status: 204 })
        const payload = await request.json()
        if (typeof payload.id === "undefined") return new Response(null, { status: 202 })
        if (payload.method === "tools/call") return await new Promise(() => {})
        const result = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "http-slow", version: "1.0.0" } }
        return Response.json({ jsonrpc: "2.0", id: payload.id, result })
      },
    })
    runningServers.push(server)
    const manager = createSkillMcpManager()
    const config = { type: "http", url: `http://127.0.0.1:${server.port}/mcp`, timeout: 50 }
    await expect(manager.callTool(info("ses_slow_http"), config, "echo", {})).rejects.toThrow("timed out")
    await manager.disconnectAll()
  })

  test("#given a persisted OAuth token #when the real manager connects #then it uses the bearer without OAuth discovery", async () => {
    // given
    const requests = []
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const authorization = request.headers.get("authorization")
        requests.push({ url: request.url, authorization })
        if (authorization !== "Bearer persisted-access") return new Response("unexpected OAuth discovery", { status: 404 })
        const payload = await request.json()
        const result = payload.method === "tools/call"
          ? { content: [{ type: "text", text: "oauth:ok" }] }
          : { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "oauth-fixture", version: "1.0.0" } }
        return Response.json({ jsonrpc: "2.0", id: payload.id, result })
      },
    })
    runningServers.push(server)
    const url = `http://127.0.0.1:${server.port}/mcp`
    const entries = new Map([[tokenStorageKey(url), { accessToken: "persisted-access", expiresAt: Math.floor(Date.now() / 1000) + 3600 }]])
    const storage = { get: async (key) => entries.get(key), set: async (key, value) => entries.set(key, value) }
    const manager = createSkillMcpManager({ storage })
    const config = { type: "http", url, oauth: { clientId: "unused" } }
    // when
    const content = await manager.callTool(info("ses_oauth"), config, "echo", {})
    // then
    expect(content[0].text).toBe("oauth:ok")
    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((request) => request.authorization === "Bearer persisted-access")).toBe(true)
    await manager.disconnectAll()
  })

  test("#when an OAuth MCP call is aborted mid-flight #then it rejects with the reason without closing the shared client", async () => {
    let releaseStarted
    const startedPromise = new Promise((resolve) => { releaseStarted = resolve })
    let deletes = 0
    let toolCalls = 0
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "DELETE") {
          deletes += 1
          return new Response(null, { status: 204 })
        }
        if (request.headers.get("authorization") !== "Bearer persisted-access") return new Response("unauthorized", { status: 401 })
        const payload = await request.json()
        if (typeof payload.id === "undefined") return new Response(null, { status: 202 })
        if (payload.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2024-11-05" } })
        }
        if (payload.method === "tools/call") {
          toolCalls += 1
          if (payload.params.name === "slow") {
            releaseStarted()
            return await new Promise(() => {})
          }
          return Response.json({ jsonrpc: "2.0", id: payload.id, result: { content: [{ type: "text", text: "oauth-after-cancel" }] } })
        }
        return Response.json({ jsonrpc: "2.0", id: payload.id, result: {} })
      },
    })
    runningServers.push(server)
    const url = `http://127.0.0.1:${server.port}/mcp`
    const entries = new Map([[tokenStorageKey(url), { accessToken: "persisted-access", expiresAt: Math.floor(Date.now() / 1000) + 3600 }]])
    const storage = { get: async (key) => entries.get(key), set: async (key, value) => entries.set(key, value) }
    const manager = createSkillMcpManager({ storage })
    const config = { type: "http", url, oauth: { clientId: "unused" } }
    const controller = new AbortController()
    const reason = new Error("oauth manager cancel")

    const call = manager.callTool(info("ses_oauth_cancel"), config, "slow", {}, { signal: controller.signal })
    await startedPromise
    controller.abort(reason)

    await expect(call).rejects.toBe(reason)
    expect(toolCalls).toBe(1)
    expect(deletes).toBe(0)
    expect(manager.isConnected(info("ses_oauth_cancel"))).toBe(true)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    const next = await manager.callTool(info("ses_oauth_cancel"), config, "echo", {})
    expect(next[0].text).toBe("oauth-after-cancel")
    await manager.disconnectAll()
  })

  test("#when an OAuth server hangs #then the resolved config timeout is passed to the OAuth client as the ceiling", async () => {
    let toolCalls = 0
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "DELETE") return new Response(null, { status: 204 })
        if (request.headers.get("authorization") !== "Bearer persisted-access") return new Response("unauthorized", { status: 401 })
        const payload = await request.json()
        if (typeof payload.id === "undefined") return new Response(null, { status: 202 })
        if (payload.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2024-11-05" } })
        }
        if (payload.method === "tools/call") {
          toolCalls += 1
          return await new Promise(() => {})
        }
        return Response.json({ jsonrpc: "2.0", id: payload.id, result: {} })
      },
    })
    runningServers.push(server)
    const url = `http://127.0.0.1:${server.port}/mcp`
    const entries = new Map([[tokenStorageKey(url), { accessToken: "persisted-access", expiresAt: Math.floor(Date.now() / 1000) + 3600 }]])
    const storage = { get: async (key) => entries.get(key), set: async (key, value) => entries.set(key, value) }
    const manager = createSkillMcpManager({ storage })
    const config = { type: "http", url, oauth: { clientId: "unused" }, timeout: 40 }

    await expect(manager.callTool(info("ses_oauth_timeout"), config, "slow", {})).rejects.toThrow("timed out")
    expect(toolCalls).toBe(1)
    await manager.disconnectAll()
  })
})

describe("#given the skill_mcp tool definition", () => {
  test("#when a declared server is called #then the real content is returned and an unknown server explains the builtin path", async () => {
    const serverPath = writeStdioServer()
    const manager = createSkillMcpManager()
    const skills = [{ name: "demo", scope: "project", mcpConfig: { echo: { type: "stdio", command: process.execPath, args: [serverPath] } } }]
    const tool = createSkillMcpToolDefinition({ manager, getSkills: async () => skills })
    const output = await tool.execute({ mcp_name: "echo", tool_name: "echo", arguments: '{"value":1}' }, { sessionID: "ses_tool" })
    expect(output).toContain("echo:")
    expect(output).toContain("value")
    await expect(tool.execute({ mcp_name: "context7", tool_name: "x" }, { sessionID: "ses_tool" })).rejects.toThrow("is a builtin MCP")
    await expect(tool.execute({ mcp_name: "echo" }, { sessionID: "ses_tool" })).rejects.toThrow("Missing operation")
    await expect(tool.execute({ mcp_name: "echo", tool_name: "a", resource_name: "b" }, { sessionID: "ses_tool" })).rejects.toThrow("Multiple operations specified")
    await manager.disconnectAll()
  })

  test("#when no session is available #then the call refuses instead of sharing global state", async () => {
    const manager = createSkillMcpManager()
    const skills = [{ name: "demo", scope: "project", mcpConfig: { echo: { type: "stdio", command: process.execPath, args: [writeStdioServer()] } } }]
    const tool = createSkillMcpToolDefinition({ manager, getSkills: async () => skills })
    await expect(tool.execute({ mcp_name: "echo", tool_name: "echo" }, {})).rejects.toThrow("No active session")
  })
})

describe("#given skill MCP cancellation", () => {
  test("#when a call is cancelled before dispatch #then it rejects with the reason without creating a client", async () => {
    let created = 0
    const manager = createSkillMcpManager({
      createClient: () => {
        created += 1
        throw new Error("must not create a client")
      },
    })
    const controller = new AbortController()
    const reason = new Error("cancelled before native call")
    controller.abort(reason)
    const config = { type: "http", url: "http://example.invalid/mcp" }

    await expect(
      manager.callTool(info("ses_pre_abort"), config, "echo", {}, { signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(created).toBe(0)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  test("#when two concurrent calls share a client #then the signal is forwarded, keys ignore signal, and one abort keeps the other intact", async () => {
    let created = 0
    let started
    const startedPromise = new Promise((resolve) => { started = resolve })
    const calls = []
    const client = {
      closeCalls: 0,
      async initialize() {},
      async listTools() { return { tools: [] } },
      async listResources() { return { resources: [] } },
      async listPrompts() { return { prompts: [] } },
      async callTool(params, options) {
        calls.push({ params, options })
        if (params.name === "slow") {
          started()
          return await new Promise(() => {})
        }
        return { content: [{ type: "text", text: `fast:${params.arguments?.id}` }] }
      },
      async readResource(params, options) {
        calls.push({ params, options })
        return { contents: [{ uri: params.uri, text: "resc" }] }
      },
      async getPrompt(params, options) {
        calls.push({ params, options })
        return { messages: [{ role: "user", content: { type: "text", text: `prompt:${params.name}` } }] }
      },
      async close() { this.closeCalls += 1 },
    }
    const manager = createSkillMcpManager({ createClient: () => { created += 1; return client } })
    const config = { type: "http", url: "http://example.invalid/mcp" }
    const slowController = new AbortController()
    const fastController = new AbortController()
    const reason = new Error("native cancel")

    const slowCall = manager.callTool(info("ses_fake"), config, "slow", {}, { signal: slowController.signal })
    await startedPromise
    const fastResult = await manager.callTool(info("ses_fake"), config, "fast", { id: 2 }, { signal: fastController.signal })
    slowController.abort(reason)

    await expect(slowCall).rejects.toBe(reason)
    expect(fastResult[0].text).toBe("fast:2")
    expect(created).toBe(1)
    expect(client.closeCalls).toBe(0)
    expect(manager.isConnected(info("ses_fake"))).toBe(true)
    expect(calls[0].options).toEqual({ signal: slowController.signal })
    expect(calls[1].options).toEqual({ signal: fastController.signal })
    expect(getEventListeners(slowController.signal, "abort")).toHaveLength(0)
    expect(getEventListeners(fastController.signal, "abort")).toHaveLength(0)
    expect(buildSkillMcpClientKey(info("ses_fake"), { signal: slowController.signal })).toBe("ses_fake:demo:echo")
  })

  test("#when a call is cancelled after completion #then the result is unaffected and the listener is removed", async () => {
    const client = {
      closeCalls: 0,
      async initialize() {},
      async listTools() { return { tools: [] } },
      async listResources() { return { resources: [] } },
      async listPrompts() { return { prompts: [] } },
      async callTool(params, options) {
        this.lastOptions = options
        return { content: [{ type: "text", text: "done" }] }
      },
      async close() { this.closeCalls += 1 },
    }
    const manager = createSkillMcpManager({ createClient: () => client })
    const config = { type: "http", url: "http://example.invalid/mcp" }
    const controller = new AbortController()
    const reason = new Error("late native cancel")

    const result = await manager.callTool(info("ses_after"), config, "quick", {}, { signal: controller.signal })
    expect(result[0].text).toBe("done")
    expect(client.lastOptions).toEqual({ signal: controller.signal })
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    controller.abort(reason)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    await expect(
      manager.callTool(info("ses_after"), config, "quick", {}, { signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(client.closeCalls).toBe(0)
  })

  test("#when readResource and getPrompt run with a signal #then the same signal reaches the client", async () => {
    const optionsSeen = []
    const client = {
      async initialize() {},
      async listTools() { return { tools: [] } },
      async listResources() { return { resources: [] } },
      async listPrompts() { return { prompts: [] } },
      async callTool() { return { content: [] } },
      async readResource(params, options) { optionsSeen.push({ kind: "resource", params, options }); return { contents: [] } },
      async getPrompt(params, options) { optionsSeen.push({ kind: "prompt", params, options }); return { messages: [] } },
      async close() {},
    }
    const manager = createSkillMcpManager({ createClient: () => client })
    const config = { type: "http", url: "http://example.invalid/mcp" }
    const resourceController = new AbortController()
    const promptController = new AbortController()

    await manager.readResource(info("ses_res"), config, "mem://notes", { signal: resourceController.signal })
    await manager.getPrompt(info("ses_res"), config, "summarize", { text: "hi" }, { signal: promptController.signal })

    expect(optionsSeen[0]).toEqual({ kind: "resource", params: { uri: "mem://notes" }, options: { signal: resourceController.signal } })
    expect(optionsSeen[1]).toEqual({ kind: "prompt", params: { name: "summarize", arguments: { text: "hi" } }, options: { signal: promptController.signal } })
  })

  test("#when a stdio call is cancelled mid-flight #then the reason propagates, cancellation is notified, and the shared client stays usable", async () => {
    const manager = createSkillMcpManager()
    const config = stdioConfig(writeStdioServer())
    const root = makeRoot()
    const marker = path.join(root, "started.flag")
    const cancelMarker = path.join(root, "cancelled.flag")
    await manager.callTool(info("ses_cancel_stdio"), config, "echo", { warm: true })
    const controller = new AbortController()
    const reason = new Error("stdio cancel mid-flight")

    const started = waitForFile(marker, "stdio hang dispatch")
    const cancellation = waitForFile(cancelMarker, "stdio cancellation notification")
    const call = manager.callTool(
      info("ses_cancel_stdio"),
      config,
      "hang",
      { marker, cancelMarker },
      { signal: controller.signal },
    )
    await started
    controller.abort(reason)

    await expect(call).rejects.toBe(reason)
    await cancellation
    expect(JSON.parse(fs.readFileSync(cancelMarker, "utf8")).reason).toContain("stdio cancel mid-flight")
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    expect(manager.isConnected(info("ses_cancel_stdio"))).toBe(true)
    const next = await manager.callTool(info("ses_cancel_stdio"), config, "echo", { after: "cancel" })
    expect(next[0].text).toBe('echo:{"after":"cancel"}')
    await manager.disconnectAll()
  })

  test("#when an HTTP call is cancelled mid-flight #then the reason propagates and a concurrent request succeeds", async () => {
    let releaseStarted
    const startedPromise = new Promise((resolve) => { releaseStarted = resolve })
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "DELETE") return new Response(null, { status: 204 })
        const payload = await request.json()
        if (typeof payload.id === "undefined") return new Response(null, { status: 202 })
        if (payload.method === "tools/call" && payload.params.name === "slow") {
          releaseStarted()
          return await new Promise(() => {})
        }
        const result = payload.method === "tools/call"
          ? { content: [{ type: "text", text: `http:${JSON.stringify(payload.params.arguments)}` }] }
          : { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "http-cancel", version: "1.0.0" } }
        return Response.json({ jsonrpc: "2.0", id: payload.id, result })
      },
    })
    runningServers.push(server)
    const manager = createSkillMcpManager()
    const config = { type: "http", url: `http://127.0.0.1:${server.port}/mcp` }
    const slowController = new AbortController()
    const fastController = new AbortController()
    const reason = new Error("http cancel mid-flight")

    const slowCall = manager.callTool(info("ses_cancel_http"), config, "slow", {}, { signal: slowController.signal })
    await startedPromise
    const fastResult = await manager.callTool(info("ses_cancel_http"), config, "fast", { id: 1 }, { signal: fastController.signal })
    slowController.abort(reason)

    await expect(slowCall).rejects.toBe(reason)
    expect(fastResult[0].text).toBe('http:{"id":1}')
    expect(manager.isConnected(info("ses_cancel_http"))).toBe(true)
    expect(getEventListeners(slowController.signal, "abort")).toHaveLength(0)
    expect(getEventListeners(fastController.signal, "abort")).toHaveLength(0)
    const next = await manager.callTool(info("ses_cancel_http"), config, "fast", { after: "cancel" })
    expect(next[0].text).toBe('http:{"after":"cancel"}')
    await manager.disconnectAll()
  })

  test("#when the skill_mcp tool context is already aborted #then the tool rejects with the reason before calling the manager", async () => {
    const manager = createSkillMcpManager()
    const skills = [{ name: "demo", scope: "project", mcpConfig: { echo: { type: "stdio", command: process.execPath, args: [writeStdioServer()] } } }]
    const tool = createSkillMcpToolDefinition({ manager, getSkills: async () => skills })
    const controller = new AbortController()
    const reason = new Error("tool context cancelled")
    controller.abort(reason)

    await expect(
      tool.execute({ mcp_name: "echo", tool_name: "echo" }, { sessionID: "ses_tool_cancel", signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(manager.connectedKeys()).toEqual([])
  })
})

describe("#given the V2 native mcp surface", () => {
  test("#when registering skill servers #then they are translated and an existing host server wins the collision", async () => {
    const servers = new Map([["host-owned", { type: "remote", url: "http://host" }]])
    const context = {
      mcp: { transform: async (callback) => { callback({ get: (name) => servers.get(name), set: (name, value) => servers.set(name, value), list: () => [...servers] }); return { dispose() {} } } },
    }
    const skills = [
      { name: "alpha", mcpConfig: { "host-owned": { command: "npx" }, fresh: { command: "npx", args: ["-y", "s"] } } },
    ]
    const registered = await registerSkillMcpServers(context, skills)
    expect(registered.registered).toEqual([{ name: "fresh", skill: "alpha" }])
    expect(servers.get("host-owned")).toEqual({ type: "remote", url: "http://host" })
    expect(servers.get("fresh")).toEqual({ type: "local", command: ["npx", "-y", "s"] })
  })
})

describe("#given a skill that declares its embedded MCP by an on-disk mcp.json", () => {
  test("#when discovered #then mcpConfig parses from mcp.json and skill_mcp dispatches the real tool", async () => {
    // given a skill dir whose embedded MCP is declared by a sibling `mcp.json`
    // (the parseSkillMcpConfig disk branch no existing test exercises), not by
    // frontmatter and not by an injected mcpConfig object
    const root = makeRoot()
    const skillDir = path.join(root, "on-disk-mcp")
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: on-disk-mcp\ndescription: on-disk mcp\n---\n\nBody.\n")
    const serverPath = writeStdioServer()
    fs.writeFileSync(path.join(skillDir, "mcp.json"), JSON.stringify({ mcpServers: { echo: stdioConfig(serverPath) } }))

    const skills = loadSkillsFromDir({ skillsDir: root, scope: "project" })
    const skill = skills.find((entry) => entry.name === "on-disk-mcp")
    expect(skill).toBeDefined()
    expect(Object.keys(skill.mcpConfig ?? {})).toEqual(["echo"])

    // when the skill_mcp tool dispatches to that discovered server
    const manager = createSkillMcpManager()
    const tool = createSkillMcpToolDefinition({ manager, getSkills: async () => skills })
    const output = await tool.execute({ mcp_name: "echo", tool_name: "echo", arguments: '{"value":7}' }, { sessionID: "ses_disk" })
    expect(output).toContain("echo:")
    expect(output).toContain("7")
    await manager.disconnectAll()
  })

  test("#when a skill declares no embedded MCP #then mcpConfig is absent", () => {
    const root = makeRoot()
    const skillDir = path.join(root, "plain")
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: plain\ndescription: plain\n---\n\nBody.\n")

    const skills = loadSkillsFromDir({ skillsDir: root, scope: "project" })
    const skill = skills.find((entry) => entry.name === "plain")
    expect(skill).toBeDefined()
    expect(skill.mcpConfig).toBeUndefined()
  })
})

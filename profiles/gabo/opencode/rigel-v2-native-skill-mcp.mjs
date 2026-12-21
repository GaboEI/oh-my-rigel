// Native OpenCode V2 port of OmO's tier-3 skill-embedded MCP surface.
//
// V1 lives in `packages/mcp-client-core/src/skill-mcp-manager` (per-session
// client registry keyed `${sessionID}:${skillName}:${serverName}`, stdio +
// HTTP transports, env cleaning, error redaction) and
// `packages/omo-opencode/src/tools/skill-mcp` (the `skill_mcp` tool). The
// deployed V2 runtime cannot import `@modelcontextprotocol/sdk` (no
// node_modules beside it), so this module ships a small, real JSON-RPC 2.0 MCP
// client for both transports plus the per-session manager.
//
// Skill MCP servers are also exposed through V2's native `context.mcp.transform`
// surface (translated to V2 `local`/`remote` config), while isolated invocation
// stays in the manager so sessions never share an MCP client.

import { spawn } from "node:child_process"
import { createOAuthHttpMcpClient, isOAuthConfigured } from "./rigel-v2-skill-mcp-oauth.mjs"

export const SKILL_MCP_TOOL_NAME = "skill_mcp"
export const SKILL_MCP_DESCRIPTION = "Invoke MCP server operations from skill-embedded MCPs. Requires mcp_name plus exactly one of: tool_name, resource_name, or prompt_name."

export const BUILTIN_MCP_TOOL_HINTS = {
  context7: ["context7_resolve-library-id", "context7_query-docs"],
  websearch: ["websearch_web_search_exa"],
  grep_app: ["grep_app_searchGitHub"],
}

// Mirrors `project-env-policy.ts` in V1's skill-mcp-manager: the ambient
// environment is allowlisted by variable NAME, not blacklisted by pattern, so
// an unrecognized secret name is withheld by default. Skill-declared env
// entries and explicitly granted names are passed through so a server can
// still receive its configured credentials.
export const SAFE_MCP_ENV_NAMES = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "TMP", "TEMP", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY",
  "LC_NUMERIC", "LC_TIME", "LC_ADDRESS", "LC_IDENTIFICATION", "LC_MEASUREMENT", "LC_NAME", "LC_PAPER", "LC_TELEPHONE",
  "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "SYSTEMROOT",
  "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "PROGRAMFILES", "PROCESSOR_ARCHITECTURE",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
]

const SENSITIVE_PATTERNS = [
  /[a-zA-Z0-9_-]*(?:api[_-]?key|apikey)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:auth[_-]?token|authtoken)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:access[_-]?token|accesstoken)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:secret)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:password)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{8,})/gi,
  /bearer\s+([a-zA-Z0-9_-]{20,})/gi,
  /sk-[a-zA-Z0-9]{20,}/g,
  /gh[pousr]_[a-zA-Z0-9]{20,}/gi,
  /glpat-[a-zA-Z0-9_-]{20,}/gi,
  /xox[baprs]-[a-zA-Z0-9-]{10,}/gi,
]

export function redactSensitiveData(input) {
  let result = String(input ?? "")
  for (const pattern of SENSITIVE_PATTERNS) result = result.replace(pattern, "[REDACTED]")
  return result
}

export function createCleanMcpEnvironment(customEnv = {}, ambientEnv = process.env, grantedNames = [], platform = process.platform) {
  const normalize = (name) => platform === "win32" ? name.toUpperCase() : name
  const allowed = new Set(SAFE_MCP_ENV_NAMES.map(normalize))
  for (const name of grantedNames ?? []) {
    if (typeof name === "string" && name.length > 0) allowed.add(normalize(name))
  }
  const clean = {}
  for (const [key, value] of Object.entries(ambientEnv ?? {})) {
    if (value === undefined) continue
    if (!allowed.has(normalize(key))) continue
    clean[key] = value
  }
  Object.assign(clean, customEnv ?? {})
  return clean
}

// Mirrors `connection-type.ts`: explicit type > url presence > command presence.
export function getConnectionType(config) {
  if (config?.type === "http" || config?.type === "sse") return "http"
  if (config?.type === "stdio") return "stdio"
  if (config?.url) return "http"
  if (config?.command) return "stdio"
  return null
}

// Translate a V1 `ClaudeCodeMcpServer` into a V2 `McpLocalConfig` /
// `McpRemoteConfig`. Unsupported (commandless local / urlless remote) returns
// null so the caller can skip it explicitly instead of registering a broken
// server.
export function translateSkillMcpConfig(config) {
  const type = getConnectionType(config)
  if (type === "stdio" && typeof config?.command === "string" && config.command.trim()) {
    const translated = { type: "local", command: [config.command, ...(config.args ?? [])] }
    if (config.env && Object.keys(config.env).length > 0) translated.environment = { ...config.env }
    if (config.disabled === true) translated.enabled = false
    return translated
  }
  if (type === "http" && typeof config?.url === "string" && config.url.trim()) {
    const translated = { type: "remote", url: config.url }
    if (config.headers && Object.keys(config.headers).length > 0) translated.headers = { ...config.headers }
    if (config.oauth === false) translated.oauth = false
    else if (config.oauth && typeof config.oauth === "object") {
      const scopes = Array.isArray(config.oauth.scopes)
        ? config.oauth.scopes.filter((scope) => typeof scope === "string" && scope.trim()).join(" ")
        : typeof config.oauth.scope === "string" ? config.oauth.scope : undefined
      translated.oauth = {
        ...(typeof config.oauth.clientId === "string" ? { clientId: config.oauth.clientId } : {}),
        ...(typeof config.oauth.clientSecret === "string" ? { clientSecret: config.oauth.clientSecret } : {}),
        ...(scopes ? { scope: scopes } : {}),
        ...(Number.isInteger(config.oauth.callbackPort) ? { callbackPort: config.oauth.callbackPort } : {}),
        ...(typeof config.oauth.redirectUri === "string" ? { redirectUri: config.oauth.redirectUri } : {}),
      }
    }
    if (config.disabled === true) translated.enabled = false
    return translated
  }
  return null
}

export function buildSkillMcpClientKey(info, options) {
  const base = `${info.sessionID}:${info.skillName}:${info.serverName}`
  return options?.cdpUrl ? `${base}::cdp=${options.cdpUrl}` : base
}

function withCdpEndpoint(config, options) {
  if (!options?.cdpUrl) return config
  const next = { ...config, args: [...(config.args ?? []), "--cdp-endpoint", options.cdpUrl] }
  return next
}

// Mirrors `request-options.ts` / `timeouts.ts` in V1: the timer limit is
// 2^31-1 ms, and a timeout outside 1..MAX arms an immediate or never-firing
// timer, so it is rejected. 20s stays the default for servers that set none.
export const MAX_MCP_TIMEOUT_MS = 2_147_483_647
export const DEFAULT_MCP_TIMEOUT_MS = 20000

function rpcError(message) {
  const error = new Error(redactSensitiveData(message))
  error.name = "SkillMcpError"
  return error
}

function abortReason(signal) {
  return signal?.reason !== undefined ? signal.reason : rpcError("MCP request cancelled")
}

function runWithAbort(signal, work) {
  if (!signal) return work()
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    work().then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

export function resolveRequestTimeoutMs(config) {
  const timeout = typeof config === "number" ? config : config?.timeout
  if (typeof timeout !== "number" || !Number.isFinite(timeout)) return undefined
  return timeout >= 1 && timeout <= MAX_MCP_TIMEOUT_MS ? timeout : undefined
}

export function resolveMcpTimeoutMs(timeout) {
  if (timeout === undefined) return DEFAULT_MCP_TIMEOUT_MS
  if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 1 || timeout > MAX_MCP_TIMEOUT_MS) {
    throw rpcError(`Invalid MCP timeout: ${String(timeout)} (expected milliseconds in 1..${MAX_MCP_TIMEOUT_MS})`)
  }
  return timeout
}

// A real MCP JSON-RPC 2.0 client over newline-delimited stdio.
export function createStdioMcpClient({ command, args = [], env, cwd, timeout, grantedNames = [] }) {
  const requestTimeoutMs = resolveMcpTimeoutMs(timeout)
  const child = spawn(command, args, {
    cwd,
    env: createCleanMcpEnvironment(env, process.env, grantedNames),
    stdio: ["pipe", "pipe", "pipe"],
  })
  let buffer = ""
  let nextId = 1
  let closed = false
  let stderr = ""
  const pending = new Map()

  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let newline = buffer.indexOf("\n")
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line) handleLine(line)
      newline = buffer.indexOf("\n")
    }
  })
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  child.on("exit", (code) => {
    closed = true
    for (const [, entry] of pending) entry.reject(rpcError(`MCP server exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`))
    pending.clear()
  })
  child.on("error", (error) => {
    closed = true
    for (const [, entry] of pending) entry.reject(rpcError(error.message))
    pending.clear()
  })

  function handleLine(line) {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message && typeof message.id !== "undefined" && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) entry.reject(rpcError(message.error.message ?? JSON.stringify(message.error)))
      else entry.resolve(message.result ?? {})
    }
  }

  function send(payload) {
    if (closed) throw rpcError("MCP stdio client is closed")
    child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  function request(method, params, options = {}) {
    const signal = options?.signal
    if (signal?.aborted) return Promise.reject(abortReason(signal))
    if (closed) return Promise.reject(rpcError("MCP stdio client is closed"))
    const id = nextId
    nextId += 1
    return new Promise((resolve, reject) => {
      let timer
      let onAbort
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        if (onAbort) signal?.removeEventListener?.("abort", onAbort)
      }
      const settle = (callback, value) => {
        if (settled) return
        settled = true
        cleanup()
        pending.delete(id)
        callback(value)
      }
      timer = setTimeout(() => {
        settle(reject, rpcError(`MCP request timed out: ${method}`))
      }, requestTimeoutMs)
      pending.set(id, {
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
      })
      if (signal) {
        onAbort = () => {
          settle(reject, abortReason(signal))
          notify("notifications/cancelled", { requestId: id, reason: String(signal.reason) })
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
      try { send({ jsonrpc: "2.0", id, method, params }) } catch (error) {
        settle(reject, error)
      }
    })
  }

  function notify(method, params) {
    try { send({ jsonrpc: "2.0", method, params }) } catch { /* notification is best effort */ }
  }

  return {
    transport: "stdio",
    async initialize() {
      await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "oh-my-rigel", version: "1.0.0" } })
      notify("notifications/initialized", {})
    },
    listTools: async () => (await request("tools/list", {})).tools ?? [],
    callTool: async ({ name, arguments: toolArgs }, options) => await request("tools/call", { name, arguments: toolArgs ?? {} }, options),
    listResources: async () => (await request("resources/list", {})).resources ?? [],
    readResource: async ({ uri }, options) => await request("resources/read", { uri }, options),
    listPrompts: async () => (await request("prompts/list", {})).prompts ?? [],
    getPrompt: async ({ name, arguments: promptArgs }, options) => await request("prompts/get", { name, arguments: promptArgs ?? {} }, options),
    async close() {
      closed = true
      try { child.kill() } catch { /* already gone */ }
    },
  }
}

// A real MCP JSON-RPC 2.0 client over Streamable HTTP. Accepts either a plain
// JSON response or an SSE (`text/event-stream`) body, and carries the
// `mcp-session-id` header across requests when the server issues one.
export function createHttpMcpClient({ url, headers = {}, fetchImpl = fetch, timeout }) {
  const requestTimeoutMs = resolveMcpTimeoutMs(timeout)
  let sessionID = null
  let protocolVersion = "2024-11-05"
  const baseHeaders = { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers }

  async function post(payload, options = {}) {
    const externalSignal = options?.signal
    if (externalSignal?.aborted) throw abortReason(externalSignal)
    const controller = new AbortController()
    let timer
    let onAbort
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(rpcError(`MCP request timed out: ${payload.method ?? "notification"}`))
        controller.abort()
      }, requestTimeoutMs)
    })
    const abortPromise = new Promise((_, reject) => {
      if (!externalSignal) return
      onAbort = () => {
        controller.abort(externalSignal.reason)
        reject(abortReason(externalSignal))
      }
      externalSignal.addEventListener("abort", onAbort, { once: true })
    })
    const work = (async () => {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: sessionID ? { ...baseHeaders, "mcp-session-id": sessionID } : baseHeaders,
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const issued = response.headers?.get?.("mcp-session-id")
      if (issued) sessionID = issued
      if (response.status === 202 || response.status === 204) return null
      if (!response.ok) throw rpcError(`MCP HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
      const contentType = response.headers?.get?.("content-type") ?? ""
      const body = await response.text()
      if (!body.trim()) return null
      if (contentType.includes("text/event-stream")) {
        const dataLines = body.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean)
        const messages = dataLines.map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
        return messages.find((message) => message.id === payload.id) ?? messages.at(-1) ?? null
      }
      try { return JSON.parse(body) } catch { return null }
    })()
    try {
      return await Promise.race([work, timeoutPromise, abortPromise])
    } catch (error) {
      if (externalSignal?.aborted) throw abortReason(externalSignal)
      if (controller.signal.aborted && !(error instanceof Error && error.name === "SkillMcpError")) {
        throw rpcError(`MCP request timed out: ${payload.method ?? "notification"}`)
      }
      throw error
    } finally {
      clearTimeout(timer)
      if (onAbort) externalSignal.removeEventListener("abort", onAbort)
    }
  }

  async function request(method, params, options) {
    const id = Math.floor(Math.random() * 1e9)
    const message = await post({ jsonrpc: "2.0", id, method, params }, options)
    if (message?.error) throw rpcError(message.error.message ?? JSON.stringify(message.error))
    return message?.result ?? {}
  }

  return {
    transport: "http",
    async initialize() {
      const result = await request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "oh-my-rigel", version: "1.0.0" } })
      if (typeof result?.protocolVersion === "string") protocolVersion = result.protocolVersion
      await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    },
    listTools: async () => (await request("tools/list", {})).tools ?? [],
    callTool: async ({ name, arguments: toolArgs }, options) => await request("tools/call", { name, arguments: toolArgs ?? {} }, options),
    listResources: async () => (await request("resources/list", {})).resources ?? [],
    readResource: async ({ uri }, options) => await request("resources/read", { uri }, options),
    listPrompts: async () => (await request("prompts/list", {})).prompts ?? [],
    getPrompt: async ({ name, arguments: promptArgs }, options) => await request("prompts/get", { name, arguments: promptArgs ?? {} }, options),
    async close() {
      if (!sessionID) return
      try { await fetchImpl(url, { method: "DELETE", headers: { ...baseHeaders, "mcp-session-id": sessionID } }) } catch { /* best effort */ }
    },
  }
}

// Per-session manager. Key is `${sessionID}:${skillName}:${serverName}`, so the
// same skill loaded in two sessions never shares an MCP client.
export function createSkillMcpManager({ createClient, fetchImpl, storage, envGrants } = {}) {
  const clients = new Map()
  const pending = new Map()
  const clientFactory = createClient ?? ((config, options, info) => {
    const resolved = withCdpEndpoint(config, options)
    const type = getConnectionType(config)
    const timeout = resolveMcpTimeoutMs(resolved.timeout)
    const grantedNames = typeof envGrants === "function" ? envGrants(info) : Array.isArray(envGrants) ? envGrants : []
    if (type === "stdio") {
      return createStdioMcpClient({ command: resolved.command, args: resolved.args ?? [], env: resolved.env, cwd: resolved.cwd, timeout, grantedNames })
    }
    if (type === "http") {
      // OAuth-configured HTTP servers get the full manager-side OAuth client
      // (PKCE + DCR + step-up); plain HTTP servers keep the unauthenticated
      // client. V1 parity: `skill-mcp-manager/oauth-handler.ts`.
      if (isOAuthConfigured(resolved)) {
        return createOAuthHttpMcpClient({ url: resolved.url, oauth: resolved.oauth, headers: resolved.headers, fetchImpl, storage, timeout })
      }
      return createHttpMcpClient({ url: resolved.url, headers: resolved.headers, fetchImpl, timeout })
    }
    throw rpcError("Unsupported MCP server configuration")
  })

  async function connect(key, config, options, info) {
    if (clients.has(key)) return clients.get(key).client
    if (pending.has(key)) {
      try {
        return await pending.get(key)
      } catch (error) {
        if (options?.signal?.aborted) throw abortReason(options.signal)
        if (error?.connectionAborted) {
          if (clients.has(key)) return clients.get(key).client
          return await connect(key, config, options, info)
        }
        throw error
      }
    }
    const promise = (async () => {
      const client = clientFactory(config, options, info)
      try {
        await client.initialize(options)
      } catch (error) {
        if (options?.signal?.aborted) {
          const aborted = new Error("MCP connection initialization was aborted")
          aborted.connectionAborted = true
          throw aborted
        }
        throw error
      }
      clients.set(key, { client, lastUsedAt: Date.now() })
      pending.delete(key)
      return client
    })().catch((error) => {
      pending.delete(key)
      throw error instanceof Error ? error : rpcError(String(error))
    })
    pending.set(key, promise)
    return await promise
  }

  function touch(key) {
    const entry = clients.get(key)
    if (entry) entry.lastUsedAt = Date.now()
  }

  async function withClient(info, config, options, operation) {
    const key = buildSkillMcpClientKey(info, options)
    const signal = options?.signal
    if (signal?.aborted) throw abortReason(signal)
    let lastError
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (signal?.aborted) throw abortReason(signal)
      try {
        const result = await runWithAbort(signal, async () => {
          const client = await connect(key, config, options, info)
          if (signal?.aborted) throw abortReason(signal)
          return await operation(client, options)
        })
        touch(key)
        return result
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal)
        lastError = error instanceof Error ? error : rpcError(String(error))
        if (!lastError.message.toLowerCase().includes("not connected")) throw lastError
        const entry = clients.get(key)
        if (entry) { clients.delete(key); try { await entry.client.close() } catch { /* ignore */ } }
        if (attempt === 3) throw rpcError(`Failed after 3 reconnection attempts: ${lastError.message}`)
      }
    }
    throw lastError ?? rpcError("Operation failed with unknown error")
  }

  return {
    async listTools(info, config, options) { return await withClient(info, config, options, (client) => client.listTools()) },
    async callTool(info, config, name, args, options) {
      return await withClient(info, config, options, async (client, requestOptions) => {
        const signalOptions = { signal: requestOptions?.signal }
        return (await client.callTool({ name, arguments: args }, signalOptions)).content
      })
    },
    async listResources(info, config, options) { return await withClient(info, config, options, (client) => client.listResources()) },
    async readResource(info, config, uri, options) {
      return await withClient(info, config, options, async (client, requestOptions) => {
        const signalOptions = { signal: requestOptions?.signal }
        return (await client.readResource({ uri }, signalOptions)).contents
      })
    },
    async listPrompts(info, config, options) { return await withClient(info, config, options, (client) => client.listPrompts()) },
    async getPrompt(info, config, name, args, options) {
      return await withClient(info, config, options, async (client, requestOptions) => {
        const signalOptions = { signal: requestOptions?.signal }
        return (await client.getPrompt({ name, arguments: args }, signalOptions)).messages
      })
    },
    isConnected(info, options) { return clients.has(buildSkillMcpClientKey(info, options)) },
    connectedKeys() { return Array.from(clients.keys()) },
    async disconnectSession(sessionID) {
      for (const key of Array.from(clients.keys())) {
        if (key.startsWith(`${sessionID}:`)) {
          const entry = clients.get(key)
          clients.delete(key)
          try { await entry.client.close() } catch { /* ignore */ }
        }
      }
      for (const key of Array.from(pending.keys())) if (key.startsWith(`${sessionID}:`)) pending.delete(key)
    },
    async disconnectAll() {
      const entries = Array.from(clients.values())
      clients.clear()
      pending.clear()
      for (const entry of entries) { try { await entry.client.close() } catch { /* ignore */ } }
    },
  }
}

// Register every skill-embedded MCP server through V2's native mcp surface.
// Existing (host/config) servers win on a name collision, matching V1's
// precedence in `OpencodePlugin.apply`.
export async function registerSkillMcpServers(context, skills) {
  const registered = []
  const mcpDomain = context?.mcp
  if (!mcpDomain || typeof mcpDomain.transform !== "function") return { registered, dispose: undefined }
  const registration = await mcpDomain.transform((collection) => {
    for (const skill of skills ?? []) {
      for (const [name, config] of Object.entries(skill.mcpConfig ?? {})) {
        if (typeof collection?.get === "function" && collection.get(name)) continue
        const translated = translateSkillMcpConfig(config)
        if (!translated) continue
        if (typeof collection?.set !== "function") continue
        collection.set(name, translated)
        registered.push({ name, skill: skill.name })
      }
    }
  })
  return { registered, dispose: registration?.dispose }
}

function validateOperationParams(args) {
  const operations = []
  if (args.tool_name) operations.push({ type: "tool", name: args.tool_name })
  if (args.resource_name) operations.push({ type: "resource", name: args.resource_name })
  if (args.prompt_name) operations.push({ type: "prompt", name: args.prompt_name })
  if (operations.length === 0) {
    throw new Error(
      "Missing operation. Exactly one of tool_name, resource_name, or prompt_name must be specified.\n\n" +
        "Examples:\n" +
        '  skill_mcp(mcp_name="sqlite", tool_name="query", arguments=\'{"sql": "SELECT * FROM users"}\')\n' +
        '  skill_mcp(mcp_name="memory", resource_name="memory://notes")\n' +
        '  skill_mcp(mcp_name="helper", prompt_name="summarize", arguments=\'{"text": "..."}\')',
    )
  }
  if (operations.length > 1) {
    const provided = [
      args.tool_name && `tool_name="${args.tool_name}"`,
      args.resource_name && `resource_name="${args.resource_name}"`,
      args.prompt_name && `prompt_name="${args.prompt_name}"`,
    ].filter(Boolean).join(", ")
    throw new Error(`Multiple operations specified. Exactly one of tool_name, resource_name, or prompt_name must be provided.\n\nReceived: ${provided}\n\nUse separate calls for each operation.`)
  }
  return operations[0]
}

export function parseSkillMcpArguments(argsJson) {
  if (!argsJson) return {}
  if (typeof argsJson === "object" && argsJson !== null) return argsJson
  try {
    const jsonString = String(argsJson).startsWith("'") && String(argsJson).endsWith("'") ? String(argsJson).slice(1, -1) : String(argsJson)
    const parsed = JSON.parse(jsonString)
    if (typeof parsed !== "object" || parsed === null) throw new Error("Arguments must be a JSON object")
    return parsed
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid arguments JSON: ${message}\n\nExpected a valid JSON object, e.g.: '{"key": "value"}'\nReceived: ${argsJson}`)
  }
}

export function applyGrepFilter(output, pattern) {
  if (!pattern) return output
  try {
    const regex = new RegExp(pattern, "i")
    const lines = output.split("\n")
    const filtered = lines.filter((line) => regex.test(line))
    return filtered.length > 0 ? filtered.join("\n") : `[grep] No lines matched pattern: ${pattern}`
  } catch {
    return output
  }
}

function findMcpServer(mcpName, skills) {
  for (const skill of skills) {
    if (skill.mcpConfig && mcpName in skill.mcpConfig) return { skill, config: skill.mcpConfig[mcpName] }
  }
  return null
}

function formatAvailableMcps(skills) {
  const mcps = []
  for (const skill of skills) {
    for (const serverName of Object.keys(skill.mcpConfig ?? {})) mcps.push(`  - "${serverName}" from skill "${skill.name}"`)
  }
  return mcps.length > 0 ? mcps.join("\n") : "  (none found)"
}

function formatBuiltinMcpHint(mcpName) {
  const nativeTools = BUILTIN_MCP_TOOL_HINTS[mcpName]
  if (!nativeTools) return null
  return (
    `"${mcpName}" is a builtin MCP, not a skill MCP.\n` +
    "skill_mcp can only call MCP servers declared by loaded skills; do not retry this builtin through skill_mcp.\n" +
    "Use the native builtin tool names when OpenCode exposes them:\n" +
    nativeTools.map((toolName) => `  - ${toolName}`).join("\n")
  )
}

export const SKILL_MCP_INPUT_SCHEMA = {
  type: "object",
  properties: {
    mcp_name: { type: "string", description: "Name of the MCP server from skill config" },
    tool_name: { type: "string", description: "MCP tool to call" },
    resource_name: { type: "string", description: "MCP resource URI to read" },
    prompt_name: { type: "string", description: "MCP prompt to get" },
    arguments: { anyOf: [{ type: "string" }, { type: "object" }], description: "JSON string or object of arguments" },
    grep: { type: "string", description: "Regex pattern to filter output lines (only matching lines returned)" },
    cdp_url: { type: "string", description: "CDP endpoint URL to connect Playwright to an existing browser (e.g. http://localhost:9222). Creates a separate MCP instance per unique URL." },
  },
  required: ["mcp_name"],
  additionalProperties: false,
}

// Build the editor.add() definition for `skill_mcp`. The manager is injected so
// tests can drive the real dispatch path with a deterministic client.
export function createSkillMcpToolDefinition({ manager, getSkills, getSessionID }) {
  return {
    name: SKILL_MCP_TOOL_NAME,
    options: { codemode: false },
    description: `${SKILL_MCP_DESCRIPTION} Optional cdp_url connects Playwright to a runtime CDP endpoint.`,
    input: SKILL_MCP_INPUT_SCHEMA,
    execute: async (args, toolContext) => {
      const operation = validateOperationParams(args ?? {})
      const skills = (await getSkills?.()) ?? []
      const found = findMcpServer(args.mcp_name, skills)
      if (!found) {
        const builtinHint = formatBuiltinMcpHint(args.mcp_name)
        if (builtinHint) throw new Error(builtinHint)
        throw new Error(
          `MCP server "${args.mcp_name}" not found.\n\nAvailable MCP servers in loaded skills:\n${formatAvailableMcps(skills)}\n\nHint: Load the skill first using the 'skill' tool, then call skill_mcp.`,
        )
      }
      const sessionID = toolContext?.sessionID || getSessionID?.()
      if (!sessionID) throw new Error("No active session available for skill MCP call.")
      const info = { serverName: args.mcp_name, skillName: found.skill.name, sessionID, scope: found.skill.scope, directory: toolContext?.directory }
      const parsedArgs = parseSkillMcpArguments(args.arguments)
      const signal = toolContext?.signal ?? toolContext?.abortSignal ?? toolContext?.abort
      const requestOptions = { ...(args.cdp_url ? { cdpUrl: args.cdp_url } : {}), signal }
      let output
      if (operation.type === "tool") {
        output = JSON.stringify(await manager.callTool(info, found.config, operation.name, parsedArgs, requestOptions), null, 2)
      } else if (operation.type === "resource") {
        output = JSON.stringify(await manager.readResource(info, found.config, operation.name, requestOptions), null, 2)
      } else {
        const stringArgs = {}
        for (const [key, value] of Object.entries(parsedArgs)) stringArgs[key] = String(value)
        output = JSON.stringify(await manager.getPrompt(info, found.config, operation.name, stringArgs, requestOptions), null, 2)
      }
      return applyGrepFilter(output, args.grep)
    },
  }
}

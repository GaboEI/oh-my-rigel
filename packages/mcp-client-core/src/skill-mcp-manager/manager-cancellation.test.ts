import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { getEventListeners } from "node:events"
import type { ClaudeCodeMcpServer } from "@oh-my-opencode/claude-code-compat-core/claude-code-mcp-loader/types"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { SkillMcpManager } from "./manager"
import { setStdioClientDependenciesForTesting } from "./stdio-client"
import type { McpClient, McpTransport, SkillMcpClientInfo, SkillMcpServerContext } from "./types"

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

interface MockClientHarness {
  client: McpClient
  close: ReturnType<typeof mock>
  callTool: ReturnType<typeof mock>
  readResource: ReturnType<typeof mock>
  getPrompt: ReturnType<typeof mock>
}

interface MockTransportHarness {
  transport: McpTransport
  close: ReturnType<typeof mock>
}

const managers: SkillMcpManager[] = []
const createdClients: MockClientHarness[] = []
const createdTransports: MockTransportHarness[] = []

const config: ClaudeCodeMcpServer = { command: "fake-mcp-server", args: [] }

const info: SkillMcpClientInfo = {
  serverName: "test-server",
  skillName: "test-skill",
  sessionID: "session-1",
  scope: "builtin",
}

const context: SkillMcpServerContext = {
  skillName: "test-skill",
  config,
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined
  let rejectPromise: ((error: unknown) => void) | undefined
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  if (!resolvePromise || !rejectPromise) {
    throw new Error("Failed to create deferred promise")
  }
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

async function waitFor(promise: Promise<void>, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 2_000)
      }),
    ])
  } finally {
    if (timer) {
      clearTimeout(timer)
    }
  }
}

function createMockClient(): MockClientHarness {
  const close = mock(async () => {})
  const callTool = mock(async (..._args: Parameters<McpClient["callTool"]>) => ({ content: [{ type: "text" as const, text: "ok" }] }))
  const readResource = mock(async (..._args: Parameters<McpClient["readResource"]>) => ({ contents: [{ uri: "mem://notes", text: "ok" }] }))
  const getPrompt = mock(async (..._args: Parameters<McpClient["getPrompt"]>) => ({ messages: [] }))
  const client = unsafeTestValue<McpClient>({
    close,
    callTool,
    readResource,
    getPrompt,
    listTools: mock(async () => ({ tools: [] })),
    listResources: mock(async () => ({ resources: [] })),
    listPrompts: mock(async () => ({ prompts: [] })),
    connect: mock(async () => {}),
  })
  const harness = { client, close, callTool, readResource, getPrompt }
  createdClients.push(harness)
  return harness
}

function createMockTransport(): MockTransportHarness {
  const close = mock(async () => {})
  const transport = unsafeTestValue<McpTransport>({
    close,
    start: mock(async () => {}),
    send: mock(async () => {}),
  })
  const harness = { transport, close }
  createdTransports.push(harness)
  return harness
}

function createManager(options?: ConstructorParameters<typeof SkillMcpManager>[0]): SkillMcpManager {
  const manager = new SkillMcpManager(options)
  managers.push(manager)
  return manager
}

function stubRetryClient(manager: SkillMcpManager, callTool: McpClient["callTool"]): void {
  const client = unsafeTestValue<McpClient>({
    callTool,
    close: mock(async () => {}),
  })
  const privateManager = unsafeTestValue<{
    getOrCreateClientWithRetry: (...args: unknown[]) => Promise<McpClient>
  }>(manager)
  spyOn(privateManager, "getOrCreateClientWithRetry").mockResolvedValue(client)
}

beforeEach(() => {
  createdClients.length = 0
  createdTransports.length = 0
  createMockClient()
  createMockTransport()
  setStdioClientDependenciesForTesting({
    createClient: () => {
      const existing = createdClients[0]
      if (!existing) {
        throw new Error("mock client missing")
      }
      return existing.client
    },
    createTransport: () => {
      const existing = createdTransports[0]
      if (!existing) {
        throw new Error("mock transport missing")
      }
      return existing.transport
    },
  })
})

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.disconnectAll()
  }
  setStdioClientDependenciesForTesting()
})

describe("SkillMcpManager request cancellation", () => {
  it("#given a pre-aborted signal #when callTool runs #then it rejects with the signal reason without connecting", async () => {
    // given
    const manager = createManager()
    const controller = new AbortController()
    const reason = new Error("cancelled before start")
    controller.abort(reason)

    // when / then
    await expect(
      manager.callTool(info, context, "slow", {}, { signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(createdClients[0]?.callTool).not.toHaveBeenCalled()
    expect(manager.getConnectedServers()).toEqual([])
  })

  it("#given an in-flight callTool #when the signal aborts #then it rejects with the reason, sends the SDK signal, and keeps the shared client open", async () => {
    // given
    const manager = createManager()
    const client = createdClients[0]
    const transport = createdTransports[0]
    if (!client || !transport) {
      throw new Error("client harness missing")
    }
    const pending = createDeferred<{ content: unknown[] }>()
    const started = createDeferred<void>()
    const callToolMock = mock(async (..._args: Parameters<McpClient["callTool"]>) => {
      started.resolve()
      return await pending.promise
    })
    client.client.callTool = unsafeTestValue<McpClient["callTool"]>(callToolMock)
    const controller = new AbortController()
    const reason = new Error("cancelled mid-flight")

    // when
    const call = manager.callTool(info, context, "slow", { value: 1 }, { signal: controller.signal })
    await waitFor(started.promise, "callTool dispatch")
    const requestSignal = callToolMock.mock.calls[0]?.[2]?.signal
    expect(requestSignal).toBeInstanceOf(AbortSignal)
    expect(requestSignal?.aborted).toBe(false)
    controller.abort(reason)

    // then
    await expect(call).rejects.toBe(reason)
    expect(callToolMock).toHaveBeenCalledTimes(1)
    expect(requestSignal?.aborted).toBe(true)
    expect(requestSignal?.reason).toBe(reason)
    expect(requestSignal).not.toBe(controller.signal)
    expect(client.close).not.toHaveBeenCalled()
    expect(transport.close).not.toHaveBeenCalled()
    expect(manager.isConnected(info)).toBe(true)
    expect(createdClients).toHaveLength(1)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    pending.resolve({ content: [] })
  })

  it("#given two concurrent calls sharing one client #when one aborts #then the other completes and the connection stays cached", async () => {
    // given
    const manager = createManager()
    const client = createdClients[0]
    if (!client) {
      throw new Error("client harness missing")
    }
    const pending = createDeferred<{ content: unknown[] }>()
    const started = createDeferred<void>()
    let invocation = 0
    const callToolMock = mock(async (...args: Parameters<McpClient["callTool"]>) => {
      invocation += 1
      if (invocation === 1) {
        started.resolve()
        return await pending.promise
      }
      return { content: [{ type: "text" as const, text: `fast:${JSON.stringify(args[0].arguments)}` }] }
    })
    client.client.callTool = unsafeTestValue<McpClient["callTool"]>(callToolMock)
    const slowController = new AbortController()
    const fastController = new AbortController()
    const reason = new Error("cancelled one request")

    // when
    const slowCall = manager.callTool(info, context, "slow", {}, { signal: slowController.signal })
    await waitFor(started.promise, "first callTool dispatch")
    const slowSignal = callToolMock.mock.calls[0]?.[2]?.signal
    const fastResult = await manager.callTool(info, context, "fast", { id: 2 }, { signal: fastController.signal })
    const fastSignal = callToolMock.mock.calls[1]?.[2]?.signal
    slowController.abort(reason)

    // then
    await expect(slowCall).rejects.toBe(reason)
    expect(fastResult).toEqual([{ type: "text", text: 'fast:{"id":2}' }])
    expect(slowSignal).toBeInstanceOf(AbortSignal)
    expect(fastSignal).toBeInstanceOf(AbortSignal)
    expect(slowSignal).not.toBe(fastSignal)
    expect(slowSignal?.aborted).toBe(true)
    expect(slowSignal?.reason).toBe(reason)
    expect(fastSignal?.aborted).toBe(false)
    expect(createdClients).toHaveLength(1)
    expect(client.close).not.toHaveBeenCalled()
    expect(manager.isConnected(info)).toBe(true)
    expect(getEventListeners(slowController.signal, "abort")).toHaveLength(0)
    expect(getEventListeners(fastController.signal, "abort")).toHaveLength(0)
    pending.resolve({ content: [] })
  })

  it("#given a completed call #when the signal aborts afterwards #then the result is unaffected and the listener is already removed", async () => {
    // given
    const manager = createManager()
    const controller = new AbortController()
    const reason = new Error("late cancellation")

    // when
    const result = await manager.callTool(info, context, "quick", {}, { signal: controller.signal })

    // then
    expect(result).toEqual([{ type: "text", text: "ok" }])
    const client = createdClients[0]
    if (!client) {
      throw new Error("client harness missing")
    }
    const requestSignal = client.callTool.mock.calls[0]?.[2]?.signal
    expect(requestSignal).toBeInstanceOf(AbortSignal)
    expect(requestSignal).not.toBe(controller.signal)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    const lateSdkListener = mock(() => {})
    requestSignal?.addEventListener("abort", lateSdkListener)
    controller.abort(reason)
    expect(requestSignal?.aborted).toBe(false)
    expect(lateSdkListener).not.toHaveBeenCalled()
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    await expect(
      manager.callTool(info, context, "quick-again", {}, { signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(client.callTool).toHaveBeenCalledTimes(1)
  })

  it("#given an in-flight readResource #when the signal aborts #then it forwards the SDK signal and rejects with the reason", async () => {
    // given
    const manager = createManager()
    const client = createdClients[0]
    if (!client) {
      throw new Error("client harness missing")
    }
    const pending = createDeferred<{ contents: unknown[] }>()
    const started = createDeferred<void>()
    client.readResource.mockImplementation(async () => {
      started.resolve()
      return await pending.promise
    })
    const controller = new AbortController()
    const reason = new Error("cancelled resource")

    // when
    const call = manager.readResource(info, context, "mem://notes", { signal: controller.signal })
    await waitFor(started.promise, "readResource dispatch")
    controller.abort(reason)

    // then
    await expect(call).rejects.toBe(reason)
    expect(client.readResource).toHaveBeenCalledTimes(1)
    expect(client.readResource.mock.calls[0]?.[0]).toEqual({ uri: "mem://notes" })
    const requestSignal = client.readResource.mock.calls[0]?.[1]?.signal
    expect(requestSignal).toBeInstanceOf(AbortSignal)
    expect(requestSignal?.aborted).toBe(true)
    expect(requestSignal?.reason).toBe(reason)
    expect(client.close).not.toHaveBeenCalled()
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    pending.resolve({ contents: [] })
  })

  it("#given an in-flight getPrompt #when the signal aborts #then it forwards the SDK signal and rejects with the reason", async () => {
    // given
    const manager = createManager()
    const client = createdClients[0]
    if (!client) {
      throw new Error("client harness missing")
    }
    const pending = createDeferred<{ messages: unknown[] }>()
    const started = createDeferred<void>()
    client.getPrompt.mockImplementation(async () => {
      started.resolve()
      return await pending.promise
    })
    const controller = new AbortController()
    const reason = new Error("cancelled prompt")

    // when
    const call = manager.getPrompt(info, context, "summarize", { text: "hi" }, { signal: controller.signal })
    await waitFor(started.promise, "getPrompt dispatch")
    controller.abort(reason)

    // then
    await expect(call).rejects.toBe(reason)
    expect(client.getPrompt).toHaveBeenCalledTimes(1)
    expect(client.getPrompt.mock.calls[0]?.[0]).toEqual({ name: "summarize", arguments: { text: "hi" } })
    const requestSignal = client.getPrompt.mock.calls[0]?.[1]?.signal
    expect(requestSignal).toBeInstanceOf(AbortSignal)
    expect(requestSignal?.aborted).toBe(true)
    expect(requestSignal?.reason).toBe(reason)
    expect(client.close).not.toHaveBeenCalled()
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    pending.resolve({ messages: [] })
  })

  it("#given an abort after the operation fails #when the retry loop would retry #then the reason is thrown without retries", async () => {
    // given
    const manager = createManager()
    const client = createdClients[0]
    if (!client) {
      throw new Error("client harness missing")
    }
    const controller = new AbortController()
    const reason = new Error("abort wins over reconnect")
    let attempts = 0
    let requestSignal: AbortSignal | undefined
    const callToolMock = mock(async (_params, _schema, requestOptions) => {
      attempts += 1
      requestSignal = requestOptions?.signal
      controller.abort(reason)
      throw new Error("not connected")
    })
    client.client.callTool = unsafeTestValue<McpClient["callTool"]>(callToolMock)

    // when / then
    await expect(
      manager.callTool(info, context, "flaky", {}, { signal: controller.signal }),
    ).rejects.toBe(reason)
    expect(attempts).toBe(1)
    expect(requestSignal?.aborted).toBe(true)
    expect(requestSignal?.reason).toBe(reason)
  })
  it("#given a 401 whose OAuth refresh stays pending #when the signal aborts #then the call rejects immediately with the reason and never retries", async () => {
    // given
    const refreshStarted = createDeferred<void>()
    const refreshResult = createDeferred<{ accessToken: string; refreshToken: string; expiresAt: number }>()
    const refresh = mock(async () => {
      refreshStarted.resolve()
      return await refreshResult.promise
    })
    const manager = createManager({
      createOAuthProvider: () => ({
        tokens: () => ({ accessToken: "stale", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
        login: mock(async () => ({ accessToken: "login", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 })),
        refresh,
      }),
    })
    const callTool = mock(async () => {
      throw new Error("401 Unauthorized")
    })
    stubRetryClient(manager, unsafeTestValue<McpClient["callTool"]>(callTool))
    const oauthConfig: ClaudeCodeMcpServer = {
      url: "https://mcp.example.com/mcp",
      oauth: { clientId: "test-client", scopes: ["mcp:read"] },
    }
    const oauthContext: SkillMcpServerContext = { skillName: "test-skill", config: oauthConfig }
    const controller = new AbortController()
    const reason = new Error("cancelled during shared refresh")

    // when
    const call = manager.callTool(info, oauthContext, "tool", {}, { signal: controller.signal })
    await waitFor(refreshStarted.promise, "OAuth refresh start")
    controller.abort(reason)

    // then
    await expect(call).rejects.toBe(reason)
    expect(callTool).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    refreshResult.resolve({ accessToken: "fresh", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 7200 })
    await Promise.resolve()
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it("#given a 401 whose refresh returns false after abort #then the reason is thrown instead of the 401", async () => {
    // given
    const refreshStarted = createDeferred<void>()
    const refreshResult = createDeferred<never>()
    const manager = createManager({
      createOAuthProvider: () => ({
        tokens: () => ({ accessToken: "stale", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
        login: mock(async () => ({ accessToken: "login", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 })),
        refresh: mock(async () => {
          refreshStarted.resolve()
          return await refreshResult.promise
        }),
      }),
    })
    const callTool = mock(async () => {
      throw new Error("401 Unauthorized")
    })
    stubRetryClient(manager, unsafeTestValue<McpClient["callTool"]>(callTool))
    const oauthConfig: ClaudeCodeMcpServer = {
      url: "https://mcp.example.com/mcp",
      oauth: { clientId: "test-client" },
    }
    const oauthContext: SkillMcpServerContext = { skillName: "test-skill", config: oauthConfig }
    const controller = new AbortController()
    const reason = new Error("cancelled before refresh failure")

    // when
    const call = manager.callTool(info, oauthContext, "tool", {}, { signal: controller.signal })
    await waitFor(refreshStarted.promise, "OAuth refresh start")
    controller.abort(reason)
    refreshResult.reject(new Error("refresh failed"))

    // then
    await expect(call).rejects.toBe(reason)
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it("#given a 403 whose step-up login stays pending #when the signal aborts #then the call rejects immediately and does not reconnect", async () => {
    // given
    const loginStarted = createDeferred<void>()
    const loginResult = createDeferred<{ accessToken: string; refreshToken: string; expiresAt: number }>()
    const login = mock(async () => {
      loginStarted.resolve()
      return await loginResult.promise
    })
    const manager = createManager({
      createOAuthProvider: () => ({
        tokens: () => null,
        login,
        refresh: mock(async () => ({ accessToken: "fresh", expiresAt: Math.floor(Date.now() / 1000) + 3600 })),
      }),
    })
    const callTool = mock(async () => {
      throw new Error('403 Forbidden WWW-Authenticate: Bearer scope="mcp:write"')
    })
    stubRetryClient(manager, unsafeTestValue<McpClient["callTool"]>(callTool))
    const oauthConfig: ClaudeCodeMcpServer = {
      url: "https://mcp.example.com/mcp",
      oauth: { clientId: "test-client", scopes: ["mcp:read"] },
    }
    const oauthContext: SkillMcpServerContext = { skillName: "test-skill", config: oauthConfig }
    const controller = new AbortController()
    const reason = new Error("cancelled during step-up login")

    // when
    const call = manager.callTool(info, oauthContext, "tool", {}, { signal: controller.signal })
    await waitFor(loginStarted.promise, "OAuth step-up login start")
    controller.abort(reason)

    // then
    await expect(call).rejects.toBe(reason)
    expect(callTool).toHaveBeenCalledTimes(1)
    loginResult.resolve({ accessToken: "login", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 })
    await Promise.resolve()
    expect(callTool).toHaveBeenCalledTimes(1)
  })

})

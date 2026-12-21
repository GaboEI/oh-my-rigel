import type { Prompt, Resource, Tool } from "@modelcontextprotocol/sdk/types.js"
import type { ClaudeCodeMcpServer } from "@oh-my-opencode/claude-code-compat-core/claude-code-mcp-loader/types"
import { McpOAuthProvider } from "../mcp-oauth/provider"
import { disconnectAll, disconnectSession, forceReconnect } from "./cleanup"
import { getOrCreateClient, getOrCreateClientWithRetryImpl } from "./connection"
import { handlePostRequestAuthError, handleStepUpIfNeeded } from "./oauth-handler"
import type {
  McpClient,
  OAuthProviderFactory,
  SkillMcpClientInfo,
  SkillMcpManagerState,
  SkillMcpServerContext,
} from "./types"

export interface SkillMcpClientOptions {
  cdpUrl?: string
  signal?: AbortSignal
}

export function buildSkillMcpClientKey(info: SkillMcpClientInfo, options?: SkillMcpClientOptions): string {
  const baseKey = `${info.sessionID}:${info.skillName}:${info.serverName}`
  if (!options?.cdpUrl) {
    return baseKey
  }

  return `${baseKey}::cdp=${options.cdpUrl}`
}

function withInjectedCdpEndpoint(
  config: ClaudeCodeMcpServer,
  options?: SkillMcpClientOptions
): ClaudeCodeMcpServer {
  if (!options?.cdpUrl) {
    return config
  }

  const configWithCdpEndpoint = structuredClone(config)
  configWithCdpEndpoint.args = [...(configWithCdpEndpoint.args ?? []), "--cdp-endpoint", options.cdpUrl]
  return configWithCdpEndpoint
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return
  }
  throw abortReason(signal)
}

async function runAbortable<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>
): Promise<T> {
  if (!signal) {
    return await work()
  }
  throwIfAborted(signal)
  let onAbort: (() => void) | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(abortReason(signal))
      signal.addEventListener("abort", onAbort, { once: true })
      work().then(resolve, reject)
    })
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort)
    }
  }
}

export class SkillMcpManager {
  private readonly state: SkillMcpManagerState

  constructor(options: { createOAuthProvider?: OAuthProviderFactory } = {}) {
    this.state = {
      clients: new Map(),
      pendingConnections: new Map(),
      disconnectedSessions: new Map(),
      authProviders: new Map(),
      cleanupRegistered: false,
      cleanupInterval: null,
      cleanupHandlers: [],
      idleTimeoutMs: 5 * 60 * 1000,
      shutdownGeneration: 0,
      inFlightConnections: new Map(),
      disposed: false,
      createOAuthProvider: options.createOAuthProvider ?? ((providerOptions) => new McpOAuthProvider(providerOptions)),
    }
  }

  private getClientKey(info: SkillMcpClientInfo, options?: SkillMcpClientOptions): string {
    return buildSkillMcpClientKey(info, options)
  }

  async getOrCreateClient(
    info: SkillMcpClientInfo,
    config: ClaudeCodeMcpServer,
    options?: SkillMcpClientOptions
  ): Promise<McpClient> {
    const clientKey = this.getClientKey(info, options)
    const resolvedConfig = withInjectedCdpEndpoint(config, options)
    return await getOrCreateClient({
      state: this.state,
      clientKey,
      info,
      config: resolvedConfig,
    })
  }

  async disconnectSession(sessionID: string): Promise<void> {
    await disconnectSession(this.state, sessionID)
  }

  async disconnectAll(): Promise<void> {
    await disconnectAll(this.state)
  }

  async listTools(info: SkillMcpClientInfo, context: SkillMcpServerContext, options?: SkillMcpClientOptions): Promise<Tool[]> {
    const client = await this.getOrCreateClientWithRetry(info, context.config, options)
    const result = await client.listTools()
    return result.tools
  }

  async listResources(info: SkillMcpClientInfo, context: SkillMcpServerContext, options?: SkillMcpClientOptions): Promise<Resource[]> {
    const client = await this.getOrCreateClientWithRetry(info, context.config, options)
    const result = await client.listResources()
    return result.resources
  }

  async listPrompts(info: SkillMcpClientInfo, context: SkillMcpServerContext, options?: SkillMcpClientOptions): Promise<Prompt[]> {
    const client = await this.getOrCreateClientWithRetry(info, context.config, options)
    const result = await client.listPrompts()
    return result.prompts
  }

  async callTool(
    info: SkillMcpClientInfo,
    context: SkillMcpServerContext,
    name: string,
    args: Record<string, unknown>,
    options?: SkillMcpClientOptions
  ): Promise<unknown> {
    return await this.withOperationRetry(info, context.config, options, async (client, signal) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { signal })
      return result.content
    })
  }

  async readResource(info: SkillMcpClientInfo, context: SkillMcpServerContext, uri: string, options?: SkillMcpClientOptions): Promise<unknown> {
    return await this.withOperationRetry(info, context.config, options, async (client, signal) => {
      const result = await client.readResource({ uri }, { signal })
      return result.contents
    })
  }

  async getPrompt(
    info: SkillMcpClientInfo,
    context: SkillMcpServerContext,
    name: string,
    args: Record<string, string>,
    options?: SkillMcpClientOptions
  ): Promise<unknown> {
    return await this.withOperationRetry(info, context.config, options, async (client, signal) => {
      const result = await client.getPrompt({ name, arguments: args }, { signal })
      return result.messages
    })
  }

  private async withOperationRetry<T>(
    info: SkillMcpClientInfo,
    config: ClaudeCodeMcpServer,
    options: SkillMcpClientOptions | undefined,
    operation: (client: McpClient, signal: AbortSignal | undefined) => Promise<T>
  ): Promise<T> {
    const callerSignal = options?.signal
    throwIfAborted(callerSignal)
    const requestController = callerSignal ? new AbortController() : undefined
    const requestSignal = requestController?.signal
    const forwardAbort = callerSignal && requestController
      ? () => {
          if (!requestController.signal.aborted) {
            requestController.abort(abortReason(callerSignal))
          }
        }
      : undefined
    if (callerSignal && forwardAbort) {
      callerSignal.addEventListener("abort", forwardAbort, { once: true })
    }

    try {
      const maxRetries = 3
      let lastError: Error | null = null
      const refreshAttempted = new Set<string>()

      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        throwIfAborted(callerSignal)
        try {
          return await runAbortable(requestSignal, async () => {
            const client = await this.getOrCreateClientWithRetry(info, config, options)
            throwIfAborted(callerSignal)
            return await operation(client, requestSignal)
          })
        } catch (error) {
          throwIfAborted(callerSignal)
          const failedError = error instanceof Error ? error : new Error(String(error))
          lastError = failedError
          const errorMessage = failedError.message.toLowerCase()

          const stepUpHandled = await runAbortable(requestSignal, () =>
            handleStepUpIfNeeded({
              error: failedError,
              config,
              authProviders: this.state.authProviders,
              createOAuthProvider: this.state.createOAuthProvider,
            })
          )
          throwIfAborted(callerSignal)
          if (stepUpHandled) {
            await runAbortable(requestSignal, () => forceReconnect(this.state, this.getClientKey(info, options)))
            throwIfAborted(callerSignal)
            continue
          }

          const postRequestRefreshHandled = await runAbortable(requestSignal, () =>
            handlePostRequestAuthError({
              error: failedError,
              config,
              authProviders: this.state.authProviders,
              createOAuthProvider: this.state.createOAuthProvider,
              refreshAttempted,
            })
          )
          throwIfAborted(callerSignal)
          if (postRequestRefreshHandled) {
            continue
          }

          if (!errorMessage.includes("not connected")) {
            throwIfAborted(callerSignal)
            throw lastError
          }

          if (attempt === maxRetries) {
            throwIfAborted(callerSignal)
            throw new Error(`Failed after ${maxRetries} reconnection attempts: ${lastError.message}`)
          }

          throwIfAborted(callerSignal)
          await runAbortable(requestSignal, () => forceReconnect(this.state, this.getClientKey(info, options)))
          throwIfAborted(callerSignal)
        }
      }

      throw lastError ?? new Error("Operation failed with unknown error")
    } finally {
      if (callerSignal && forwardAbort) {
        callerSignal.removeEventListener("abort", forwardAbort)
      }
    }
  }

  private async getOrCreateClientWithRetry(
    info: SkillMcpClientInfo,
    config: ClaudeCodeMcpServer,
    options?: SkillMcpClientOptions
  ): Promise<McpClient> {
    const clientKey = this.getClientKey(info, options)
    const resolvedConfig = withInjectedCdpEndpoint(config, options)
    return await getOrCreateClientWithRetryImpl({
      state: this.state,
      clientKey,
      info,
      config: resolvedConfig,
    })
  }

  getConnectedServers(): string[] {
    return Array.from(this.state.clients.keys())
  }

  isConnected(info: SkillMcpClientInfo): boolean {
    return this.state.clients.has(this.getClientKey(info))
  }
}

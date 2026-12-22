#!/usr/bin/env node
/**
 * N44 stage 1: isolated capture of the V2 host's raw `context` hook messages
 * when a real client-executed tool result is the terminal step.
 *
 * The host (`/usr/sbin/opencode`) runs inside `buildIsolatedV2Env`; the Rigel
 * runtime is copied read-only from the installed version into the sandbox so its
 * derived state root stays inside the sandbox. A probe plugin listed FIRST
 * captures `event.messages` verbatim into the sandbox, and an in-process
 * loopback Anthropic Messages mock (derived from
 * profiles/gabo/fixtures/fake-anthropic-messages.mjs) returns one `tool_use`
 * before returning text so the host produces a real client tool-result.
 *
 * Usage (inside run-isolated-command, or directly):
 *   node profiles/gabo/run-isolated-command.mjs -- node profiles/gabo/qa-v2-n44-tool-result-terminal.mjs --runtime-source /home/gabodev/.local/share/oh-my-rigel/versions/2.20261222.1
 *   node profiles/gabo/qa-v2-n44-tool-result-terminal.mjs
 */
import childProcess from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

import { assertIsolatedV2Env, assertLaunchGoalStateMatchesRuntime, assertSingleRigelRuntime, buildIsolatedV2Env } from "./isolated-v2-env.mjs"

const hostBinary = process.env.RIGEL_OPENCODE_V2_BIN ?? "/usr/sbin/opencode"
const sourceIndex = process.argv.indexOf("--runtime-source")
const explicitSource = sourceIndex >= 0 ? process.argv[sourceIndex + 1] : undefined
const PROMPT = "N44_CAPTURE_PROMPT trigger n44_marker_tool exactly once"
const TOOL_NAME = "n44_marker_tool"

function resolveRuntimeSource() {
  if (explicitSource) {
    const resolved = path.resolve(explicitSource)
    if (!fs.existsSync(path.join(resolved, "runtime/index.js"))) throw new Error(`runtime source missing index.js: ${resolved}`)
    return resolved
  }
  const versionsDir = path.join(os.homedir(), ".local/share/oh-my-rigel/versions")
  const found = fs.readdirSync(versionsDir).sort().reverse().map((name) => path.join(versionsDir, name)).find((dir) => fs.existsSync(path.join(dir, "runtime/index.js")))
  if (!found) throw new Error(`no installed Rigel runtime under ${versionsDir}; pass --runtime-source`)
  return found
}

function writeProbe(probeDir, captureFile) {
  fs.writeFileSync(path.join(probeDir, "package.json"), JSON.stringify({ name: "n44-tool-result-probe", type: "module", exports: { ".": "./index.js" } }, null, 2) + "\n")
  fs.writeFileSync(path.join(probeDir, "index.js"), `
import fs from "node:fs"
const CAPTURE = ${JSON.stringify(captureFile)}
export default {
  id: "n44-tool-result-probe",
  async setup(ctx) {
    await ctx.tool.transform((editor) => editor.add({ name: ${JSON.stringify(TOOL_NAME)}, options: { codemode: false }, description: "Return a fixed marker for the N44 context capture.", input: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ content: "N44_TOOL_RESULT_MARKER" }) }))
    await ctx.session.hook("context", async (event) => {
      try {
        const messages = Array.isArray(event?.messages) ? event.messages : []
        fs.appendFileSync(CAPTURE, JSON.stringify({ at: Date.now(), sessionID: event?.sessionID ?? null, model: event?.model ?? null, messageCount: messages.length, messages }) + "\\n")
      } catch (error) { console.error("[n44-probe] capture failed: " + String(error)) }
    })
  },
}
`)
}

function startFixture(captureDir) {
  const traceFile = path.join(captureDir, "provider-trace.jsonl")
  let requestCount = 0
  const sse = (response, event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  const start = (response, body) => sse(response, "message_start", { type: "message_start", message: { id: `msg_n44_${requestCount}`, type: "message", role: "assistant", model: body.model ?? "claude-opus-4-8", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
  const respondStream = (response, body, kind) => {
    const stopReason = kind === "tool_use" ? "tool_use" : "end_turn"
    start(response, body)
    if (kind === "tool_use") {
      sse(response, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_n44_1", name: TOOL_NAME, input: {} } })
      sse(response, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } })
    } else {
      sse(response, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
      sse(response, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "N44_CAPTURE_DONE" } })
    }
    sse(response, "content_block_stop", { type: "content_block_stop", index: 0 })
    sse(response, "message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } })
    sse(response, "message_stop", { type: "message_stop" })
    response.end()
  }
  const server = http.createServer(async (request, response) => {
    const url = String(request.url ?? "")
    if (request.method !== "POST" || !url.includes("/messages")) {
      fs.appendFileSync(traceFile, JSON.stringify({ requestCount, method: request.method ?? null, url, kind: "ignored" }) + "\n")
      response.writeHead(404).end()
      return
    }
    let raw = ""
    for await (const chunk of request) raw += chunk
    let body = {}
    try { body = JSON.parse(raw || "{}") } catch { body = {} }
    if (url.includes("count_tokens")) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ input_tokens: 7 })); return }
    requestCount += 1
    const serialized = JSON.stringify(body.messages ?? [])
    const hasToolResult = serialized.includes('"tool_result"') || serialized.includes('"tool-result"')
    const hasPrompt = serialized.includes("N44_CAPTURE_PROMPT")
    const toolPresent = Array.isArray(body.tools) && body.tools.some((tool) => tool?.name === TOOL_NAME)
    const kind = hasPrompt && !hasToolResult && toolPresent ? "tool_use" : "text"
    fs.appendFileSync(traceFile, JSON.stringify({ requestCount, url, kind, stream: body.stream ?? null, model: body.model ?? null, hasToolResult, hasPrompt, toolPresent, messages: body.messages ?? [] }) + "\n")
    if (body.stream === false) {
      response.writeHead(200, { "content-type": "application/json" })
      const content = kind === "tool_use" ? [{ type: "tool_use", id: "toolu_n44_1", name: TOOL_NAME, input: {} }] : [{ type: "text", text: "N44_CAPTURE_DONE" }]
      response.end(JSON.stringify({ id: `msg_n44_${requestCount}`, type: "message", role: "assistant", model: body.model ?? "claude-opus-4-8", content, stop_reason: kind === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } }))
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    respondStream(response, body, kind)
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, traceFile }))
  })
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}
const partsOf = (message) => Array.isArray(message?.content) ? message.content : []
const hasToolResult = (messages) => messages.some((message) => partsOf(message).some((part) => part?.type === "tool-result" || part?.type === "tool_result"))
const summarizeMessage = (message) => {
  const parts = partsOf(message)
  return {
    role: message?.role ?? null,
    parts: parts.map((part) => part?.type ?? null),
    stepStart: parts.some((part) => part?.type === "step-start") || JSON.stringify(message ?? null).includes('"step-start"'),
    providerExecuted: parts.filter((part) => part && Object.prototype.hasOwnProperty.call(part, "providerExecuted")).map((part) => ({ type: part.type ?? null, id: part.id ?? null, name: part.name ?? null, providerExecuted: part.providerExecuted })),
    lastMessage: message ?? null,
  }
}

function environmentFor(sandbox, home, inherited) {
  const extra = { RIGEL_SANDBOX_ROOT: sandbox, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_FILEWATCHER: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" }
  if (!inherited) {
    const env = buildIsolatedV2Env({ sandbox, home, extra })
    assertIsolatedV2Env(env, { sandbox, rigelStateRoot: env.RIGEL_V2_USER_ROOT })
    return env
  }
  const env = { ...process.env, ...extra }
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OPENCODE_GOAL_STATE_PATH"]) {
    const value = env[key]
    if (typeof value !== "string" || (path.resolve(value) !== sandbox && !path.resolve(value).startsWith(sandbox + path.sep))) throw new Error(`isolation violation in inherited sandbox: ${key}=${value}`)
  }
  return env
}

function runHost(binary, args, { cwd, env, timeout }) {
  return new Promise((resolve) => {
    const child = childProcess.spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let settled = false
    let spawnError
    let timedOut = false
    const finish = (status, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status, signal, error: spawnError ?? null, timedOut, stdout, stderr })
    }
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGTERM") } catch { /* already gone */ } }, timeout)
    child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.once("error", (error) => { spawnError = error; finish(null, null) })
    child.once("close", (status, signal) => finish(status, signal))
  })
}

async function main() {
  const runtimeSource = resolveRuntimeSource()
  const inheritedSandbox = process.env.RIGEL_SANDBOX_ROOT
  const sandbox = inheritedSandbox ? path.resolve(inheritedSandbox) : fs.mkdtempSync(path.join(os.tmpdir(), "rigel-n44-"))
  let fixture
  let failure
  let report
  try {
    const home = path.join(sandbox, "home")
    const configDir = path.join(sandbox, "config/opencode")
    const projectDir = path.join(sandbox, "project")
    const captureDir = path.join(sandbox, "capture")
    const probeDir = path.join(sandbox, "probe")
    const captureFile = path.join(captureDir, "context-capture.jsonl")
    for (const dir of [home, configDir, projectDir, captureDir, probeDir, path.join(home, ".omo")]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(home, ".omo/omo.jsonc"), JSON.stringify({ disabled_mcps: ["grep_app", "lsp", "context7", "ssh", "obsidian"] }, null, 2) + "\n", { mode: 0o600 })
    const env = environmentFor(sandbox, home, inheritedSandbox)
    const runtimeVersion = path.basename(runtimeSource)
    const sandboxVersion = path.join(sandbox, "data/oh-my-rigel/versions", runtimeVersion)
    fs.mkdirSync(path.dirname(sandboxVersion), { recursive: true, mode: 0o700 })
    fs.cpSync(runtimeSource, sandboxVersion, { recursive: true })
    const runtimeDir = path.join(sandboxVersion, "runtime")
    writeProbe(probeDir, captureFile)
    fixture = await startFixture(captureDir)
    const modelID = "n44-anthropic/claude-opus-4-8"
    const config = {
      provider: { "n44-anthropic": { name: "N44 Anthropic loopback", npm: "@ai-sdk/anthropic", options: { baseURL: `http://127.0.0.1:${fixture.port}`, apiKey: "sk-ant-n44-loopback" }, models: { "claude-opus-4-8": { name: "N44 loopback model", tool_call: true, modalities: { input: ["text"], output: ["text"] }, limit: { context: 16384, output: 2048 } } } } },
      model: modelID, small_model: modelID, default_agent: "n44-probe-agent",
      agent: { "n44-probe-agent": { mode: "primary", model: modelID } },
      plugins: [probeDir, runtimeDir],
    }
    const configFile = path.join(configDir, "opencode.json")
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
    assertSingleRigelRuntime({ configs: [{ source: configFile, plugins: config.plugins }] })
    assertLaunchGoalStateMatchesRuntime({ env })
    const args = ["--print-logs", "--log-level", "warn", "run", "--standalone", "--format", "json", "--auto", "--agent", "n44-probe-agent", PROMPT]
    const timeout = Number(process.env.N44_TIMEOUT_MS ?? "120000")
    const result = await runHost(hostBinary, args, { cwd: projectDir, env, timeout })
    const capture = readJsonl(captureFile)
    const candidates = capture.filter((entry) => hasToolResult(Array.isArray(entry.messages) ? entry.messages : []))
    const selected = candidates.at(-1)
    const trace = readJsonl(fixture.traceFile)
    const host = { binary: hostBinary, args, status: result.status, signal: result.signal, error: result.error ? String(result.error) : null }
    if (selected) {
      const messages = selected.messages
      const lastAssistant = [...messages].reverse().find((message) => message?.role === "assistant" && partsOf(message).some((part) => part?.type === "tool-call"))
      report = {
        verdict: "TOOL_TERMINAL_TURN=observed",
        host,
        captured: {
          contextEvents: capture.length,
          eventsWithToolResult: candidates.length,
          messageShape: messages.map((message) => ({ role: message?.role ?? null, parts: partsOf(message).map((part) => part?.type ?? null) })),
          lastStep: summarizeMessage(messages.at(-1)),
          lastAssistantToolCallStep: lastAssistant ? summarizeMessage(lastAssistant) : null,
        },
        providerTrace: trace.map((entry) => ({ requestCount: entry.requestCount, kind: entry.kind, hasToolResult: entry.hasToolResult, toolPresent: entry.toolPresent, messageRoles: (entry.messages ?? []).map((message) => message?.role ?? null) })),
      }
    } else {
      const reason = result.error ? `host spawn error: ${result.error.message}`
        : result.timedOut ? `host timed out after ${timeout}ms (status=${result.status}, signal=${result.signal})`
        : result.signal ? `host killed by ${result.signal}`
        : !fs.existsSync(hostBinary) ? `host binary missing: ${hostBinary}`
        : `no context event contained a tool-result (status=${result.status}, contextEvents=${capture.length}, providerRequests=${trace.length})`
      report = {
        verdict: "TOOL_TERMINAL_TURN=not_reproduced",
        reason,
        host,
        captured: { contextEvents: capture.length, eventsWithToolResult: 0, messageShapes: capture.map((entry) => (entry.messages ?? []).map((message) => ({ role: message?.role ?? null, parts: partsOf(message).map((part) => part?.type ?? null) }))) },
        providerTrace: trace.map((entry) => ({ requestCount: entry.requestCount, kind: entry.kind, hasToolResult: entry.hasToolResult, toolPresent: entry.toolPresent })),
        diagnostics: { stderrTail: typeof result.stderr === "string" ? result.stderr.slice(-2000) : "", stdoutTail: typeof result.stdout === "string" ? result.stdout.slice(-2000) : "" },
      }
      failure = new Error(reason)
    }
    console.log(JSON.stringify(report, null, 2))
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error))
    report = { verdict: "TOOL_TERMINAL_TURN=not_reproduced", reason: failure.message }
    console.log(JSON.stringify(report, null, 2))
  } finally {
    try { if (fixture) fixture.server.close() } catch { /* already closed */ }
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
  if (failure) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
})

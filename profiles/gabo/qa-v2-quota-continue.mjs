#!/usr/bin/env node
/**
 * N56 measurement: the quota fallback continue loop, through the real plugin
 * `setup()` and the deterministic event feed inside a disposable V2 sandbox.
 *
 * Live host QA (`opencode/differential-oracle/qa-v2-differential-live.mjs:91-106`)
 * cannot activate `session.error` from the headless API because
 * `/api/session/{id}/prompt` does not run a provider turn, so the reactive
 * fallback + continue mechanism cannot be observed through that surface. This
 * isolated runtime QA drives the same real event loop directly and records:
 *   - exactly six literal `continue` prompts for six quota failures on one
 *     session, with no seventh prompt after the limit;
 *   - one continue for a duplicate `session.error` + `session.execution.failed`
 *     pair describing the same failure;
 *   - a visible synthetic stop notice when the limit is reached.
 *
 * Runs itself inside a disposable isolated environment (never the real HOME).
 */
import childProcess from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { buildIsolatedV2Env } from "./isolated-v2-env.mjs"

const SELF_URL = fileURLToPath(import.meta.url)

function createEventFeed() {
  const queue = []
  let notify
  let onConsumed
  let abortSignal
  const events = {
    async *[Symbol.asyncIterator]() {
      while (!abortSignal?.aborted) {
        while (queue.length === 0) {
          if (abortSignal?.aborted) return
          await new Promise((resolve) => {
            notify = resolve
            abortSignal?.addEventListener("abort", resolve, { once: true })
          })
        }
        if (abortSignal?.aborted) return
        yield queue.shift()
        const consumed = onConsumed
        onConsumed = undefined
        consumed?.()
      }
    },
  }
  return {
    subscribe: ({ signal } = {}) => {
      abortSignal = signal
      return events
    },
    push(event) {
      queue.push(event)
      const resolve = notify
      notify = undefined
      resolve?.()
    },
    consumed() {
      return new Promise((resolve) => { onConsumed = resolve })
    },
  }
}

async function pushAndAwait(feed, event, label) {
  const consumed = feed.consumed()
  feed.push(event)
  await Promise.race([
    consumed,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 3000)),
  ])
}

async function inner() {
  const sandboxHome = process.env.HOME
  const directory = path.join(sandboxHome, "project")
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const omoDir = path.join(sandboxHome, ".omo")
  fs.mkdirSync(omoDir, { recursive: true, mode: 0o700 })
  const rungs = Array.from({ length: 7 }, (_, index) => `openai/quota-rung-${index + 1}`)
  fs.writeFileSync(
    path.join(omoDir, "omo.jsonc"),
    `${JSON.stringify({
      agents: {
        explore: {
          model: "opencode-go/grok-4.7",
          fallback_models: rungs,
        },
      },
    }, null, 2)}\n`,
    { mode: 0o600 },
  )

  const promptCalls = []
  const switchCalls = []
  const syntheticCalls = []
  const feed = createEventFeed()
  let requestHook
  const models = [
    { providerID: "opencode-go", id: "grok-4.7", enabled: true },
    ...rungs.map((selector, index) => ({
      providerID: "openai",
      id: `quota-rung-${index + 1}`,
      enabled: true,
    })),
  ]
  const context = {
    location: { directory },
    storage: (() => {
      const map = new Map()
      return {
        get: async (key) => map.get(key),
        set: async (key, value) => { map.set(key, value) },
        remove: async (key) => { map.delete(key) },
        scan: async () => ({ entries: [] }),
      }
    })(),
    config: {},
    agent: {
      list: async () => ({ data: [{ id: "explore", name: "explore", mode: "subagent" }] }),
      transform: async () => ({ dispose() {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: models }) },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async (name, handler) => {
        if (name === "model.request") requestHook = handler
        return { dispose() {} }
      },
      get: async ({ sessionID }) => ({ data: { id: sessionID } }),
      create: async () => ({ data: { id: "ses_quota_qa_child" } }),
      prompt: async (input) => {
        promptCalls.push(input)
        return { data: {} }
      },
      synthetic: async (input) => {
        syntheticCalls.push(input)
        return { data: {} }
      },
      wait: async () => {},
      switchModel: async (input) => {
        switchCalls.push(input)
        return { data: {} }
      },
    },
    tool: { transform: async (callback) => { callback({ add() {} }); return { dispose() {} } } },
  }

  const module = await import(pathToFileURL(path.join(path.dirname(SELF_URL), "opencode/rigel-v2-native.mjs")).href)
  const dispose = await module.default.setup(context)
  try {
    if (typeof requestHook !== "function") {
      return "QUOTA_CONTINUE=FAIL\nreason=model.request hook was not registered"
    }
    const seed = async (sessionID) => {
      await requestHook({
        sessionID,
        agent: "explore",
        model: { providerID: "opencode-go", modelID: "grok-4.7" },
        request: new Request("https://example.invalid/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "grok-4.7", messages: [{ role: "user", content: "work" }] }),
        }),
      })
    }
    const quotaError = { name: "QuotaExceededError", message: "quota exceeded" }

    await seed("ses_quota_qa")
    for (let index = 0; index < 8; index += 1) {
      await pushAndAwait(
        feed,
        { type: "session.error", data: { sessionID: "ses_quota_qa", error: quotaError } },
        `quota error ${index + 1}`,
      )
    }
    const continues = promptCalls.filter((call) => call?.sessionID === "ses_quota_qa" && call?.text === "continue")
    const switches = switchCalls.filter((call) => call?.sessionID === "ses_quota_qa")
    const notices = syntheticCalls.filter((call) => call?.sessionID === "ses_quota_qa")

    await seed("ses_quota_qa_dedupe")
    await pushAndAwait(
      feed,
      { type: "session.error", data: { sessionID: "ses_quota_qa_dedupe", error: quotaError } },
      "dedupe session.error",
    )
    await pushAndAwait(
      feed,
      { type: "session.execution.failed", data: { sessionID: "ses_quota_qa_dedupe" } },
      "dedupe session.execution.failed",
    )
    const dedupeContinues = promptCalls.filter((call) => call?.sessionID === "ses_quota_qa_dedupe" && call?.text === "continue")
    const dedupeSwitches = switchCalls.filter((call) => call?.sessionID === "ses_quota_qa_dedupe")

    const passed = continues.length === 6
      && continues.every((call) => call.resume === true)
      && switches.length === 6
      && notices.length === 1
      && dedupeContinues.length === 1
      && dedupeSwitches.length === 1
    const detail = [
      `continues=${continues.length}`,
      `switches=${switches.length}`,
      `synthetic_notices=${notices.length}`,
      `dedupe_continues=${dedupeContinues.length}`,
      `dedupe_switches=${dedupeSwitches.length}`,
    ].join("; ")
    return `${passed ? "QUOTA_CONTINUE=PASS" : "QUOTA_CONTINUE=FAIL"}\ndetail=${detail}`
  } finally {
    await dispose()
  }
}

function outer() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-quota-continue-qa-"))
  try {
    for (const dir of ["home", "config", "data", "state", "cache", "goal-state"]) {
      fs.mkdirSync(path.join(sandbox, dir), { recursive: true, mode: 0o700 })
    }
    const env = buildIsolatedV2Env({ sandbox })
    const child = childProcess.spawnSync(process.execPath, [SELF_URL, "--inner"], {
      cwd: sandbox,
      env,
      encoding: "utf8",
      timeout: 60_000,
    })
    const stdout = child.stdout ?? ""
    const stderr = child.stderr ?? ""
    process.stdout.write(stdout)
    if (!stdout.includes("QUOTA_CONTINUE=")) {
      process.stdout.write(`QUOTA_CONTINUE=FAIL\nreason=inner measurement produced no verdict\nexit=${child.status}\n${stderr.slice(-1000)}\n`)
    }
    return stdout.includes("QUOTA_CONTINUE=PASS") ? 0 : 1
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

if (process.argv.includes("--inner")) {
  inner()
    .then((output) => {
      process.stdout.write(`${output}\n`)
      process.exit(output.includes("QUOTA_CONTINUE=PASS") ? 0 : 1)
    })
    .catch((error) => {
      process.stdout.write(`QUOTA_CONTINUE=FAIL\nreason=${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    })
} else {
  process.exit(outer())
}

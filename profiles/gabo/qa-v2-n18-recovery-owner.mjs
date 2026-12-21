#!/usr/bin/env node
/**
 * N18 measurement: does a single child failure event have TWO recovery owners?
 *
 * Delivers ONE `session.execution.failed` for a background child through the
 * real V2 event channel and records two observables for the SAME event:
 *   (a) whether `applyReactiveFallback` advanced the `sessionFallback` attempt
 *       counter (observed through its real console line `attempts=N/M` and the
 *       `session.switchModel` call it makes);
 *   (b) whether `backgroundManager.handleChildFailure` requested a relaunch
 *       (observed as a new `session.create` after the failure event).
 *
 * Prints `DOUBLE_OWNER=YES` or `DOUBLE_OWNER=NO` with the detail and exits.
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
      return new Promise((resolve) => {
        onConsumed = resolve
      })
    },
  }
}

async function inner() {
  const sandboxHome = process.env.HOME
  const directory = path.join(sandboxHome, "project")
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const omoDir = path.join(sandboxHome, ".omo")
  fs.mkdirSync(omoDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(
    path.join(omoDir, "omo.jsonc"),
    `${JSON.stringify({
      agents: {
        explore: {
          model: "openai/gpt-6-astra",
          fallback_models: [{ providers: ["deepseek"], model: "deepseek-flash" }],
        },
      },
    }, null, 2)}\n`,
    { mode: 0o600 },
  )

  const logs = []
  const originalError = console.error
  console.error = (...args) => {
    logs.push(args.map((value) => (typeof value === "string" ? value : String(value))).join(" "))
  }

  const created = []
  const switched = []
  const prompts = []
  const feed = createEventFeed()
  let definition
  let nextChild = 0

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
    model: {
      list: async () => ({
        data: [
          { providerID: "openai", id: "gpt-6-astra", enabled: true },
          { providerID: "deepseek", id: "deepseek-flash", enabled: true },
        ],
      }),
    },
    event: { subscribe: feed.subscribe },
    session: {
      hook: async () => ({ dispose() {} }),
      get: async ({ sessionID }) => ({ data: { id: sessionID } }),
      create: async (input) => {
        nextChild += 1
        const id = `ses_child_${nextChild}`
        created.push({ id, input })
        return { data: { id } }
      },
      prompt: async (input) => {
        prompts.push(input)
        return { data: {} }
      },
      wait: async () => {},
      context: async () => [{ type: "assistant", error: { name: "RateLimitError", message: "rate limit" } }],
      switchModel: async (input) => {
        switched.push(input)
        return { data: {} }
      },
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (value) => { if (value?.name === "rigel_task") definition = value } })
        return { dispose() {} }
      },
    },
  }

  try {
    const module = await import(pathToFileURL(path.join(path.dirname(SELF_URL), "opencode/rigel-v2-native.mjs")).href)
    const dispose = await module.default.setup(context)
    if (typeof definition?.execute !== "function") {
      return "DOUBLE_OWNER=NO\nreason=rigel_task tool was not registered; cannot admit a background child"
    }

    await definition.execute(
      { subagent_type: "explore", prompt: "Measure N18 recovery ownership.", run_in_background: true },
      { sessionID: "ses_parent" },
    )
    const childID = created[0]?.id
    if (!childID) {
      return "DOUBLE_OWNER=NO\nreason=background child was not created; cannot deliver a child failure"
    }

    const createdBefore = created.length
    const switchedBefore = switched.length
    const consumed = feed.consumed()
    feed.push({ type: "session.execution.failed", data: { sessionID: childID } })
    await Promise.race([consumed, new Promise((resolve) => setTimeout(resolve, 3000))])
    // Let an async relaunch admission/create settle before observing.
    const deadline = Date.now() + 1500
    while (created.length === createdBefore && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    const reactiveLogs = logs.filter((line) => line.includes("Native V2 reactive model fallback") && line.includes(`session=${childID}`))
    const attempts = reactiveLogs
      .map((line) => /attempts=(\d+)\/(\d+)/.exec(line))
      .filter(Boolean)
      .map((match) => ({ attempts: Number(match[1]), chain: Number(match[2]) }))
    const reactiveAdvanced = attempts.some((entry) => entry.attempts >= 1) || switched.length > switchedBefore
    const relaunched = created.slice(createdBefore).map((entry) => entry.id)

    const detail = [
      `child=${childID}`,
      `reactive_attempts=${attempts.map((entry) => `${entry.attempts}/${entry.chain}`).join(",") || "none"}`,
      `switchModel_calls=${switched.length - switchedBefore}`,
      `relaunch_sessions=${relaunched.join(",") || "none"}`,
      `reactive_log=${reactiveLogs[0] ?? "none"}`,
      `handoff_or_relaunch_log=${logs.find((line) => line.includes("background handoff") || line.includes("background handoff failed")) ?? "none"}`,
    ].join("; ")

    const doubleOwner = reactiveAdvanced && relaunched.length > 0
    await dispose()
    return `${doubleOwner ? "DOUBLE_OWNER=YES" : "DOUBLE_OWNER=NO"}\ndetail=${detail}`
  } finally {
    console.error = originalError
  }
}

function outer() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-n18-owner-"))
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
    if (!stdout.includes("DOUBLE_OWNER=")) {
      process.stdout.write(`DOUBLE_OWNER=NO\nreason=inner measurement produced no verdict\nexit=${child.status}\n${stderr.slice(-1000)}\n`)
    }
    return stdout.includes("DOUBLE_OWNER=YES") ? 0 : 0
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

if (process.argv.includes("--inner")) {
  inner()
    .then((output) => {
      process.stdout.write(`${output}\n`)
      process.exit(0)
    })
    .catch((error) => {
      process.stdout.write(`DOUBLE_OWNER=NO\nreason=${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(0)
    })
} else {
  process.exit(outer())
}

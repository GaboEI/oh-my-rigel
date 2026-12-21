#!/usr/bin/env node
/**
 * Runs one command inside a disposable sandbox whose HOME, XDG directories,
 * and Rigel state root all come from `isolated-v2-env.mjs`.
 *
 * Usage: node profiles/gabo/run-isolated-command.mjs -- <command> [args...]
 *
 * The sandbox environment exports `RIGEL_SANDBOX_ROOT=<sandbox>` so a nested
 * checker can prove the same boundary. After the child exits, the sandbox is
 * removed and this process exits with the child's own status code.
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { assertIsolatedV2Env, buildIsolatedV2Env } from "./isolated-v2-env.mjs"

const separator = process.argv.indexOf("--")
const commandArgs = separator === -1 ? [] : process.argv.slice(separator + 1)
if (commandArgs.length === 0) {
  console.error("Usage: node profiles/gabo/run-isolated-command.mjs -- <command> [args...]")
  process.exit(2)
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-isolated-command-"))
let status = 1
try {
  fs.mkdirSync(path.join(sandbox, "home"), { recursive: true, mode: 0o700 })
  const env = buildIsolatedV2Env({ sandbox, extra: { RIGEL_SANDBOX_ROOT: sandbox } })
  assertIsolatedV2Env(env, { sandbox, rigelStateRoot: env.RIGEL_V2_USER_ROOT })
  process.stdout.write("ISOLATION=verified\n")
  const [command, ...args] = commandArgs
  const result = spawnSync(command, args, { env, cwd: process.cwd(), stdio: "inherit" })
  if (result.error) {
    process.stderr.write(`isolated command could not start: ${result.error.message}\n`)
  }
  status = result.status ?? 1
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  status = 1
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true })
}
process.exit(status)

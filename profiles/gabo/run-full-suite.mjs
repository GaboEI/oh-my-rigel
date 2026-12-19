#!/usr/bin/env node
/**
 * Run the whole profile test suite in a disposable, isolated environment.
 *
 * The installer tests spawn `node` through mise shims. With the real HOME they
 * read ~/.config/mise/config.toml, which is not trusted in CI/dev shells, and
 * fail for environmental reasons unrelated to the code under test. Building the
 * env with isolated-v2-env.mjs strips HOME/XDG/OPENCODE_* state from the host
 * and gives every spawned process a sandbox root.
 *
 * Usage: node profiles/gabo/run-full-suite.mjs [timeoutMs]
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildIsolatedV2Env } from "./isolated-v2-env.mjs"

const profileRoot = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(profileRoot, "..", "..")
const timeout = process.argv[2] ?? "20000"
const sandbox = mkdtempSync(join(tmpdir(), "rigel-full-suite-"))

try {
  const env = buildIsolatedV2Env({ sandbox })
  const result = spawnSync("bun", ["test", "--timeout", timeout, "profiles/gabo"], {
    cwd: repoRoot,
    env,
    stdio: "inherit",
  })
  process.exitCode = result.status ?? 1
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

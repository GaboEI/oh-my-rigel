/**
 * Module contract for the Rigel V2 CLI `get-local-version` command: drives the
 * real `run(argv, io)` with a captured io and a temp repo whose package.json
 * pins the running version. P01/C2: current-only, zero remote fetches, no
 * parent package/registry surface.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { getLocalVersionCommand } from "./get-local-version.mjs"

const created = []
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length > 0) rmSync(created.pop(), { recursive: true, force: true })
})

function repoWithVersion(version) {
  const root = tempDir("rigel-version-repo-")
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "oh-my-opencode", version }))
  return root
}

function makeIo({ version = "1.0.0-beta.0", env = {}, repo, fetch } = {}) {
  const out = []
  const err = []
  const calls = []
  const io = {
    stdout: { write: (chunk) => out.push(String(chunk)) },
    stderr: { write: (chunk) => err.push(String(chunk)) },
    env: { RIGEL_V2_REPO_ROOT: repo ?? repoWithVersion(version), ...env },
    cwd: process.cwd(),
    spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    fetch: fetch ?? (async (url, options) => {
      calls.push({ url, options })
      return { ok: true, status: 200, json: async () => ({ latest: "9.9.9" }) }
    }),
    text: () => out.join(""),
    errors: () => err.join(""),
    calls,
  }
  return io
}

describe("#given the get-local-version command", () => {
  test("#when run with product defaults #then it reports the current version only with zero fetches", async () => {
    const io = makeIo({ version: "1.0.0-beta.0" })
    expect(await getLocalVersionCommand.run([], io)).toBe(0)
    expect(io.calls).toHaveLength(0)
    expect(io.text()).toBe("oh-my-rigel 1.0.0-beta.0\n")

    const jsonIo = makeIo({ version: "1.0.0-beta.0" })
    expect(await getLocalVersionCommand.run(["--json"], jsonIo)).toBe(0)
    expect(jsonIo.calls).toHaveLength(0)
    expect(JSON.parse(jsonIo.text())).toEqual({
      currentVersion: "1.0.0-beta.0",
      channel: "beta",
      status: "current",
    })
  })

  test("#when parent package env or registry flags are present #then they are ignored and no fetch happens", async () => {
    const io = makeIo({
      version: "1.0.0-beta.0",
      env: {
        RIGEL_UPDATE_PACKAGE: "oh-my-openagent",
        RIGEL_UPDATE_REGISTRY_URL: "https://registry.npmjs.org/-/package/oh-my-openagent/dist-tags",
      },
    })
    expect(await getLocalVersionCommand.run(["--registry", "https://evil.test/dist-tags", "--json"], io)).toBe(0)
    expect(io.calls).toHaveLength(0)
    expect(JSON.parse(io.text())).toEqual({
      currentVersion: "1.0.0-beta.0",
      channel: "beta",
      status: "current",
    })
  })

  test("#when run without an injected fetch #then the current report still succeeds with exit 0", async () => {
    const io = makeIo({ version: "1.0.0-beta.0" })
    delete io.fetch
    expect(await getLocalVersionCommand.run(["--json"], io)).toBe(0)
    expect(JSON.parse(io.text())).toMatchObject({ currentVersion: "1.0.0-beta.0", status: "current" })
  })

  test("#when package.json version is missing #then status is unknown and exit is 1", async () => {
    const root = tempDir("rigel-version-missing-")
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "oh-my-opencode" }))
    const io = makeIo({ repo: root })
    expect(await getLocalVersionCommand.run(["--json"], io)).toBe(1)
    expect(io.calls).toHaveLength(0)
    expect(JSON.parse(io.text())).toMatchObject({
      currentVersion: "0.0.0",
      status: "unknown",
    })
  })

  test("#when package.json cannot be read #then status is unknown and exit is 1", async () => {
    const root = tempDir("rigel-version-noread-")
    const io = makeIo({ repo: root })
    expect(await getLocalVersionCommand.run(["--json"], io)).toBe(1)
    expect(io.calls).toHaveLength(0)
    expect(JSON.parse(io.text())).toMatchObject({ status: "unknown" })
  })
})

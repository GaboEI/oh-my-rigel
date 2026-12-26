#!/usr/bin/env node
/**
 * Non-lab executable gates for C1–C3 baseline wiring.
 * Exit 0 only when all checks pass. Never SKIP.
 *
 * Usage: node profiles/gabo/qa-c1-c3-version-and-checker-gates.mjs
 */
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const failures = []
function expect(name, cond, detail = "") {
  if (!cond) failures.push(`${name}${detail ? `: ${detail}` : ""}`)
}

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
expect("root.version", pkg.version === "1.0.0-beta.0", String(pkg.version))
expect("root.name", pkg.name === "oh-my-opencode", String(pkg.name))

const seal = JSON.parse(readFileSync(path.join(root, "web/data/seal.json"), "utf8"))
expect("seal.productVersion", seal.productVersion === "1.0.0-beta.0", String(seal.productVersion))

for (const [name, ver] of Object.entries(pkg.optionalDependencies || {})) {
  if (String(name).startsWith("oh-my-opencode-")) {
    expect(`optionalDeps.${name}`, ver === "1.0.0-beta.0", String(ver))
  }
}

function walkPackageJson(dir, out = []) {
  let entries = []
  try { entries = readdirSync(dir) } catch { return out }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue
    const full = path.join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) walkPackageJson(full, out)
    else if (name === "package.json") out.push(full)
  }
  return out
}

const productRoots = [
  path.join(root, "packages/oh-my-opencode-darwin-arm64"),
  path.join(root, "packages/oh-my-opencode-darwin-x64"),
  path.join(root, "packages/oh-my-opencode-darwin-x64-baseline"),
  path.join(root, "packages/oh-my-opencode-linux-arm64"),
  path.join(root, "packages/oh-my-opencode-linux-arm64-musl"),
  path.join(root, "packages/oh-my-opencode-linux-x64"),
  path.join(root, "packages/oh-my-opencode-linux-x64-baseline"),
  path.join(root, "packages/oh-my-opencode-linux-x64-musl"),
  path.join(root, "packages/oh-my-opencode-linux-x64-musl-baseline"),
  path.join(root, "packages/oh-my-opencode-windows-arm64"),
  path.join(root, "packages/oh-my-opencode-windows-x64"),
  path.join(root, "packages/oh-my-opencode-windows-x64-baseline"),
  path.join(root, "packages/omo-native"),
  path.join(root, "packages/omo-codex"),
  path.join(root, "packages/omo-senpi"),
]

for (const dir of productRoots) {
  const pj = path.join(dir, "package.json")
  try {
    const v = JSON.parse(readFileSync(pj, "utf8")).version
    expect(`pkg.version:${path.relative(root, pj)}`, v === "1.0.0-beta.0", String(v))
  } catch (error) {
    expect(`pkg.readable:${path.relative(root, pj)}`, false, String(error))
  }
}


// Lockfiles that pin workspace product versions must match 1.0.0-beta.0
const lockfiles = [
  path.join(root, "bun.lock"),
  path.join(root, "packages/omo-codex/plugin/package-lock.json"),
]
for (const file of lockfiles) {
  const text = readFileSync(file, "utf8")
  expect(`lockfile-no-5.1.10:${path.relative(root, file)}`, !text.includes("5.1.10"), "still contains 5.1.10")
  expect(`lockfile-has-beta:${path.relative(root, file)}`, text.includes("1.0.0-beta.0"), "missing 1.0.0-beta.0")
}

// No leftover product pin 5.1.10 on intended consumers (root + platforms + omo tops)
const pinFiles = [
  path.join(root, "package.json"),
  ...productRoots.map((d) => path.join(d, "package.json")),
]
for (const file of pinFiles) {
  const text = readFileSync(file, "utf8")
  expect(`no-5.1.10-pin:${path.relative(root, file)}`, !/"version"\s*:\s*"5\.1\.10"/.test(text) && !text.includes('"5.1.10"'), "still contains 5.1.10")
}

// Checker: product construction path → zero fetches, empty notice
const { createNativeUpdateChecker } = await import(pathToFileURL(path.join(root, "profiles/gabo/opencode/rigel-v2-native-update-checker.mjs")).href)
let fetches = 0
const checker = createNativeUpdateChecker({
  fetchImpl: async () => {
    fetches += 1
    return { ok: true, json: async () => ({ latest: "9.9.9" }) }
  },
  currentVersion: "1.0.0-beta.0",
  registryUrl: undefined,
  packageName: undefined,
})
await checker.refresh()
expect("checker.zeroFetches", fetches === 0, String(fetches))
expect("checker.emptyNotice", checker.getNotice() === "", JSON.stringify(checker.getNotice()))

// CLI get-local-version current-only (source module; non-lab)
const { getLocalVersionCommand } = await import(pathToFileURL(path.join(root, "profiles/gabo/cli/commands/get-local-version.mjs")).href)
let cliFetches = 0
const out = []
const code = await getLocalVersionCommand.run(["--registry", "http://127.0.0.1:9", "--json"], {
  env: {
    RIGEL_V2_REPO_ROOT: root,
    RIGEL_UPDATE_REGISTRY_URL: "https://registry.npmjs.org/-/package/oh-my-openagent/dist-tags",
    RIGEL_UPDATE_PACKAGE: "oh-my-openagent",
  },
  fetch: async () => {
    cliFetches += 1
    throw new Error("network should not run")
  },
  stdout: { write: (s) => out.push(String(s)) },
  stderr: { write: () => {} },
})
const payload = JSON.parse(out.join("") || "{}")
expect("cli.exit0", code === 0, String(code))
expect("cli.zeroFetches", cliFetches === 0, String(cliFetches))
expect("cli.statusCurrent", payload.status === "current", JSON.stringify(payload.status))
expect("cli.version", payload.currentVersion === "1.0.0-beta.0", String(payload.currentVersion))
expect("cli.noLatest", !("latestVersion" in payload), JSON.stringify(payload))
expect("cli.noUpToDate", !("isUpToDate" in payload), JSON.stringify(payload))

if (failures.length) {
  console.error(JSON.stringify({ ok: false, failures }, null, 2))
  process.exit(1)
}
console.log(JSON.stringify({ ok: true, version: "1.0.0-beta.0", checks: "c1-c3-version-and-checker-gates" }, null, 2))

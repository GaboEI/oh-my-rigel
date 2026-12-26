// Rigel V2 CLI `get-local-version`.
//
// C2 / P01: reports the running Rigel V2 product version only. No network,
// no registry URL, no parent package comparison. Rigel updates via own repo /
// rigel-update; this command never classifies outdated-vs-published.
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { extractChannel } from "../../opencode/rigel-v2-native-update-core.mjs"
import { parseArgs, writeJson } from "../rigel-v2-cli-io.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..")
const PRODUCT_NAME = "oh-my-rigel"

function resolveRepoRoot(io) {
  const injected = io?.env?.RIGEL_V2_REPO_ROOT
  if (typeof injected === "string" && injected) return injected
  return process.env.RIGEL_V2_REPO_ROOT ?? REPO_ROOT
}

/** Read `version` from the repository package.json; a read failure is not a crash. */
function readCurrentVersion(io) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(resolveRepoRoot(io), "package.json"), "utf8"))
    return typeof pkg.version === "string" && pkg.version ? pkg.version : null
  } catch {
    return null
  }
}

function isKnownVersion(version) {
  return typeof version === "string" && version.length > 0
}

function render(io, result, json) {
  if (json) {
    writeJson(io, result)
    return
  }
  io.stdout.write(`${PRODUCT_NAME} ${result.currentVersion}\n`)
}

export const getLocalVersionCommand = {
  name: "get-local-version",
  summary: "Report the running Rigel V2 product version (current-only; no remote comparison)",
  usage: "rigel-v2 get-local-version [--json]",
  async run(argv, io) {
    const { options } = parseArgs(argv)
    const json = options.json === true
    const version = readCurrentVersion(io)
    const currentVersion = version ?? "0.0.0"
    const currentKnown = isKnownVersion(version)
    const channel = extractChannel(version ?? "")
    const result = {
      currentVersion,
      channel,
      status: currentKnown ? "current" : "unknown",
    }

    render(io, result, json)
    return currentKnown ? 0 : 1
  },
}

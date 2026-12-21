/**
 * Oh My Rigel companion CLI plugin: the single `./tui` entrypoint.
 *
 * OpenCode V2 loads CLI plugins from `cli.json` by resolving the configured
 * package's `./tui` export. The fork has several independent CLI surfaces, so
 * this module composes them behind one `{ id, setup(context) }` definition
 * instead of asking the host to load several entries (the current deployment
 * resolves exactly one `tui.js`).
 *
 * Composition order and each surface's own gate:
 *   - host-native notification          authoritative; never duplicated by this companion.
 *   - `oh-my-rigel.legacy-plugin-notice` legacy plugin-name detection + toast; default-on.
 *   - `oh-my-rigel.task-toast`          task progress/completion toasts; default-on.
 *   - `oh-my-rigel.btw`                 the /btw side-session picker; default-on.
 *   - `oh-my-rigel.panel`               the read-only sidebar panel; headless self-skip.
 *
 * A surface that throws during `setup` is logged and skipped; a surface that
 * returns a disposer has it run on plugin dispose in reverse order. A headless
 * host (no renderer) makes the UI surfaces self-skip, so the aggregate setup is
 * still side-effect-free there.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import manifest from "./rigel-v2-native-agent-manifest.mjs"
import { buildRoster } from "./rigel-v2-panel-model.mjs"
import { parseJsoncText, readLiveAgentOverridesSource } from "./rigel-v2-native-config.mjs"
import { resolveProfileContext } from "./rigel-v2-native-profile.mjs"
import { createLegacyNoticeCliSurface } from "./rigel-v2-native-cli-legacy-notice.mjs"
import { createTaskToastCliSurface } from "./rigel-v2-native-cli-task-toast.mjs"
import { createBtwCliSurface } from "./rigel-v2-native-cli-btw.mjs"
import { createPanelSurface } from "./rigel-v2-panel-surface.mjs"

export const CLI_PLUGIN_ID = "oh-my-rigel.cli"

/**
 * Judge is not an `omo.jsonc` agent entry; it inherits OpenCode's default model.
 * `opencode.json` starts with a `$schema` URL, so the reader must parse strict
 * JSON first and only strip comments when strict parsing fails: a naive `//`
 * strip corrupts every URL in the file and the whole read degrades to
 * `undefined`, which rendered Judge as `-`.
 *
 * The config directory follows the host, not this profile: OpenCode resolves its
 * own config under `$XDG_CONFIG_HOME/opencode` when that variable names a
 * directory, so a hardcoded `~/.config/opencode` read the wrong file in every
 * isolated run and rendered Judge as `-`. The environment is an injected
 * parameter so a test never has to mutate `process.env`.
 */
export function readDefaultModel(options = {}) {
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const xdgConfigHome = typeof env?.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : ""
  const directory = xdgConfigHome.length > 0 ? join(xdgConfigHome, "opencode") : join(home, ".config", "opencode")
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    try {
      const value = parseJsoncText(readFileSync(join(directory, name), "utf8"))
      if (typeof value?.model === "string" && value.model.length > 0) return value.model
    } catch {
      // The next canonical V2 config filename is the only fallback.
    }
  }
  return undefined
}

function readPrincipalColors(context) {
  try {
    const location = context?.location ?? context?.data?.location?.default?.()
    const raw = context?.data?.location?.agent?.list?.(location)
    const entries = Array.isArray(raw) ? raw : raw?.data
    if (!Array.isArray(entries)) return undefined
    return Object.fromEntries(
      entries
        .filter((entry) => typeof entry?.color === "string")
        .map((entry) => [entry.name ?? entry.id, entry.color]),
    )
  } catch {
    return undefined
  }
}

/**
 * Decision 12: read the live user roster once during setup, not during render.
 * Decision 13: Judge is filled from OpenCode's default model because it is not
 * an `omo.jsonc` agent entry. The install manifest is consulted only for the
 * profile name via the startup profile context, never for models.
 */
function readPanelRoster(context, override, profileContext) {
  if (override) return override
  try {
    const source = readLiveAgentOverridesSource({ home: homedir(), manifest, profileContext })
    return buildRoster({
      agents: source.state === "loaded" ? source.overrides : undefined,
      categories: source.state === "loaded" ? source.categories : undefined,
      judgeModel: readDefaultModel(),
      principalColors: readPrincipalColors(context),
    })
  } catch {
    return buildRoster({ judgeModel: readDefaultModel() })
  }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the composed CLI plugin. `overrides` carries the per-surface test seams
 * (`legacyPluginNotice`, `taskToast`, `btw`, `panel`); the live configuration is
 * read by each surface from `context.options`.
 */
export function createCompanionCliPlugin(overrides = {}) {
  const profileContext = resolveProfileContext({ env: process.env, manifest })
  return {
    id: CLI_PLUGIN_ID,
    setup(context) {
      const roster = readPanelRoster(context, overrides.panel?.roster, profileContext)
      const surfaces = [
        createLegacyNoticeCliSurface(overrides.legacyPluginNotice ?? {}),
        createTaskToastCliSurface(overrides.taskToast ?? {}),
        createBtwCliSurface(overrides.btw ?? {}),
        createPanelSurface({ ...overrides.panel, roster }),
      ]
      const disposers = []
      for (const surface of surfaces) {
        if (!surface || typeof surface.setup !== "function") continue
        try {
          const dispose = surface.setup(context)
          if (typeof dispose === "function") disposers.push(dispose)
        } catch (error) {
          console.error(`[oh-my-rigel] CLI surface ${surface.id ?? "unknown"} setup failed: ${describeError(error)}`)
        }
      }
      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch (error) {
            console.error(`[oh-my-rigel] CLI surface dispose failed: ${describeError(error)}`)
          }
        }
      }
    },
  }
}

export default createCompanionCliPlugin()

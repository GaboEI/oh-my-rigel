import {
  delegateNamedAgent,
  delegateNamedAgentFromClients,
  listCallableAgentsFromClients,
  resolveNamedAgent,
  taskResult,
  resumeDelegatedSession,
  resumeDelegatedSessionFromClients,
  completedChildText,
  backgroundHandoffPrompt,
  isCoordinatorAgent,
  normalizeToolDefinition,
} from "./rigel-v2-native-core.mjs"
import {
  awaitClaim,
  openClaim,
  registerRuntimeFallbackRecoveryOwner,
  settleClaim,
} from "../rigel-v2-recovery-arbitration.mjs"
import {
  categoryTaskPrompt,
  listV2ModelsFromClients,
  mergeCategories,
  normalizeUserChainEntry,
  resolveCategoryFromClients,
} from "./rigel-v2-native-categories.mjs"
import {
  attachModelUnavailableDiagnostic,
  describeChainUnavailable,
  describePinnedModelUnavailable,
} from "./rigel-v2-native-model-error-text.mjs"
import { agentOverrideChain, agentOverrideFor, filterExcludedModelRungs, normalizeAgentOverrideKey, resolveAgentDelegationModel, resolveAuthoritativeAgentOverrides, resolveEffectiveChain, resolveExplicitPinForDelegation } from "./rigel-v2-native-explicit-chain.mjs"
import { allowedProvidersBlockedError, isModelProviderAllowed, modelIdOf, providerOfModel } from "./rigel-v2-native-allowed-providers.mjs"
import { isExcludedModel } from "./rigel-v2-native-excluded-models.mjs"
import { createNativeNoSisyphusGptEnforcement } from "./rigel-v2-native-no-sisyphus-gpt.mjs"
import { isHephaestusAgentId } from "./rigel-v2-native-hephaestus.mjs"
import fs from "node:fs"
import path from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import { createNativeContextHook, createNativeModelRequestHook } from "./rigel-v2-native-prompt.mjs"
import { readSisyphusPromptPlan, SISYPHUS_PROMPT_RECEIPT } from "./rigel-v2-native-sisyphus-prompt.mjs"
import { categoryChain, distributeModels, modelKey, parseModel, resolveFallbackModel } from "./rigel-v2-native-model-chains.mjs"
import { createDirectoryInstructionStore } from "./rigel-v2-directory-instructions.mjs"
import { createNativeToolResultReminders } from "./rigel-v2-native-reminders.mjs"
import { applyNativeRecoveryReminder } from "./rigel-v2-native-recovery.mjs"
import { createNativeRulesInjector } from "./rigel-v2-native-rules.mjs"
import { createNativeWriteExistingFileGuard } from "./rigel-v2-native-write-guard.mjs"
import { createNativeNonInteractiveEnvGuard } from "./rigel-v2-native-noninteractive.mjs"
import { createNativeCommentChecker } from "./rigel-v2-native-comment-checker.mjs"
import { createNativeWebFetchRedirectGuard, updateNativeWebFetchDefinition } from "./rigel-v2-native-webfetch-redirect-guard.mjs"
import { createNativePlanFormatValidator } from "./rigel-v2-native-plan-format-validator.mjs"
import { createNativePrometheusMdOnly } from "./rigel-v2-native-prometheus-md-only.mjs"
import manifest from "./rigel-v2-native-agent-manifest.mjs"
import { checkNativeHostVersion, readLiveAgentOverridesSource, readNativeBundledVersion, readNativeMaxTools, readNativeMcpBuiltinsPolicy, readNativeRepoRoot, readNativeTruncateAllToolOutputs, resolveNativeAllowedProviders, resolveNativeDefaultUltrawork, resolveNativeDisabledLists, resolveNativeEnabledSkills, resolveNativeGates, resolveNativeMcpEnvAllowlist, resolveNativeOpenclaw, resolveNativePreemptiveThreshold } from "./rigel-v2-native-config.mjs"
import { installGoalStatePath } from "./rigel-v2-native-goal-state.mjs"
import { resolveProfileContext } from "./rigel-v2-native-profile.mjs"
import { bakedTaskSystemGate, registerNativeAgents } from "./rigel-v2-native-agents.mjs"
import { applyLiveTaskSystemGlobalTools, createDisabledToolSet, createNativeToolPermissionGate, translateGlobalTools } from "./rigel-v2-native-permissions.mjs"
import { createRuntimeHostSkillSource, registerNativeSkills, selectSkillsForChild, formatSkillInjection } from "./rigel-v2-native-skills.mjs"
import { createSkillMcpManager, createSkillMcpToolDefinition, registerSkillMcpServers } from "./rigel-v2-native-skill-mcp.mjs"
import { createSlashcommandTool } from "./tools/slashcommand.tools.mjs"
import { createGlobGrepTools } from "./tools/glob-grep.tools.mjs"
import { MULTIMODAL_LOOKER_AGENT } from "./tools/look-at.tools.mjs"
import { createNativeToolFamilies } from "./rigel-v2-native-tools.mjs"
import { registerConditionalNativeTools } from "./rigel-v2-native-conditional-tools.mjs"
import { formatGoalResponse, parseGoalCommand } from "./tools/goal.tools.mjs"
import { createV2SessionTodoStore, createTaskTodoSync } from "./tools/session-todo-store.mjs"
import { clearTodoPending, resolveBridgeStateRoot, wrapTodoStoreWithPending } from "./rigel-v2-native-todo-pending.mjs"
import { registerNativeTodoTool } from "./rigel-v2-native-todo-description.mjs"
import { createNativeUpdateChecker } from "./rigel-v2-native-update-checker.mjs"
import { createNativeUpdateState } from "./rigel-v2-native-update-state.mjs"
import { createServerApi } from "./rigel-v2-native-http.mjs"
import { createBtwContextInjector, resolveBtwReceiptPath, writeBtwInjectionReceipt } from "./rigel-v2-native-btw-context.mjs"
import { createHashlineEditTool, createHashlineReadEnhancer } from "./rigel-v2-native-hashline.mjs"
import { createNativeCategorySkillReminder } from "./rigel-v2-native-category-skill-reminder.mjs"
import { resolveInteractiveTerminalBackend } from "./rigel-v2-native-terminal-backend.mjs"
import { createBlockingRuleRunner, runOrderedRules } from "./rigel-v2-native-hook-chain.mjs"
import { createSessionStateRegistry } from "./rigel-v2-native-session-state.mjs"
import { createKeywordState } from "./rigel-v2-keyword-state.mjs"
import { createBackgroundManager } from "./rigel-v2-background-manager.mjs"
import { getStoppedSessionErrorInfo } from "./rigel-v2-background-stopped.mjs"
import {
  QUOTA_CONTINUE_TEXT,
  createQuotaContinueController,
  extractFailureError,
  extractFailureModel,
  quotaStopNoticeText,
  shouldQuotaContinue,
} from "./rigel-v2-quota-continue.mjs"
import { createRestoredChildProbe } from "./rigel-v2-native-background-probe.mjs"
import { writeStopMarker } from "./rigel-v2-background-marker.mjs"
import { createFileBackgroundState, createStorageBackgroundState } from "./rigel-v2-background-state.mjs"
// Single flow-rule import point. `createFlowRules` rebuilds the ordered
// before/after/request collections; the state factories come from their binder
// modules.
import { createFlowRules } from "./rigel-v2-native-flow-rules.mjs"
import { createNativeCompactionContextHook, isCompactionSummaryRequest } from "./rigel-v2-native-compaction-context.mjs"
import { createNativeCompactionTodoPreserver } from "./rigel-v2-native-compaction-todo-preserver.mjs"
import { createNativeCompactionInFlightGate, createNativePreemptiveCompaction, createNativeCompactionIncidentRegistry, readAssistantUsage, resolveNativeContextLimit } from "./rigel-v2-native-preemptive-compaction.mjs"
import { applyPromptAdmission, createImageResizerStep, createStopContinuationState, resolveRequestShape, runRequestSteps } from "./rigel-v2-native-request-steps.mjs"
import { validateAndRepairMessages } from "./rigel-v2-native-message-repair.mjs"
import { createNativeAutoSlashCommandHook } from "./rigel-v2-auto-slash-command-bridge.mjs"
import { OMO_INTERNAL_INITIATOR_MARKER } from "./rigel-v2-keyword-core.mjs"
import { createNativeContextCollector, createNativeContextMessageConsumer } from "./rigel-v2-context-collector.mjs"
import { createNativeClaudeCodeHooks } from "./rigel-v2-claude-code-hooks.mjs"
import { createUlwExecuteCommand } from "./rigel-v2-ulw-execute.mjs"
import { registerBuiltinCommands } from "./rigel-v2-native-builtin-commands.mjs"
import { registerMcpOAuthCommand } from "./rigel-v2-native-mcp-oauth-command.mjs"
import { registerOpenclawStatusCommand } from "./rigel-v2-native-openclaw-status-command.mjs"
import { registerModelsCommand } from "./rigel-v2-native-models-command.mjs"
import { registerSettingCommand } from "./rigel-v2-native-setting-command.mjs"
import { createSettingTool, registerSettingTool } from "./rigel-v2-native-setting-tool.mjs"
import { createTeamModePromptHandler, registerTeamModeCommand, teamCreatePortFromTool, TEAM_MODE_COMMAND_NAME } from "./rigel-v2-native-team-mode-command.mjs"
import { createNativeContextLimitRecovery, createNativeIdleContinuations, createNativeIdleGate } from "./rigel-v2-native-phase4-events.mjs"
import { createNativeTeamEventHandlers } from "./rigel-v2-team-events.mjs"
import { createNativeOpenclaw } from "./rigel-v2-native-openclaw.mjs"
import { createNativeTeamGatingRule, createNativeTeamMailboxInjector, createNativeTeamStatusInjector, createTeamMemberSessionResolver } from "./rigel-v2-team-gating.mjs"
import { createGitWorktreeRunner } from "./rigel-v2-team-worktrees.mjs"
import { createTeamScopeRegistry } from "./rigel-v2-team-scope-registry.mjs"
import { createNativeMonitorStatusInjector } from "./rigel-v2-monitor-status.mjs"
import { registerClaudeCodeMcps } from "./rigel-v2-claude-code-mcp.mjs"
import { registerNativeBuiltinMcps, resolveOpenCodeConfigDir } from "./rigel-v2-native-builtin-mcps.mjs"
import { createNativeToolBeforeRules } from "./rigel-v2-native-tool-before.mjs"
import { createTmuxVizManager } from "./rigel-v2-tmux-viz-manager.mjs"
import { createSessionStatusReader } from "./rigel-v2-tmux-viz-status.mjs"
import { createTmuxVizLogSink } from "./rigel-v2-tmux-viz-log.mjs"
import { resolveNativeTmuxVisualization } from "./rigel-v2-native-config.mjs"
import { createMemberSessionTerminator } from "./rigel-v2-native-session-teardown.mjs"
import { discoverCallerPane, findExecutableOnPath } from "./rigel-v2-tmux-viz-env.mjs"
import { createTmuxVizProjectRegistry, resolveChildProjectDirectory, resolveChildSessionInfo } from "./rigel-v2-tmux-viz-projects.mjs"
import { createTmuxVizRunner } from "./rigel-v2-tmux-viz-runner.mjs"
import { buildAttachAuthEnv } from "./rigel-v2-tmux-viz-layout.mjs"
import { resolveServiceTarget } from "./rigel-v2-service-target.mjs"
// Todo-continuation enforcer. The state port owns the per-session
// progress/stagnation/cooldown bookkeeping, the gate is the pure decision
// predicate, and the prompt module builds the V1 continuation directive whose
// sentinel the V1 runtime recognizes.
import { createNativeTodoContinuationEnforcer } from "./rigel-v2-native-todo-continuation.mjs"
import { createTodoContinuationQa } from "./rigel-v2-native-todo-continuation-qa.mjs"

/**
 * Read the user's category overrides from the V2 setup context. V2 exposes the
 * merged plugin configuration on `context.config`; the shape is the same
 * `pluginConfig.categories` V1 reads (`packages/omo-opencode/src/plugin-handlers/agent-config-assembly.ts`).
 * A missing or malformed value degrades to no overrides so setup never fails
 * closed on a config read.
 */
export function readUserCategories(context) {
  const config = context?.config
  const categories = config?.categories
  if (!categories || typeof categories !== "object" || Array.isArray(categories)) return undefined
  return categories
}

/**
 * Build the `explicitAgentModels` map `resolveProactiveAgentModels` consumes from
 * the merged per-agent override map. Only an explicit `model` marks an agent as
 * pinned (`variant` rides along). The user's ordered `fallback_models` chain is
 * carried through when present, so registration resolves the SAME chain the
 * delegated child walks: a configured-but-unreachable head falls to a reachable
 * rung exactly like the delegation path. A malformed model is still passed
 * through: the resolver runs it through the `Model.Ref` builder and falls back
 * when it cannot form one, so a raw model string never reaches a registered
 * agent.
 */
export function buildExplicitAgentModels(agentOverrides, excludeModels) {
  const explicit = new Map()
  for (const [id, override] of Object.entries(agentOverrides ?? {})) {
    if (!(typeof override?.model === "string" && override.model)) continue
    const entry = {
      model: override.model,
      variant: override.variant,
      ...(Array.isArray(override.fallback_models) ? { fallback_models: [...override.fallback_models] } : {}),
    }
    if (!Array.isArray(excludeModels) || excludeModels.length === 0) {
      explicit.set(id, entry)
      continue
    }
    const chain = agentOverrideChain(entry, excludeModels)
    if (chain.length === 0) continue
    const [head, ...rest] = chain
    const headModel = Array.isArray(head.providers) && head.providers.length > 0
      ? `${head.providers[0]}/${head.model}`
      : head.model
    explicit.set(id, {
      model: headModel,
      ...(head.variant ? { variant: head.variant } : {}),
      ...(rest.length > 0
        ? {
          fallback_models: rest.map((rung) => ({
            ...(Array.isArray(rung.providers) && rung.providers.length > 0 ? { providers: [...rung.providers] } : {}),
            model: rung.model,
            ...(rung.variant ? { variant: rung.variant } : {}),
          })),
        }
        : {}),
    })
  }
  return explicit
}

/**
 * Read the user's keyword-detector overrides from the same merged plugin
 * config. The V1 hook reads `keyword_detector.disabled_keywords` and
 * `keyword_detector.enabled_expansions`; a missing or malformed value degrades
 * to no override so a config read never fails setup closed.
 */
export function readKeywordDetectorConfig(context) {
  const config = context?.config?.keyword_detector
  if (!config || typeof config !== "object" || Array.isArray(config)) return {}
  return {
    disabledKeywords: Array.isArray(config.disabled_keywords) ? config.disabled_keywords : undefined,
    enabledExpansions: Array.isArray(config.enabled_expansions) ? config.enabled_expansions : undefined,
  }
}

/**
 * Build the category roster the orchestrator prompt receives. Each entry
 * carries the name plus the description and caller guidance the resolved
 * category owns, so the roster is selection data rather than a names-only list.
 * The built-in manifest supplies the text; a user override replaces it.
 */
export function buildCategoryRoster(userCategories) {
  const enabled = mergeCategories(userCategories)
  const descriptions = manifest.descriptions ?? {}
  const guidance = manifest.guidance ?? {}
  return Object.entries(enabled).map(([name]) => ({
    name,
    description: userCategories?.[name]?.description ?? descriptions[name],
    callerGuidance: userCategories?.[name]?.caller_guidance ?? guidance[name],
  }))
}

/**
 * Skill-injection integration point for delegated children.
 *
 * The real resolver is Task 14 (`rigel-v2-native-skills.mjs`), which discovers
 * SKILL.md bodies and matches them by name. Resolved skills are injected as
 * `<skill name="...">` blocks via the module's own formatter; names that do not
 * resolve (unknown, disabled, or restricted to another agent) keep the textual
 * fallback notice so the gap is visible and the child can still try to load
 * them itself.
 *
 * `resolveSkill` is `(name) => Promise<{ name, body } | undefined>`.
 */
export async function applyRequestedSkills(prompt, requestedSkills, { resolveSkill } = {}) {
  if (!Array.isArray(requestedSkills) || requestedSkills.length === 0) return prompt
  if (typeof resolveSkill !== "function") {
    // No resolver available: never fake an injected skill, but do not drop the
    // request either. Emit the textual fallback for the whole set.
    const notice = `<rigel-requested-skills>Before working, load these native skills if available: ${requestedSkills.join(", ")}</rigel-requested-skills>`
    return `${prompt}\n\n${notice}`
  }
  const injected = []
  const missing = []
  for (const name of requestedSkills) {
    try {
      const result = await resolveSkill(name)
      if (result && typeof result.body === "string" && result.body.trim()) {
        injected.push({ name: result.name ?? name, body: result.body })
      } else {
        missing.push(name)
      }
    } catch (error) {
      missing.push(name)
      console.error(`[oh-my-rigel] Native V2 skill resolution failed: skill=${name}; ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (missing.length > 0) {
    console.error(`[oh-my-rigel] Native V2 skill injection incomplete; unresolved skills: ${missing.join(", ")}`)
  }
  const injection = formatSkillInjection({ injected, missing })
  return injection ? `${prompt}\n\n${injection}` : prompt
}

// Resolve the durable state root for the MCP guidance receipt. The real service
// surface does not export XDG_STATE_HOME, and a receipt that is never written is
// not durable; fall back to the same profile-kit state path (`$HOME/.local/state`)
// the other receipt writers use (btw-context, cli-sidebar) instead of dropping it.
function resolveMcpGuidanceReceiptRoot() {
  const configured = process.env.XDG_STATE_HOME
  if (typeof configured === "string" && configured.length > 0) return configured
  return path.join(process.env.HOME || homedir(), ".local", "state")
}

function writeStateReceipt(fileName, event, stateRoot = process.env.XDG_STATE_HOME) {
  if (!stateRoot) return
  const directory = path.join(stateRoot, "oh-my-rigel")
  const receipt = path.join(directory, fileName)
  const temporary = `${receipt}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    fs.writeFileSync(temporary, `${JSON.stringify({ recordedAt: new Date().toISOString(), ...event }, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temporary, receipt)
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch (cleanupError) {
      console.error(`[oh-my-rigel] Could not remove incomplete native V2 receipt: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
    }
    console.error(`[oh-my-rigel] Could not record native V2 receipt ${fileName}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// The applied-tuning receipt is the observable for the model tuning the runtime
// actually put on the request. It is written through the same profile-kit state
// root the MCP guidance receipt uses: the service surface does not export
// XDG_STATE_HOME, and a receipt that is never written is not durable. The
// shared `writeStateReceipt` default root is deliberately left untouched, so no
// other receipt seam changes behavior.
function recordAgentTuning(event) {
  writeStateReceipt("agent-tuning-applied.json", event, resolveMcpGuidanceReceiptRoot())
}

function recordConditionalToolRegistration(event) {
  writeStateReceipt("conditional-tools-registered.json", event)
}

function recordNativeToolFamilies(event) {
  writeStateReceipt("native-tool-families-registered.json", event)
}

/**
 * Report one isolated rule failure at a tool-hook boundary. `runOrderedRules`
 * records the failure whether or not this callback runs; the callback exists so
 * a degraded chain is visible in the runtime log instead of being swallowed
 * while the rules after the failure still run.
 */
function reportRuleFailure(phase, failure) {
  const message = failure?.error instanceof Error ? failure.error.message : String(failure?.error)
  console.error(`[oh-my-rigel] Native V2 ${phase} rule failed; chain continues: rule=${failure?.name}; ${message}`)
}

/**
 * Report one skill discovery diagnostic through the runtime log. A blocked
 * project link or an unreadable skill file is reported instead of silently
 * dropping out of the skill inventory; logging must never interrupt setup.
 */
function reportSkillDiagnostic(diagnostic) {
  try {
    const category = typeof diagnostic?.category === "string" && diagnostic.category ? diagnostic.category : "skill"
    const skillPath = typeof diagnostic?.path === "string" && diagnostic.path ? diagnostic.path : "unknown"
    const message = typeof diagnostic?.message === "string" ? diagnostic.message : ""
    console.error(`[oh-my-rigel] Native V2 ${category}: path=${skillPath}${message ? `; ${message}` : ""}`)
  } catch {
    // Diagnostics are best effort and must never break skill discovery.
  }
}

function safeTaskPresentationLine(value, limit = 240) {
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit)
}

function taskCategoryLines(categories) {
  if (!Array.isArray(categories)) return []
  return categories.flatMap((category) => {
    const name = typeof category?.name === "string" ? category.name.trim() : ""
    if (!name) return []
    const description = safeTaskPresentationLine(category?.description, 240)
    const guidance = safeTaskPresentationLine(category?.callerGuidance, 320)
    const details = [description, guidance].filter(Boolean).join(" ")
    return [`- ${JSON.stringify(name)}${details ? `: ${details}` : ""}`]
  })
}

export function createTaskPresentation(categories = []) {
  const categoryLines = taskCategoryLines(categories)
  const categorySection = categoryLines.length > 0
    ? `\n\nEnabled execution categories (choose an exact name from this list):\n${categoryLines.join("\n")}`
    : "\n\nNo execution categories are currently available."
  return `Delegate bounded work through the registered OpenCode V2 agent tool.

Assess the request before acting: keep a small, self-contained task in the current session; delegate a bounded task when independent progress, parallel work, or specialist expertise will improve the result. This tool supports orchestration; the task context determines whether and how to use it.

Use the active V2 agent inventory to choose an exact named specialist, and the enabled category list below to choose an execution lane.

Choose exactly one route for a new child:
- subagent_type: call a named specialist when the work needs that agent's distinct expertise (for example, research, architecture, or independent review).
- category: send an execution task to Sisyphus-Junior using the selected category's configured model and guidance. Choose the category that matches the work; category names are listed below.
- task_id: resume an existing Rigel child; do not combine it with either new-child route.

Never provide both subagent_type and category. The category route and named-specialist route are both supported by this tool.${categorySection}

By default this is foreground work and returns the child's final text. Use run_in_background=true only when the child can make independent progress while you continue; native V2 event delivery returns its final result to the parent. Give every child a bounded task, scope, constraints, and expected evidence.`
}

// V2 accepts a JSON Schema/Standard Schema/Effect codec. A raw V1 Zod shape
// becomes `unknown` to the model, which silently produces V1 argument names.
export function createTaskInput(categories = []) {
  const categoryNames = [...new Set((Array.isArray(categories) ? categories : [])
    .map((category) => typeof category?.name === "string" ? category.name.trim() : "")
    .filter(Boolean))]
  const category = {
    type: "string",
    description: "Choose one exact enabled execution category listed in this tool's description; omit when selecting a named specialist or resuming task_id.",
    ...(categoryNames.length > 0 ? { enum: categoryNames } : {}),
  }
  return {
  type: "object",
  properties: {
    subagent_type: { type: "string", description: "Exact callable agent name; omit when category or task_id is supplied." },
    category,
    task_id: { type: "string", description: "Existing Rigel child session ID to continue; omit for a new child." },
    description: { type: "string", description: "Short task description." },
    prompt: { type: "string", description: "Full task for the child agent." },
    run_in_background: { type: "boolean", description: "Set true only for independent work. Default false waits and returns the child result." },
    cancel: { type: "boolean", description: "Set true with task_id to cancel a queued or running background child instead of delegating. A queued cancel removes it before any child session is created." },
    load_skills: { type: "array", items: { type: "string" }, description: "Skills the child should load before working." },
  },
  required: ["prompt"],
  additionalProperties: false,
  }
}

function taskRouteError(input) {
  const hasCategory = typeof input?.category === "string" && input.category.trim().length > 0
  const hasSubagent = typeof input?.subagent_type === "string" && input.subagent_type.trim().length > 0
  const hasTaskID = typeof input?.task_id === "string" && input.task_id.trim().length > 0
  const routeCount = Number(hasCategory) + Number(hasSubagent) + Number(hasTaskID)
  if (input?.cancel === true) {
    return hasTaskID && !hasCategory && !hasSubagent
      ? undefined
      : "Invalid arguments: cancellation requires task_id and cannot include category or subagent_type."
  }
  if (routeCount === 0) {
    return "Invalid arguments: Must provide either category, subagent_type, or task_id."
  }
  if (routeCount > 1) {
    return "Invalid arguments: Provide exactly one route; do not combine category, subagent_type, and task_id."
  }
  return undefined
}

/** Build the `provider/id` admission key from a model ref object or string. */
function modelKeyString(value) {
  if (typeof value === "string") return value
  if (value && typeof value === "object") {
    const provider = value.providerID ?? value.provider
    const id = value.id ?? value.modelID
    if (typeof provider === "string" && typeof id === "string") return `${provider}/${id}`
    if (typeof id === "string") return id
  }
  return ""
}

/**
 * The honest pre-spawn admission key: the category's resolved model when the
 * category route is taken, else the user's explicit JSON agent model when one is
 * configured. Both are known BEFORE any child session exists, so the child is
 * admitted under its real bucket and is never re-keyed after spawn. An agent
 * with no JSON model yields no key: the manifest is never consulted for models.
 * Exported so the runtime tests pin the derivation without booting the setup
 * closure.
 */
export function preSpawnModelKey(category, agent, agentOverrides, excludeModels, allowedProviders) {
  const hasExclusions = Array.isArray(excludeModels) && excludeModels.length > 0
  const restricted = allowedProviders !== undefined
  if (category?.model) {
    const key = modelKeyString(category.model)
    if ((!hasExclusions || !isExcludedModel(modelSelector(key), excludeModels)) && isModelProviderAllowed(category.model, allowedProviders)) return key
    const fallback = filterExcludedModelRungs(category.fallbackChain, excludeModels, allowedProviders)
    const first = Array.isArray(fallback) ? fallback[0] : undefined
    if (first) {
      return Array.isArray(first.providers) && first.providers.length > 0
        ? `${first.providers[0]}/${first.model}`
        : first.model
    }
  }
  const override = agentOverrideFor(agentOverrides, agent?.id ?? agent?.name)
  if (typeof override?.model === "string" && override.model) {
    if (!hasExclusions && !restricted) return modelKeyString(override.model)
    const chain = agentOverrideChain(override, excludeModels, allowedProviders)
    const head = chain[0]
    if (!head) return ""
    return Array.isArray(head.providers) && head.providers.length > 0
      ? `${head.providers[0]}/${head.model}`
      : head.model
  }
  return ""
}

/** Convert a model ref/string into the normalized `provider/model` matcher selector. */
function modelSelector(value) {
  const key = modelKeyString(value)
  if (!key) return ""
  const parsed = parseModel(key)
  if (parsed?.providerID) return `${parsed.providerID}/${parsed.id}`
  return parsed?.id ?? key
}

/** Convert a resolved model ref into a chain rung for `resolveFallbackModel`. */
function rungFromResolvedModel(model) {
  if (!model || typeof model !== "object") return undefined
  const providerID = model.providerID ?? model.provider
  const id = model.id ?? model.modelID
  if (typeof id !== "string" || !id) return undefined
  return {
    providers: typeof providerID === "string" && providerID ? [providerID] : [],
    model: id,
    ...(typeof model.variant === "string" && model.variant ? { variant: model.variant } : {}),
  }
}

/** Whether a chain rung already represents the resolved model head. */
function rungMatchesResolvedModel(rung, model) {
  if (!rung || typeof rung.model !== "string" || !model || typeof model !== "object") return false
  const id = model.id ?? model.modelID
  if (typeof id !== "string" || rung.model !== id) return false
  const providers = Array.isArray(rung.providers) ? rung.providers : []
  const providerID = model.providerID ?? model.provider
  return providers.length === 0 || typeof providerID !== "string" || providers.includes(providerID)
}

function isModelExcluded(value, excludeModels) {
  return Array.isArray(excludeModels) && excludeModels.length > 0 && isExcludedModel(modelSelector(value), excludeModels)
}

function filterModelInventory(rows, excludeModels) {
  if (!Array.isArray(rows) || !Array.isArray(excludeModels) || excludeModels.length === 0) return rows
  return rows.filter((row) => {
    const key = modelKey(row)
    return key === undefined || !isExcludedModel(key, excludeModels)
  })
}

function filterModelListResult(result, excludeModels) {
  const rows = Array.isArray(result) ? result : result?.data
  if (!Array.isArray(rows)) return result
  const filtered = filterModelInventory(rows, excludeModels)
  return Array.isArray(result) ? filtered : { ...result, data: filtered }
}

/** Wrap a V2 client so category resolution never sees an excluded inventory row. */
function withExcludedModelClient(client, excludeModels) {
  if (!client || !Array.isArray(excludeModels) || excludeModels.length === 0) return client
  const api = client.v2?.model ?? client.model
  if (!api || typeof api.list !== "function") return client
  const wrapped = { ...api, list: async (input) => filterModelListResult(await api.list(input), excludeModels) }
  if (client.v2?.model) {
    return Object.assign(Object.create(client), { v2: { ...client.v2, model: wrapped } })
  }
  return Object.assign(Object.create(client), { model: wrapped })
}

/** The tool result for a background request that was queued instead of started. */
function queuedTaskResult(decision, agentName) {
  return {
    content: `The background task was queued (taskId: ${decision.taskId}; key: ${decision.key}; limit: ${decision.limit}) and will start when a concurrency slot frees. It has NOT been created yet.`,
    metadata: { taskId: decision.taskId, queued: true, key: decision.key, limit: decision.limit, ...(typeof agentName === "string" && agentName ? { agent: agentName } : {}) },
  }
}

function readSessionAgent(result) {
  const agent = result?.data?.agent ?? result?.agent
  if (typeof agent !== "string") return undefined
  const trimmed = agent.trim()
  return trimmed ? trimmed : undefined
}

async function lookupSessionAgent(call, sessionID) {
  try {
    return readSessionAgent(await call())
  } catch (error) {
    console.error(`[oh-my-rigel] Native V2 session agent lookup failed: session=${sessionID}; ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * Resolve the agent that owns a V2 session, for the tool-name permission gate
 * when `tool.execute.before` carries no `agent`. Uses the V2 session surface
 * first and the compatible client surface second; an absent or failing lookup
 * returns `undefined` so the gate can decide whether to fail closed.
 */
export function createSessionAgentResolver(context) {
  return async ({ sessionID } = {}) => {
    if (typeof sessionID !== "string" || !sessionID) return undefined
    if (typeof context?.session?.get === "function") {
      const fromSession = await lookupSessionAgent(() => context.session.get({ sessionID }), sessionID)
      if (fromSession) return fromSession
    }
    if (typeof context?.client?.session?.get === "function") {
      return lookupSessionAgent(() => context.client.session.get({ path: { id: sessionID } }), sessionID)
    }
    return undefined
  }
}

/**
 * Build the tool-name permission gate the runtime wires as one
 * `tool.execute.before` hook. It merges the materialized global
 * `manifest.metadata.global.tools` gates before each agent's gates (so an
 * agent-specific declaration wins) and indexes every agent under both its
 * manifest id and its display name.
 *
 * The task-system family is normalized from the LIVE gate here and in
 * `registerNativeAgents`, from the same pure authority, so a post-install
 * on/off edit cannot leave the global gates, the agent gates and the V2 rules
 * out of sync. `taskSystemEnabled` absent (a direct caller with no live value)
 * keeps the manifest values unchanged. The BAKED gate is read from the manifest
 * itself, so a global todo entry is only dropped when the bake provably
 * injected it rather than when it merely matches the injected shape.
 * `disabledTools` is the LIVE
 * `disabled_tools` denylist and is enforced ahead of every permission layer, so
 * a disabled name is refused even when the installed manifest and every agent
 * declaration still allow it. Exported so the runtime tests can drive
 * the real collection and decision path with a fixture manifest instead of
 * mutating the generated manifest module.
 */
export function createNativePermissionWiring({ manifest: agentManifest, resolveAgent, taskSystemEnabled, disabledTools } = {}) {
  const globalGates = translateGlobalTools(applyLiveTaskSystemGlobalTools(
    agentManifest?.metadata?.global?.tools,
    taskSystemEnabled,
    bakedTaskSystemGate(agentManifest),
  ))
  const agents = agentManifest && typeof agentManifest.agents === "object" && agentManifest.agents !== null ? agentManifest.agents : {}
  const disabledToolSet = createDisabledToolSet(disabledTools)
  const gate = createNativeToolPermissionGate({ globalGates, resolveAgent, disabledTools })
  return {
    globalGates,
    disabledTools: [...disabledToolSet],
    onAgentPermissions(id, permissions) {
      if (typeof id !== "string" || !id) return
      gate.registerAgent(id, permissions)
      const name = agents[id]?.name
      if (typeof name === "string" && name && name !== id) gate.registerAgent(name, permissions)
    },
    before(event) {
      return gate.before(event)
    },
  }
}

/**
 * Wrap a host tool editor so a `disabled_tools` name is never REGISTERED.
 *
 * V1 `filterDisabledTools` drops a disabled tool from the registry before the
 * model ever sees it, and the live denylist is the same authority here. Every
 * other editor member passes through untouched and its methods stay bound to
 * the real editor, so the host seam keeps working for the registrations that
 * are not filtered (including `editor.get` and the in-place `webfetch`
 * rewrite). An empty denylist returns the host editor itself, so a runtime with
 * no disabled tools behaves exactly as before.
 */
export function createDisabledToolEditor(editor, disabledToolSet) {
  if (!(disabledToolSet instanceof Set) || disabledToolSet.size === 0) return editor
  return new Proxy(editor, {
    get(target, property) {
      if (property === "add") {
        return (definition) => {
          const name = definition?.name
          if (typeof name === "string" && disabledToolSet.has(name)) return undefined
          return target.add(definition)
        }
      }
      const value = Reflect.get(target, property)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

// The session family enumerates sessions in-process when the setup context's
// session domain exposes `list` (the same object `session.tools.mjs` reads);
// otherwise the HTTP server API is the only enumeration authority, so the
// runtime must build and verify one even with the monitor gate off.
function hasInProcessSessionEnumeration(context) {
  return [context?.session, context?.client?.session, context?.v2?.session]
    .some((domain) => typeof domain?.list === "function")
}

// Resolve the calling session's OWN project directory. The V2 event/tool surface
// can serve several projects while `context.location.directory` is the plugin
// instance's static location, so a background child's continuation marker must be
// anchored to the session that requested it. `context.session.get` is the
// documented seam (the same one the conditional tools use); an unavailable,
// unresolved, or empty answer leaves the parent UNKNOWN (the plugin location is
// never assumed as a fallback), so no cross-project marker is written.
async function resolveCallingSessionDirectory(context, sessionID) {
  if (typeof sessionID !== "string" || sessionID.length === 0) return undefined
  if (typeof context?.session?.get !== "function") return undefined
  try {
    const info = await context.session.get({ sessionID })
    // The V2 `Session` object carries `directory` at the TOP level; `data.*`
    // covers a seam that wraps it in an SDK-like envelope. `location.directory`
    // is kept last for older hosts.
    const directory = info?.directory ?? info?.data?.directory ?? info?.location?.directory ?? info?.data?.location?.directory
    return typeof directory === "string" && directory.length > 0 ? directory : undefined
  } catch {
    return undefined
  }
}

export default {
  id: "oh-my-rigel",
  setup: async (context) => {
    const location = context?.location ?? { directory: process.cwd() }
    // Host-version floor (V1 `minimum-opencode-version.ts` parity): refuse a host
    // below the minimum materialized into the manifest. An absent
    // `context.app.version` degrades to no check instead of failing a host that
    // does not publish its identity.
    const hostVersionCheck = checkNativeHostVersion(manifest, context?.app?.version)
    if (!hostVersionCheck.ok) {
      throw new Error(hostVersionCheck.message)
    }
    // The vendored community engine is the sole Goal owner and reads its state
    // ONLY through OPENCODE_GOAL_STATE_PATH. Bind that variable to a path inside
    // the Rigel state tree before the engine first touches state; an unsafe or V1
    // value throws so the host fails the plugin load instead of writing V1 state.
    // A source/test load (not a deployment) leaves the environment untouched.
    installGoalStatePath()
    // Active profile context (single resolution): built ONCE at startup from the
    // same env and materialized manifest every live config reader receives, so
    // profile-selected keys are applied uniformly and an explicit env selector
    // keeps its precedence over the manifest's baked profile.
    const profileContext = resolveProfileContext({ env: process.env, manifest })
    // Live denylist authority (phase 4): every `disabled_*` list the runtime
    // enforces is resolved ONCE here, from the same user+project chain the
    // install-time bake used, so editing `~/.omo/omo.jsonc` takes effect on the
    // next setup instead of requiring a reinstall. A denylist is a protection,
    // so an unreadable or refused declaration KEEPS the installed list (the
    // resolver reports it) rather than releasing it.
    const disabledListResolution = resolveNativeDisabledLists({
      manifest,
      directory: location.directory,
      env: process.env,
      profileContext,
    })
    // Enabled-skills allow-list authority: resolved ONCE with the same chain so
    // every skill surface below (host registry, host-skill source, delegated
    // child injection, skill_mcp, reminders and commands) reads one value.
    const enabledSkillsResolution = resolveNativeEnabledSkills({
      manifest,
      directory: location.directory,
      env: process.env,
      profileContext,
    })
    // MCP env allowlist authority (phase 5): the tier-2 `.mcp.json` expansion
    // grant is user-layer only and FAIL-CLOSED, so an unreadable or refused user
    // declaration grants nothing instead of resurrecting the installed grants.
    // Resolved beside the denylists so both MCP consumers below read one value.
    const mcpEnvAllowlistResolution = resolveNativeMcpEnvAllowlist({
      manifest,
      directory: location.directory,
      env: process.env,
      profileContext,
    })
    for (const diagnostic of [...disabledListResolution.diagnostics, ...enabledSkillsResolution.diagnostics, ...mcpEnvAllowlistResolution.diagnostics]) {
      console.error(`[oh-my-rigel] ${diagnostic}`)
    }
    const disabledLists = disabledListResolution.lists
    const effectiveEnabledSkills = enabledSkillsResolution.effectiveAllowlist
    const mcpEnvAllowlist = mcpEnvAllowlistResolution.allowlist
    if (typeof context?.tool?.transform !== "function") {
      throw new Error("OpenCode V2 tool.transform is unavailable")
    }
    const agentRequestBodies = new Map()
    // JSON-ONLY model source: the user's per-agent overrides (explicit model /
    // ordered candidates / fallback_models) come ONLY from the LIVE
    // `~/.omo/omo.jsonc` (resolved through the same authority the generator
    // uses, anchored at HOME). The manifest is never consulted for models, so a
    // removed pin cannot be revived and an agent with no JSON model inherits the
    // OpenCode global. An unreadable live file fails safe to no overrides. V2's
    // setup context exposes no plugin `config`, so the on-disk config is the only
    // live source. An unexpected throw in the read itself is treated as the same
    // fail-safe (`error`).
    let liveOverridesSource
    try {
      liveOverridesSource = readLiveAgentOverridesSource({ home: process.env.HOME, env: process.env, profileContext })
    } catch (error) {
      console.error(`[oh-my-rigel] Native V2 live agent override read failed; ignoring pins (fail-safe, no manifest revival): ${error instanceof Error ? error.message : String(error)}`)
      liveOverridesSource = { state: "error" }
    }
    if (liveOverridesSource.state === "error") {
      console.error(`[oh-my-rigel] Native V2 live config unreadable (${liveOverridesSource.reason ?? "unknown"}); per-agent model pins ignored until it parses (no stale-pin revival)`)
    }
    const excludeModels = liveOverridesSource.state === "loaded" && Array.isArray(liveOverridesSource.exclude_models)
      ? liveOverridesSource.exclude_models.filter((entry) => typeof entry === "string")
      : []
    const modelsDistribution = liveOverridesSource.state === "loaded" && liveOverridesSource.models_distribution === "round_robin"
      ? "round_robin"
      : "sequential"
    const agentOverrides = resolveAuthoritativeAgentOverrides({ live: liveOverridesSource })
    const declaredAgentConfigKeys = liveOverridesSource.state === "loaded"
      && liveOverridesSource.agentConfigKeys
      && typeof liveOverridesSource.agentConfigKeys === "object"
      ? liveOverridesSource.agentConfigKeys
      : {}
    // `task.allowedProviders`: user-only allow-list for delegated children.
    // Unset keeps the historical behavior; empty/malformed/unreadable fails
    // closed (no delegation) with a diagnostic. Resolved once at setup beside
    // the live model source so every delegation surface reads one value.
    let allowedProvidersResolution
    try {
      allowedProvidersResolution = resolveNativeAllowedProviders({ home: process.env.HOME, env: process.env, profileContext })
    } catch (error) {
      allowedProvidersResolution = {
        state: "error",
        allowedProviders: [],
        diagnostics: [`Native V2 allowed providers: could not read task.allowedProviders (${error instanceof Error ? error.message : String(error)}); no delegated task may start (fail-closed)`],
      }
    }
    for (const diagnostic of allowedProvidersResolution.diagnostics) {
      console.error(`[oh-my-rigel] ${diagnostic}`)
    }
    const allowedProviders = allowedProvidersResolution.allowedProviders
    // Category JSON routing: the live `~/.omo/omo.jsonc` is the SINGLE runtime
    // truth for categories. When it is loaded its `categories` block is
    // authoritative; a host-provided `context.config.categories` block is only a
    // legacy fallback for the absent/error state, because a present-but-empty
    // context block must never shadow the live pin (it would fall through to the
    // built-in seed chain). Read once and threaded through both the
    // execution-time resolver and the orchestrator roster so a user category is
    // selectable and routable exactly like a built-in.
    const userCategories = (liveOverridesSource.state === "loaded" ? liveOverridesSource.categories : undefined)
      ?? readUserCategories(context)
    const categoryRoster = buildCategoryRoster(userCategories)
    const sessionAgentResolver = createSessionAgentResolver(context)
    // Gates resolve under the LIVE vs BAKED policy in `NATIVE_GATE_POLICY`: a gate
    // the live config declares wins over the install-time manifest, so editing
    // `~/.omo/omo.jsonc` no longer needs a reinstall to take effect, and a declared
    // value that disagrees with the baked manifest is REPORTED instead of silently
    // overridden. The chain is read at the instance's own location, which is the
    // same location the rest of this setup is gated on.
    //
    // Resolved BEFORE agent registration on purpose: `task_system` decides both the
    // tools this setup registers and the permissions each agent is registered with,
    // so the registered roster and the task tools must read ONE live value.
    //
    // The ALREADY RESOLVED denylist travels with it: `interactive_bash` bakes only
    // whether the install-time `disabled_tools` forbade it, so the live list is the
    // only thing that can release that baked `false` without a reinstall.
    const gateResolution = resolveNativeGates({ manifest, directory: location.directory, env: process.env, disabledTools: disabledLists.tools, profileContext })
    for (const diagnostic of gateResolution.diagnostics) console.error(`[oh-my-rigel] ${diagnostic}`)
    const nativeGates = gateResolution.gates
    // Live `default_mode.ultrawork`: OmO's "start the session in Ultrawork"
    // setting. It is a MODE activation, not a feature gate, so its authority is
    // live (the install-time bake pins `modes.defaultUltrawork` false and can
    // never carry the user's value) and its failure direction is OFF: an absent,
    // refused, or unreadable declaration keeps the keyword seam's
    // `defaultUltrawork` false and is reported, so nothing silently arms a mode
    // the user did not ask for. The manifest value is ORed at the seam, so a
    // manifest that armed the mode (the QA harnesses do) keeps working.
    const liveDefaultMode = resolveNativeDefaultUltrawork({
      directory: location.directory,
      manifest,
      env: process.env,
      profileContext,
    })
    for (const diagnostic of liveDefaultMode.diagnostics) {
      console.error(`[oh-my-rigel] ${diagnostic}`)
    }
    const permissionWiring = createNativePermissionWiring({
      manifest,
      resolveAgent: sessionAgentResolver,
      taskSystemEnabled: nativeGates.task_system === true,
      // V1 `disabled_tools` parity from the SAME live authority every other
      // denylist uses: the manifest is the install-time bake, so a tool the
      // user disabled after install must be refused here or it stays callable
      // from the stale baked copy. Enforced ahead of every permission layer, and
      // it is also the only surface for a HOST-owned tool this runtime does not
      // register (V1 reaches `question` the same way, through a permission). The
      // same live list also RELEASES the `question` deny the bake generated from
      // it, so removing the entry needs no reinstall.
      disabledTools: disabledLists.tools,
    })
    // The exact names this setup must never register. Built once from the live
    // denylist so the two enforcement surfaces below (registration and
    // execution) cannot disagree about which tools are disabled.
    const disabledToolSet = createDisabledToolSet(disabledLists.tools)
    if (disabledToolSet.size > 0) {
      console.error(`[oh-my-rigel] Native V2 disabled_tools enforced: ${[...disabledToolSet].join(", ")}`)
    }
    // Buffered observability for the Hephaestus registration gate. The
    // transform callback below is replayable, so it only records the skip here.
    const hephaestusGateSkips = new Map()
    let hephaestusGateReceiptsFlushed = false
    const registeredAgents = await registerNativeAgents(context.agent, manifest, {
      // JSON-only registration: an agent with a JSON model registers that ref;
      // an agent with no JSON model registers with NO model (inherits the
      // OpenCode global). No canonical-chain substitution.
      chainFallback: false,
      listModels: async () => filterModelInventory(await listV2ModelsFromClients([context, context?.client], location), excludeModels),
      // The user's pinned agent models, read from the LIVE `~/.omo/omo.jsonc`
      // only. The proactive resolver keeps that model instead of overwriting it.
      explicitAgentModels: buildExplicitAgentModels(agentOverrides, excludeModels),
      // V1 `disabled_agents`: a disabled agent is never registered, so a switch
      // onto it is impossible.
      disabledAgents: disabledLists.agents,
      // The LIVE `disabled_tools` list: the generation-side authority that drops
      // the `question` deny the install-time bake wrote from an older list.
      disabledTools: disabledLists.tools,
      onAgentRequest: (id, body) => {
        agentRequestBodies.set(id.toLocaleLowerCase(), body)
        const name = manifest.agents?.[id]?.name
        if (typeof name === "string") agentRequestBodies.set(name.toLocaleLowerCase(), body)
      },
      // The permission gate consumes each agent's translated tool-name gates
      // here, so the `execute.before` hook below governs the real roster. The
      // same LIVE `task_system` value the wiring gates on is applied to each
      // definition before translation, so the host rules and these gates agree.
      onAgentPermissions: (id, permissions) => permissionWiring.onAgentPermissions(id, permissions),
      taskSystemEnabled: nativeGates.task_system === true,
      // Observability: the Hephaestus registration gate blocks at startup, so a
      // skip is otherwise only a log line nobody can consult afterwards. The
      // durable receipt is emitted after registration (below) instead of here:
      // OpenCode replays `agent.transform` when the registry is rebuilt, so a
      // write in this callback would repeat a one-time startup receipt and
      // perform filesystem I/O during the rebuild.
      onHephaestusGateSkipped: (event) => {
        if (hephaestusGateReceiptsFlushed) return
        hephaestusGateSkips.set(`${event?.agent ?? ""}\u0000${event?.reason ?? ""}`, event)
      },
    })
    // Emitted after `registerNativeAgents` awaits `agent.reload()`, so a later
    // transform replay cannot rewrite the startup receipt. Duplicate skips from
    // that replay collapse by agent and reason.
    for (const event of hephaestusGateSkips.values()) {
      writeStateReceipt("hephaestus-gate.json", event, resolveMcpGuidanceReceiptRoot())
    }
    hephaestusGateSkips.clear()
    hephaestusGateReceiptsFlushed = true
    // Upstream 5fd04b590: redirect a Sisyphus session on an unsupported GPT model
    // to Hephaestus, or keep Sisyphus with a distinct notice when Hephaestus is
    // not in the REGISTERED roster. The redirect uses the V2 switchAgent seam and
    // an observable attention notice plus a durable receipt (never prompt-only).
    const noSisyphusGpt = createNativeNoSisyphusGptEnforcement({
      switchAgent: (args) => context?.session?.switchAgent?.(args),
      resolveSession: async (sessionID) => {
        try {
          const session = await context?.session?.get?.({ sessionID })
          const data = session?.data ?? session ?? {}
          const agent = typeof data.agent === "string" ? data.agent : undefined
          const modelID = typeof data.model?.modelID === "string" ? data.model.modelID
            : (typeof data.model?.id === "string" ? data.model.id : (typeof data.model === "string" ? data.model : undefined))
          return { agent, modelID }
        } catch (error) {
          console.error(`[oh-my-rigel] no-sisyphus-gpt: session resolve failed: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        }
      },
      notify: (payload) => {
        try {
          return context?.attention?.notify?.(payload)
        } catch (error) {
          console.error(`[oh-my-rigel] no-sisyphus-gpt: attention notify failed: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        }
      },
      hephaestusTarget: () => registeredAgents.find((id) => isHephaestusAgentId(id)),
      log: (message, detail) => {
        console.error(`[oh-my-rigel] ${message}${detail ? ` ${JSON.stringify(detail)}` : ""}`)
        // Same receipt-root defect row 52 fixed for `agent-tuning-applied`: the
        // default root is `process.env.XDG_STATE_HOME`, which the installed
        // service does not export, so the write returned early and the
        // contractual redirect left NO durable receipt. The root resolves like
        // every other receipt (fallback `$HOME/.local/state`).
        writeStateReceipt("no-sisyphus-gpt.json", { message, ...detail }, resolveMcpGuidanceReceiptRoot())
      },
    })
    // Native skill surface (Task 14). Discovered skills are registered into
    // V2's own skill registry (`context.skill.transform`), and their embedded
    // MCP servers into V2's MCP registry (`context.mcp.transform`). The same
    // discovered list feeds real body injection for delegated children and the
    // per-session `skill_mcp` manager. When the host lacks a domain (older lab
    // build or a test fixture), the family degrades to an empty, inert set
    // instead of throwing during setup.
    //
    // The resolved denylist is applied HERE, at discovery, because this one list
    // is the only source of every downstream skill surface: the host registry
    // (below), the embedded MCP servers registered from it, child body
    // injection, `skill_mcp`'s catalog, the category reminder, and slash-command
    // skill matching. Filtering any of those consumers instead would leave the
    // skill registered and injectable, so a live `disabled_skills` edit would
    // take effect nowhere.
    const skillRegistry = typeof context?.skill?.transform === "function"
      ? await registerNativeSkills(context, {
        directory: location.directory,
        // Test seam: a fixture may point discovery at a disposable home/XDG pair
        // so the host's real skill inventory is never read.
        home: context?.options?.skillsHome,
        env: context?.options?.skillsEnv,
        runtimeEnv: process.env,
        userCategories,
        // Phase 4 live denylist (falls back to the installed list when no layer
        // declared one), so a skill named only in the LIVE config never reaches
        // the registry it would otherwise be served and injected from.
        disabledSkills: disabledLists.skills,
        enabledSkills: effectiveEnabledSkills,
        // Surface blocked project links and load failures through the runtime log.
        onDiagnostic: reportSkillDiagnostic,
      })
      : { skills: [], registered: [], dispose: undefined }
    // Runtime host-skill source (V1 runtime-skill-resolver parity): skills that
    // other plugins add through config hooks are merged at skill_mcp call
    // time from the host's merged catalog (`ctx.skill.list()`), cached
    // single-flight, with the on-disk set as the failure fallback.
    const resolveRuntimeSkills = createRuntimeHostSkillSource({
      context,
      baseSkills: skillRegistry.skills,
      disabledSkills: disabledLists.skills,
      enabledSkills: effectiveEnabledSkills,
      contract: { env: process.env, userCategories },
    })
    // Forward the same fail-closed user-scope env grant list the tier-2 `.mcp.json`
    // loader reads to skill-embedded MCP processes; empty by default, so no ambient
    // environment variable reaches a skill server unless the user granted it.
    const skillMcpManager = createSkillMcpManager({ storage: context?.storage, envGrants: mcpEnvAllowlist })
    const skillMcpRegistration = await registerSkillMcpServers(context, skillRegistry.skills)
    // Tier-2 Claude Code MCP loader (correction H5): project/user .mcp.json
    // declarations through ctx.mcp.transform, with the V1 env-allowlist rule.
    // Both values come from the phase-5 live authority above, so an edited
    // `omo.jsonc` reaches the tier-2 loader without a reinstall.
    const claudeMcpRegistration = await registerClaudeCodeMcps(context, {
      directory: location.directory,
      home: context?.options?.skillsHome,
      claudeConfigDir: context?.options?.skillsEnv?.CLAUDE_CONFIG_DIR,
      disabledMcps: disabledLists.mcps,
      allowlist: mcpEnvAllowlist,
    })
    // Tier-1 OmO builtin MCP servers (T38). The V2 host has no LSP tools and no
    // grep_app server (official migrate-v1: V2 "does not run language servers,
    // expose LSP tools, or produce LSP diagnostics"), so the retained builtins
    // are registered natively through `context.mcp.transform` exactly as V1
    // registered them through the plugin config. A missing LSP runtime degrades
    // to a disabled server instead of a broken one.
    const mcpBuiltinsPolicy = readNativeMcpBuiltinsPolicy(manifest)
    const builtinMcpRegistration = await registerNativeBuiltinMcps(context, {
      cwd: location.directory,
      repoRoot: readNativeRepoRoot(manifest),
      configDir: resolveOpenCodeConfigDir(),
      // Phase 5: the LIVE, scope-aware `disabled_mcps` (a manifest-baked deny is
      // the installation default, not the runtime truth).
      disabledMcps: disabledLists.mcps,
      retained: mcpBuiltinsPolicy.retained,
      bundledLocal: mcpBuiltinsPolicy.bundledLocal,
      externalConnections: mcpBuiltinsPolicy.externalConnections,
      externalEnvKeys: mcpBuiltinsPolicy.externalEnvKeys,
      obsidianUrl: mcpBuiltinsPolicy.externalEndpoints.obsidian,
      env: process.env,
    })
    // Live builtin-MCP inventory (names only, never credentials): `planned` is the
    // policy decision and the reliable signal; `registered` may be empty because the
    // host applies the mcp transform asynchronously, so the authoritative live check
    // is the host inventory (/api/mcp).
    const guidedMcps = builtinMcpRegistration.guided.map((entry) => `${entry.name}:${entry.reason}`).join(",") || "(none)"
    console.error(`[oh-my-rigel] Native V2 builtin MCP inventory: planned=${builtinMcpRegistration.planned.join(",") || "(none)"} registered=${builtinMcpRegistration.registered.join(",") || "(none)"} guided=${guidedMcps}`)
    // Surface the actionable, secret-free fix so the operator gets the exact
    // command/instruction (the inventory line above carries name:reason only).
    // The fix never contains a credential value.
    for (const entry of builtinMcpRegistration.guided) {
      console.error(`[oh-my-rigel] MCP guidance (${entry.name}): ${entry.fix}`)
    }
    // The host does not persist plugin stderr on the service surface, so the
    // guidance logged above is not consultable after startup. Record the SAME
    // secret-free guidance (name, reason, and the actionable fix) as a durable
    // receipt the operator can read. No guidance, no receipt. Each entry is
    // projected onto an explicit field allowlist so a future upstream field can
    // never smuggle a credential into the receipt.
    if (builtinMcpRegistration.guided.length > 0) {
      writeStateReceipt("mcp-guidance.json", {
        guidance: builtinMcpRegistration.guided.map(({ name, reason, fix }) => ({ name, reason, fix })),
      }, resolveMcpGuidanceReceiptRoot())
    }
    // V1 `features/opengateway-provider` is NOT ported here. Adding an extra
    // provider and its model catalog behind a stored credential is a V2 builtin
    // surface (`context.provider.transform` / the integration registry), not a
    // Rigel layer: the ported layer could never deliver its own claim because
    // the runtime materializer stages ESM modules only, so the packaged catalog
    // JSON never reached a deployed runtime and the transform registered a bare
    // provider with zero models. See `migration-classifications/features.mjs`.
    // Real skill-body injection for delegated children: resolve each requested
    // name through the discovered registry and inject the body. Disabled or
    // target-restricted names resolve to nothing and are reported, never faked.
    const resolveSkillForChild = async (name) => {
      const selected = selectSkillsForChild(skillRegistry.skills, [name], { disabledSkills: disabledLists.skills, enabledSkills: effectiveEnabledSkills })
      const match = selected.injected?.[0]
      return match ? { name: match.name, body: match.body } : undefined
    }
    const readPromptFile = (name) => {
      const file = new URL(`./prompts/${name}`, import.meta.url)
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
    }
    const ultraworkPrompt = readPromptFile("ultrawork-default.md")
    if (manifest.modes?.defaultUltrawork === true && !ultraworkPrompt.trim()) {
      throw new Error("Rigel V2 default Ultrawork is enabled but its native prompt is missing")
    }
    // Task 12: keyword-detector seams. Ultrawork bodies route by the V1 source
    // (planner/gpt/gemini/glm/default); team, hyperplan, and the combo banner
    // are the V1 mode prompts. A missing staged file degrades to the default
    // ultrawork body or to no directive, never to a fabricated one.
    const ultraworkPrompts = {
      default: ultraworkPrompt,
      gpt: readPromptFile("ultrawork-gpt.md"),
      gemini: readPromptFile("ultrawork-gemini.md"),
      glm: readPromptFile("ultrawork-glm.md"),
      planner: readPromptFile("ultrawork-planner.md"),
    }
    const keywordMessages = {
      team: readPromptFile("team.md"),
      hyperplan: readPromptFile("hyperplan.md"),
      comboBanner: readPromptFile("ultrawork-combo-banner.md"),
    }
    const keywordState = createKeywordState()
    const keywordConfig = readKeywordDetectorConfig(context)
    // V2 owns `task` after plugin transforms complete, so registering that
    // name here creates an editor entry the model never receives. A distinct
    // name is required for a real, callable Rigel delegation surface.
    const taskName = process.env.RIGEL_NATIVE_TASK_NAME || "rigel_task"
    const childSessionIDs = new Set()
    // Proactive/reactive model fallback state. Keyed by session so a failing
    // child never poisons its parent's chain, and bounded by the chain length.
    const categoryChildSessions = new Map()
    const sessionFallback = new Map()
    // N56: quota continue loop state, independent of sessionFallback/chain size.
    const quotaContinue = createQuotaContinueController()
    let inventoryFailureLogged = false
    const readModelInventory = async () => {
      try {
        return await listV2ModelsFromClients([context, context?.client], location)
      } catch (error) {
        if (!inventoryFailureLogged) {
          inventoryFailureLogged = true
          console.error(`[oh-my-rigel] Native V2 model inventory unavailable; model fallback disabled: ${error instanceof Error ? error.message : String(error)}`)
        }
        return undefined
      }
    }
    const readAvailableModels = async () => {
      const rows = await readModelInventory()
      return rows === undefined ? undefined : filterModelInventory(rows, excludeModels)
    }
    // Resolve a category against an exclusion-filtered inventory so a pinned
    // model that `exclude_models` keeps out is treated as unavailable and the
    // next configured rung can win. A single legacy `model` pin with
    // `fallback_models` is promoted into the candidate chain for this call.
    const resolveCategoryForChild = async (clients, categoryName) => {
      const list = (Array.isArray(clients) ? clients : [clients]).filter(Boolean)
      const active = excludeModels.length > 0 ? list.map((client) => withExcludedModelClient(client, excludeModels)) : list
      const name = String(categoryName ?? "").trim()
      const userConfig = userCategories && typeof userCategories === "object" ? userCategories[name] : undefined
      const pin = typeof userConfig?.model === "string" && userConfig.model.trim() ? userConfig.model.trim() : undefined
      const hasModels = Array.isArray(userConfig?.models) && userConfig.models.length > 0
      const fallbacks = Array.isArray(userConfig?.fallback_models) ? userConfig.fallback_models : []
      const categoryDistribution = userConfig?.models_distribution === "sequential" || userConfig?.models_distribution === "round_robin"
        ? userConfig.models_distribution
        : modelsDistribution
      let effectiveUserCategories = userCategories
      if (categoryDistribution === "round_robin" && hasModels) {
        effectiveUserCategories = {
          ...(userCategories && typeof userCategories === "object" ? userCategories : {}),
          [name]: {
            ...userConfig,
            models: distributeModels(`category:${name}`, userConfig.models, "round_robin"),
          },
        }
      }
      const effectiveConfig = effectiveUserCategories && typeof effectiveUserCategories === "object" ? effectiveUserCategories[name] : undefined
      if (pin !== undefined && !hasModels && fallbacks.length > 0 && (isExcludedModel(modelSelector(pin), excludeModels) || !isModelProviderAllowed(pin, allowedProviders))) {
        const transformed = {
          ...(effectiveUserCategories && typeof effectiveUserCategories === "object" ? effectiveUserCategories : {}),
          [name]: { ...effectiveConfig, model: undefined, models: fallbacks },
        }
        const resolved = await resolveCategoryFromClients(active, location, categoryName, { userCategories: transformed, allowedProviders, excludeModels })
        return { ...resolved, fallbackChain: filterExcludedModelRungs(resolved.fallbackChain, excludeModels, allowedProviders) }
      }
      const resolved = await resolveCategoryFromClients(active, location, categoryName, { userCategories: effectiveUserCategories, allowedProviders, excludeModels })
      return { ...resolved, fallbackChain: filterExcludedModelRungs(resolved.fallbackChain, excludeModels, allowedProviders) }
    }
    const agentConfigKeyFor = (agent, override) => {
      const canonical = normalizeAgentOverrideKey(agent?.id ?? agent?.name ?? "")
      const declared = canonical ? declaredAgentConfigKeys[canonical] : undefined
      if (declared && typeof declared.key === "string" && declared.key && typeof declared.field === "string" && declared.field) {
        return `agents.${declared.key}.${declared.field}`
      }
      const base = String(agent?.id ?? agent?.name ?? "agent").trim().split(/\s+-\s+/)[0].toLocaleLowerCase() || "agent"
      if (Array.isArray(override?.models) && override.models.length > 0) return `agents.${base}.models`
      if (typeof override?.model === "string" && override.model.trim()) return `agents.${base}.model`
      if (Array.isArray(override?.fallback_models) && override.fallback_models.length > 0) return `agents.${base}.fallback_models`
      return `agents.${base}.models`
    }
    const categoryConfigKeyFor = (name) => {
      const config = userCategories && typeof userCategories === "object" ? userCategories[name] : undefined
      if (Array.isArray(config?.models) && config.models.length > 0) return `categories.${name}.models`
      if (typeof config?.model === "string" && config.model.trim()) return `categories.${name}.model`
      if (Array.isArray(config?.fallback_models) && config.fallback_models.length > 0) return `categories.${name}.fallback_models`
      return `categories.${name}.models`
    }
    const declaredUserCategoryChain = (name) => {
      const config = userCategories && typeof userCategories === "object" ? userCategories[name] : undefined
      if (!config) return undefined
      const rungs = []
      const push = (entry) => {
        const rung = normalizeUserChainEntry(entry)
        if (rung) rungs.push(rung)
      }
      if (Array.isArray(config.models) && config.models.length > 0) {
        for (const entry of config.models) push(entry)
        if (Array.isArray(config.fallback_models)) for (const entry of config.fallback_models) push(entry)
      } else if (typeof config.model === "string" && config.model.trim()) {
        push({ model: config.model.trim(), ...(typeof config.variant === "string" && config.variant ? { variant: config.variant } : {}) })
        if (Array.isArray(config.fallback_models)) for (const entry of config.fallback_models) push(entry)
      } else if (Array.isArray(config.fallback_models) && config.fallback_models.length > 0) {
        for (const entry of config.fallback_models) push(entry)
      }
      const seen = new Set()
      return rungs.filter((rung) => {
        const key = `${(rung.providers ?? []).map((provider) => String(provider).toLowerCase()).join("|")}::${String(rung.model ?? "").toLowerCase()}::${rung.variant ?? ""}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    }
    // N56-b: one canonical model-distribution route (`target` + effective
    // distribution) shared by proactive delegation, `sessionFallback` seeding
    // and the reactive fallback. `delegateNamedAgent` identifies a child by
    // `agent.id ?? agent.name`; the host hook can surface a display name
    // instead, so both resolve to the same canonical id before the shared
    // `distributeModels` cursor is touched.
    let agentIdentityEntriesPromise
    const readAgentIdentityEntries = () => {
      if (!agentIdentityEntriesPromise) {
        agentIdentityEntriesPromise = (async () => {
          const entries = []
          const push = (id, name) => {
            const cleanId = typeof id === "string" && id.trim() ? id.trim() : ""
            if (!cleanId || entries.some((entry) => entry.id === cleanId)) return
            entries.push({ id: cleanId, name: typeof name === "string" ? name.trim() : "" })
          }
          if (typeof context?.agent?.list === "function") {
            try {
              const listed = await context.agent.list({ location })
              const rows = Array.isArray(listed) ? listed : (Array.isArray(listed?.data) ? listed.data : [])
              for (const row of rows) {
                if (!row || typeof row !== "object") continue
                push(row.id ?? row.agent?.id ?? row.name, row.name ?? row.agent?.name)
              }
            } catch (error) {
              console.error(`[oh-my-rigel] Native V2 agent inventory lookup failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          for (const id of registeredAgents) push(id, manifest?.agents?.[id]?.name)
          if (manifest?.agents && typeof manifest.agents === "object") {
            for (const [id, definition] of Object.entries(manifest.agents)) push(id, definition?.name)
          }
          return entries
        })()
      }
      return agentIdentityEntriesPromise
    }
    const canonicalAgentIdentity = async (agent) => {
      if (agent && typeof agent === "object") {
        const id = typeof agent.id === "string" && agent.id.trim() ? agent.id.trim() : ""
        if (id) return id
        const name = typeof agent.name === "string" ? agent.name.trim() : ""
        return name ? canonicalAgentIdentity(name) : ""
      }
      const raw = typeof agent === "string" ? agent.trim() : ""
      if (!raw) return ""
      const entries = await readAgentIdentityEntries()
      const wanted = raw.toLocaleLowerCase()
      const exact = entries.find((entry) => entry.id.toLocaleLowerCase() === wanted)
        ?? entries.find((entry) => entry.name && entry.name.toLocaleLowerCase() === wanted)
      if (exact) return exact.id
      const base = normalizeAgentOverrideKey(raw)
      if (!base) return raw
      const byBase = entries.find((entry) => normalizeAgentOverrideKey(entry.id) === base)
        ?? entries.find((entry) => entry.name && normalizeAgentOverrideKey(entry.name) === base)
      if (byBase) return byBase.id
      const registered = registeredAgents.find((id) => id.toLocaleLowerCase() === wanted)
        ?? registeredAgents.find((id) => normalizeAgentOverrideKey(id) === base)
      return registered ?? base
    }
    const resolveModelRoute = async ({ categoryName, agent } = {}) => {
      if (typeof categoryName === "string" && categoryName.trim()) {
        const name = categoryName.trim()
        const configured = userCategories && typeof userCategories === "object" ? userCategories[name]?.models_distribution : undefined
        return {
          target: `category:${name}`,
          distribution: configured === "sequential" || configured === "round_robin" ? configured : modelsDistribution,
        }
      }
      const canonical = await canonicalAgentIdentity(agent)
      const configured = agentOverrideFor(agentOverrides, canonical)?.models_distribution
      return {
        target: `agent:${canonical}`,
        distribution: configured === "sequential" || configured === "round_robin" ? configured : modelsDistribution,
      }
    }
    const chainDiagnosticFor = async ({ isCategoryTarget, category, agent, override }) => {
      const { target } = await resolveModelRoute({ categoryName: isCategoryTarget ? category.name : undefined, agent })
      const configKey = isCategoryTarget ? categoryConfigKeyFor(category.name) : agentConfigKeyFor(agent, override)
      let chain = isCategoryTarget ? declaredUserCategoryChain(category.name) : agentOverrideChain(override)
      if (isCategoryTarget && (!Array.isArray(chain) || chain.length === 0)) {
        const fallback = Array.isArray(category.fallbackChain) ? category.fallbackChain : []
        const head = category.model ? rungFromResolvedModel(category.model) : undefined
        chain = head ? [head, ...fallback.filter((rung) => !rungMatchesResolvedModel(rung, category.model))] : fallback
      }
      if (!Array.isArray(chain)) chain = []
      const availableModels = await readModelInventory()
      return describeChainUnavailable({ target, chain, availableModels, excludeModels, allowedProviders, configKey })
    }
    // The model a DELEGATED CHILD starts on. A category delegation uses the
    // category's already inventory-resolved model. A named-agent delegation walks
    // the agent's JSON ordered chain (`agents.<id>.model` + `.fallback_models`)
    // against the live inventory and starts on the first reachable rung. Only an
    // ABSENT or deliberately EMPTY agent entry inherits the OpenCode global; a
    // configured but unreachable chain keeps its head and fails AS CONFIGURED,
    // never silently on the global. The manifest is never consulted for models.
    const resolveDelegationModel = async (category, agent, requestedModel) => {
      const isCategoryTarget = typeof category?.name === "string" && category.name.length > 0
      const { target, distribution } = await resolveModelRoute({ categoryName: isCategoryTarget ? category.name : undefined, agent })
      const override = agentOverrideFor(agentOverrides, agent?.id ?? agent?.name)
      if (requestedModel !== undefined && requestedModel !== null && requestedModel !== "") {
        const pin = resolveExplicitPinForDelegation({
          pin: requestedModel,
          availableModels: await readModelInventory(),
          excludeModels,
          defaultRoute: category?.model ?? override?.model,
          agent,
          allowedProviders,
          ...(isCategoryTarget ? { builtin: false } : {}),
          configKey: isCategoryTarget ? categoryConfigKeyFor(category.name) : agentConfigKeyFor(agent, override),
          target,
        })
        if (pin.kind === "error") {
          const error = new Error(pin.message)
          error.code = pin.code
          if (pin.attemptedChain !== undefined) error.attemptedChain = pin.attemptedChain
          if (pin.missingProviders !== undefined) error.missingProviders = pin.missingProviders
          if (pin.configKey !== undefined) error.configKey = pin.configKey
          if (typeof pin.modelUnavailableText === "string") error.modelUnavailableText = pin.modelUnavailableText
          throw error
        }
        return pin.model
      }
      if (category?.explicit === true) {
        // Explicit category: walk ONLY the user's declared chain (already
        // filtered by allowedProviders/exclude_models), with the resolved head
        // as its first rung. Never fall back to the canonical category chain or
        // to the agent chain.
        const availableModels = await readAvailableModels()
        const declared = Array.isArray(category.fallbackChain) ? category.fallbackChain : []
        const headRung = rungFromResolvedModel(category.model)
        const chain = headRung && !declared.some((rung) => rungMatchesResolvedModel(rung, category.model))
          ? [headRung, ...declared]
          : declared
        const next = resolveFallbackModel({ chain, availableModels, currentModel: category.model, excludeModels, allowedProviders, distribution, target })
        if (next) return next
        const allowedChain = filterExcludedModelRungs(chain, excludeModels, allowedProviders)
        const provider = providerOfModel(category.model)
        const model = modelIdOf(category.model)
        if (allowedProviders !== undefined && allowedChain.length === 0) {
          const blocked = allowedProvidersBlockedError({ ...(provider && model ? { provider, model } : {}), allowedProviders })
          const diagnostic = await chainDiagnosticFor({ isCategoryTarget: true, category, agent, override })
          blocked.message = `${blocked.message} ${diagnostic.text}`
          throw attachModelUnavailableDiagnostic(blocked, diagnostic)
        }
        const error = new Error(`Category "${category.name}" has no reachable model in its declared chain.`)
        error.code = "model_unavailable"
        const diagnostic = await chainDiagnosticFor({ isCategoryTarget: true, category, agent, override })
        error.message = `${error.message} ${diagnostic.text}`
        throw attachModelUnavailableDiagnostic(error, diagnostic)
      }
      if (category?.model) {
        if (isModelProviderAllowed(category.model, allowedProviders) && !isModelExcluded(category.model, excludeModels)) return category.model
        const availableModels = await readAvailableModels()
        const chain = Array.isArray(category.fallbackChain) && category.fallbackChain.length > 0
          ? category.fallbackChain
          : (categoryChain(category.name) ?? [])
        const next = resolveFallbackModel({ chain, availableModels, excludeModels, allowedProviders, distribution, target })
        if (next) return next
      }
      let resolved
      try {
        resolved = await resolveAgentDelegationModel(override, await readAvailableModels(), excludeModels, { distribution, target, allowedProviders })
      } catch (error) {
        if (error instanceof Error && error.code === "model_unavailable" && !Array.isArray(error.attemptedChain)) {
          const diagnostic = await chainDiagnosticFor({ isCategoryTarget, category, agent, override })
          error.message = `${error.message} ${diagnostic.text}`
          attachModelUnavailableDiagnostic(error, diagnostic)
        }
        throw error
      }
      if (allowedProviders !== undefined) {
        if (!resolved) {
          const provider = providerOfModel(category?.model)
          const model = modelIdOf(category?.model)
          const blocked = allowedProvidersBlockedError({ ...(provider && model ? { provider, model } : {}), allowedProviders })
          const diagnostic = await chainDiagnosticFor({ isCategoryTarget, category, agent, override })
          blocked.message = `${blocked.message} ${diagnostic.text}`
          throw attachModelUnavailableDiagnostic(blocked, diagnostic)
        }
        if (!isModelProviderAllowed(resolved, allowedProviders)) {
          const blocked = allowedProvidersBlockedError({ provider: resolved.providerID, model: resolved.id, allowedProviders })
          const diagnostic = await chainDiagnosticFor({ isCategoryTarget, category, agent, override })
          blocked.message = `${blocked.message} ${diagnostic.text}`
          throw attachModelUnavailableDiagnostic(blocked, diagnostic)
        }
      }
      return resolved
    }
    // Upstream 5a9bb74a4: the EFFECTIVE chain for a session. An explicit user
    // model (category or agent) yields ONLY the user's `fallback_models` (empty
    // when none), never the built-in canonical chain. A configured
    // `fallback_models` replaces the built-in chain even without a pinned model.
    const explicitChainFor = (sessionID, agent) => resolveEffectiveChain({
      descriptor: categoryChildSessions.get(sessionID),
      agent,
      userCategories,
      agentOverrides,
      excludeModels,
      allowedProviders,
    })
    const resolveNativeModel = async ({ sessionID, agent, model, sameProviderAs }) => {
      if (!sessionID || typeof model !== "string" || !model.trim()) return undefined
      const chain = explicitChainFor(sessionID, agent)
      if (!Array.isArray(chain) || chain.length === 0) return undefined
      const state = sessionFallback.get(sessionID) ?? { chain, failedModels: new Set(), attempts: 0 }
      state.chain = chain
      state.model = model
      state.agent = agent
      const categoryDescriptor = categoryChildSessions.get(sessionID)
      const route = await resolveModelRoute({ categoryName: categoryDescriptor?.name, agent })
      state.target = route.target
      state.distribution = route.distribution
      // Remember the provider V2 selected for this session so the reactive path
      // (which has no request ref of its own) can stay on it too.
      if (typeof sameProviderAs === "string" && sameProviderAs) state.providerID = sameProviderAs
      sessionFallback.set(sessionID, state)
      // A reactive failure already selected the next step; honour it directly
      // so the rewrite does not depend on the model V2 happens to resend, even
      // when that step consumed the final configured rung.
      if (state.nextModel && !isModelProviderAllowed(state.nextModel, allowedProviders)) state.nextModel = undefined
      if (state.nextModel?.id && !state.failedModels.has(state.nextModel.id) && !isModelExcluded(state.nextModel, excludeModels)) {
        const next = state.nextModel
        state.nextModel = undefined
        if (next.id !== model) {
          console.error(`[oh-my-rigel] Native V2 model fallback (reactive step): session=${sessionID}; agent=${agent ?? "unknown"}; from=${model}; to=${next.id}; attempts=${state.attempts}/${chain.length}`)
        }
        return next
      }
      // Bounded attempts: once the chain is exhausted, stop rewriting.
      if (state.attempts >= chain.length) return undefined
      const availableModels = await readAvailableModels()
      if (!availableModels) return undefined
      const resolved = resolveFallbackModel({ chain, availableModels, currentModel: model, failedModels: state.failedModels, sameProviderAs, excludeModels, allowedProviders, distribution: state.distribution, target: state.target })
      if (resolved?.id && resolved.id !== model) {
        console.error(`[oh-my-rigel] Native V2 model fallback: session=${sessionID}; agent=${agent ?? "unknown"}; from=${model}; to=${resolved.id}; attempts=${state.attempts}/${chain.length}`)
      }
      return resolved
    }
    const readStoppedError = async (sessionID) => {
      if (typeof context?.session?.context !== "function") return undefined
      const raw = await context.session.context({ sessionID })
      const messages = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : [])
      return getStoppedSessionErrorInfo(messages)
    }
    const stopQuotaContinuing = async (sessionID, reason, attempt) => {
      if (!quotaContinue.markStopped(sessionID, reason)) return
      quotaContinue.logDecision({ sessionID, attempt, outcome: "stopped", reason })
      if (typeof context?.session?.synthetic !== "function") return
      try {
        await context.session.synthetic({ sessionID, text: quotaStopNoticeText(reason, attempt) })
      } catch (error) {
        console.error(`[oh-my-rigel] Native V2 quota continue notice failed: session=${sessionID}; ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const applyReactiveFallback = async (sessionID, event) => {
      const state = sessionFallback.get(sessionID)
      if (!state) return { kind: "declined" }
      const eventError = extractFailureError(event)
      let failureError = eventError
      if (!failureError) {
        try {
          failureError = await readStoppedError(sessionID)
        } catch (error) {
          console.error(`[oh-my-rigel] Native V2 quota failure read failed: session=${sessionID}; ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // N56: quota errors (including permanent quota and missing models), and
      // unclassifiable failures preserving the prior reactive criterion, get a
      // literal `continue` on the switched model. Explicit non-quota
      // classifications keep switching without continuation.
      const continueEligible = shouldQuotaContinue(failureError)
      const failureModel = extractFailureModel(event) ?? state.model
      // The event's own error keys the dedupe generation; a transcript read only
      // classifies an event that carried no error and reuses the last generation
      // for its complementary host event.
      const admission = quotaContinue.beginFailure(sessionID, { error: eventError, eventType: event?.type, model: failureModel })
      if (admission.status !== "accepted") {
        return {
          kind: "claimed",
          duplicate: admission.status === "duplicate",
          inFlight: admission.status === "in_flight",
        }
      }
      try {
        const chain = Array.isArray(state.chain) ? state.chain : []
        if (continueEligible && quotaContinue.limitReached(sessionID)) {
          const attempt = quotaContinue.continueCount(sessionID)
          await stopQuotaContinuing(sessionID, "limit", attempt)
          return { kind: "limit_reached", attempt, reason: "limit" }
        }
        if (state.attempts >= chain.length) {
          const attempt = quotaContinue.continueCount(sessionID)
          if (continueEligible) await stopQuotaContinuing(sessionID, "models_exhausted", attempt)
          console.error(`[oh-my-rigel] Native V2 model fallback exhausted: session=${sessionID}; attempts=${state.attempts}/${chain.length}; last=${state.model ?? "unknown"}`)
          return { kind: "exhausted", reason: "models_exhausted" }
        }
        // Resolve against a temporary failed-model set and commit attempts/models
        // only after `switchModel` confirms: a failed or absent switch must not
        // consume a chain rung while no continuation was sent.
        const failedModels = new Set(state.failedModels)
        if (typeof state.model === "string" && state.model) failedModels.add(state.model)
        const nextAttempt = state.attempts + 1
        // A user `fallback_models` chain does NOT include the running model, so the
        // first failure must be allowed to walk rung 0 (V1 walks
        // `configuredFallbackChain` from index 0). Built-in chains include the
        // primary as rung 0, which the resolver skips as a no-op, so allowing the
        // full chain length changes nothing there.
        const availableModels = await readAvailableModels()
        // Reactive resolution walks the FULL chain and may change provider: unlike
        // `http.request` (post-selection, same-provider guard only), `switchModel`
        // is a pre-selection boundary that accepts a `providerID`, so picking a
        // rung on another provider is a real fallback here, not a misroute.
        // `sameProviderAs` is deliberately omitted for this path.
        // N56-b: reactive resolution reuses the canonical route stored on the
        // session state at seed time, so `round_robin` shares one distributor
        // cursor with the proactive routes and a category keeps its policy.
        const categoryDescriptor = categoryChildSessions.get(sessionID)
        const route = state.target && (state.distribution === "sequential" || state.distribution === "round_robin")
          ? { target: state.target, distribution: state.distribution }
          : await resolveModelRoute({ categoryName: categoryDescriptor?.name, agent: state.agent })
        const next = availableModels
          ? resolveFallbackModel({ chain, availableModels, currentModel: state.model, failedModels, excludeModels, allowedProviders, distribution: route.distribution, target: route.target })
          : undefined
        console.error(`[oh-my-rigel] Native V2 reactive model fallback: session=${sessionID}; failed=${state.model ?? "unknown"}; attempts=${nextAttempt}/${chain.length}; next=${next?.id ?? "none"}`)
        // V2 ignores the `http.request` `body.model` rewrite (proven live), so the
        // resolved rung only takes effect through the pre-selection model boundary.
        // Switch the session model to the resolved rung, carrying its own
        // providerID so a cross-provider fallback is honoured; the next request
        // then runs the fallback. Guarded so an absent API or a provider
        // rejection never tears down the event subscription.
        let switchedModel = false
        if (next?.id && typeof context?.session?.switchModel === "function") {
          try {
            await context.session.switchModel({
              sessionID,
              model: {
                ...(next.providerID ? { providerID: next.providerID } : {}),
                id: next.id,
              },
            })
            // Commit the chain step only now that the switch is confirmed.
            // Without advancing the tracked model the next failure would re-add
            // the stale model and resolve the same rung again; the new model is
            // NOT marked failed here: it becomes the running model and the next
            // failure marks it before the following walk.
            state.failedModels = failedModels
            state.attempts = nextAttempt
            state.model = next.id
            if (typeof next.providerID === "string" && next.providerID) state.providerID = next.providerID
            state.nextModel = next
            switchedModel = true
          } catch (error) {
            console.error(`[oh-my-rigel] Native V2 switchModel failed: session=${sessionID}; model=${next.id}; ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (!next?.id || !switchedModel) {
          if (!next?.id && continueEligible) {
            await stopQuotaContinuing(sessionID, "models_exhausted", quotaContinue.continueCount(sessionID))
          }
          return { kind: "declined" }
        }
        if (!continueEligible) return { kind: "claimed", nextModel: next.id, continued: false }
        try {
          await context.session.prompt({ sessionID, text: QUOTA_CONTINUE_TEXT, resume: true })
        } catch (error) {
          console.error(`[oh-my-rigel] Native V2 quota continue failed: session=${sessionID}; ${error instanceof Error ? error.message : String(error)}`)
          return { kind: "claimed", nextModel: next.id, continued: false }
        }
        const attempt = quotaContinue.recordContinue(sessionID)
        quotaContinue.logDecision({ sessionID, attempt, outcome: "retrying" })
        return { kind: "claimed", nextModel: next.id, continued: true, attempt }
      } finally {
        quotaContinue.endFailure(sessionID)
      }
    }
    // Seed a delegated child's fallback state at creation time, so a failure
    // that happens BEFORE `http.request` (an unavailable model or variant
    // rejected at V2 model resolution) still has a chain to walk. Without this,
    // `session.execution.failed` would arrive for an untracked session and the
    // reactive fallback could not act.
    const seedChildFallback = async (sessionID, { agent, model } = {}, agentIdentity) => {
      if (typeof sessionID !== "string" || !sessionID) return
      const chain = explicitChainFor(sessionID, agent)
      if (!Array.isArray(chain) || chain.length === 0) return
      const state = sessionFallback.get(sessionID) ?? { chain, failedModels: new Set(), attempts: 0 }
      state.chain = chain
      if (typeof model?.id === "string" && model.id && !isModelExcluded(model, excludeModels) && isModelProviderAllowed(model, allowedProviders)) state.model = model.id
      if (typeof agent === "string" && agent) state.agent = agent
      if (typeof model?.providerID === "string" && model.providerID) state.providerID = model.providerID
      const categoryDescriptor = categoryChildSessions.get(sessionID)
      const route = await resolveModelRoute({ categoryName: categoryDescriptor?.name, agent: agentIdentity ?? agent })
      state.target = route.target
      state.distribution = route.distribution
      sessionFallback.set(sessionID, state)
    }
    const directoryInstructions = createDirectoryInstructionStore({ directory: location.directory })
    const reminders = createNativeToolResultReminders({ storage: context?.storage })
    // Task 19: hydration reads the session transcript to suppress a rule whose
    // emitted marker is still present, so a lost in-memory cache does not
    // re-inject it. An absent session context degrades to an empty transcript.
    const rules = createNativeRulesInjector({
      directory: location.directory,
      getSessionMessages: (sessionID) => (typeof context?.session?.context === "function"
        ? context.session.context({ sessionID })
        : Promise.resolve([])),
    })
    // Inherited V1 auto-update-checker modules remain for Bloque 02 deletion
    // eval, but C2/P01/P05 wiring never supplies registryUrl/packageName (env
    // cannot re-enable parent npm). refresh() always skips without fetch;
    // getNotice() stays empty; no system-prompt OmO notice. Non-blocking start;
    // never installs. Receipt may record outcome "skipped".
    const updateState = createNativeUpdateState({
      storage: context?.storage,
      // QA seam only: a distinct storage key per scenario lets the live lab
      // exercise the newer/equal/failure paths without fighting the daily cache.
      key: process.env.RIGEL_UPDATE_STATE_KEY || "status",
      onError: (error) => console.error(`[oh-my-rigel] update-check storage: ${error instanceof Error ? error.message : String(error)}`),
    })
    // C2/P01/P05: parent OmO version queries are neutralized. The checker
    // modules remain for Bloque 02 deletion eval, but the native wiring never
    // supplies a registry URL or package name (including via RIGEL_UPDATE_PACKAGE /
    // RIGEL_UPDATE_REGISTRY_URL). refresh() always skips without fetch; getNotice()
    // stays empty. Rigel updates only via own repo / rigel-update.
    // RIGEL_UPDATE_STATE_KEY remains a QA storage-key seam only.
    const updateChecker = createNativeUpdateChecker({
      state: updateState,
      fetchImpl: typeof fetch === "function" ? fetch : undefined,
      registryUrl: undefined,
      packageName: undefined,
      currentVersion: process.env.RIGEL_UPDATE_CURRENT_VERSION || readNativeBundledVersion(manifest),
      onReceipt: (event) => writeStateReceipt("update-check.json", event),
      logger: (message) => console.error(`[oh-my-rigel] ${message}`),
    })
    void updateChecker.refresh().catch((error) => {
      console.error(`[oh-my-rigel] update check failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    // Task 19: hashline is gated by the materialized `hashline_edit` gate. When
    // on, the read enhancer tags V2 read output with LINE#ID and an equivalent
    // `hashline_edit` tool validates the anchor hash before writing.
    const hashlineEnabled = nativeGates.hashline_edit === true
    const hashline = hashlineEnabled ? createHashlineReadEnhancer() : undefined
    const hashlineEditTool = hashlineEnabled ? createHashlineEditTool({ directory: location.directory }) : undefined
    // The bidirectional OpenClaw composition owns the outbound dispatch
    // (invoked from the shared event loop below, never a second subscription) and
    // the inbound reply listener (started here, stopped on dispose).
    //
    // Contrato_Transportes_OpenClaw.md S4.2: `openclaw` is a LIVE authority, so
    // the block handed to the composition is resolved from the user+project
    // chain, not read straight out of the install-time manifest. The manifest is
    // consulted ONLY when no layer declares the key (an old install coincides by
    // construction), and an unreadable chain FAILS CLOSED with the error
    // reported: falling back there would re-enable a network surface from a
    // value the runtime could not confirm. A declared block wins WHOLESALE, so
    // deleting a gateway is expressible. Absent or disabled still means a strict
    // no-op with no listener, no dispatch and no network: this resolution performs
    // file reads only, and the first send, never setup, is the earliest point any
    // request can leave the process. `ready` is awaited so a configured
    // listener is running before the first event, and a start failure degrades to
    // disabled instead of failing setup.
    const openclawResolution = resolveNativeOpenclaw({ manifest, directory: location.directory, env: process.env, profileContext })
    for (const diagnostic of openclawResolution.diagnostics) console.error(`[oh-my-rigel] ${diagnostic}`)
    const openclaw = createNativeOpenclaw({
      context,
      config: openclawResolution.config,
      // The resolution state is what makes the live-chain failure a FATAL the
      // report can explain later: `error` means the runtime could not confirm the
      // block, so the surface is inert and the document says why.
      configState: openclawResolution.state,
      // V1 parity: a `session.created` for a delegated child is not a wake. The
      // runtime already tracks delegated children in `childSessionIDs`, the same
      // set the delegation roster uses as `isRootSession`.
      isSubagentSession: (sessionID) => childSessionIDs.has(sessionID),
      log: (line) => console.error(line),
    })
    try {
      await openclaw.ready
    } catch (error) {
      console.error(`[oh-my-rigel] Native V2 openclaw listener start failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Task 19: category-skill reminder. The formatter is built once from the
    // discovered skill registry; `scope` maps to the formatter's `location` so
    // builtin skills are classified as builtin and the rest as user skills.
    const categorySkillReminder = createNativeCategorySkillReminder({
      getSkills: () => skillRegistry.skills.map((skill) => ({ name: skill.name, location: skill.scope })),
      getAgent: async ({ sessionID, agent }) => (await sessionAgentResolver({ sessionID })) ?? agent,
    })
    const writeGuard = createNativeWriteExistingFileGuard({ directory: location.directory })
    const nonInteractiveEnv = createNativeNonInteractiveEnvGuard()
    const commentChecker = createNativeCommentChecker()
    const webFetchGuard = createNativeWebFetchRedirectGuard()
    const planFormatValidator = createNativePlanFormatValidator({ directory: location.directory })
    const prometheusMdOnly = createNativePrometheusMdOnly({ resolveAgent: sessionAgentResolver, directory: location.directory })
    const flowRules = createFlowRules({ truncateAllToolOutputs: readNativeTruncateAllToolOutputs(manifest) })
    // Team mode (Phase-4 Ola 6): when the materialized `team_mode` gate is on
    // and the V2 storage domain exists, the four native team event handlers
    // (idle wake hint, member status, member error, lead orphan) join the same
    // shared event loop instead of opening a second subscription. Handlers are
    // error-isolated inside the module, so one failure never aborts the loop.
    // Per-member worktrees. One manager built from the project canonical root is
    // shared by the team tools (create/delete/approved shutdown) and the
    // lead-orphan handler. `session.move` is the native equivalent of V1
    // launching a member with cwd=its worktree.
    // Per-repo team scope registry: teams, the cleanup journal and worktrees are
    // keyed by the SESSION's repo (resolved per tool call and per event), so one
    // plugin instance serving several repos never collides or cross-cleans.
    const teamScopeRegistry = nativeGates.team_mode === true && typeof context?.storage?.set === "function"
      ? createTeamScopeRegistry({
          storage: context.storage,
          runGit: createGitWorktreeRunner(),
          log: (line) => console.error(line),
          bindSession: typeof context?.session?.move === "function"
            ? async ({ sessionID, directory }) => { await context.session.move({ sessionID, directory, delivery: "queue" }) }
            : undefined,
        })
      : undefined
    const teamEventHandlers = nativeGates.team_mode === true && typeof context?.storage?.set === "function"
      ? createNativeTeamEventHandlers({ storage: context.storage, session: context.session, scopeRegistry: teamScopeRegistry })
      : []
    // Member sessions created by `team_create`. Tracked so the pane layer can mark
    // them persistent: a teammate goes idle after EVERY turn by design, so the
    // ordinary idle-stability close would drop its pane seconds after creation.
    const teamMemberSessionIDs = new Set()
    // The composition owns agent/category/model resolution (the same resolvers
    // `rigel_task` uses), so the team tool file stays host-free and resolves
    // nothing itself. Sequential spawns keep the member/session mapping
    // deterministic and never fan out at the model.
    const teamStartMemberSession = nativeGates.team_mode === true
      ? async (assignment, { leadSessionID, location: leadLocation, worktreePath, bindSession, onSessionCreated } = {}) => {
          if (isCoordinatorAgent(assignment.agent)) {
            throw new Error(`Cannot make coordinator agent "${String(assignment.agent).trim()}" a team member. Select a worker agent or a category instead.`)
          }
          const clients = [context, context.client]
          const agents = await listCallableAgentsFromClients(clients, location)
          const category = assignment.category
            ? await resolveCategoryForChild(clients, assignment.category)
            : undefined
          const agent = category
            ? resolveNamedAgent(agents, "Sisyphus-Junior")
            : resolveNamedAgent(agents, assignment.agent)
          // The member session is created in the LEAD's location, not in the plugin
          // instance's static location: one plugin instance can serve several
          // projects, and a member must work in the tree (and project) of its lead.
          // The whole LocationRef travels, so the member keeps the lead's workspace too.
          const memberLocation = typeof leadLocation?.directory === "string" && leadLocation.directory.length > 0 ? { ...leadLocation } : location
          // instance's static location: one plugin instance can serve several
          // projects, and a member must work in the tree (and project) of its lead.
          // projects, and a member must work in the tree (and project) of its lead.
          const delegated = await delegateNamedAgentFromClients({
            clients,
            location: memberLocation,
            agent,
            prompt: category ? categoryTaskPrompt(assignment.prompt, category) : assignment.prompt,
            background: true,
            model: await resolveDelegationModel(category, agent, assignment.model),
            ...(leadSessionID ? { parentSessionID: leadSessionID } : {}),
            onChildSession: async (sessionID, child) => {
              teamMemberSessionIDs.add(sessionID)
              childSessionIDs.add(sessionID)
              if (category) {
                categoryChildSessions.set(sessionID, {
                  name: category.name,
                  explicit: category.explicit,
                  chain: category.fallbackChain,
                })
              }
              await seedChildFallback(sessionID, child, agent)
              // EVERY child this seam creates is reported to the tool: a client
              // fallback can create a child whose prompt then fails, and that child
              // exists although the caller never receives its id. Reporting it here is
              // what makes it owned (and therefore terminable) instead of an orphan.
              await onSessionCreated?.(sessionID)
              // An isolated member is bound into its OWN worktree BEFORE its first
              // prompt: the prompt is sent right after this hook returns, so a bind
              // that happened later would leave that first turn in the shared tree.
              if (worktreePath) {
                if (typeof bindSession !== "function") {
                  throw new Error("team_create requires a per-member worktree but this host cannot move a member session into it")
                }
                await bindSession({ sessionID, directory: worktreePath })
              }
            },
          })
          return { sessionID: delegated.sessionID, agent: agent.name }
        }
      : undefined
    // Idempotent member teardown. A member pane closes on `session.deleted`, so
    // team_delete must really delete the member session. Every host shape is
    // attempted AND verified: a delete that resolves without deleting leaves a
    // live pane behind, so a resolved promise is never treated as success.
    const teamTerminateMemberSession = nativeGates.team_mode === true
      ? createMemberSessionTerminator({ context })
      : undefined
    // Gating and injectors scan the project namespaces and act only on the team
    // the calling session belongs to.
    const teamGatingRule = teamEventHandlers.length > 0
      ? createNativeTeamGatingRule({ storage: context.storage })
      : undefined
    const teamMailboxInjector = teamEventHandlers.length > 0
      ? createNativeTeamMailboxInjector({ storage: context.storage })
      : undefined
    const teamStatusInjector = teamEventHandlers.length > 0
      ? createNativeTeamStatusInjector({ storage: context.storage })
      : undefined
    // tmux visualization (rewritten feature, gated on team_mode.tmux_visualization):
    // one agent pane per delegated session, ONE MANAGER PER PROJECT.
    //
    // The gate is resolved PER PROJECT DIRECTORY, never once per instance. A
    // single V2 plugin instance can serve several projects while
    // `context.location.directory` is that instance's STATIC location (see
    // `resolveCallingSessionDirectory`), so a setup-time value froze every
    // project in the daemon to whichever project the instance was created for.
    const tmuxVizEnv = context?.options?.tmuxVizEnv ?? process.env
    // Diagnostics must survive the process: in the V2 service the plugin console
    // is a socket, so `console.error` reached no file at all. A live run that
    // created two sessions and zero panes left no trace of WHY, which is
    // indistinguishable from the feature never running.
    const tmuxVizLog = createTmuxVizLogSink({ env: tmuxVizEnv })
    const tmuxVizRealpath = (candidate) => {
      try { return fs.realpathSync(candidate) } catch { return candidate }
    }
    const tmuxVizDiscoveryRunner = (() => {
      const tmuxPath = findExecutableOnPath({ command: "tmux", env: tmuxVizEnv })
      return tmuxPath ? createTmuxVizRunner({ tmuxPath }) : null
    })()
    // The V2 plugin API carries no server URL: fall back to the daemon's own
    // registration. The credential reaches a pane through its environment only,
    // never through a command line.
    const tmuxVizServiceTarget = resolveServiceTarget({ env: tmuxVizEnv })
    const tmuxVizServerUrl = typeof context?.serverUrl === "string" && context.serverUrl
      ? context.serverUrl
      : tmuxVizServiceTarget?.url
    const tmuxVizAttachEnv = buildAttachAuthEnv({ password: tmuxVizServiceTarget?.password })
    // The DURABLE answer to "is this session a team member": read from the team
    // records in the shared V2 storage, so a plugin instance that did not spawn the
    // member still knows it (the TUI owns member panes as often as the daemon does).
    const isDurableTeamMemberSession = createTeamMemberSessionResolver({ storage: context?.storage })
    const tmuxVizProjects = createTmuxVizProjectRegistry({
      manifest,
      env: tmuxVizEnv,
      teamModeEnabled: nativeGates.team_mode === true,
      logger: tmuxVizLog,
      resolveGate: ({ manifest: gateManifest, directory, env: gateEnv }) =>
        resolveNativeTmuxVisualization({ manifest: gateManifest, directory, env: gateEnv, profileContext }),
      discoverPane: async (directory) => {
        if (!tmuxVizDiscoveryRunner) {
          // No tmux binary: the inherited pane is the only signal available.
          return typeof tmuxVizEnv?.TMUX_PANE === "string" && tmuxVizEnv.TMUX_PANE
            ? { paneId: tmuxVizEnv.TMUX_PANE, reason: null }
            : { paneId: null, reason: "tmux binary not found on PATH" }
        }
        // Discovery is AUTHORITATIVE. In the official topology this plugin runs in
        // the `opencode serve --service` daemon, which INHERITS `TMUX`/`TMUX_PANE`
        // from whichever TUI happened to spawn it: that pane can belong to another
        // project, so trusting it would place one project's member pane inside a
        // sibling project's tmux session. Ask the tmux server which pane is the
        // caller of THIS project instead: exactly one unambiguous OpenCode TUI
        // pane, otherwise degrade instead of guessing.
        return discoverCallerPane({
          directory,
          run: (args) => tmuxVizDiscoveryRunner.run(args),
          realpath: tmuxVizRealpath,
          // The pane this daemon inherited, when it was started from inside tmux.
          // It is only ever adopted when discovery has ALREADY validated it as a
          // TUI pane of THIS project, so it cannot pull a member into another
          // project's window; it only breaks a tie between two TUI panes of the
          // same project (a stale session left open), which otherwise degraded
          // the whole feature silently.
          preferredPaneId: typeof tmuxVizEnv?.TMUX_PANE === "string" && tmuxVizEnv.TMUX_PANE.length > 0
            ? tmuxVizEnv.TMUX_PANE
            : undefined,
        })
      },
      createManager: ({ directory, discoveredPaneId, discoveryReason }) =>
        createTmuxVizManager({
          config: context?.config?.team_mode ?? {},
          env: tmuxVizEnv,
          serverUrl: tmuxVizServerUrl,
          directory,
          discoveredPaneId,
          discoveryReason,
          attachEnv: tmuxVizAttachEnv,
          // A team member's pane must outlive its idle turns, and the answer has to be
          // the same for EVERY process that may own that pane: the daemon that spawned
          // the member and the TUI that draws it are separate plugin instances. The
          // DURABLE team record is the shared fact; this instance's set is the same
          // fact cached locally, so a member whose record write has not landed yet is
          // still known here.
          resolvePersistentSession: async (sessionID) => teamMemberSessionIDs.has(sessionID) || (await isDurableTeamMemberSession(sessionID)),
          // Only team members are persistent, so no other session's close behavior changes.
          isPersistentSession: (sessionID) => teamMemberSessionIDs.has(sessionID),
          logger: tmuxVizLog,
          // The host exposes status PER SESSION (`session.status(id)`) and has no
          // aggregate, so the seam is the reader over that accessor. A value the
          // host cannot answer for must read as "unobservable" - never as a
          // status, and never as proof that the seam was observed - or the
          // manager waits out its whole readiness budget for a signal that
          // cannot arrive and defers the spawn forever. The reader never logs and
          // never throws: a degraded read is the caller's decision to make.
          fetchSessionStatus: createSessionStatusReader(context, {
            // One line, once per instance: a live run must name the surface that answered.
            logger: (line) => tmuxVizLog(line),
          }),
        }),
      normalizeDirectory: tmuxVizRealpath,
    })
    const abortBackgroundHandoffs = new AbortController()
    // The background manager owns the tracked background children, the FIFO
    // admission queue (T2 key/limit), the retry classifier, the on-disk
    // continuation marker, and the NON-BLOCKING completion handoff. `runHandoff`
    // is the only effect; the manager schedules it behind a microtask, so the V2
    // event loop that observed a child completion never awaits a slow parent
    // prompt (the head-of-line block the inline `await` used to cause).
    const abortChildSession = (sessionID) => {
      if (typeof context?.session?.interrupt === "function") return context.session.interrupt({ sessionID })
      if (typeof context?.session?.abort === "function") return context.session.abort({ sessionID })
      return undefined
    }
    const backgroundManager = createBackgroundManager({
      directory: location.directory,
      config: context?.config?.background_task,
      abortSignal: abortBackgroundHandoffs.signal,
      // Durable background state goes through the official V2 `ctx.storage`
      // surface (JSON, scoped to the plugin id) when the host exposes it; a
      // file-backed store keeps local tests and storage-less hosts working.
      stateStore: context?.storage && typeof context.storage.get === "function"
        ? createStorageBackgroundState({ storage: context.storage })
        : createFileBackgroundState(location.directory),
      // A restored legacy parent state (written before `parentDirectory` existed)
      // has no project of its own; resolve it from the session rather than ever
      // assuming this instance's location. An unresolved parent gets no marker.
      // Liveness classification for restored holders. The manager reads this
      // from its factory options, so it must be injected here, not into restore().
      probeChild: createRestoredChildProbe({
        readStatus: createSessionStatusReader(context, {
          logger: (line) => console.error(`[oh-my-rigel] ${line}`),
        }),
        getSession: (sessionID) => context.session.get({ sessionID }),
        readContext: (sessionID) => context.session.context({ sessionID }),
        report: (error, info) => console.error(
          `[oh-my-rigel] Native V2 background probe failed: session=${info?.sessionID ?? "unknown"}; ${error instanceof Error ? error.message : String(error)}`,
        ),
      }),
      resolveParentDirectory: (parentSessionID) => resolveCallingSessionDirectory(context, parentSessionID),
      // Admission-before-spawn: the manager decides whether a request may spend a
      // concurrency slot and only then calls this to create/prompt the child. A
      // queued request is never created; it starts here when a slot frees.
      startChild: async (descriptor, onSession) => {
        const clients = [context, context.client].filter(Boolean)
        let startModel = descriptor.modelRef
        let startCategory = descriptor.category
        const missingStartModel = startModel === undefined || startModel === null || startModel === ""
        const startModelBlocked = !missingStartModel
          && (isModelExcluded(startModel, excludeModels) || !isModelProviderAllowed(startModel, allowedProviders))
        const missingRestoredModel = missingStartModel
          && typeof descriptor.modelKey === "string"
          && descriptor.modelKey.length > 0
          && (isExcludedModel(descriptor.modelKey, excludeModels) || !isModelProviderAllowed(descriptor.modelKey, allowedProviders))
        const mustResolveRestrictedMissing = missingStartModel && allowedProviders !== undefined
        if (startModelBlocked || missingRestoredModel || mustResolveRestrictedMissing) {
          if (descriptor.route === "category" && typeof descriptor.category?.name === "string") {
            startCategory = await resolveCategoryForChild(clients, descriptor.category.name)
            startModel = await resolveDelegationModel(startCategory, descriptor.agent)
          } else {
            startModel = await resolveDelegationModel(undefined, descriptor.agent)
          }
        }
        const run = async (client) => {
          const resumeSessionID = descriptor.route === "resume"
            ? (typeof descriptor.resumeSessionID === "string" && descriptor.resumeSessionID
              ? descriptor.resumeSessionID
              : (typeof descriptor.sessionID === "string" && descriptor.sessionID ? descriptor.sessionID : undefined))
            : undefined
          if (resumeSessionID) {
            const resumed = await resumeDelegatedSession({ client, sessionID: resumeSessionID, prompt: `<rigel-task-id>${descriptor.taskId}</rigel-task-id>\n\n${descriptor.prompt}`, background: true })
            onSession(resumed.sessionID)
            return { sessionID: resumed.sessionID }
          }
          const delegated = await delegateNamedAgent({
            client,
            location,
            agent: descriptor.agent,
            prompt: `<rigel-task-id>${descriptor.taskId}</rigel-task-id>\n\n${descriptor.prompt}`,
            background: true,
            model: startModel,
            parentSessionID: descriptor.parentSessionID,
            onChildSession: async (sessionID, child) => {
              onSession(sessionID, child?.model)
              childSessionIDs.add(sessionID)
              if (startCategory) {
                categoryChildSessions.set(sessionID, {
                  name: startCategory.name,
                  explicit: startCategory.explicit,
                  chain: startCategory.fallbackChain,
                })
              }
              await seedChildFallback(sessionID, child, descriptor.agent)
            },
          })
          return { sessionID: delegated.sessionID }
        }
        const diagnostics = []
        for (const client of clients) {
          try {
            return await run(client)
          } catch (error) {
            diagnostics.push(error instanceof Error ? error.message : String(error))
          }
        }
        throw new Error(`OpenCode V2 background child could not be created: ${diagnostics.join("; ")}`)
      },
      abortChild: abortChildSession,
      // Upstream a0b2e96c3: the manager's event-driven errored-idle check reads
      // the child transcript through the same V2 surface the rules injector uses.
      // An absent session context degrades to "no error" (never a false finalize).
      readStoppedError,
      // Upstream 8e705a122: the retry walker must know the child's fallback chain
      // (explicit user chain or the built-in one) to pick the next served model.
      resolveFallbackChain: (record) => explicitChainFor(record.sessionID, record.agent?.name ?? record.agent),
      runHandoff: async ({ sessionID, status, child }) => {
        let result = ""
        if (status === "succeeded" && typeof context?.session?.context === "function") {
          result = completedChildText(await context.session.context({ sessionID }))
        }
        await context.session.prompt({
          sessionID: child.parentSessionID,
          text: backgroundHandoffPrompt({ sessionID, agent: child.agent, status, result, error: child.error }),
          resume: true,
        })
        console.error(`[oh-my-rigel] Native V2 background handoff: child=${sessionID}; parent=${child.parentSessionID}; status=${status}${child.error ? `; error=${String(child.error).slice(0, 200)}` : ""}`)
      },
      onError: (error, info) => {
        console.error(`[oh-my-rigel] Native V2 background handoff failed: child=${info?.sessionID ?? "unknown"}; ${error instanceof Error ? error.message : String(error)}`)
      },
    })
    // T34: one shared pending-compaction incident per session, consumed by both
    // the reactive context-limit recovery and the preemptive trigger, so a
    // session never holds two admitted `session.compact` requests at once.
    const compactionIncident = createNativeCompactionIncidentRegistry()
    // N20: the compaction-in-flight gate is a separate 900 s registry; the
    // admission incident above keeps its 60 s self-heal.
    const compactionInFlight = createNativeCompactionInFlightGate()
    const contextLimitRecovery = createNativeContextLimitRecovery({ session: context.session, incident: compactionIncident })
    const idleGate = createNativeIdleGate()
    const idleContinuations = createNativeIdleContinuations({
      session: context.session,
      backgroundManager,
      resolveAgent: sessionAgentResolver,
    })
    // T20 phase-4 parity: `stopContinuationState` now closes over the background
    // manager, so the FIRST `/stop-continuation` for a session cancels its
    // tracked queued/starting/running descendant children (without clearing the
    // parent's durable state) and writes the shared `sources.stop` marker
    // `stopped`; releasing the stop (clear) writes `idle`. The transition guard
    // lives in `createStopContinuationState`, so repeated stops and non-stopped
    // clears never re-fire. `clearAll` on dispose stays a pure in-memory release.
    let goalController
    const stopContinuationState = createStopContinuationState({
      onStop: async (sessionID) => {
        // A manual stop drops pending todo-continuation countdowns so a stopped
        // session cannot be woken by the enforcer. `onStop` fires only on the
        // not-stopped -> stopped edge.
        todoContinuation.cancelAllCountdowns()
        backgroundManager.cancelDescendants(sessionID, {
          source: "stop-continuation",
          reason: "Continuation stopped via /stop-continuation",
          skipNotification: true,
        })
        writeStopMarker(location.directory, sessionID, "stopped")
        await goalController?.clearGoal(sessionID)
      },
      onClear: (sessionID) => {
        writeStopMarker(location.directory, sessionID, "idle")
      },
    })
    // DEC-8: one dispose fan-out owns the session-scoped cleanup that the
    // `session.deleted` handler used to hand-list. Each store registers here
    // where it exists, so a new stateful surface cannot be forgotten, and a
    // throwing clear is isolated instead of aborting the rest of teardown.
    // The registry is deliberately dumb: it runs registered clears, nothing
    // else. `directoryInstructions` and `categorySkillReminder` each own a
    // per-session Map documented as cleared on session deletion, so they
    // register here; omitting them leaked one entry per deleted session for the
    // whole plugin lifetime. The raw `sessionFallback`, `categoryChildSessions`,
    // `backgroundManager` and `childSessionIDs` collections are wrapped in the
    // store shape the fan-out expects.
    const sessionState = createSessionStateRegistry()
    sessionState.registerStore(reminders)
    sessionState.registerStore(rules)
    sessionState.registerStore(writeGuard)
    sessionState.registerStore(commentChecker)
    sessionState.registerStore(webFetchGuard)
    sessionState.registerStore(directoryInstructions)
    sessionState.registerStore(categorySkillReminder)
    sessionState.registerStore({ clear: (sessionID) => { sessionFallback.delete(sessionID) } })
    sessionState.registerStore(quotaContinue)
    sessionState.registerStore({ clear: (sessionID) => { categoryChildSessions.delete(sessionID) } })
    sessionState.registerStore({ clear: (sessionID) => { backgroundManager.clearSession(sessionID) } })
    sessionState.registerStore({ clear: (sessionID) => { childSessionIDs.delete(sessionID) } })
    sessionState.registerStore({ clear: (sessionID) => skillMcpManager.disconnectSession(sessionID) })
    sessionState.registerStore({ clear: (sessionID) => contextLimitRecovery.clear(sessionID) })
    sessionState.registerStore({ clear: (sessionID) => compactionInFlight.clear(sessionID) })
    sessionState.registerStore({ clear: (sessionID) => idleGate.clear(sessionID) })
    sessionState.registerStore({ clear: (sessionID) => idleContinuations.clear(sessionID) })
    // A deleted session releases its stop-continuation flag.
    sessionState.registerStore({
      clear: (sessionID) => {
        stopContinuationState.clear(sessionID)
        // A deleted session drops both compaction snapshots too, matching
        // the V1 preserver's `session.idle` / `session.deleted` cleanup. The
        // preserver is created below; the closure reads it at dispose time.
        compactionTodoPreserver.forget?.(sessionID)
        // And its todo-continuation bookkeeping, so a deleted session cannot
        // leave a stale cooldown/stagnation state behind.
        todoContinuation.clear(sessionID)
      },
    })
    // Session/todo surface (Fase 3 T5b). V2 has no native session-todo API, so
    // the runtime owns a per-session registry over `ctx.storage`: the task tools
    // write it through `syncTodos`, and the session_* tools read real todos from
    // it. An absent storage domain degrades to no registry (readTodos undefined)
    // rather than a fabricated empty constant.
    const sessionTodoStore = context?.storage
      && typeof context.storage.get === "function"
      && typeof context.storage.set === "function"
      ? createV2SessionTodoStore({ storage: context.storage })
      : undefined
    // The companion CLI plugin cannot read this server-process store, so the
    // owner mirrors each write to a per-session pending file under the shared
    // XDG state root (V2-native equivalent of V1's continuation `todo` source).
    // The CLI reads that file for the `skipIfIncompleteTodos` gate; the store's
    // own behavior is unchanged.
    const todoBridgeStateRoot = resolveBridgeStateRoot(process.env)
    const bridgedTodoStore = wrapTodoStoreWithPending(sessionTodoStore, { stateRoot: todoBridgeStateRoot })
    const readTodos = bridgedTodoStore ? (sessionID) => bridgedTodoStore.readTodos(sessionID) : undefined
    const taskTodoSync = bridgedTodoStore ? createTaskTodoSync({ store: bridgedTodoStore }) : undefined
    // A deleted session drops its pending-todo bridge file too.
    sessionState.registerStore({ clear: (sessionID) => clearTodoPending({ stateRoot: todoBridgeStateRoot, sessionID }) })
    // The compaction todo-preserver keeps detailed todos alive across a
    // context-window compaction. It snapshots the registry before the summary
    // request (capture), restores the snapshot once the summary lands
    // (restore), and blocks a late all-Atlas-bootstrap `todowrite` from erasing
    // the restored work (beforeTodoWrite). With no storage domain the store is
    // absent; the preserver degrades to a no-op surface rather than failing.
    const compactionTodoPreserver = createNativeCompactionTodoPreserver({ store: bridgedTodoStore })
    // Todo-continuation enforcer: reads the real session todos, transcript and
    // owning agent, then injects the V1 continuation directive on an accepted
    // idle edge. Every blocker (pending/unanswered question, last-assistant
    // abort, compaction guard, skip agent, background work, manual stop) is
    // resolved from a real V2 surface, and the progress/stagnation/failure
    // bookkeeping is consumed from the state store and updated on injection.
    const getSessionMessages = typeof context?.session?.context === "function"
      ? (sessionID) => context.session.context({ sessionID })
      : undefined
    // T34: preemptive compaction (V1 `experimental.preemptive_compaction`, off by
    // default). The trigger reads the session's provider-reported token usage
    // from the transcript (`ctx.session.context`, the V1 `message.updated` info
    // equivalent), resolves the model's real context window from the V2 model
    // inventory, and asks the host to compact through `ctx.session.compact`
    // before the window overflows. A gate-off runtime never builds it, so the
    // path is a verifiable no-op.
    const modelContextLimits = new Map()
    const readModelContextLimit = async ({ providerID, modelID }) => {
      if (typeof providerID !== "string" || typeof modelID !== "string" || !providerID || !modelID) return undefined
      const key = `${providerID}/${modelID}`
      if (modelContextLimits.has(key)) return modelContextLimits.get(key)
      const models = await readAvailableModels()
      if (Array.isArray(models)) {
        for (const row of models) {
          const rowProvider = row?.providerID ?? row?.provider
          const rowModel = row?.id ?? row?.modelID
          const limit = row?.limit?.context
          if (typeof rowProvider === "string" && typeof rowModel === "string" && typeof limit === "number" && limit > 0) {
            modelContextLimits.set(`${rowProvider}/${rowModel}`, limit)
          }
        }
      }
      return modelContextLimits.get(key)
    }
    // T34 threshold: the live user+project chain declares it when the user edits
    // `omo.jsonc`; the install-time manifest is the fallback ONLY when the key is
    // absent, and a chain that cannot confirm the value falls closed to the V1
    // 0.78 default instead of a stale manifest value. Resolved only when the gate
    // is on, so a gate-off runtime does no extra config IO.
    const preemptiveThreshold = nativeGates.preemptive_compaction === true
      ? resolveNativePreemptiveThreshold({ manifest, directory: location.directory, env: process.env, profileContext })
      : undefined
    for (const diagnostic of preemptiveThreshold?.diagnostics ?? []) console.error(`[oh-my-rigel] ${diagnostic}`)
    const preemptiveCompaction = nativeGates.preemptive_compaction === true
      && typeof context?.session?.compact === "function"
      && typeof getSessionMessages === "function"
      ? createNativePreemptiveCompaction({
        threshold: preemptiveThreshold.value,
        readUsage: async (sessionID) => readAssistantUsage(await getSessionMessages(sessionID)),
        resolveContextLimit: async ({ providerID, modelID }) => {
          try {
            const modelContextLimit = await readModelContextLimit({ providerID, modelID })
            return resolveNativeContextLimit({ providerID, modelID, modelContextLimit, env: process.env })
          } catch (error) {
            console.error(`[oh-my-rigel] Native V2 preemptive compaction limit resolution failed: ${error instanceof Error ? error.message : String(error)}`)
            return null
          }
        },
        requestCompact: ({ sessionID }) => context.session.compact({ sessionID }),
        incident: compactionIncident,
        log: (message) => console.error(message),
        onDecision: (event) => writeStateReceipt("preemptive-compaction.json", event),
      })
      : undefined
    if (preemptiveCompaction) {
      // `clear` also releases the shared incident for the session.
      sessionState.registerStore({ clear: (sessionID) => preemptiveCompaction.clear(sessionID) })
    }
    // V1's countdown existed to render a TUI toast; the headless V2 runtime has
    // no such surface, so the default is the V1 two-second countdown
    // (`COUNTDOWN_SECONDS = 2`), still owned and cancellable by the enforcer.
    // `RIGEL_TODO_CONTINUATION_COUNTDOWN_MS` overrides the delay.
    const configuredCountdownMs = Number(process.env.RIGEL_TODO_CONTINUATION_COUNTDOWN_MS)
    // Default-off QA seam: inert unless a control file exists under the
    // runtime's own state root. It is the only way to drive the failure/cooldown
    // gate from the lab, because the V2 host accepts an internal prompt at
    // enqueue and reports provider/model/session failures later as
    // `session.error` instead of rejecting `dispatch`.
    const todoContinuationQa = createTodoContinuationQa()
    const todoContinuation = createNativeTodoContinuationEnforcer({
      readTodos,
      getMessages: getSessionMessages,
      resolveAgent: sessionAgentResolver,
      backgroundManager,
      hasBackgroundWork: (sessionID) =>
        (backgroundManager?.activeCount?.(sessionID) ?? 0) + (backgroundManager?.pendingWakeCount?.(sessionID) ?? 0) > 0,
      isDelegatedChild: (sessionID) => childSessionIDs.has(sessionID),
      isRecovering: (sessionID) => compactionIncident.has(sessionID),
      isContinuationStopped: (sessionID) => stopContinuationState.isStopped?.(sessionID) ?? false,
      dispatch: todoContinuationQa.wrapDispatch(({ sessionID, text }) => context.session.prompt({ sessionID, text, resume: true })),
      countdownMs: Number.isFinite(configuredCountdownMs) && configuredCountdownMs >= 0 ? configuredCountdownMs : 2000,
      onError: (message) => console.error(message),
    })
    // Task 15: the monitor registry is created inside `tool.transform` (it needs
    // the V2 pty/storage/event domains) and disposed on teardown. It is `let`
    // because the transform callback runs after this declaration.
    let nativeToolRegistry
    let claudeCodeHooks
    // Tool names registered by the main tool.transform (session/look_at/monitor
    // families), captured for the max_tools total-surface cap.
    let coreFamilyToolNames = []
    // (`session.compacted`, and the streamed `session.compaction.*` /
    // `session.next.compaction.*` families). Any of them clears the
    // file-read-scoped context so the next read re-injects.
    const compactionEventTypes = new Set([
      "session.compacted",
      "session.compaction.started",
      "session.compaction.ended",
      "session.compaction.failed",
      "session.next.compaction.started",
      "session.next.compaction.ended",
    ])
    const recoveryOwnerRelease = registerRuntimeFallbackRecoveryOwner()
    const eventSubscription = typeof context?.event?.subscribe === "function"
      ? (async () => {
        try {
          for await (const event of context.event.subscribe({ signal: abortBackgroundHandoffs.signal })) {
            const sessionID = event?.sessionID ?? event?.data?.sessionID ?? event?.data?.session?.id ?? event?.properties?.sessionID
            const recoveryEvent = typeof sessionID === "string" && (event.type === "session.execution.failed" || event.type === "session.error")
            if (recoveryEvent) openClaim(event, sessionID)
            // N20: arm before the recovery handler and close before the reactive
            // fallback below. `session.idle` never closes it; an execution
            // failure never closes it either.
            if (typeof sessionID === "string") compactionInFlight.observeEvent({ ...event, sessionID })
            // N20 + #11(B): one event-aware suppression decision per event,
            // computed right after observing it and before the context-limit
            // recovery handler. A failure in the compaction lane must reach
            // neither the recovery (`session.compact`) nor the reactive
            // fallback; both share this single decision, so the latch is
            // consumed once per event, never once per handler.
            const compactionLane = typeof sessionID === "string"
              && compactionInFlight.suppressesFailureEvent(
                { ...event, sessionID },
                { retryInFlight: quotaContinue.isFailureInFlight(sessionID) },
              )
            await claudeCodeHooks?.handleEvent?.({ ...event, sessionID })
            if (!compactionLane) await contextLimitRecovery.handle({ ...event, sessionID })
            // OpenClaw outbound rides the SAME shared subscription. V2's
            // session-start and session-end raw events map to the V1 hook keys;
            // the stop edge is the normalized idle below (`session.idle` is not
            // emitted by the headless server, so it is derived from
            // `session.execution.succeeded` / `session.status`). The dispatch is
            // fire-and-forget so a slow gateway can never head-of-line block the
            // loop, and a failure is isolated here instead of aborting the
            // subscription.
            if (openclaw?.enabled && (event.type === "session.created" || event.type === "session.deleted")) {
              void openclaw.handleEvent({ ...event, sessionID }).catch((error) => {
                console.error(`[oh-my-rigel] Native V2 openclaw dispatch failed: ${error instanceof Error ? error.message : String(error)}`)
              })
            }
            // Observe abort / token-limit / unrecoverable errors, compaction
            // epochs and message activity so the continuation skip gates reflect
            // real session state instead of constants.
            await todoContinuation.onEvent(event)
            // Event-driven wake retry. A parent-prompt failure leaves the wake
            // pending; the next event re-queues it, so no timer or poller is
            // needed. A no-op when nothing is pending.
            backgroundManager.retryPendingWakes()
            if (event.type === "session.deleted" && typeof sessionID === "string") {
              // DEC-8: one fan-out, so `backgroundChildren` and
              // `childSessionIDs` are cleared together with the stores and can
              // no longer be omitted from a hand-maintained list. A throwing
              // clear is isolated by the registry and never stops the rest.
              await sessionState.disposeSession(sessionID)
              noSisyphusGpt.clear(sessionID)
              // A deleted session may be a PARENT; its queued descriptors have no
              // session id, so they must be withdrawn before any creation and its
              // running children aborted.
              backgroundManager.clearParent(sessionID)
            }
            // Task 12: the keyword state follows the V1 event contract inside
            // this same loop. A real compaction flags the explicit ultrawork
            // record for restoration on the next request; deleting a session
            // clears both keyword stores. `handleEvent` ignores every other
            // type, so no second subscription is needed.
            if (typeof sessionID === "string") {
              if (event.type === "session.next.compaction.started") keywordState.markNeedsRestoration(sessionID)
              else keywordState.handleEvent({ type: event.type, sessionID })
              const idle = idleGate.accept({ ...event, sessionID })
              if (idle) {
                // The V1 "stop" wake fires on the accepted idle edge. The
                // edge is already normalized to `session.idle` by the gate, which
                // is the hook key the OpenClaw map expects.
                if (openclaw?.enabled) {
                  void openclaw.handleEvent({ ...idle, sessionID, projectPath: event.projectPath }).catch((error) => {
                    console.error(`[oh-my-rigel] Native V2 openclaw idle dispatch failed: ${error instanceof Error ? error.message : String(error)}`)
                  })
                }
                await idleContinuations.handle(idle)
                // Upstream a0b2e96c3's terminal-errored finalization is owned by
                // the `session.execution.failed` handler below (`handleChildFailure`):
                // a terminal errored child never emits an accepted idle edge
                // (V2 emits `execution.failed`, then idles the session internally
                // with no plugin-visible idle event), so there is nothing to check
                // here. Adding an errored-idle check on this edge would be a
                // fictional no-op and a latent double-finalize.
                // The todo-continuation enforcer rides the SAME accepted idle
                // edge, after the background hint. The cooldown and the rest of
                // the gate make a duplicate idle a no-op.
                const decision = await todoContinuation.handleIdle(sessionID)
                todoContinuationQa.observeAfterIdle({ sessionID, decision, state: todoContinuation.getState(sessionID) })
              }
            }
            // Once a compaction lands, restore the pre-compaction detailed
            // todos the summary dropped. Idempotent, so a repeated event (the V2
            // stream may deliver `session.compacted` and `session.compaction.ended`
            // for one compaction) is harmless.
            if (typeof sessionID === "string" && (event.type === "session.compacted" || event.type === "session.compaction.ended")) {
              try {
                await compactionTodoPreserver.restore(sessionID)
              } catch (error) {
                console.error(`[oh-my-rigel] Native V2 compaction todo restore failed: ${error instanceof Error ? error.message : String(error)}`)
              }
              // T34: a landed compaction ends its incident and re-arms the
              // preemptive trigger, and (V1 parity) arms the post-compaction
              // degradation monitor for the fresh epoch.
              preemptiveCompaction?.onCompacted(sessionID)
            }
            // Task 19: a real V2 compaction clears the file-read-scoped rule and
            // directory context, so the next read re-injects instead of relying
            // on a pre-compaction cache. A receipt records the clear observably.
            if (typeof sessionID === "string" && compactionEventTypes.has(event.type)) {
              rules.clear(sessionID)
              directoryInstructions.clear(sessionID)
              writeStateReceipt("context-cleared-on-compaction.json", { sessionID, eventType: event.type })
            }
            // Reactive fallback: a failed execution marks the last-sent model
            // failed for that session, so the next request resolves the next
            // reachable rung. Independent of the background-handoff wake.
            if (typeof sessionID === "string" && (event.type === "session.execution.failed" || event.type === "session.error")) {
              // N20: while a compaction is in flight (or for the single paired
              // failure right after it failed) the reactive owner keeps the
              // claim as `retry-owned` instead of switching models or continuing,
              // so N18 never authorizes a competing background relaunch.
              const outcome = compactionLane
                ? { kind: "compaction-in-flight" }
                : await applyReactiveFallback(sessionID, event)
              settleClaim(event, outcome.kind === "declined" ? "declined" : "retry-owned")
            }
            // Task 15: a monitor's PTY exit is observed here so its record
            // transitions to `exited` without polling. The registry is created
            // later in `tool.transform`; guard for the pre-registration window.
            if (nativeToolRegistry && typeof nativeToolRegistry.handleEvent === "function") {
              await nativeToolRegistry.handleEvent(event)
            }
            // T17: flow event handlers land in this same loop. No binder
            // contributes one today, so the frozen array is empty and the loop
            // is inert; a future handler is awaited here instead of opening a
            // second subscription.
            for (const handler of flowRules.eventHandlers) {
              if (typeof handler === "function") await handler(event)
            }
            // Team event handlers (idle wake hint / member status / member
            // error / lead orphan). Empty unless the team_mode gate is on.
            for (const handler of teamEventHandlers) {
              if (typeof handler === "function") await handler(event)
            }
            // tmux visualization: pane activity, child-session spawn and cleanup.
            // Activity and close are broadcast: every manager ignores sessions it
            // does not track. A spawn resolves the CHILD's OWN project from the
            // payload the host actually emits (`properties.info.directory`, the
            // top-level `Session.directory`) and routes only to that project's
            // manager; an unresolvable project fails closed instead of inheriting
            // this instance's static location.
            const tmuxVizManagers = tmuxVizProjects.all()
            for (const manager of tmuxVizManagers) manager.onEvent(event)
            if (event.type === "session.created") {
              const childSession = resolveChildSessionInfo(event)
              const projectDirectory = childSession?.directory
                ?? await resolveCallingSessionDirectory(context, childSession?.id)
              const projectManager = projectDirectory ? await tmuxVizProjects.ensure(projectDirectory) : null
              if (projectManager) await projectManager.onSessionCreated(event, childSession)
            }
            if (event.type === "session.deleted" && typeof sessionID === "string") {
              await Promise.all(tmuxVizManagers.map((manager) => manager.onSessionDeleted({ sessionID })))
            }
            if (typeof sessionID !== "string" || !backgroundManager.has(sessionID)) continue
            if (event.type === "session.execution.failed") {
              // Upstream 8e705a122: classify the child failure before finalizing.
              // A retryable failure re-launches on the next model a connected
              // provider actually serves; an unserved chain finalizes as failed.
              // N18: the background manager may relaunch ONLY when the reactive
              // recovery owner explicitly declined this event.
              const recoveryDecision = await awaitClaim(event, { timeoutMs: 20_000 })
              const rows = await readAvailableModels()
              const modelsByProvider = rows ? {} : undefined
              for (const row of rows ?? []) {
                const providerID = row.providerID ?? row.provider
                const id = row.id ?? row.modelID
                if (typeof providerID === "string" && typeof id === "string") {
                  if (!modelsByProvider[providerID]) modelsByProvider[providerID] = []
                  modelsByProvider[providerID].push(id)
                }
              }
              await backgroundManager.handleChildFailure({
                sessionID,
                connectedProviders: modelsByProvider ? Object.keys(modelsByProvider) : undefined,
                modelsByProvider,
                modelInventory: rows,
                allowRetry: recoveryDecision === "declined",
              })
              continue
            }
            const status = event.type === "session.execution.succeeded" ? "succeeded"
              : event.type === "session.execution.interrupted" ? "interrupted"
                : undefined
            // ENQUEUE, never await: one slow handoff must not block the next
            // event (compaction, reactive fallback, monitor) from being handled.
            if (status) backgroundManager.enqueueHandoff(sessionID, status)
          }
        } catch (error) {
          if (!abortBackgroundHandoffs.signal.aborted) {
            console.error(`[oh-my-rigel] Native V2 background event subscription failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      })()
      : undefined
    // The monitor engine runs a real V2 persistent terminal served over the
    // host HTTP API, and the session family needs the HTTP enumeration endpoint
    // whenever the setup context exposes no in-process `session.list`. Build the
    // identity-gated server API and verify it once; only a verified API is handed
    // to the tool families, so a context that can enumerate in-process (or has no
    // resolvable local server) keeps today's behavior. The probe sends nothing
    // unless the origin is this host's own server and the credential from the
    // host's own service handoff resolves (fails closed). `interactive_bash` runs
    // its persistent terminal over the same verified API, but that alone never
    // changes what the tool families see: they get the API only under the
    // conditions above, so session enumeration keeps its in-process path.
    const familiesNeedServerApi = nativeGates.monitor === true || !hasInProcessSessionEnumeration(context)
    const needsServerApi = familiesNeedServerApi || nativeGates.interactive_bash === true
    const serverApi = needsServerApi
      ? createServerApi({ argv: process.argv, env: process.env, context })
      : undefined
    if (serverApi) {
      try {
        await serverApi.verifyIdentity()
      } catch (error) {
        console.error(`[oh-my-rigel] Native V2 server API identity probe failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const toolServerApi = serverApi?.available ? serverApi : undefined
    const familiesServerApi = familiesNeedServerApi ? toolServerApi : undefined
    // `interactive_bash` backend: the verified API's persistent PTY behind an
    // `env -i` allowlist, rooted in the calling session's directory. Managed
    // service topology only: `unavailable` (no verified API, a server password
    // selector in the process environment, no env wrapper) blocks the family
    // outright, and no legacy tmux/ctx.pty backend may stand in.
    const interactiveBackend = nativeGates.interactive_bash === true
      ? resolveInteractiveTerminalBackend({
        serverApi: toolServerApi,
        env: process.env,
        resolveSessionDirectory: (sessionID) => resolveCallingSessionDirectory(context, sessionID),
      })
      : undefined

    const registration = await context.tool.transform((hostEditor) => {
      // The live `disabled_tools` denylist is a REGISTRATION filter here, exactly
      // like V1 `filterDisabledTools`: a disabled name never reaches the host
      // registry, so the model is never offered it. Every registration below goes
      // through this filtered view, and the same names are refused again at
      // execution for the tools the host owns and this runtime does not register.
      const editor = createDisabledToolEditor(hostEditor, disabledToolSet)
      // Keep the host's native webfetch identity, schema, description, and
      // output contract, but replace its redirecting executor. The replacement
      // owns each hop so permission.assert runs before any request to it.
      updateNativeWebFetchDefinition(editor, { permission: context?.permission })
      const before = editor.get?.(taskName)
      // Register the skill MCP tool before the delegation tool so a single
      // editor.add capture (used by the runtime tests) still resolves to
      // `rigel_task`. Only expose it once a skill was discovered; a host with
      // no skill MCP server has nothing for it to call.
      if (skillRegistry.skills.length > 0) {
        editor.add(createSkillMcpToolDefinition({
          manager: skillMcpManager,
          getSkills: async () => await resolveRuntimeSkills(),
        }))
      }
      editor.add({
        name: taskName,
        options: { codemode: false },
        description: createTaskPresentation(categoryRoster),
        input: createTaskInput(categoryRoster),
        execute: async (input, toolContext) => {
          console.error(`[oh-my-rigel] Native V2 task context: name=${taskName}; setup=${Object.keys(context ?? {}).sort().join(",")}; tool=${Object.keys(toolContext ?? {}).sort().join(",")}`)
          // N45: `task_id` is overloaded. `cancel: true` carries a `bg_<uuid>`
          // background task id and is left untouched; a continuation/reopen
          // carries an OpenCode V2 session id, whose schema prefix is `ses`.
          // A hallucinated slug (e.g. `explore_segment_uri`) would otherwise be
          // sent to `session.prompt` and retried by the host forever.
          let taskID = typeof input.task_id === "string" ? input.task_id.trim() : undefined
          if (input.cancel !== true && typeof input.task_id === "string") {
            if (!taskID) {
              taskID = undefined
            } else if (!taskID.startsWith("ses")) {
              console.error(`[oh-my-rigel] Native V2 task ignored a task_id that is not a session id (expected a "ses" prefix): ${JSON.stringify(taskID)}`)
              taskID = undefined
            }
          }
          const routedInput = input.cancel === true ? input : { ...input, task_id: taskID }
          const routeError = taskRouteError(routedInput)
          if (routeError) throw new Error(routeError)
          if (isCoordinatorAgent(input.subagent_type)) {
            throw new Error(`Cannot delegate to coordinator agent "${String(input.subagent_type).trim()}" via task. Coordinator agents (prometheus) own the orchestration loop and must not be used as subagent targets - doing so creates duplicate coordinators and conflicting team state. Select a worker agent instead.`)
          }
          // In the V2 setup() API, the context itself is the typed service
          // surface. Tool execution receives only turn metadata, not a second
          // API client. Do not assume the V1 `context.client` shape.
          const clients = [context, context.client, toolContext?.client]
          const signal = toolContext?.signal ?? toolContext?.abortSignal
          if (signal?.aborted) throw new Error("Task interrupted")
          const awaitReady = async (decision) => {
            if (signal?.aborted) {
              backgroundManager.cancel(decision.taskId)
              throw new Error("Task interrupted")
            }
            const onAbort = () => { backgroundManager.cancel(decision.taskId) }
            if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true })
            try {
              return await decision.ready
            } finally {
              signal?.removeEventListener?.("abort", onAbort)
            }
          }
          // Cancellation runs before any skill work or spawn: a queued cancel
          // withdraws the descriptor with ZERO session.create / session.prompt.
          if (input.cancel === true && typeof input.task_id === "string" && input.task_id.trim()) {
            const target = input.task_id.trim()
            const result = backgroundManager.cancel(target)
            return {
              content: result.cancelled
                ? `Cancelled background task ${target} (mode: ${result.mode}).`
                : `No background task matched ${target} (mode: ${result.mode}).`,
              metadata: { taskId: target, cancelled: result.cancelled, mode: result.mode },
            }
          }
          const requestedSkills = Array.isArray(input.load_skills)
            ? input.load_skills.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim())
            : []
          // Inject the real skill bodies each requested name resolves to.
          // Unknown or disabled names are reported, never silently rewritten
          // into a fake "loaded" notice.
          const prompt = await applyRequestedSkills(input.prompt, requestedSkills, { resolveSkill: resolveSkillForChild })
          const isBackground = input.run_in_background === true
          const parentSessionID = toolContext?.sessionID
          // Anchor a background child's continuation marker to the calling
          // session's own project, not the plugin instance's static location.
          const parentDirectory = isBackground ? await resolveCallingSessionDirectory(context, parentSessionID) : undefined
          if (taskID) {
            if (!isBackground) {
              const resumed = await resumeDelegatedSessionFromClients({ clients, sessionID: taskID, prompt, background: false, signal, abortChild: abortChildSession })
              return taskResult(resumed)
            }
            const decision = backgroundManager.admit({
              parentSessionID,
              parentDirectory,
              route: "resume",
              resumeSessionID: taskID,
              // A resumed child keeps its own agent; no synthetic name is emitted.
              prompt,
              modelKey: "",
              loadSkills: requestedSkills,
            })
            if (decision.queued) return queuedTaskResult(decision)
            if (!decision.admitted) {
              throw new Error(`A background task requires a parent session; none was available (${decision.reason ?? "unknown"}).`)
            }
            const started = await awaitReady(decision)
            if (!started?.sessionID) {
              throw new Error("The background child was admitted but did not start.")
            }
            return taskResult({ sessionID: started.sessionID, background: true, taskId: decision.taskId })
          }
          const agents = await listCallableAgentsFromClients(clients, location)
          const category = input.category
            ? await resolveCategoryForChild(clients, input.category)
            : undefined
          const agent = category
            ? resolveNamedAgent(agents, "Sisyphus-Junior")
            : resolveNamedAgent(agents, input.subagent_type)
          const effectivePrompt = category ? categoryTaskPrompt(prompt, category) : prompt
          if (!isBackground) {
            const delegated = await delegateNamedAgentFromClients({
              clients,
              location,
              agent,
              prompt: effectivePrompt,
              background: false,
              model: await resolveDelegationModel(category, agent),
              parentSessionID,
              signal,
              abortChild: abortChildSession,
              onChildSession: async (sessionID, child) => {
                childSessionIDs.add(sessionID)
                if (category) {
                  categoryChildSessions.set(sessionID, {
                    name: category.name,
                    explicit: category.explicit,
                    chain: category.fallbackChain,
                  })
                }
                await seedChildFallback(sessionID, child, agent)
              },
            })
            return taskResult(delegated)
          }
          // Background: admit BEFORE any create/prompt. A queued request keeps an
          // executable descriptor and starts NOTHING until a slot frees.
          const decision = backgroundManager.admit({
            parentSessionID,
            parentDirectory,
            route: category ? "category" : "subagent",
            agent,
            category,
            subagentType: input.subagent_type,
            model: await resolveDelegationModel(category, agent),
            modelKey: preSpawnModelKey(category, agent, agentOverrides, excludeModels, allowedProviders),
            prompt: effectivePrompt,
            loadSkills: requestedSkills,
          })
          if (decision.queued) return queuedTaskResult(decision, agent.name)
          if (!decision.admitted) {
            throw new Error(`A background task requires a parent session; none was available (${decision.reason ?? "unknown"}).`)
          }
          const started = await awaitReady(decision)
          if (!started?.sessionID) {
            throw new Error("The background child was admitted but did not start.")
          }
          return taskResult({ sessionID: started.sessionID, agent: agent.name, background: true, taskId: decision.taskId })
        },
      })
      if (process.env.RIGEL_NATIVE_ASSERT_TOOL_REGISTRATION === "1") {
        const after = editor.get?.(taskName)
        console.error(`[oh-my-rigel] Native V2 task registration probe: name=${taskName}; editor=${Object.keys(editor ?? {}).sort().join(",")}; before=${Boolean(before)}; after=${Boolean(after)}`)
      }
      // Task 15: register the session, look_at, and (gate-permitting) monitor
      // families through the F2 aggregator. The aggregator reads the manifest's
      // materialized gates via the config adapter, so a disabled family adds no
      // tool name to the editor.
      const families = createNativeToolFamilies({
        clients: [context, context.client],
        location,
        manifest,
        context,
        pluginConfig: context?.config,
        // The runtime-resolved gates (LIVE vs BAKED policy), so the families this
        // aggregator builds agree with every other gate consumer in this setup.
        gates: nativeGates,
        // The per-session todo registry this runtime owns (Fase 3 T5b). Without
        // it `session_info`/`session_read` can only report an empty list while
        // the task tools silently wrote nothing a session could read back.
        readTodos,
        // Only a verified server API reaches the aggregator, which hands it
        // to the monitor terminal port and nothing else. Undefined when the host
        // exposes no verified loopback server, so the monitor family stays inert.
        serverApi: familiesServerApi,
        // The look_at child must resolve its start model the way the delegation
        // path does. JSON-only: a user pin is honored, and with no pin the child
        // inherits the OpenCode global (the resolver returns undefined). Without
        // this the child ran model-less (`session_v2.model=NULL`) even with a pin.
        resolveLookAtModel: () => resolveDelegationModel(undefined, { name: MULTIMODAL_LOOKER_AGENT }),
      })
      nativeToolRegistry = families.registry
      coreFamilyToolNames = Object.keys(families.tools)
      for (const [name, definition] of Object.entries(families.tools)) {
        // Every family tool returns a V1-style value (the monitor and session
        // tools return strings). The V2 host requires a result object, so the
        // family tools go through the same registration-seam normalizer the
        // conditional tools and `hashline_edit` use; without it a string return
        // crashes the host (`"output" in s` on a primitive).
        editor.add({ name, options: { codemode: false }, ...normalizeToolDefinition(definition) })
      }
      if (hashlineEditTool) {
        editor.add({ name: "hashline_edit", options: { codemode: false }, ...normalizeToolDefinition(hashlineEditTool) })
      }
      // Register the working `todo-description-override`
      // `todowrite` tool whose description is the exact V1 TODOWRITE_DESCRIPTION,
      // so the model receives the V1 todo-format contract in its tool schema. This
      // is the V2 equivalent of V1's `tool.definition` rewrite; the override is
      // applied at definition-build (only to definitions the runtime owns) and the
      // tool is backed by the runtime's own per-session todo store. Registered in
      // this single transform callback so it lands in the same tool set as the
      // others, and it never mutates a host-owned tool.
      registerNativeTodoTool(editor, {
        store: bridgedTodoStore,
        // The same preserver that restored the snapshot also guards the
        // next `todowrite`, so a late all-bootstrap write cannot erase the
        // restored detailed todos.
        beforeWrite: (sessionID, todos) => compactionTodoPreserver.beforeTodoWrite(sessionID, todos),
      })
      // slashcommand (Ola 6): the model-facing command discovery. V2 owns the
      // command catalog, so the native tool reads ctx.command.list() instead of
      // walking project directories like V1.
      if (typeof context?.command?.list === "function") {
        editor.add(createSlashcommandTool({ listCommands: () => context.command.list() }))
      }
      // `/rigel_setting` deterministic tool: the structured read/write surface
      // the guided command drives. It resolves the profile and the layer chain
      // from the same environment the reader uses, refuses an inert or
      // engine-owned key, and delegates every mutation to the settings writer, so
      // one confirmation-gated write authority exists for this surface. The
      // filtered editor above keeps `disabled_tools` authoritative over the name.
      registerSettingTool(editor, {
        disabledTools: disabledLists.tools,
        definition: createSettingTool({
          env: process.env,
          home: process.env.HOME,
          directory: location.directory,
          // The same materialized manifest the reader folds as the LAST
          // source of the active profile, so a runtime launched without
          // `OMO_PROFILE` still targets the profile baked at install time.
          manifest,
          profileContext,
          resolveAgent: sessionAgentResolver,
        }),
      })
      // V1-parity `glob`/`grep`. The host builtins diverge from the V1 owner
      // contract (`packages/omo-opencode/src/tools/{glob,grep}`): hidden default,
      // follow and depth, output modes, per-file limits and the result format all
      // differ. The runtime registers native ports under the same names, so a
      // later registration overrides the host tool with V1-exact behavior for the
      // same observable call, with no extra options required from the model.
      for (const definition of createGlobGrepTools({ directory: location.directory })) {
        editor.add(definition)
      }
    })
    // Ordered rule chains for the two V2 tool hooks. Each built-in rule keeps
    // the exact position it had as an inline await, and the flow binders
    // (T13/T14) are appended after every built-in rule. The declared order is
    // frozen in `rigel-v2-native-flow-rules.mjs`. `runOrderedRules` isolates a
    // throwing rule: the failure is recorded and reported by
    // `reportRuleFailure`, and every rule after it still runs; the blocking
    // guards are then re-asserted at this hook boundary by `createBlockingRuleRunner`.
    const nativeAfterRules = [
      { name: "hashline-read-enhancer", run: (event) => hashline?.after(event) },
      { name: "tool-result-reminders", run: (event) => reminders.after(event) },
      { name: "category-skill-reminder", run: (event) => categorySkillReminder.after(event) },
      { name: "recovery-reminder", run: (event) => applyNativeRecoveryReminder(event) },
      { name: "rules-injector", run: (event) => rules.after(event) },
      { name: "comment-checker", run: (event) => commentChecker.after(event) },
      { name: "plan-format-validator", run: (event) => planFormatValidator.after(event) },
      { name: "webfetch-redirect-guard", run: (event) => webFetchGuard.after(event) },
      ...flowRules.afterRules,
    ]
    const nativeBeforeRules = [
      { name: "prometheus-md-only", run: (event) => prometheusMdOnly.before(event) },
      { name: "write-existing-file-guard", run: (event) => writeGuard.before(event) },
      { name: "comment-checker", run: (event) => commentChecker.before(event) },
      ...createNativeToolBeforeRules({ backgroundManager }),
      ...flowRules.beforeRules,
      ...(teamGatingRule ? [teamGatingRule] : []),
    ]
    const directoryReadRegistration = typeof context?.tool?.hook === "function"
      ? await context.tool.hook("execute.after", async (input) => {
        directoryInstructions.after(input)
      })
      : undefined
    const remindersRegistration = typeof context?.tool?.hook === "function"
      ? await context.tool.hook("execute.after", async (input) => {
        return runOrderedRules(nativeAfterRules, input, { onError: (failure) => reportRuleFailure("execute.after", failure) })
      })
      : undefined
    // Guards whose contract is to DENY an action (write-existing-file,
    // notepad append-only) cannot be expressed only as a chain rule: the
    // failure-isolating chain records a throwing rule and keeps going, so a
    // block phrased as a rule throw would let the tool execute. The chain still
    // runs every rule unchanged (its isolation is untouched); `createBlockingRuleRunner`
    // re-asserts the blocking guard failure at THIS hook boundary, whose throw V2
    // treats as a denial - the same seam `permissionWiring.before` uses.
    const runBeforeRules = createBlockingRuleRunner()
    const writeGuardRegistration = typeof context?.tool?.hook === "function"
      ? await context.tool.hook("execute.before", async (input) =>
        runBeforeRules(nativeBeforeRules, input, { onError: (failure) => reportRuleFailure("execute.before", failure) }),
      )
      : undefined
    const nonInteractiveRegistration = typeof context?.tool?.hook === "function"
      ? await context.tool.hook("execute.before", async (input) => nonInteractiveEnv.before(input))
      : undefined
    // One tool-name permission gate: global `config.tools` gates first, then the
    // per-agent gates collected above, so the last matching gate wins. Deny and
    // ask throw here, before V2 invokes the tool executor.
    const permissionRegistration = typeof context?.tool?.hook === "function"
      ? await context.tool.hook("execute.before", async (input) => permissionWiring.before(input))
      : undefined
    const nativeContextPipeline = createNativeContextHook({
      // Read on every provider request. This uses exactly the inventory that
      // task() resolves at execution time, not a startup-time copy.
      getDelegationRoster: () => listCallableAgentsFromClients(
        [context, context?.client],
        context.location,
      ),
      onDelegationRoster: (event) => {
        writeStateReceipt("delegation-roster.json", {
          count: Number.isSafeInteger(event?.count) ? Math.max(0, event.count) : 0,
          available: event?.available === true,
        }, resolveMcpGuidanceReceiptRoot())
      },
      categories: categoryRoster,
      resolveModel: resolveNativeModel,
      getAgentRequestBody: (agent) => agentRequestBodies.get(String(agent ?? "").toLocaleLowerCase()),
      // Mirror the V1 `disabled_hooks` gate for think-mode (default on).
      thinkModeEnabled: !disabledLists.hooks.includes("think-mode"),
      onAgentTuningApplied: (event) => {
        recordAgentTuning(event)
      },
      // The GPT file-edit guidance injection is observable per request as a
      // content hash plus a length (never the guidance body or any message
      // text), written through the same durable profile-kit state root.
      onGptEditGuidance: (event) => {
        writeStateReceipt("gpt-edit-guidance.json", event, resolveMcpGuidanceReceiptRoot())
      },
      // The guidance selector cannot derive the `hashline_edit` tool from the
      // model id: the gate decides whether the runtime registered it.
      hashlineEditEnabled: hashlineEnabled,
      ultraworkPrompt,
      ultraworkPrompts,
      keywordMessages,
      keywordState,
      disabledKeywords: keywordConfig.disabledKeywords,
      enabledExpansions: keywordConfig.enabledExpansions,
      // The manifest value is preserved verbatim (installs and the QA harnesses
      // read it), and the live `default_mode.ultrawork` switch resolved once at
      // setup can only ADD to it. The seam owns the default-vs-explicit split: an
      // explicit ulw/ultrawork request and the context activation paths are
      // unchanged, and this only decides whether an ordinary first request on a
      // root session starts in Ultrawork.
      defaultUltrawork: manifest.modes?.defaultUltrawork === true || liveDefaultMode.enabled === true,
      getInitialDirectoryInstructions: ({ agent }) => /\bhephaestus\b/i.test(String(agent ?? ""))
        ? directoryInstructions.rootAgentsGuidance()
        : "",
      // Every child created through this runtime is marked before prompting.
      // The active callable roster is a second guard: a subagent request is
      // never allowed to receive the parent's delegation menu.
      isRootSession: (input, agents) => !childSessionIDs.has(input.sessionID)
        && !agents.some((agent) => agent.name.toLocaleLowerCase() === String(input.agent ?? "").toLocaleLowerCase()),
      getCategorySkillReminder: (sessionID) => (sessionID ? categorySkillReminder.pending(sessionID) : ""),
      onCategorySkillReminderConsumed: (sessionID) => { categorySkillReminder.consume(sessionID) },
      // T28: reconcile the Sisyphus prompt for the runtime model on the context
      // hook. The plan is materialized by the generator; the receipt makes a
      // swap (or an un-baked model) observable instead of silent.
      sisyphusPromptPlan: readSisyphusPromptPlan(manifest),
      onSisyphusReconcile: (event) => writeStateReceipt(SISYPHUS_PROMPT_RECEIPT, event),
      // The update notice is injected into `event.system` on the root
      // session only, after the roster, so it never reaches a delegated child.
      getUpdateNotice: () => updateChecker.getNotice(),
    })
    const contextCollector = createNativeContextCollector()
    const consumePendingContext = createNativeContextMessageConsumer(contextCollector)
    claudeCodeHooks = createNativeClaudeCodeHooks({ context, collector: contextCollector, directory: location.directory })
    const disposeClaudeCodeHooks = await claudeCodeHooks.install()
    const nativeModelRequestPipeline = createNativeModelRequestHook({
      resolveModel: resolveNativeModel,
      getHeaders: (event) => {
        const message = event?.message
        const text = typeof message?.text === "string"
          ? message.text
          : (typeof message?.content === "string" ? message.content : "")
        return message?.role === "user" && text.includes(OMO_INTERNAL_INITIATOR_MARKER)
          ? { "x-initiator": "agent" }
          : undefined
      },
    })
    // Prompt admission owns embedded slash-command expansion. Top-level slash
    // commands are expanded by the host before this hook is needed.
    //
    // `/team-mode` is the exception that must be handled HERE: a literal paste of
    // the slash reaches this seam as plain prompt text, and the bundled `team-mode`
    // skill shares the name. Without a native-command entry the skill wins (skills
    // are consulted before host commands), so the command never executes and the
    // model is left to decide on its own whether to call `team_create`. The handler
    // below is the SAME executable decision the command executor runs, so there is
    // one create contract and no model discretion. `team_create` is registered
    // later in this setup, hence the lazy holder rather than a captured value.
    let teamModeCreateTool
    const autoSlashCommand = createNativeAutoSlashCommandHook({
      skills: skillRegistry.skills,
      listCommands: () => context?.command?.list?.(),
      nativeCommands: nativeGates.team_mode === true && !disabledLists.commands.includes(TEAM_MODE_COMMAND_NAME)
        ? { [TEAM_MODE_COMMAND_NAME]: createTeamModePromptHandler({ resolveCreateTeam: () => teamCreatePortFromTool(teamModeCreateTool) }) }
        : undefined,
    })
    const autoSlashCommandRegistration = typeof context?.session?.hook === "function"
      ? await context.session.hook("prompt", async (event) => {
        try {
          applyPromptAdmission(event, stopContinuationState)
          await autoSlashCommand.before(event)
          // Upstream 5fd04b590: this boundary runs BEFORE the turn's request is
          // built, so a Sisyphus session on an unsupported GPT model is switched
          // to Hephaestus for THIS turn (the provider payload uses Hephaestus).
          await noSisyphusGpt.handlePrompt(event?.sessionID)
        } catch (error) {
          console.error(`[oh-my-rigel] Native V2 prompt hook failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
      : undefined
    // The monitor-status injector consumes the registry built inside
    // `tool.transform` (hence the getter, read at event time, never captured by
    // value). It is created only under the `monitor.enabled` gate, so a gate-off
    // runtime never touches the hook; it also no-ops on an undefined registry
    // (gate off or no verified server).
    const monitorStatusInjector = nativeGates.monitor === true
      ? createNativeMonitorStatusInjector({ getRegistry: () => nativeToolRegistry })
      : undefined
    // V1 `features/btw-side`: a side session carries the `omo_btw_side` metadata
    // and this injector adds its bounded parent context to the outgoing request.
    // A session without the metadata is left byte-identical. It is composed into
    // the main context hook (below) so the runtime keeps ONE `context`
    // registration, which the model-visible context seam owns.
    const btwContextInjector = createBtwContextInjector({
      readSession: async (sessionID) => {
        if (typeof context?.session?.get === "function") {
          const result = await context.session.get({ sessionID })
          return result?.data ?? result
        }
        return undefined
      },
      readParentMessages: async (parentSessionID) => {
        if (typeof context?.session?.context === "function") {
          return await context.session.context({ sessionID: parentSessionID })
        }
        return []
      },
      writeReceipt: (receipt) => writeBtwInjectionReceipt(
        resolveBtwReceiptPath(),
        receipt,
        (entry) => console.error(`[oh-my-rigel] btw-context ${JSON.stringify(entry)}`),
      ),
      log: (entry) => console.error(`[oh-my-rigel] btw-context ${JSON.stringify(entry)}`),
    })
    const contextRegistration = await context.session.hook("context", async (event) => {
      // T27: tool-pair validation and assistant-prefill tail repair on the
      // model-visible messages. Reasoning is owned by the V2 provider transform
      // (the V1 thinking-block hook was removed); a valid history is left
      // byte-identical. A repair is reported observably (counts only, no message
      // content) instead of being silently ignored.
      const repair = validateAndRepairMessages(event.messages, { model: event?.model })
      if (repair.toolPairs.length > 0 || repair.prefill) {
        // Observable, counts only (no message content): a log line plus a durable
        // state receipt, so a repair is never silently ignored.
        console.error(`[oh-my-rigel] native context message repair: toolPairs=${repair.toolPairs.length} prefill=${repair.prefill ? 1 : 0}`)
        writeStateReceipt("message-repair.json", { sessionID: event?.sessionID, toolPairs: repair.toolPairs.length, prefill: repair.prefill })
      }
      await consumePendingContext(event)
      await nativeContextPipeline(event)
      await teamMailboxInjector?.(event)
      await teamStatusInjector?.(event)
      await monitorStatusInjector?.(event)
      // V1 `features/btw-side`: bounded parent-context injection for a side
      // session; a no-op for any session without the btw metadata.
      await btwContextInjector(event)
      // T34: observe the outgoing agent-loop request for the preemptive
      // threshold. Isolated so a trigger failure never tears down the hook.
      if (preemptiveCompaction) {
        try {
          await preemptiveCompaction.observe({ sessionID: event?.sessionID, model: event?.model })
        } catch (error) {
          console.error(`[oh-my-rigel] Native V2 preemptive compaction observe failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
    const modelRequestRegistration = await context.session.hook("model.request", nativeModelRequestPipeline)
    // T21: the compaction context rides on the summary request. The live
    // experiment proved `event.messages` mutations in the `compaction` hook DO
    // reach the provider (marked block captured in the outgoing summary body),
    // so the V1 `output.context` effect is carried by this hook. Content must
    // be V2 message parts; a string content crashes
    // `SessionCompaction.compact` in `SessionModelRequest.prepare`.
    const nativeCompactionContextHook = createNativeCompactionContextHook({
      getHistory: (sessionID) => {
        try {
          return backgroundManager.formatForCompaction(sessionID)
        } catch (error) {
          console.error(`[oh-my-rigel] Native V2 compaction history read failed: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        }
      },
      // Carry the still-incomplete todos into the compaction summary so the
      // post-compaction session is oriented without a restart. The store owns a
      // tolerant read; a read failure degrades to an empty list rather than
      // dropping the whole context block.
      getTodos: async (sessionID) => {
        try {
          return readTodos ? await readTodos(sessionID) : []
        } catch (error) {
          console.error(`[oh-my-rigel] Native V2 compaction todo read failed: ${error instanceof Error ? error.message : String(error)}`)
          return []
        }
      },
    })
    const compactionContextRegistration = typeof context?.session?.hook === "function"
      ? await context.session.hook("compaction", async (event) => {
        // Snapshot the detailed todos BEFORE the summary request runs, so a
        // compaction that comes back empty (or with only the two Atlas bootstrap
        // entries) can be repaired by the post-compaction restore. Then inject
        // the compaction context exactly as before.
        if (typeof event?.sessionID === "string") {
          // N20: the compaction hook itself arms the in-flight gate, alongside
          // the `session.compaction.started` event.
          compactionInFlight.arm(event.sessionID)
          try {
            await compactionTodoPreserver.capture(event.sessionID)
          } catch (error) {
            console.error(`[oh-my-rigel] Native V2 compaction todo capture failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return nativeCompactionContextHook(event)
      })
      : undefined
    // Native HTTP is reserved for the image transport mutation. Context,
    // admission, semantic options, headers, and fallback all use V2 hooks.
    // The image-resizer step is rebuilt here only to attach the outcome
    // receipt: the instance keeps the module step's defaults, its returned
    // outcome is unchanged, and the write happens after the body was already
    // mutated (a no-resize request keeps byte-identical body bytes).
    const imageResizeSteps = flowRules.requestSteps.map((step) => (step.name === "image-resizer"
      ? createImageResizerStep({
        onOutcome: (outcome, context) => {
          writeStateReceipt("image-resize.json", {
            providerID: context?.providerID ?? null,
            considered: outcome?.considered ?? 0,
            resized: outcome?.resized ?? 0,
            removed: outcome?.removed ?? 0,
            skipped: outcome?.skipped ?? null,
            skips: outcome?.skips ?? [],
          }, resolveMcpGuidanceReceiptRoot())
        },
      })
      : step))
    const imageRequestRegistration = await context.session.hook("http.request", async (input) => {
      let body
      try { body = await input.request.clone().json() } catch { return }
      const shape = resolveRequestShape(body)
      if (shape) {
        // T21 refinement: the V2 event stream is volatile by contract (a slow
        // consumer overflows and events during disconnection are missed), so
        // the keyword restoration flag gets a redundant trigger from the
        // summary request itself. Non-compaction requests never mark anything.
        if (typeof input.sessionID === "string") {
          try {
            if (isCompactionSummaryRequest({ body, kind: input.kind })) keywordState.markNeedsRestoration(input.sessionID)
          } catch (error) {
            console.error(`[oh-my-rigel] Native V2 compaction restoration trigger failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        await runRequestSteps({
          body,
          shape,
          sessionID: input.sessionID,
          input,
          onError: (failure) => reportRuleFailure("http.request", failure),
        }, imageResizeSteps)
        input.request = new Request(input.request, { body: JSON.stringify(body) })
      }
    })
    console.error(`[oh-my-rigel] Native OpenCode V2 runtime active: named delegation enabled; registeredAgents=${registeredAgents.join(",")}; agentDomain=${Object.keys(context.agent ?? {}).sort().join(",")}; sessionDomain=${Object.keys(context.session ?? {}).sort().join(",")}`)
    // Conditional native tool families (interactive_bash / task_* / goal_*).
    // Gates come from the materialized manifest; a disabled family is never
    // registered.
    // max_tools trimming: the names the core transform registered (session/look_at/
    // monitor families, rigel_task, skill_mcp, hashline_edit, todowrite) count
    // toward the cap, so the conditional families trim against the real total.
    // The live denylist is excluded here too: a disabled tool never registered,
    // so counting it would overstate the surface and let the cap trim a tool
    // that IS registered.
    const coreToolNames = [
      ...(skillRegistry.skills.length > 0 ? ["skill_mcp"] : []),
      taskName,
      ...(hashlineEditTool ? ["hashline_edit"] : []),
      "todowrite",
      ...(typeof context?.command?.list === "function" ? ["slashcommand"] : []),
      ...coreFamilyToolNames,
    ].filter((name) => !disabledToolSet.has(name))
    const conditionalTools = await registerConditionalNativeTools({
      context,
      manifest,
      directory: location.directory,
      // Same runtime-resolved gate record the rest of this setup used, so the
      // conditional families cannot register from a stale baked value the runtime
      // already superseded.
      gates: nativeGates,
      terminalFactory: interactiveBackend?.terminalFactory,
      terminalUnavailableReason: interactiveBackend?.status === "unavailable" ? interactiveBackend.reason : undefined,
      // The same live denylist the core transform filtered with, so a conditional
      // family the user disabled after install (interactive_bash is the
      // documented example) does not register from the stale baked gate.
      disabledTools: disabledLists.tools,
      // The task tools mirror every write into the same per-session registry the
      // session tools read, so a created/updated task becomes a visible todo.
      syncTodos: taskTodoSync?.syncTodos,
      maxTools: readNativeMaxTools(manifest),
      existingToolNames: coreToolNames,
      teamScopeRegistry,
      teamStartMemberSession,
      teamTerminateMemberSession,
      allowedProviders,
    })
    goalController = conditionalTools.goalController
    let goalCommandRegistration
    if (goalController && typeof context?.command?.transform === "function") {
      goalCommandRegistration = await context.command.transform((editor) => editor.add({
        name: "goal",
        description: "Set, pause, resume, clear, or show the current session goal.",
        execute: async ({ sessionID, prompt, delivery }) => {
          if (typeof sessionID !== "string" || !sessionID) return
          // The V2 command executor receives a PromptInput object, not a raw
          // string; the slash-command arguments live on `text`. The host discards
          // the executor's return value, so the rendered goal snapshot is delivered
          // through `ctx.session.prompt` — the official command-executor contract,
          // identical to the peer builtin commands.
          const base = prompt !== null && typeof prompt === "object" ? prompt : {}
          const goalText = typeof prompt === "string" ? prompt : prompt?.text ?? ""
          const deliver = (goal) => context.session.prompt({ ...base, sessionID, text: formatGoalResponse(goal), delivery })
          const parsed = parseGoalCommand(goalText)
          switch (parsed.kind) {
            case "setObjective":
              await deliver(await goalController.setGoal(sessionID, parsed.objective))
              return
            case "setStatus":
              await deliver(parsed.status === "paused"
                ? await goalController.pauseGoal(sessionID)
                : await goalController.resumeGoal(sessionID))
              return
            case "clear":
              await goalController.clearGoal(sessionID)
              await deliver(null)
              return
            case "show":
              await deliver(await goalController.getGoal(sessionID))
              return
          }
        },
      }))
    }
    let ulwExecuteCommandRegistration
    if (typeof context?.command?.transform === "function") {
      ulwExecuteCommandRegistration = await context.command.transform((editor) => editor.add(
        createUlwExecuteCommand({
          context,
          directory: location.directory,
          registeredAgents,
          stopContinuationState,
        }),
      ))
    }
    // T35: the remaining V1 builtin commands (refactor, remove-ai-slops,
    // handoff, hyperplan). Their V1 `<command-instruction>` bodies are generated
    // from the owner into a manifest and delivered into the session turn by the
    // command executor. `goal` and `ulw-execute` are registered above and
    // `stop-continuation` is owned by the prompt seam, so they are not repeated
    // here. `disabled_commands` is honored from the materialized manifest.
    let builtinCommandsRegistration
    if (typeof context?.command?.transform === "function") {
      builtinCommandsRegistration = await registerBuiltinCommands({
        context,
        teamModeEnabled: nativeGates.team_mode === true,
        disabledCommands: disabledLists.commands,
      })
    }
    // The V1 `cli/mcp-oauth` effect as a native command. The interactive
    // login reuses the skill-MCP OAuth provider and localhost callback and
    // persists through `ctx.storage`; the command is gated by the same
    // `disabled_commands` denylist as the other native commands.
    let mcpOAuthCommandRegistration
    if (typeof context?.command?.transform === "function") {
      mcpOAuthCommandRegistration = await registerMcpOAuthCommand({
        context,
        storage: context?.storage,
        disabledCommands: disabledLists.commands,
      })
    }
    // U4: `/openclaw-status` is the on-demand report surface for the state
    // document (Contrato_Transportes_OpenClaw.md §9.2). It is registered only when
    // there is something to report (an active surface or a recorded fatal), so an
    // inert install gains no command. It reads the document and delivers the
    // rendering through the same command contract `/goal` uses: no session, model
    // or storage change.
    let openclawStatusCommandRegistration
    if (typeof context?.command?.transform === "function" && openclaw.hasReport()) {
      openclawStatusCommandRegistration = await registerOpenclawStatusCommand({
        context,
        getReport: () => openclaw.report(),
        disabledCommands: disabledLists.commands,
      })
    }
    // The `/rmo-models` guided command: inspect and change the per-agent model
    // configuration in `~/.omo/omo.jsonc`. Additive and non-destructive: it only
    // injects a guided turn and never restarts, stops, or kills the server or the
    // active session. Gated by the same `disabled_commands` denylist.
    let modelsCommandRegistration
    if (typeof context?.command?.transform === "function") {
      modelsCommandRegistration = await registerModelsCommand({
        context,
        disabledCommands: disabledLists.commands,
      })
    }
    // The `/rigel_setting` guided command: explain or change one catalogued
    // setting of the layered omo config. Additive like `/rmo-models`: it renders
    // the catalog, the active profile and the reader's layer order, injects the
    // working instruction and hands the write to the `rigel_setting` tool. It
    // never restarts, stops or reloads anything; the turn ends by naming the
    // reload commands and leaves running them to the user. Gated by the same
    // `disabled_commands` denylist as every other native command.
    let settingCommandRegistration
    if (typeof context?.command?.transform === "function") {
      settingCommandRegistration = await registerSettingCommand({
        context,
        // The command renders the reader's own ground truth, so it needs the
        // same inputs the reader uses: without them `resolveSettingPaths`
        // cannot resolve `home` at all and the turn reports an unresolved
        // layer chain instead of the active profile.
        env: process.env,
        home: process.env.HOME,
        directory: location.directory,
        manifest,
        profileContext,
        disabledCommands: disabledLists.commands,
      })
    }
    // The `/team-mode` front door: `/team-mode <objective>` decides deterministically
    // whether the team definition is complete, and only then creates it. It is
    // V2-native and double-gated: the materialized `team_mode` gate decides whether
    // the surface exists at all, and `disabled_commands` can still deny the name.
    // The create port is the SAME `team_create` definition the agent calls, so the
    // command adds a front door rather than a second create contract.
    let teamModeCommandRegistration
    teamModeCreateTool = conditionalTools?.definitions?.team_create
    if (nativeGates.team_mode === true && typeof context?.command?.transform === "function") {
      teamModeCommandRegistration = await registerTeamModeCommand({
        context,
        disabledCommands: disabledLists.commands,
        createTeam: teamCreatePortFromTool(teamModeCreateTool),
      })
    }
    // Reconcile durable background state from a previous process: re-admit
    // queued descriptors (they never started), re-track running children WITHOUT
    // re-creating them, and re-queue undelivered wakes. A fresh manager (tests,
    // no directory) has no state files and this is a no-op.
    try {
      await backgroundManager.restore({
        // Reconcile the `starting` crash window: a child created but not yet
        // persisted as running carries the taskId nonce in its first prompt, so
        // it can be found and bound WITHOUT re-creating it. If no child exists,
        // restore re-admits the descriptor once.
        findStartedChild: async (task) => {
          if (typeof context?.session?.list !== "function" || typeof context?.session?.context !== "function") return undefined
          try {
            const list = await context.session.list({ parentID: task.parentSessionID })
            const sessions = Array.isArray(list?.data) ? list.data : Array.isArray(list) ? list : []
            for (const session of sessions) {
              const sessionID = session?.id ?? session?.sessionID
              if (typeof sessionID !== "string" || sessionID.length === 0) continue
              const transcript = await context.session.context({ sessionID })
              if (JSON.stringify(transcript).includes(`<rigel-task-id>${task.taskId}</rigel-task-id>`)) return { sessionID }
            }
          } catch {
            return undefined
          }
          return undefined
        },
      })
    } catch (error) {
      console.error(`[oh-my-rigel] Native V2 background restore failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return async () => {
      recoveryOwnerRelease()
      abortBackgroundHandoffs.abort()
      // The abort signal disposes the background manager; call it explicitly so
      // teardown does not depend on the listener side effect.
      await backgroundManager.dispose()
      // Stop the OpenClaw reply listener so no poll or request outlives the
      // plugin. A no-op when the surface was disabled or never started.
      await openclaw.dispose()
      directoryInstructions.clearAll()
      categorySkillReminder.clearAll()
      keywordState.clearAll()
      // Release the flow state: `clearAll` drops every stopped session.
      stopContinuationState.clearAll()
      // DEC-8: the registry owns every store registered at setup, so teardown
      // cannot miss one. Stores with `clearAll` are cleared once; clear-only
      // stores are cleared for every session the registry saw (via
      // session.deleted or an explicit register).
      await sessionState.clearAll()
      await skillMcpManager.disconnectAll()
      // Stop any live monitor PTY before the plugin tears down, so no watcher
      // process outlives the session.
      if (typeof nativeToolRegistry?.shutdown === "function") {
        try { await nativeToolRegistry.shutdown() } catch (error) {
          console.error(`[oh-my-rigel] Native V2 monitor shutdown failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      await conditionalTools?.dispose?.()
      await goalCommandRegistration?.dispose?.()
      await ulwExecuteCommandRegistration?.dispose?.()
      await builtinCommandsRegistration?.dispose?.()
      await mcpOAuthCommandRegistration?.dispose?.()
      await openclawStatusCommandRegistration?.dispose?.()
      await modelsCommandRegistration?.dispose?.()
      await settingCommandRegistration?.dispose?.()
      await teamModeCommandRegistration?.dispose?.()
      autoSlashCommand.clear()
      disposeClaudeCodeHooks()
      await Promise.all([registration?.dispose?.(), directoryReadRegistration?.dispose?.(), remindersRegistration?.dispose?.(), writeGuardRegistration?.dispose?.(), nonInteractiveRegistration?.dispose?.(), permissionRegistration?.dispose?.(), autoSlashCommandRegistration?.dispose?.(), contextRegistration?.dispose?.(), modelRequestRegistration?.dispose?.(), compactionContextRegistration?.dispose?.(), imageRequestRegistration?.dispose?.(), skillRegistry?.dispose?.(), skillMcpRegistration?.dispose?.(), builtinMcpRegistration?.dispose?.(), claudeMcpRegistration?.dispose?.(), eventSubscription, tmuxVizProjects.cleanup()])
    }
  },
}

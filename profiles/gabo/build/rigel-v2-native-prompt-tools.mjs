/**
 * Rewrite model-facing legacy delegation examples to native V2 tool syntax.
 * Shared commands also contain a Codex-only compatibility table. Its OpenCode
 * side must still name the V2 tool, while its Codex-native translation remains
 * intact. Both legacy delegation APIs therefore map to the one V2 tool name.
 *
 * The migrated V1 command templates also carry legacy team and LSP spellings
 * (teamRunId, teamName, Lsp* tool names, positional team helpers). Normalize
 * them to the native V2 contracts so generated artifacts never instruct the
 * model to call a shape this runtime rejects.
 */
export function rewriteLegacyDelegationToolExamples(prompt) {
  if (typeof prompt !== "string" || prompt.length === 0) return prompt
  const withNativeLsp = replaceLegacyCalls(prompt)
    .replace(/\bLspGotoDefinition\b/g, "lsp_goto_definition")
    .replace(/\bLspFindReferences\b/g, "lsp_find_references")
    .replace(/\bLspDocumentSymbols\(filePath\)/g, 'lsp_symbols(filePath, scope: "document")')
    .replace(/\bLspWorkspaceSymbols\(filePath, query=([^)]*)\)/g, 'lsp_symbols(filePath, scope: "workspace", query=$1)')
    .replace(/\bLspDocumentSymbols\b/g, "lsp_symbols")
    .replace(/\bLspWorkspaceSymbols\b/g, "lsp_symbols")
    .replace(/\bLspDiagnostics\b/g, "lsp_diagnostics")
    .replace(/\bLspRename\b/g, "lsp_rename")
    .replace(/\bLspPrepareRename\b/g, "lsp_prepare_rename")
    .replace("`rigel_task(...)`, `rigel_task(...)`,", "`rigel_task(...)`,")
  return rewriteLegacyTeamExamples(withNativeLsp)
}

function replaceLegacyCalls(text) {
  return text.replace(/\b(?:call_omo_agent|task)\(/g, "rigel_task(")
}

function rewriteLegacyTeamExamples(text) {
  const createMatch = text.match(/team_create\(\s*teamName=(["'])([^"']+)\1\s*\)/)
  const teamName = createMatch ? createMatch[2] : "<team-name>"
  const rewritten = text
    .replace(
      /team_create\(\s*teamName=(["'])([^"']+)\1\s*\)/g,
      (_, quote, name) => `team_create({ team_name: ${quote}${name}${quote}, members: [...] })`,
    )
    .replace(/\s*Record `teamRunId`[^.\n]*\./g, "")
    .replace(
      /team_send_message\(\s*teamRunId=<id>,\s*to=([^,]+?),\s*(?:kind="announcement",\s*)?summary=([^,]+?),\s*body=([\s\S]*?)\s*\)/g,
      (_, to, summary, body) => {
        const recipient = to.trim()
        const destination = recipient === '"*"' ? "" : `to: ${recipient}, `
        const label = cleanPlaceholder(summary).replace(/^<|>$/g, "")
        const detail = cleanPlaceholder(body).replace(/^<|>$/g, "")
        return `team_send_message({ team_name: "${teamName}", ${destination}message: <${label}: ${detail}> })`
      },
    )
    .replace(/team_task_create\(([^)]*)\)/g, (full, args) => {
      if (/^\s*\{/.test(args)) return full
      const inner = args
        .replace(/^\s*teamRunId=<id>,\s*/, "")
        .replace(/(^|,\s*)(subject|description|blockedBy)=/g, "$1$2: ")
        .trim()
      return `team_task_create({ team_name: "${teamName}", task: { ${inner} } })`
    })
    .replace(/team_task_update\(([^)]*)\)/g, (full, args) => {
      if (/^\s*\{/.test(args)) return full
      const statusMatch = args.match(/status=\s*["']?([^"'\s,)]+)["']?/)
      const status = statusMatch ? statusMatch[1] : "<status>"
      return `team_task_update({ team_name: "${teamName}", task: { id: <task id>, status: "${status}" } })`
    })
    .replace(/team_delete\(\s*teamRunId=<id>\s*\)/g, `team_delete({ team_name: "${teamName}" })`)
  return rewritten
    .replace(/\bteamRunId\b/g, "team_name")
    .replace(/\bteamName\b/g, "team_name")
    .replace(/,\s*kind="announcement"/g, "")
    .replace(/\s*kind="announcement",?/g, "")
}

function cleanPlaceholder(value) {
  return value
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, " ")
}

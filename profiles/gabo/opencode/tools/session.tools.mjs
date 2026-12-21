/**
 * Native OpenCode V2 `session_*` tools.
 *
 * Ports the observable semantics of
 * `packages/omo-opencode/src/tools/session-manager/tools.ts` onto the V2
 * session domain. The V2 plugin setup context exposes `get`/`context` for
 * scoped reads. The injected HTTP `serverApi` (`rigel-v2-native-http.mjs`
 * `createServerApi`) is the PRIMARY enumeration authority for `session_list`
 * and global `session_search` (the live host's session domain exposes no
 * `list`); a setup-context client `session.list`, when a host provides it, is
 * the secondary path. The server API is also the transcript source:
 *   - `getSessions`        -> `session_list`/global `session_search`
 *   - `getSessionContext`  -> per-session enrichment (the V1 N+1)
 *   - `getSessionExport`   -> `session_read include_transcript` + `session_info`
 *
 * The HTTP transport is Basic-auth, loopback-only and injectable; this module
 * never builds a URL, a port or a credential. `serverApi` is optional so the
 * module loads before the runtime wires it: when neither the server API nor the
 * setup-context `session.list` exists, `session_list` and global
 * `session_search` return the typed `Error: OpenCode V2 server API unavailable`
 * string (never a throw), while scoped tools keep using the setup context.
 *
 * Preserved V1 behavior:
 *   - `session_list`: project_path default, parentID/main-session filter, the
 *     "/" directory normalization, date filter on the last message, limit slice,
 *     `time.updated` desc sort, the N+1 enrichment, and the distinct
 *     "No sessions found." / "No valid sessions found." empties.
 *   - `session_search`: `query` required, optional `session_id` scope, the
 *     60s timeout, the global 50-session scan cap, accumulation to `limit`
 *     (default 20), and the `Found N matches:` format.
 *   - `session_read`: `session_id` required, `Session not found:` on a missing
 *     or message-less session, `limit` + `from_end` slicing.
 *   - `session_info`: `session_id` required, the `Session not found:` error, the
 *     exact info block, and transcript counts from the export (not the parts).
 */

import { normalize, parse, sep } from "node:path"
import {
  formatSessionList,
  formatSessionMessages,
  formatSessionInfo,
  formatSearchResults,
  searchInMessages,
  buildSessionInfo,
  messageAgent,
  messageCreatedAt,
  normalizeTranscriptExport,
  countExportEntries,
  formatTranscript,
  NO_SESSIONS_MESSAGE,
  NO_VALID_SESSIONS_MESSAGE,
} from "./session-formatter.mjs"

const SEARCH_TIMEOUT_MS = 60_000
const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_SESSIONS = 50
// Ask the V2 `GET /api/session` endpoint for one high page so the server's own
// default cap never truncates before our filter/sort/slice. `session_list`
// enriches at most the sliced `limit` (default: this page) with
// `getSessionContext`, which bounds the N+1. Session enumeration follows
// `cursor.next` until every page is read or an explicit page ceiling is hit.
const SESSION_ENUM_LIMIT = 200
const MAX_SESSION_ENUM_PAGES = 50
const SESSION_MESSAGE_PAGE_SIZE = 100
const SERVER_API_UNAVAILABLE = "Error: OpenCode V2 server API unavailable"
const SESSION_DOMAIN_UNAVAILABLE = "OpenCode V2 session domain is unavailable"

export const SESSION_LIST_DESCRIPTION = `List all OpenCode sessions with optional filtering.

Returns a list of available session IDs with metadata including message count, date range, and agents used.

Arguments:
- limit (optional): Maximum number of sessions to return
- from_date (optional): Filter sessions from this date (ISO 8601 format)
- to_date (optional): Filter sessions until this date (ISO 8601 format)

Example output:
| Session ID | Messages | First | Last | Agents |
|------------|----------|-------|------|--------|
| ses_abc123 | 45 | 2025-12-20 | 2025-12-24 | build, oracle |
| ses_def456 | 12 | 2025-12-19 | 2025-12-19 | build |`

export const SESSION_READ_DESCRIPTION = `Read messages and history from an OpenCode session.

Returns a formatted view of session messages with role, timestamp, and content. Optionally includes todos and transcript data.

Arguments:
- session_id (required): Session ID to read
- include_todos (optional): Include todo list if available (default: false)
- include_transcript (optional): Include transcript log if available (default: false)
- limit (optional): Maximum number of messages to return (default: all)

Example output:
Session: ses_abc123
Messages: 45
Date Range: 2025-12-20 to 2025-12-24

[Message 1] user (2025-12-20 10:30:00)
Hello, can you help me with...

[Message 2] assistant (2025-12-20 10:30:15)
Of course! Let me help you with...`

export const SESSION_SEARCH_DESCRIPTION = `Search for content within OpenCode session messages.

Performs full-text search across session messages and returns matching excerpts with context.

Arguments:
- query (required): Search query string
- session_id (optional): Search within specific session only (default: all sessions)
- case_sensitive (optional): Case-sensitive search (default: false)
- limit (optional): Maximum number of results to return (default: 20)

Example output:
Found 3 matches across 2 sessions:

[ses_abc123] Message msg_001 (user)
...implement the **session manager** tool...`

export const SESSION_INFO_DESCRIPTION = `Get metadata and statistics about an OpenCode session.

Returns detailed information about a session including message count, date range, agents used, and available data sources.

Arguments:
- session_id (required): Session ID to inspect

Example output:
Session ID: ses_abc123
Messages: 45
Date Range: 2025-12-20 10:30:00 to 2025-12-24 15:45:30
Duration: 4 days, 5 hours
Agents Used: build, oracle, librarian
Has Todos: Yes (12 items, 8 completed)
Has Transcript: Yes (234 entries)`

function responseData(response) {
  if (response && typeof response === "object" && "data" in response) return response.data
  return response
}

function asArray(value) {
  if (Array.isArray(value)) return value
  const data = responseData(value)
  return Array.isArray(data) ? data : []
}

// ---- setup-context session domain (scoped reads, preserved V1 path) --------

function sessionApiOf(client) {
  return client?.session ?? client?.v2?.session
}

function pickClient(clients) {
  for (const client of (clients ?? []).filter(Boolean)) {
    const api = sessionApiOf(client)
    if (typeof api?.get === "function" || typeof api?.context === "function") return client
  }
  return undefined
}

async function getClientMeta(client, sessionID) {
  const api = sessionApiOf(client)
  if (typeof api?.get !== "function") return undefined
  try {
    return responseData(await api.get({ sessionID }))
  } catch {
    return undefined
  }
}

async function getClientMessages(client, sessionID) {
  const api = sessionApiOf(client)
  if (typeof api?.context !== "function") return []
  return asArray(await api.context({ sessionID }))
}

// ---- injected HTTP server API ---------------------------------------------

function hasServerApi(serverApi) {
  return Boolean(serverApi) && typeof serverApi.getSessions === "function" && typeof serverApi.getSessionContext === "function"
}

function supportsMessagePaging(serverApi) {
  return hasServerApi(serverApi) && typeof serverApi.getSessionMessagePage === "function"
}

function sessionListApiOf(client) {
  const api = sessionApiOf(client)
  return typeof api?.list === "function" ? api : undefined
}

// Resolve the enumeration source. The injected HTTP server API is the primary
// authority on a live V2 host (the setup-context session domain exposes no
// `list` there); the in-process client `session.list` is the secondary path for
// a host that does expose it.
function resolveEnumerationSource(clients, serverApi) {
  if (hasServerApi(serverApi)) return { kind: "server", serverApi }
  for (const client of (clients ?? []).filter(Boolean)) {
    if (sessionListApiOf(client)) return { kind: "client", client }
  }
  return undefined
}

// Enumerate via the resolved source. The client `session.list` receives only the
// parameters it documents (limit, directory); the server path keeps the full
// V1 query (limit + order + directory).
async function listSessions(source, query, signal) {
  if (source.kind === "client") {
    const mapped = {}
    if (typeof query?.limit === "number") mapped.limit = query.limit
    if (typeof query?.directory === "string") mapped.directory = query.directory
    return listFromResult(await raceWithSignal(sessionListApiOf(source.client).list(mapped), signal))
  }
  return await fetchSessions(source.serverApi, query, signal)
}

// Read a session's messages through the same source that enumerated it.
async function readMessagesFrom(source, sessionID) {
  if (source.kind === "client") return await getClientMessages(source.client, sessionID)
  return await fetchContextMessages(source.serverApi, sessionID)
}

function errorMessageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function apiErrorMessage(result, fallback) {
  return result?.error?.message || fallback
}

function listFromResult(result) {
  const body = result?.data
  if (Array.isArray(body?.data)) return body.data
  if (Array.isArray(body)) return body
  return []
}

function readCursorNext(cursor) {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor) || !("next" in cursor)) return undefined
  return typeof cursor.next === "string" && cursor.next.length > 0 ? cursor.next : undefined
}

function hasReadableCursor(cursor) {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor) || !("next" in cursor)) return false
  const next = cursor.next
  return next === null || next === undefined || (typeof next === "string" && next.length > 0)
}

function abortError() {
  const error = new Error("OpenCode V2 request aborted")
  error.code = "v2_http_aborted"
  return error
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => signal.removeEventListener("abort", onAbort)
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortError())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

async function fetchSessions(serverApi, query, signal) {
  const sessions = []
  const seenCursors = new Set()
  let cursor
  for (let page = 0; ; page += 1) {
    if (signal?.aborted) throw abortError()
    if (page >= MAX_SESSION_ENUM_PAGES) {
      throw new Error(`OpenCode V2 session enumeration exceeded the explicit ${MAX_SESSION_ENUM_PAGES}-page ceiling`)
    }
    const pageQuery = { ...query }
    if (typeof cursor === "string" && cursor.length > 0) pageQuery.cursor = cursor
    else delete pageQuery.cursor
    const result = await raceWithSignal(serverApi.getSessions(pageQuery), signal)
    if (!result?.ok) throw new Error(apiErrorMessage(result, "OpenCode V2 session request failed"))
    const body = result.data
    if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
      throw new Error("OpenCode V2 session enumeration response has no data array")
    }
    sessions.push(...body.data)
    const next = readCursorNext(body.cursor)
    if (!next) {
      const pageSize = typeof pageQuery.limit === "number" ? pageQuery.limit : SESSION_ENUM_LIMIT
      if (body.data.length >= pageSize && !hasReadableCursor(body.cursor)) {
        throw new Error(`Cannot page sessions: full page of ${body.data.length} sessions has no readable cursor.next`)
      }
      return sessions
    }
    if (seenCursors.has(next)) throw new Error(`OpenCode V2 session enumeration cursor repeated: ${next}`)
    seenCursors.add(next)
    cursor = next
  }
}

async function fetchContextMessages(serverApi, sessionID) {
  const result = await serverApi.getSessionContext(sessionID)
  if (result?.ok) return listFromResult(result)
  const error = new Error(apiErrorMessage(result, `OpenCode V2 context request failed for ${sessionID}`))
  if (result?.error?.code === "v2_http_not_found") error.code = result.error.code
  throw error
}

function isNotFoundError(error) {
  return Boolean(error) && error.code === "v2_http_not_found"
}

function createSessionPager(serverApi) {
  let deferredReason

  function markDeferred(detail) {
    if (!deferredReason) deferredReason = detail
    const error = new Error(`N40 session paging deferred for this host: ${detail}`)
    error.code = "n40_paging_deferred"
    return error
  }

  function assertNotDeferred(sessionID) {
    if (!deferredReason) return
    const error = new Error(`N40 session paging deferred for this host (session ${sessionID}): ${deferredReason}`)
    error.code = "n40_paging_deferred"
    throw error
  }

  async function fetchPage(sessionID, options, signal) {
    assertNotDeferred(sessionID)
    if (signal?.aborted) throw abortError()
    let result
    try {
      result = await raceWithSignal(serverApi.getSessionMessagePage(sessionID, { ...options, signal }), signal)
    } catch (error) {
      if (signal?.aborted) throw abortError()
      throw error
    }
    if (!result?.ok) {
      const detail = apiErrorMessage(result, `OpenCode V2 message page request failed for ${sessionID}`)
      if (result?.status === 404 || result?.error?.code === "v2_http_not_found") {
        throw markDeferred(detail)
      }
      const error = new Error(detail)
      if (result?.error?.code) error.code = result.error.code
      throw error
    }
    const body = result.data
    if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
      throw markDeferred(`message page response for ${sessionID} has no data array`)
    }
    return { messages: body.data, cursor: body.cursor }
  }

  async function forEachSessionMessagePage(sessionID, visit, { signal } = {}) {
    assertNotDeferred(sessionID)
    let cursor
    const seenCursors = new Set()
    for (;;) {
      if (signal?.aborted) throw abortError()
      const options = { limit: SESSION_MESSAGE_PAGE_SIZE, order: "desc" }
      if (typeof cursor === "string" && cursor.length > 0) options.cursor = cursor
      const page = await fetchPage(sessionID, options, signal)
      const messages = page.messages
      const next = readCursorNext(page.cursor)
      if (messages.length >= SESSION_MESSAGE_PAGE_SIZE && !hasReadableCursor(page.cursor)) {
        throw new Error(`Cannot page session ${sessionID}: full page of ${messages.length} messages has no readable cursor.next`)
      }
      if (messages.length > 0 && (await visit(messages)) === false) return
      if (signal?.aborted) throw abortError()
      if (!next) return
      if (next === cursor || seenCursors.has(next)) {
        throw new Error(`Cannot page session ${sessionID}: cursor did not advance`)
      }
      if (cursor !== undefined) seenCursors.add(cursor)
      cursor = next
    }
  }

  async function readSessionWindow(sessionID, { limit, fromEnd, signal } = {}) {
    const max = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined
    if (fromEnd && max !== undefined) {
      assertNotDeferred(sessionID)
      const page = await fetchPage(sessionID, { limit: max, order: "desc" }, signal)
      return page.messages.slice(0, max).reverse()
    }
    const buffer = []
    await forEachSessionMessagePage(sessionID, (messages) => {
      for (const message of messages) buffer.push(message)
      if (max !== undefined && buffer.length > max) buffer.splice(0, buffer.length - max)
      return true
    }, { signal })
    return buffer.reverse()
  }

  return { forEachSessionMessagePage, readSessionWindow }
}

function buildSessionInfoFromStats(sessionID, stats, { todos = [], transcriptEntries = 0 } = {}) {
  const todoList = Array.isArray(todos) ? todos : []
  const entries = Number.isFinite(transcriptEntries) && transcriptEntries > 0 ? transcriptEntries : 0
  return {
    id: sessionID,
    message_count: stats.count,
    first_message: stats.firstMessage,
    last_message: stats.lastMessage,
    agents_used: Array.from(stats.agents),
    has_todos: todoList.length > 0,
    has_transcript: entries > 0,
    todos: todoList,
    transcript_entries: entries,
  }
}

// ---- directory + date filtering (V1 storage.ts / directory-filter.ts) ------

function comparisonSeparators(path) {
  return sep === "\\" ? path.replace(/\\/g, "/") : path
}

function normalizeSessionDirectory(directory) {
  const normalized = normalize(directory)
  const root = parse(normalized).root
  const withoutTrailing = normalized !== root && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized
  return comparisonSeparators(withoutTrailing)
}

function sessionDirectoriesMatch(stored, filter) {
  if (typeof stored !== "string" || typeof filter !== "string") return false
  return normalizeSessionDirectory(stored) === normalizeSessionDirectory(filter)
}

// V1 `normalizeProjectFilter`: a multi-project server resolves `ctx.directory`
// to "/", which never matches a stored directory; treat it as no filter.
function normalizeProjectFilter(directory) {
  if (typeof directory !== "string" || directory.length === 0) return undefined
  if (directory === "/") return undefined
  return directory
}

function sessionDirectory(session) {
  if (typeof session?.directory === "string") return session.directory
  const location = session?.location
  if (typeof location === "string") return location
  if (location && typeof location === "object") {
    for (const key of ["directory", "path", "cwd"]) {
      if (typeof location[key] === "string") return location[key]
    }
  }
  return undefined
}

function sessionUpdatedAt(session) {
  return session?.time?.updated ?? session?.time?.created ?? 0
}

// V1 `getMainSessions`: no parentID, optional directory match, newest first.
async function enumerateMainSessions(source, directory, signal) {
  const filter = normalizeProjectFilter(directory)
  const query = { limit: SESSION_ENUM_LIMIT, order: "desc" }
  if (filter) query.directory = filter
  const sessions = await listSessions(source, query, signal)
  return sessions
    .filter((session) => !session?.parentID)
    .filter((session) => !filter || sessionDirectoriesMatch(sessionDirectory(session), filter))
    .sort((a, b) => sessionUpdatedAt(b) - sessionUpdatedAt(a))
}

// V1 `getAllSessions`: every session (children included), newest first.
async function enumerateAllSessions(source, signal) {
  const sessions = await listSessions(source, { limit: SESSION_ENUM_LIMIT, order: "desc" }, signal)
  return sessions
    .slice()
    .sort((a, b) => sessionUpdatedAt(b) - sessionUpdatedAt(a))
    .map((session) => session?.id)
    .filter(Boolean)
}

function parseDate(value) {
  if (typeof value !== "string" || value.length === 0) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function withinDateRange(info, from, to) {
  if (!from && !to) return true
  if (!info?.last_message) return false
  if (from && info.last_message < from) return false
  if (to && info.last_message > to) return false
  return true
}

/**
 * Build the four `session_*` tool definitions.
 *
 * @param {object}   input
 * @param {object[]} [input.clients]    ordered V2 setup-context client candidates
 * @param {object}   [input.serverApi]  injected HTTP server API (createServerApi)
 * @param {string}   [input.directory]  default project directory for session_list
 * @param {Function} [input.readTodos]  per-session todo reader owned by the runtime
 */
export function createSessionTools({ clients = [], serverApi, directory, readTodos, searchTimeoutMs } = {}) {
  const enumerationSource = resolveEnumerationSource(clients, serverApi)
  const pager = supportsMessagePaging(serverApi) ? createSessionPager(serverApi) : undefined
  async function readMessages(sessionID) {
    const client = pickClient(clients)
    if (client) return await getClientMessages(client, sessionID)
    if (!hasServerApi(serverApi)) throw new Error(SESSION_DOMAIN_UNAVAILABLE)
    try {
      return await fetchContextMessages(serverApi, sessionID)
    } catch (error) {
      if (isNotFoundError(error)) return null
      throw error
    }
  }

  async function readMeta(sessionID) {
    const client = pickClient(clients)
    if (!client) return undefined
    return await getClientMeta(client, sessionID)
  }

  async function readTodosFor(sessionID) {
    return typeof readTodos === "function" ? await readTodos(sessionID) : []
  }

  async function readTranscriptCount(sessionID) {
    if (!hasServerApi(serverApi) || typeof serverApi.getSessionExport !== "function") return 0
    const result = await serverApi.getSessionExport(sessionID)
    if (!result?.ok) return 0
    return countExportEntries(result.data)
  }

  // A successful export always renders a header; a failure states the reason
  // instead of silently omitting the transcript.
  async function transcriptSuffix(sessionID) {
    if (!hasServerApi(serverApi) || typeof serverApi.getSessionExport !== "function") {
      return "\ntranscript: unavailable (OpenCode V2 server API unavailable)"
    }
    const result = await serverApi.getSessionExport(sessionID)
    if (!result?.ok) {
      return `\ntranscript: unavailable (${apiErrorMessage(result, "OpenCode V2 export request failed")})`
    }
    return formatTranscript(normalizeTranscriptExport(result.data))
  }

  const session_list = {
    description: SESSION_LIST_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum number of sessions to return" },
        from_date: { type: "string", description: "Filter sessions from this date (ISO 8601 format)" },
        to_date: { type: "string", description: "Filter sessions until this date (ISO 8601 format)" },
        project_path: { type: "string", description: "Filter sessions by project path (default: current working directory)" },
      },
      additionalProperties: false,
    },
    async execute(args = {}, _context = {}) {
      try {
        if (!enumerationSource) return SERVER_API_UNAVAILABLE
        const filterDirectory = args.project_path ?? directory
        const mainSessions = await enumerateMainSessions(enumerationSource, filterDirectory, _context.abort)
        let sessionIDs = mainSessions.map((session) => session?.id).filter(Boolean)
        if (typeof args.limit === "number" && args.limit > 0) sessionIDs = sessionIDs.slice(0, args.limit)
        if (sessionIDs.length === 0) return NO_SESSIONS_MESSAGE

        const infos = []
        for (const sessionID of sessionIDs) {
          const messages = await readMessagesFrom(enumerationSource, sessionID)
          if (messages.length === 0) continue
          infos.push(buildSessionInfo(sessionID, messages, { todos: [], transcriptEntries: 0 }))
        }
        if (infos.length === 0) return NO_VALID_SESSIONS_MESSAGE

        const from = parseDate(args.from_date)
        const to = parseDate(args.to_date)
        if (from || to) {
          const ranged = infos.filter((info) => withinDateRange(info, from, to))
          if (ranged.length === 0) return NO_SESSIONS_MESSAGE
          return formatSessionList(ranged)
        }
        return formatSessionList(infos)
      } catch (error) {
        return `Error: ${errorMessageOf(error)}`
      }
    },
  }

  const session_read = {
    description: SESSION_READ_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID to read" },
        include_todos: { type: "boolean", description: "Include todo list if available (default: false)" },
        include_transcript: { type: "boolean", description: "Include transcript log if available (default: false)" },
        limit: { type: "number", description: "Maximum number of messages to return (default: all messages)" },
        from_end: { type: "boolean", description: "Read messages from the END of the session (default: false)." },
      },
      required: ["session_id"],
      additionalProperties: false,
    },
    async execute(args = {}) {
      try {
        const sessionID = args.session_id
        if (typeof sessionID !== "string" || !sessionID) return "Error: Missing required parameter 'session_id'."
        const session = await readMeta(sessionID)
        let messages
        if (pager) {
          messages = await pager.readSessionWindow(sessionID, { limit: args.limit, fromEnd: args.from_end === true })
        } else {
          messages = await readMessages(sessionID)
          if (messages === null) return `Session not found: ${sessionID}`
          if (!session && messages.length === 0) return `Session not found: ${sessionID}`
          if (messages.length === 0) return `Session not found: ${sessionID}`
          if (typeof args.limit === "number" && args.limit > 0) {
            messages = args.from_end ? messages.slice(-args.limit) : messages.slice(0, args.limit)
          }
        }
        if (messages.length === 0) return `Session not found: ${sessionID}`
        // V2 has no native session-todo API; the runtime injects a real reader
        // over its own per-session registry. An absent reader is honest (no
        // registry configured) and renders no todos, never a constant.
        const todos = args.include_todos === true ? await readTodosFor(sessionID) : []
        let output = formatSessionMessages(messages, args.include_todos === true, todos)
        if (args.include_transcript === true) {
          output += pager
            ? formatTranscript(normalizeTranscriptExport(messages))
            : await transcriptSuffix(sessionID)
        }
        return output
      } catch (error) {
        return `Error: ${errorMessageOf(error)}`
      }
    },
  }

  const session_search = {
    description: SESSION_SEARCH_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query string" },
        session_id: { type: "string", description: "Search within specific session only (default: all sessions)" },
        case_sensitive: { type: "boolean", description: "Case-sensitive search (default: false)" },
        limit: { type: "number", description: "Maximum number of results to return (default: 20)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(args = {}) {
      const query = args.query
      if (typeof query !== "string" || !query) return "Error: Missing required parameter 'query'."
      const scopedID = typeof args.session_id === "string" && args.session_id ? args.session_id : undefined
      if (!scopedID && !enumerationSource) return SERVER_API_UNAVAILABLE
      const resultLimit = typeof args.limit === "number" && args.limit > 0 ? args.limit : DEFAULT_SEARCH_LIMIT
      const caseSensitive = args.case_sensitive === true
      const timeout = Number.isFinite(searchTimeoutMs) && searchTimeoutMs > 0 ? searchTimeoutMs : SEARCH_TIMEOUT_MS
      const controller = new AbortController()
      const callerSignal = args.signal instanceof AbortSignal ? args.signal : undefined
      const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal
      const timer = setTimeout(() => controller.abort(), timeout)
      try {
        const results = await (async () => {
          if (scopedID) {
            if (pager) {
              const scopedResults = []
              await pager.forEachSessionMessagePage(scopedID, (messages) => {
                const remaining = resultLimit - scopedResults.length
                if (remaining <= 0) return false
                scopedResults.push(...searchInMessages(scopedID, messages, query, caseSensitive, remaining))
                return scopedResults.length < resultLimit
              }, { signal })
              return scopedResults.slice(0, resultLimit)
            }
            const messages = (await raceWithSignal(readMessages(scopedID), signal)) ?? []
            return searchInMessages(scopedID, messages, query, caseSensitive, resultLimit)
          }
          const sessionIDs = (await enumerateAllSessions(enumerationSource, signal)).slice(0, MAX_SEARCH_SESSIONS)
          const allResults = []
          for (const sessionID of sessionIDs) {
            if (allResults.length >= resultLimit) break
            if (signal.aborted) throw abortError()
            if (pager) {
              await pager.forEachSessionMessagePage(sessionID, (messages) => {
                const remaining = resultLimit - allResults.length
                if (remaining <= 0) return false
                allResults.push(...searchInMessages(sessionID, messages, query, caseSensitive, remaining))
                return allResults.length < resultLimit
              }, { signal })
              continue
            }
            const remaining = resultLimit - allResults.length
            const messages = await raceWithSignal(readMessagesFrom(enumerationSource, sessionID), signal)
            allResults.push(...searchInMessages(sessionID, messages, query, caseSensitive, remaining))
          }
          return allResults.slice(0, resultLimit)
        })()
        return formatSearchResults(results)
      } catch (error) {
        if (controller.signal.aborted) return `Error: Search timed out after ${timeout}ms`
        return `Error: ${errorMessageOf(error)}`
      } finally {
        clearTimeout(timer)
      }
    },
  }

  const session_info = {
    description: SESSION_INFO_DESCRIPTION,
    input: {
      type: "object",
      properties: { session_id: { type: "string", description: "Session ID to inspect" } },
      required: ["session_id"],
      additionalProperties: false,
    },
    async execute(args = {}) {
      try {
        const sessionID = args.session_id
        if (typeof sessionID !== "string" || !sessionID) return "Error: Missing required parameter 'session_id'."
        const session = await readMeta(sessionID)
        if (pager) {
          const stats = { count: 0, transcriptEntries: 0, firstMessage: undefined, lastMessage: undefined, agents: new Set() }
          await pager.forEachSessionMessagePage(sessionID, (messages) => {
            stats.transcriptEntries += countExportEntries(messages)
            for (const message of messages) {
              stats.count += 1
              const agent = messageAgent(message)
              if (agent) stats.agents.add(agent)
              const created = messageCreatedAt(message)
              if (created) {
                const date = new Date(created)
                if (!stats.firstMessage || date < stats.firstMessage) stats.firstMessage = date
                if (!stats.lastMessage || date > stats.lastMessage) stats.lastMessage = date
              }
            }
            return true
          })
          if (!session && stats.count === 0) return `Session not found: ${sessionID}`
          const todos = await readTodosFor(sessionID)
          return formatSessionInfo(buildSessionInfoFromStats(sessionID, stats, { todos, transcriptEntries: stats.transcriptEntries }))
        }
        const messages = await readMessages(sessionID)
        if (messages === null) return `Session not found: ${sessionID}`
        if (!session && messages.length === 0) return `Session not found: ${sessionID}`
        const todos = await readTodosFor(sessionID)
        const transcriptEntries = await readTranscriptCount(sessionID)
        return formatSessionInfo(buildSessionInfo(sessionID, messages, { todos, transcriptEntries }))
      } catch (error) {
        return `Error: ${errorMessageOf(error)}`
      }
    },
  }

  return { session_list, session_read, session_search, session_info }
}

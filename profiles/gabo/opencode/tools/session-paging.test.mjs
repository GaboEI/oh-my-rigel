import { describe, expect, test } from "bun:test"
import { createSessionTools } from "./session.tools.mjs"

const PROJECT = "/work/rigel"

function ok(data) {
  return { ok: true, status: 200, data, error: null }
}

function fail(message, { status = 500, code = "v2_http_error" } = {}) {
  return { ok: false, status, data: null, error: { code, message } }
}

function message(id, role, text, created, agent) {
  return { id, role, agent, time: { created }, parts: [{ type: "text", text }] }
}

function messageSeries(count) {
  const list = []
  for (let index = 0; index < count; index += 1) {
    list.push(
      message(
        `m${index}`,
        index % 2 === 0 ? "user" : "assistant",
        `message ${index}`,
        index + 1,
      ),
    )
  }
  return list
}

function sessionInfo(id, { updated = 0, directory, location, parentID } = {}) {
  const info = { id, time: { created: updated, updated } }
  if (directory !== undefined) info.directory = directory
  if (location !== undefined) info.location = location
  if (parentID !== undefined) info.parentID = parentID
  return info
}

function fakeServerApi({
  sessions = [],
  messagesById = {},
  pageErrors = {},
  sessionPageSize = 200,
  messagePageSize = 100,
  omitPageCursor = false,
  pageHandler,
  contextResult,
} = {}) {
  const calls = { getSessions: [], getSessionContext: [], getSessionExport: [], getSessionMessagePage: [] }
  return {
    calls,
    available: true,
    async getSessions(query = {}) {
      calls.getSessions.push(query)
      const limit = Number.isFinite(query.limit) && query.limit > 0 ? query.limit : sessionPageSize
      const offset = typeof query.cursor === "string" && query.cursor.length > 0 ? Number(query.cursor) : 0
      const start = Number.isFinite(offset) && offset >= 0 ? offset : 0
      const page = sessions.slice(start, start + Math.min(limit, sessionPageSize))
      const next = start + page.length < sessions.length ? String(start + page.length) : null
      return ok({ data: page, cursor: { next, previous: null } })
    },
    async getSessionMessagePage(sessionID, options = {}) {
      calls.getSessionMessagePage.push({ sessionID, ...options })
      if (pageErrors[sessionID]) {
        const failure = pageErrors[sessionID]
        return typeof failure === "function" ? failure(options) : failure
      }
      if (typeof pageHandler === "function") {
        const handled = await pageHandler(sessionID, options, calls.getSessionMessagePage.length)
        if (handled !== undefined) return handled
      }
      const all = messagesById[sessionID] ?? []
      const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : messagePageSize
      const ordered = options.order === "asc" ? all.slice() : all.slice().reverse()
      const offset = typeof options.cursor === "string" && options.cursor.length > 0 ? Number(options.cursor) : 0
      const start = Number.isFinite(offset) && offset >= 0 ? offset : 0
      const slice = ordered.slice(start, start + limit)
      const nextOffset = start + slice.length
      const body = { data: slice }
      if (!omitPageCursor) {
        body.cursor = {
          next: nextOffset < ordered.length ? String(nextOffset) : null,
          previous: start > 0 ? String(Math.max(0, start - limit)) : null,
        }
      }
      return ok(body)
    },
    async getSessionContext(sessionID) {
      calls.getSessionContext.push(sessionID)
      if (typeof contextResult === "function") return contextResult(sessionID)
      return ok({ data: messagesById[sessionID] ?? [] })
    },
    async getSessionExport(sessionID) {
      calls.getSessionExport.push(sessionID)
      return ok({ data: { info: { id: sessionID }, messages: messagesById[sessionID] ?? [] } })
    },
  }
}

function toolsFor(input) {
  return createSessionTools({ directory: PROJECT, ...input })
}

describe("#given an OpenCode session with 1,000 messages behind a cursor-paginated message API", () => {
  test("#when session_read asks for the last 2 messages #then only one page of 2 is requested", async () => {
    // given
    const api = fakeServerApi({ messagesById: { ses_big: messageSeries(1000) } })
    // when
    const output = await toolsFor({ serverApi: api }).session_read.execute({
      session_id: "ses_big",
      limit: 2,
      from_end: true,
    })
    // then
    expect(output).toContain("message 999")
    expect(output).toContain("message 998")
    expect(output).not.toContain("message 997")
    expect(api.calls.getSessionMessagePage).toHaveLength(1)
    expect(api.calls.getSessionMessagePage[0]).toMatchObject({
      sessionID: "ses_big",
      limit: 2,
      order: "desc",
    })
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when session_read asks for the oldest 2 messages #then it crosses page boundaries and returns the oldest window", async () => {
    // given
    const api = fakeServerApi({ messagesById: { ses_big: messageSeries(1000) } })
    // when
    const output = await toolsFor({ serverApi: api }).session_read.execute({
      session_id: "ses_big",
      limit: 2,
      from_end: false,
    })
    // then
    expect(output).toContain("message 0")
    expect(output).toContain("message 1")
    expect(output).not.toContain("message 2")
    expect(output).not.toContain("message 999")
    expect(api.calls.getSessionMessagePage).toHaveLength(10)
    expect(api.calls.getSessionMessagePage[0]).toMatchObject({ limit: 100, order: "desc" })
    expect(api.calls.getSessionMessagePage[1].cursor).toBe("100")
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when session_info inspects the session #then it counts every page without loading the full transcript", async () => {
    // given
    const api = fakeServerApi({ messagesById: { ses_big: messageSeries(1000) } })
    // when
    const output = await toolsFor({ serverApi: api }).session_info.execute({ session_id: "ses_big" })
    // then
    expect(output).toContain("Messages: 1000")
    expect(api.calls.getSessionMessagePage).toHaveLength(10)
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when session_search reaches its result limit on the first page #then it stops paging", async () => {
    // given
    const messages = messageSeries(1000)
    messages[999] = message("m999", "user", "needle newest", Date.parse("2026-01-01T00:00:00Z"))
    messages[998] = message("m998", "user", "needle next", Date.parse("2026-01-01T00:00:00Z"))
    const api = fakeServerApi({
      sessions: [sessionInfo("ses_big", { updated: 5, directory: PROJECT })],
      messagesById: { ses_big: messages },
    })
    // when
    const output = await toolsFor({ serverApi: api }).session_search.execute({
      query: "needle",
      limit: 2,
    })
    // then
    expect(output).toContain("Found 2 matches:")
    expect(output).toContain("m999")
    expect(output).toContain("m998")
    expect(api.calls.getSessionMessagePage).toHaveLength(1)
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when the injected search timeout expires #then the in-flight page aborts and no further page is requested", async () => {
    // given
    const api = fakeServerApi({
      sessions: [sessionInfo("ses_slow", { updated: 5, directory: PROJECT })],
      messagesById: { ses_slow: [message("m1", "user", "needle", 1)] },
      pageHandler: () => new Promise(() => {}),
    })
    const tools = createSessionTools({
      directory: PROJECT,
      serverApi: api,
      searchTimeoutMs: 25,
    })
    // when
    const output = await tools.session_search.execute({ query: "needle", session_id: "ses_slow" })
    // then
    expect(output).toContain("Error:")
    expect(output.toLowerCase()).toContain("timed out")
    expect(api.calls.getSessionMessagePage).toHaveLength(1)
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when a full page carries no readable cursor #then paging fails loudly", async () => {
    // given
    const api = fakeServerApi({
      messagesById: { ses_uncursored: messageSeries(100) },
      omitPageCursor: true,
    })
    // when
    const output = await toolsFor({ serverApi: api }).session_read.execute({
      session_id: "ses_uncursored",
    })
    // then
    expect(output).toStartWith("Error:")
    expect(output).toContain("Cannot page session ses_uncursored")
    expect(api.calls.getSessionMessagePage).toHaveLength(1)
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when session enumeration uses cursor.next #then a session beyond the first 200 is found", async () => {
    // given
    const sessions = []
    const messagesById = {}
    for (let index = 0; index < 250; index += 1) {
      const id = `ses_${String(index).padStart(3, "0")}`
      sessions.push(sessionInfo(id, { updated: index + 1, directory: PROJECT }))
      messagesById[id] = [message(`m-${id}`, "user", "hello", index + 1)]
    }
    const api = fakeServerApi({ sessions, messagesById })
    // when
    const output = await toolsFor({ serverApi: api }).session_list.execute({})
    // then
    expect(output).toContain("ses_249")
    expect(api.calls.getSessions).toHaveLength(2)
    expect(api.calls.getSessions[0].limit).toBeGreaterThanOrEqual(200)
    expect(api.calls.getSessions[1].cursor).toBe("200")
  })

  test("#when history is read through session_read and active context is read through getSessionContext #then each path keeps its own source", async () => {
    // given
    const messages = [
      message("m1", "user", "oldest", 1),
      message("m2", "assistant", "middle", 2, "build"),
      message("m3", "user", "newest", 3),
    ]
    const client = {
      contextCalls: 0,
      session: {
        get: async () => ({ data: undefined }),
        context: async () => {
          client.contextCalls += 1
          return { data: messages }
        },
      },
    }
    const api = fakeServerApi({ messagesById: { ses_joint: messages } })
    const tools = toolsFor({ clients: [client], serverApi: api })
    // when the historical read uses the paginated message API
    const read = await tools.session_read.execute({ session_id: "ses_joint", limit: 2, from_end: true })
    // and the active context consumer still uses getSessionContext
    const context = await api.getSessionContext("ses_joint")
    // then
    expect(read).toContain("newest")
    expect(read).toContain("middle")
    expect(read).not.toContain("oldest")
    expect(api.calls.getSessionMessagePage).toHaveLength(1)
    expect(api.calls.getSessionMessagePage[0]).toMatchObject({
      sessionID: "ses_joint",
      limit: 2,
      order: "desc",
    })
    expect(api.calls.getSessionContext).toEqual(["ses_joint"])
    expect(client.contextCalls).toBe(0)
    expect(context.ok).toBe(true)
    expect(context.data.data).toHaveLength(3)
  })

  test("#when the paginated route answers 404 #then it fails closed with deferred and never falls back to context", async () => {
    // given
    const api = fakeServerApi({
      messagesById: { ses_404: [message("m1", "user", "legacy fallback", 1)] },
      pageErrors: {
        ses_404: fail("OpenCode V2 endpoint not found (HTTP 404): GET /api/session/ses_404/message", {
          status: 404,
          code: "v2_http_not_found",
        }),
      },
    })
    const tools = toolsFor({ serverApi: api })
    // when
    const first = await tools.session_read.execute({ session_id: "ses_404" })
    const second = await tools.session_read.execute({ session_id: "ses_404" })
    // then
    expect(first).toStartWith("Error:")
    expect(first.toLowerCase()).toContain("deferred")
    expect(first).toContain("404")
    expect(second.toLowerCase()).toContain("deferred")
    expect(api.calls.getSessionMessagePage).toHaveLength(1)
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when the paginated route returns a body without data #then it fails closed with deferred and never substitutes context", async () => {
    // given
    const api = fakeServerApi({
      messagesById: { ses_nodata: [message("m1", "user", "legacy fallback", 1)] },
      pageHandler: () => ok({ messages: [] }),
    })
    // when
    const output = await toolsFor({ serverApi: api }).session_read.execute({ session_id: "ses_nodata" })
    // then
    expect(output).toStartWith("Error:")
    expect(output.toLowerCase()).toContain("deferred")
    expect(output).toContain("ses_nodata")
    expect(api.calls.getSessionMessagePage).toHaveLength(1)
    expect(api.calls.getSessionContext).toHaveLength(0)
  })

  test("#when session_read includes a transcript #then it formats the window without calling getSessionExport", async () => {
    const api = fakeServerApi({ messagesById: { ses_t: messageSeries(1000) } })
    const output = await toolsFor({ serverApi: api }).session_read.execute({
      session_id: "ses_t", limit: 2, from_end: true, include_transcript: true,
    })
    expect(output).toContain("=== Transcript")
    expect(api.calls.getSessionMessagePage.length).toBeGreaterThan(0)
    expect(api.calls.getSessionExport).toHaveLength(0)
  })

  test("#when session_info counts a long session #then transcript entries come from pages, not from getSessionExport", async () => {
    const api = fakeServerApi({ messagesById: { ses_i: messageSeries(1000) } })
    const output = await toolsFor({ serverApi: api }).session_info.execute({ session_id: "ses_i" })
    expect(output).toContain("Messages: 1000")
    expect(api.calls.getSessionMessagePage.length).toBeGreaterThan(0)
    expect(api.calls.getSessionExport).toHaveLength(0)
  })

  test("#when a partial API without a pager hangs on context #then the injected search timeout still aborts", async () => {
    const api = fakeServerApi({
      sessions: [sessionInfo("ses_hang", { updated: 1 })],
      contextResult: () => new Promise(() => {}),
    })
    delete api.getSessionMessagePage
    const tools = toolsFor({ serverApi: api, searchTimeoutMs: 25 })
    const guarded = Promise.race([
      tools.session_search.execute({ query: "needle" }),
      new Promise((_, reject) => AbortSignal.timeout(1000).addEventListener("abort", () => reject(new Error("search did not honor the timeout")))),
    ])
    const result = await guarded
    expect(String(result).toLowerCase()).toMatch(/timed out|aborted|cancelled/)
  })

  test("#when a full session page has no readable cursor.next #then enumeration fails loudly", async () => {
    const sessions = Array.from({ length: 200 }, (_, index) => sessionInfo(`ses_${index}`, { updated: index + 1 }))
    const api = {
      calls: { getSessions: [] },
      available: true,
      async getSessions(query = {}) { api.calls.getSessions.push(query); return ok({ data: sessions }) },
      async getSessionContext() { return ok({ data: [] }) },
      async getSessionExport() { return ok({ data: { messages: [] } }) },
    }
    const output = await toolsFor({ serverApi: api }).session_list.execute({})
    expect(String(output)).toContain("Cannot page sessions")
  })

  test("#when exactly 200 sessions arrive with next:null #then enumeration ends cleanly", async () => {
    const sessions = Array.from({ length: 200 }, (_, index) => sessionInfo(`ses_${index}`, { updated: index + 1 }))
    const api = {
      calls: { getSessions: [] },
      available: true,
      async getSessions(query = {}) { api.calls.getSessions.push(query); return ok({ data: sessions, cursor: { next: null } }) },
      async getSessionContext() { return ok({ data: [] }) },
      async getSessionExport() { return ok({ data: { messages: [] } }) },
    }
    const output = String(await toolsFor({ serverApi: api }).session_list.execute({}))
    expect(output).not.toContain("Cannot page sessions")
    expect(output).not.toStartWith("Error:")
    expect(api.calls.getSessions).toHaveLength(1)
  })

  test("#when enumeration times out mid-page #then no further page request is made", async () => {
    const api = {
      calls: { getSessions: [] },
      available: true,
      async getSessions(query = {}) {
        api.calls.getSessions.push(query)
        await new Promise((resolve) => AbortSignal.timeout(50).addEventListener("abort", resolve, { once: true }))
        return ok({ data: [sessionInfo("ses_slow", { updated: 1 })], cursor: { next: "page-2" } })
      },
      async getSessionContext() { return ok({ data: [] }) },
      async getSessionExport() { return ok({ data: { messages: [] } }) },
    }
    const tools = toolsFor({ serverApi: api, searchTimeoutMs: 25 })
    const result = String(await tools.session_search.execute({ query: "needle" }))
    expect(result.toLowerCase()).toMatch(/timed out|aborted|cancelled/)
    const callsAtTimeout = api.calls.getSessions.length
    await new Promise((resolve) => AbortSignal.timeout(120).addEventListener("abort", resolve, { once: true }))
    expect(api.calls.getSessions).toHaveLength(callsAtTimeout)
  })
})

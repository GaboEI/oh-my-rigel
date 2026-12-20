/**
 * T22 wiring regression: the todo-continuation enforcer must be reachable from
 * the native V2 runtime's REAL `plugin.setup()` surface.
 *
 * The three modules involved are proven in isolation by their own tests:
 *   - `rigel-v2-native-todo-continuation-state.mjs` (per-session bookkeeping)
 *   - `rigel-v2-native-todo-continuation-gate.mjs`  (pure decision predicate)
 *   - `rigel-v2-todo-continuation-prompt.mjs`       (the V1 continuation text)
 *
 * This test proves the RUNTIME wires them to the real `session.idle` edge:
 *   - an idle event with incomplete todos injects the continuation prompt once;
 *   - a duplicate idle event does not inject again (cooldown / idle dedupe);
 *   - an all-completed todo list never injects;
 *   - a session stopped through `/stop-continuation` never injects.
 *
 * A regression that keeps every module but drops the event-loop call, the
 * import, or the stop flag read leaves the whole feature inert; these cases fail
 * on the base where the runtime never calls the enforcer.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, jest, test } from "bun:test"
import plugin from "./rigel-v2-native.mjs"
import { CONTINUATION_PROMPT_MARKER } from "./rigel-v2-todo-continuation-prompt.mjs"

const SESSION_ID = "ses_todo_continuation"
const TODO_KEY = `rigel-v2/session-todos/${SESSION_ID}`

function todoEnvelope(todos) {
  return { version: 1, todos }
}

function trackedTodo(id, status, content = `task ${id}`) {
  return { id, content, status, priority: "medium" }
}

/** The V2 storage domain the runtime's session-todo registry reads through. */
function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : undefined
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
    async scan({ prefix = "", limit = 100, after } = {}) {
      const keys = [...map.keys()].filter((key) => key.startsWith(prefix)).sort()
      const start = after ? keys.indexOf(after) + 1 : 0
      const slice = keys.slice(start, start + limit)
      const nextIndex = start + slice.length
      return {
        entries: slice.map((key) => ({ key, value: map.get(key) })),
        ...(nextIndex < keys.length ? { next: keys[nextIndex - 1] } : {}),
      }
    },
  }
}

/**
 * A push-driven V2 event stream. `whenNextRequested()` resolves after the
 * runtime's `for await` loop has fully processed the pushed event and asked for
 * the next one, which is the deterministic barrier the test awaits (raced
 * against an explicit timeout so a dropped event fails loudly instead of
 * hanging).
 */
function createEventStream() {
  const queue = []
  let pendingResolve = null
  let closed = false
  let nextRequestedResolvers = []

  function settle() {
    if (!pendingResolve) return
    if (queue.length > 0) {
      const resolve = pendingResolve
      pendingResolve = null
      resolve({ value: queue.shift(), done: false })
    } else if (closed) {
      const resolve = pendingResolve
      pendingResolve = null
      resolve({ value: undefined, done: true })
    }
  }

  function noteNextRequested() {
    const resolvers = nextRequestedResolvers
    nextRequestedResolvers = []
    for (const resolve of resolvers) resolve()
  }

  return {
    push(event) {
      queue.push(event)
      settle()
    },
    close() {
      closed = true
      settle()
    },
    whenNextRequested({ timeoutMs = 2000 } = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out waiting for the event loop to process the pushed event")),
          timeoutMs,
        )
        nextRequestedResolvers.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          noteNextRequested()
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
          if (closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => {
            pendingResolve = resolve
          })
        },
        return() {
          closed = true
          settle()
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
}

/**
 * A minimal but real V2 setup context: the storage domain the todo registry
 * persists through, a controllable event stream, a `session.hook` recorder so
 * the test can drive the real `/stop-continuation` admission path, and a
 * `session.prompt` recorder so it can count/observe the injections. The
 * `location.directory` is a real temp dir so the stop marker write is scoped
 * and removable.
 */
function createRuntimeHarness({ todos, agent, messages } = {}) {
  const added = new Map()
  const sessionHooks = new Map()
  const promptCalls = []
  const storage = memoryStorage(todos ? { [TODO_KEY]: todoEnvelope(todos) } : {})
  const events = createEventStream()
  const directory = mkdtempSync(join(tmpdir(), "rigel-v2-todo-cont-"))
  const defaultMessages = [
    { id: "m1", role: "user", time: { created: 1 }, parts: [{ type: "text", text: "hello" }] },
    {
      id: "m2",
      role: "assistant",
      time: { created: 2 },
      info: { role: "assistant", finish: "tool-calls" },
      content: [{ type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" } } }],
    },
  ]
  const transcript = messages ?? defaultMessages
  const promptWaiters = []
  let contextGate
  const context = {
    location: { directory },
    storage,
    config: {},
    session: {
      hook: async (name, handler) => {
        sessionHooks.set(name, handler)
        return { dispose() {} }
      },
      get: async ({ sessionID }) => ({ data: sessionID === SESSION_ID ? { id: sessionID, ...(agent ? { agent } : {}) } : undefined }),
      context: async ({ sessionID }) => {
        if (contextGate) {
          const gate = contextGate
          contextGate = undefined
          gate.entered()
          await gate.released
        }
        return { data: sessionID === SESSION_ID ? transcript : [] }
      },
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async (input) => {
        promptCalls.push(input)
        for (const resolve of promptWaiters.splice(0)) resolve(input)
        return { data: {} }
      },
    },
    agent: {
      list: async () => ({ data: [] }),
      transform: async (callback) => {
        callback({ update() {}, default() {} })
        return { dispose() {} }
      },
      reload: async () => {},
    },
    model: { list: async () => ({ data: [] }) },
    event: {
      subscribe: ({ signal } = {}) => {
        if (signal?.aborted) events.close()
        else signal?.addEventListener?.("abort", () => events.close(), { once: true })
        return events
      },
    },
    tool: {
      transform: async (callback) => {
        await callback({
          add: (definition) => {
            if (definition?.name) added.set(definition.name, definition)
          },
        })
        return { dispose: async () => {} }
      },
    },
  }
  function holdNextContextRead() {
    let enteredResolve
    let releaseResolve
    const entered = new Promise((resolve) => { enteredResolve = resolve })
    const released = new Promise((resolve) => { releaseResolve = resolve })
    contextGate = { entered: enteredResolve, released }
    return { entered, release: releaseResolve }
  }
  function waitForNextPrompt() {
    return new Promise((resolve) => { promptWaiters.push(resolve) })
  }
  return {
    context,
    added,
    sessionHooks,
    storage,
    events,
    promptCalls,
    directory,
    messages: transcript,
    holdNextContextRead,
    waitForNextPrompt,
  }
}

/** Push one idle event and wait until the runtime's loop has processed it. */
async function pushIdle(events) {
  const advanced = events.whenNextRequested()
  events.push({ type: "session.idle", data: { sessionID: SESSION_ID } })
  await advanced
}

/** Push a non-idle event and wait until the runtime's loop has processed it. */
async function pushEvent(events, event) {
  const advanced = events.whenNextRequested()
  events.push({ type: event.type, data: { sessionID: SESSION_ID, ...event.data } })
  await advanced
}

async function withHarness(options, run) {
  const settings = options ?? {}
  const harness = createRuntimeHarness(settings)
  const previousCountdown = process.env.RIGEL_TODO_CONTINUATION_COUNTDOWN_MS
  if (settings.countdownMs === null) delete process.env.RIGEL_TODO_CONTINUATION_COUNTDOWN_MS
  else process.env.RIGEL_TODO_CONTINUATION_COUNTDOWN_MS = String(settings.countdownMs ?? 0)
  let dispose
  try {
    dispose = await plugin.setup(harness.context)
    await run(harness)
  } finally {
    if (dispose) await dispose()
    harness.events.close()
    rmSync(harness.directory, { recursive: true, force: true })
    if (previousCountdown === undefined) delete process.env.RIGEL_TODO_CONTINUATION_COUNTDOWN_MS
    else process.env.RIGEL_TODO_CONTINUATION_COUNTDOWN_MS = previousCountdown
  }
}

async function flushMicrotasks(times = 100) {
  for (let index = 0; index < times; index += 1) await Promise.resolve()
}

describe("#given the native V2 runtime with the todo-continuation enforcer wired", () => {
  test("#when an idle event arrives with incomplete todos #then it injects the continuation once", async () => {
    await withHarness({ todos: [trackedTodo("a", "pending"), trackedTodo("b", "in_progress")] }, async ({ events, promptCalls }) => {
      // when
      await pushIdle(events)
      // then
      expect(promptCalls).toHaveLength(1)
      expect(promptCalls[0].sessionID).toBe(SESSION_ID)
      expect(promptCalls[0].text).toContain(CONTINUATION_PROMPT_MARKER)
      expect(promptCalls[0].text).toContain("task a")
    })
  })

  test("#when duplicate idle events arrive #then only the first injects", async () => {
    await withHarness({ todos: [trackedTodo("a", "pending")] }, async ({ events, promptCalls }) => {
      // when
      await pushIdle(events)
      await pushIdle(events)
      // then
      expect(promptCalls).toHaveLength(1)
    })
  })

  test("#when every todo is completed #then it never injects", async () => {
    await withHarness({ todos: [trackedTodo("a", "completed"), trackedTodo("b", "completed")] }, async ({ events, promptCalls }) => {
      // when
      await pushIdle(events)
      // then
      expect(promptCalls).toHaveLength(0)
    })
  })

  test("#when the session was stopped #then a later idle never injects", async () => {
    await withHarness({ todos: [trackedTodo("a", "pending")] }, async ({ events, sessionHooks, promptCalls }) => {
      // given: the real `/stop-continuation` admission path marks the session stopped
      const promptHook = sessionHooks.get("prompt")
      expect(typeof promptHook, "the runtime must register the prompt admission hook").toBe("function")
      await promptHook({ sessionID: SESSION_ID, prompt: { text: "/stop-continuation" } })

      // when
      await pushIdle(events)

      // then
      expect(promptCalls).toHaveLength(0)
    })
  })

  test("#when the transcript holds an open question #then it never injects", async () => {
    const messages = [{ type: "assistant", content: [{ type: "tool", name: "question", state: { status: "running" } }] }]
    await withHarness({ todos: [trackedTodo("a", "pending")], messages }, async ({ events, promptCalls }) => {
      // when
      await pushIdle(events)
      // then: the runtime read the real transcript (getMessages is wired)
      expect(promptCalls).toHaveLength(0)
    })
  })

  test("#when the transcript question is answered #then it injects", async () => {
    const messages = [{ type: "assistant", info: { role: "assistant", finish: "tool-calls" }, content: [{ type: "tool", name: "question", state: { status: "completed" } }] }]
    await withHarness({ todos: [trackedTodo("a", "pending")], messages }, async ({ events, promptCalls }) => {
      // when
      await pushIdle(events)
      // then
      expect(promptCalls).toHaveLength(1)
    })
  })

  test("#when the owning agent is in the skip list #then it never injects", async () => {
    await withHarness({ todos: [trackedTodo("a", "pending")], agent: "prometheus" }, async ({ events, promptCalls }) => {
      // when
      await pushIdle(events)
      // then: the runtime resolved the real agent (resolveAgent is wired)
      expect(promptCalls).toHaveLength(0)
    })
  })

  test("#when an abort error was observed #then a later idle never injects", async () => {
    await withHarness({ todos: [trackedTodo("a", "pending")] }, async ({ events, promptCalls }) => {
      // given: the runtime observed a real abort error event (onEvent is wired)
      await pushEvent(events, { type: "session.error", data: { error: { name: "MessageAbortedError" } } })
      // when
      await pushIdle(events)
      // then
      expect(promptCalls).toHaveLength(0)
    })
  })

  test("#when a compaction armed the guard #then a later idle never injects", async () => {
    await withHarness({ todos: [trackedTodo("a", "pending")] }, async ({ events, promptCalls }) => {
      // given
      await pushEvent(events, { type: "session.compacted", data: {} })
      // when
      await pushIdle(events)
      // then
      expect(promptCalls).toHaveLength(0)
    })
  })

  test("#when no countdown override is set #then the default two-second countdown delays injection", async () => {
    jest.useFakeTimers()
    try {
      await withHarness({ todos: [trackedTodo("a", "pending")], countdownMs: null }, async ({ events, promptCalls }) => {
        await pushIdle(events)
        expect(promptCalls).toHaveLength(0)
        jest.advanceTimersByTime(1999)
        await flushMicrotasks()
        expect(promptCalls).toHaveLength(0)
        jest.advanceTimersByTime(1)
        await flushMicrotasks()
        expect(promptCalls).toHaveLength(1)
      })
    } finally {
      jest.useRealTimers()
    }
  })

  test("#when activity arrives between the idle decision and dispatch #then the countdown dispatch is cancelled", async () => {
    jest.useFakeTimers()
    try {
      await withHarness({ todos: [trackedTodo("a", "pending")], countdownMs: null }, async ({ events, promptCalls }) => {
        await pushIdle(events)
        expect(promptCalls).toHaveLength(0)
        jest.advanceTimersByTime(1000)
        await pushEvent(events, { type: "session.text.delta", data: {} })
        jest.advanceTimersByTime(3000)
        await flushMicrotasks()
        expect(promptCalls).toHaveLength(0)
      })
    } finally {
      jest.useRealTimers()
    }
  })

  test("#when three staggered idle events arrive without activity #then exactly one dispatch happens", async () => {
    jest.useFakeTimers()
    try {
      await withHarness({ todos: [trackedTodo("a", "pending")] }, async ({ events, promptCalls }) => {
        await pushIdle(events)
        expect(promptCalls).toHaveLength(1)
        jest.advanceTimersByTime(6000)
        await pushIdle(events)
        jest.advanceTimersByTime(6000)
        await pushIdle(events)
        expect(promptCalls).toHaveLength(1)
      })
    } finally {
      jest.useRealTimers()
    }
  })

  test("#when session.execution.interrupted arrives #then it resets continuation bookkeeping after activity", async () => {
    jest.useFakeTimers()
    try {
      await withHarness(
        { todos: [trackedTodo("a", "pending"), trackedTodo("b", "pending")] },
        async ({ events, promptCalls, storage }) => {
          await pushIdle(events)
          expect(promptCalls).toHaveLength(1)
          await pushEvent(events, { type: "session.execution.interrupted", data: {} })
          await storage.set(TODO_KEY, todoEnvelope([trackedTodo("a", "completed"), trackedTodo("b", "pending")]))
          await pushEvent(events, { type: "session.text.delta", data: {} })
          jest.advanceTimersByTime(600)
          await pushIdle(events)
          expect(promptCalls).toHaveLength(2)
        },
      )
    } finally {
      jest.useRealTimers()
    }
  })

  test("#when inbox enqueued defers classification #then pending blocks idle and delivered exact echo clears it", async () => {
    jest.useFakeTimers()
    try {
      await withHarness(
        {
          todos: [trackedTodo("a", "pending"), trackedTodo("b", "pending")],
          messages: [
            {
              id: "m2",
              role: "assistant",
              time: { created: 2 },
              info: { role: "assistant", finish: "tool-calls" },
              content: [{ type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" } } }],
            },
          ],
        },
        async ({ events, promptCalls, messages }) => {
          await pushIdle(events)
          expect(promptCalls).toHaveLength(1)

          // Consume the post-injection observation window without progress so
          // the latch and awaiting flag are already settled before the inbox race.
          jest.advanceTimersByTime(6000)
          await pushIdle(events)
          expect(promptCalls).toHaveLength(1)

          await pushEvent(events, { type: "session.inbox.enqueued", data: {} })
          await pushEvent(events, { type: "session.text.delta", data: {} })
          jest.advanceTimersByTime(600)
          await pushIdle(events)
          expect(promptCalls).toHaveLength(1)

          const injectedText = promptCalls[0].text
          messages.push({
            id: "m3",
            role: "user",
            time: { created: 3 },
            content: [{ type: "text", text: injectedText }],
          })
          messages.push({
            id: "m4",
            role: "assistant",
            time: { created: 4 },
            info: { role: "assistant", finish: "tool-calls" },
            content: [{ type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" } } }],
          })
          await pushEvent(events, { type: "session.inbox.delivered", data: {} })
          jest.advanceTimersByTime(600)
          await pushIdle(events)
          expect(promptCalls).toHaveLength(2)
        },
      )
    } finally {
      jest.useRealTimers()
    }
  })

  test("#when inbox.delivered is processed #then the event loop awaits onEvent before requesting the next event", async () => {
    await withHarness({ todos: [trackedTodo("a", "pending")] }, async ({ events, holdNextContextRead }) => {
      await pushIdle(events)
      const gate = holdNextContextRead()
      const advanced = events.whenNextRequested()
      events.push({ type: "session.inbox.delivered", data: { sessionID: SESSION_ID } })
      await gate.entered
      let loopAdvanced = false
      advanced.then(() => { loopAdvanced = true })
      await flushMicrotasks(20)
      expect(loopAdvanced).toBe(false)
      gate.release()
      await advanced
    })
  })
})

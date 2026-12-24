import { describe, expect, test } from "bun:test"

import {
  analyzeSessionMessages,
  createNativeTodoContinuationEnforcer,
  DEFAULT_SKIP_AGENTS,
} from "./rigel-v2-native-todo-continuation.mjs"

const SESSION = "ses_continuation_test"

function todo(overrides = {}) {
  return { id: "t-1", content: "Do the work", status: "pending", priority: "medium", ...overrides }
}

function assistantTool(name, status = "pending", extra = {}) {
  return { type: "assistant", content: [{ type: "tool", tool: name, state: { status }, ...extra }] }
}

function assistantToolTurn(name = "read", status = "completed", extra = {}) {
  return {
    type: "assistant",
    finish: "stop",
    content: [{ type: "tool", tool: name, state: { status }, ...extra }],
  }
}

function assistantText(text = "working") {
  return { type: "assistant", content: [{ type: "text", text }] }
}

function userText(text) {
  return { type: "user", content: [{ type: "text", text }] }
}

function harness(overrides = {}) {
  const dispatches = []
  let clock = 1_000_000
  const options = {
    readTodos: async () => [todo()],
    getMessages: async () => ({ data: [assistantToolTurn()] }),
    resolveAgent: async () => "sisyphus",
    backgroundManager: { activeCount: () => 0 },
    isContinuationStopped: () => false,
    dispatch: async (input) => { dispatches.push(input) },
    now: () => clock,
    countdownMs: 0,
    onError: () => {},
    ...overrides,
  }
  const enforcer = createNativeTodoContinuationEnforcer(options)
  return {
    enforcer,
    dispatches,
    advance: (ms) => { clock += ms },
    setClock: (value) => { clock = value },
  }
}

describe("#given the session transcript analyzer", () => {
  describe("#when the latest assistant message holds an open question tool", () => {
    test("#then the unanswered and pending question predicates are both true", () => {
      const analysis = analyzeSessionMessages({ data: [assistantTool("question")] })
      expect(analysis.hasUnansweredQuestion).toBe(true)
      expect(analysis.hasPendingQuestion).toBe(true)
    })
  })

  describe("#when the question tool is already terminal", () => {
    test("#then no question blocker is reported", () => {
      const analysis = analyzeSessionMessages({ data: [assistantTool("question", "completed")] })
      expect(analysis.hasUnansweredQuestion).toBe(false)
      expect(analysis.hasPendingQuestion).toBe(false)
    })
  })

  describe("#when the latest assistant message carries an abort error", () => {
    test("#then the aborted predicate is true", () => {
      const message = { type: "assistant", info: { error: { name: "MessageAbortedError" } }, content: [] }
      expect(analyzeSessionMessages({ data: [message] }).isLastAssistantAborted).toBe(true)
    })
  })

  describe("#when a synthetic user message separates the turn", () => {
    test("#then it does not stop the scan before the assistant turn", () => {
      const synthetic = { type: "user", content: [{ type: "text", text: "internal", synthetic: true }] }
      const analysis = analyzeSessionMessages({ data: [assistantTool("question"), synthetic] })
      expect(analysis.hasUnansweredQuestion).toBe(true)
    })
  })
})

describe("#given the todo-continuation enforcer", () => {
  describe("#when the session is idle with incomplete todos and no blocker", () => {
    test("#then it injects exactly once and marks the post-injection check", async () => {
      const { enforcer, dispatches } = harness()

      const decision = await enforcer.handleIdle(SESSION)

      expect(decision.action).toBe("continue")
      expect(dispatches).toHaveLength(1)
      expect(dispatches[0]).toMatchObject({ sessionID: SESSION })
      expect(dispatches[0].text).toContain("TODO CONTINUATION")
      const state = enforcer.getState(SESSION)
      expect(state.lastInjectedAt).toBe(1_000_000)
      expect(state.awaitingPostInjectionProgressCheck).toBe(true)
      expect(state.consecutiveFailures).toBe(0)
    })
  })

  describe("#when a second idle arrives within the cooldown", () => {
    test("#then it is suppressed with no second injection", async () => {
      const { enforcer, dispatches } = harness()
      await enforcer.handleIdle(SESSION)

      const second = await enforcer.handleIdle(SESSION)

      expect(second).toEqual({ action: "skip", reason: "cooldown active" })
      expect(dispatches).toHaveLength(1)
    })
  })

  describe("#when the transcript holds a pending question", () => {
    test("#then the gate reads it and injects nothing", async () => {
      const { enforcer, dispatches } = harness({ getMessages: async () => ({ data: [assistantTool("question")] }) })

      const decision = await enforcer.handleIdle(SESSION)

      expect(decision).toEqual({ action: "skip", reason: "pending question" })
      expect(dispatches).toHaveLength(0)
    })
  })

  describe("#when the owning agent is in the skip list", () => {
    test("#then the gate skips on the resolved agent", async () => {
      const { enforcer, dispatches } = harness({ resolveAgent: async () => "prometheus" })

      const decision = await enforcer.handleIdle(SESSION)

      expect(decision).toEqual({ action: "skip", reason: "agent in skip list" })
      expect(dispatches).toHaveLength(0)
      expect(DEFAULT_SKIP_AGENTS).toContain("prometheus")
    })
  })

  describe("#when background work is active", () => {
    test("#then the gate skips on the live background count", async () => {
      const { enforcer, dispatches } = harness({ backgroundManager: { activeCount: () => 2 } })

      const decision = await enforcer.handleIdle(SESSION)

      expect(decision).toEqual({ action: "skip", reason: "background work active" })
      expect(dispatches).toHaveLength(0)
    })
  })

  describe("#when the session was manually stopped", () => {
    test("#then the gate skips on the stop flag", async () => {
      const { enforcer } = harness({ isContinuationStopped: () => true })

      expect(await enforcer.handleIdle(SESSION)).toEqual({ action: "skip", reason: "continuation stopped" })
    })
  })

  describe("#when an injection fails", () => {
    test("#then the consecutive-failure counter increments", async () => {
      const { enforcer } = harness({ dispatch: async () => { throw new Error("boom") } })

      await enforcer.handleIdle(SESSION)

      expect(enforcer.getState(SESSION).consecutiveFailures).toBe(1)
    })
  })

  describe("#when a success is followed by a no-progress observation", () => {
    test("#then progress tracking is consumed and stagnation increments", async () => {
      const { enforcer, advance } = harness()
      await enforcer.handleIdle(SESSION)

      advance(6_000)
      await enforcer.handleIdle(SESSION)

      expect(enforcer.getState(SESSION).stagnationCount).toBe(1)
    })
  })

  describe("#when injections keep failing past the cap and the reset window elapses", () => {
    test("#then the gate stops, then resumes after the reset window", async () => {
      const { enforcer, advance } = harness({ dispatch: async () => { throw new Error("boom") } })
      for (let index = 0; index < 6; index += 1) {
        advance(200_000)
        await enforcer.onEvent({ type: "session.text.delta", data: { sessionID: SESSION } })
        await enforcer.handleIdle(SESSION)
      }
      expect(enforcer.getState(SESSION).consecutiveFailures).toBe(5)

      expect(await enforcer.handleIdle(SESSION)).toEqual({ action: "skip", reason: "max consecutive failures" })

      advance(5 * 60 * 1000 + 1)
      const resumed = await enforcer.handleIdle(SESSION)
      expect(resumed.action).toBe("continue")
    })
  })

  describe("#when an abort error arrives", () => {
    test("#then the gate skips on the cancellation it records", async () => {
      const { enforcer } = harness()
      await enforcer.onEvent({ type: "session.error", sessionID: SESSION, error: { name: "MessageAbortedError" } })

      expect(await enforcer.handleIdle(SESSION)).toEqual({ action: "skip", reason: "session was cancelled" })
      expect(enforcer.getState(SESSION).abortDetectedAt).toBe(1_000_000)
    })
  })

  describe("#when a token-limit error arrives", () => {
    test("#then the gate skips on the token-limit flag", async () => {
      const { enforcer } = harness()
      await enforcer.onEvent({ type: "session.error", sessionID: SESSION, error: { message: "prompt is too long" } })

      expect(await enforcer.handleIdle(SESSION)).toEqual({ action: "skip", reason: "token limit detected" })
    })
  })

  describe("#when a compaction event arms the guard", () => {
    test("#then the gate skips until the guard is acknowledged", async () => {
      const { enforcer } = harness()
      await enforcer.onEvent({ type: "session.compacted", sessionID: SESSION })

      expect(enforcer.isCompactionGuardActive(SESSION)).toBe(true)
      expect(await enforcer.handleIdle(SESSION)).toEqual({ action: "skip", reason: "compaction guard active" })
    })
  })

  describe("#when session activity is observed while idle", () => {
    test("#then assistant output records the continuation response", async () => {
      const { enforcer } = harness()
      await enforcer.handleIdle(SESSION)

      await enforcer.onEvent({ type: "session.text.delta", data: { sessionID: SESSION } })

      expect(enforcer.getState(SESSION).continuationResponseObserved).toBe(true)
    })

    test("#then streamed tool progress records the continuation response", async () => {
      const { enforcer } = harness()
      await enforcer.handleIdle(SESSION)

      await enforcer.onEvent({ type: "session.tool.progress", data: { sessionID: SESSION } })

      expect(enforcer.getState(SESSION).continuationResponseObserved).toBe(true)
    })

    test("#then a failed tool still records the continuation response", async () => {
      const { enforcer } = harness()
      await enforcer.handleIdle(SESSION)

      await enforcer.onEvent({ type: "session.tool.failed", data: { sessionID: SESSION } })

      expect(enforcer.getState(SESSION).continuationResponseObserved).toBe(true)
    })

    test("#then a message removal / revert is NOT a continuation response", async () => {
      const { enforcer } = harness()
      await enforcer.handleIdle(SESSION)

      await enforcer.onEvent({ type: "session.revert.staged", data: { sessionID: SESSION } })
      await enforcer.onEvent({ type: "session.revert.cleared", data: { sessionID: SESSION } })

      const state = enforcer.getState(SESSION)
      expect(state.continuationResponseObserved).toBe(false)
      expect(state.continuationBlockReason).not.toBe("directive-response")
    })

    test("#then an enqueued message without transcript text arms classification and skips", async () => {
      const { enforcer, dispatches } = harness()
      await enforcer.onEvent({ type: "session.inbox.enqueued", data: { sessionID: SESSION } })

      const state = enforcer.getState(SESSION)
      expect(state.pendingInboxClassification).toBe(true)
      expect(state.continuationBlockReason).toBeUndefined()

      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "pending inbox classification",
      })
      expect(dispatches).toHaveLength(0)
    })

    test("#then enqueued defers even when the transcript already carries the prior directive", async () => {
      let messages = [assistantToolTurn()]
      const { enforcer, dispatches } = harness({
        getMessages: async () => ({ data: messages }),
      })
      await enforcer.handleIdle(SESSION)
      expect(dispatches).toHaveLength(1)

      messages = [userText(dispatches[0].text)]
      await enforcer.onEvent({ type: "session.inbox.enqueued", data: { sessionID: SESSION } })
      const state = enforcer.getState(SESSION)
      expect(state.pendingInboxClassification).toBe(true)
      expect(state.continuationBlockReason).toBeUndefined()

      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "pending inbox classification",
      })
      expect(dispatches).toHaveLength(1)

      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })
      expect(enforcer.getState(SESSION).pendingInboxClassification).toBe(false)
      expect(enforcer.getState(SESSION).continuationBlockReason).toBeUndefined()
    })

    test("#then enqueued then idle then delivered dispatches nothing during classification", async () => {
      let messages = [userText("first")]
      const { enforcer, dispatches } = harness({
        getMessages: async () => ({ data: messages }),
      })
      messages = [assistantToolTurn()]
      await enforcer.onEvent({ type: "session.inbox.enqueued", data: { sessionID: SESSION } })
      expect(enforcer.getState(SESSION).pendingInboxClassification).toBe(true)

      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "pending inbox classification",
      })
      expect(dispatches).toHaveLength(0)

      messages = [userText("real user message")]
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })
      expect(enforcer.getState(SESSION).pendingInboxClassification).toBe(false)
      expect(enforcer.getState(SESSION).continuationBlockReason).toBe("user-interruption")
      expect(dispatches).toHaveLength(0)
    })

    test("#then a delivered message matching the injected directive exactly is an echo", async () => {
      let messages = [assistantToolTurn()]
      const { enforcer, dispatches } = harness({
        getMessages: async () => ({ data: messages }),
      })
      await enforcer.handleIdle(SESSION)
      expect(dispatches).toHaveLength(1)

      messages = [userText(dispatches[0].text)]
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })

      const state = enforcer.getState(SESSION)
      expect(state.continuationBlockReason).toBeUndefined()
      expect(state.pendingInboxClassification).toBe(false)
    })

    test("#then a user quoting the directive marker plus extra text is an interruption", async () => {
      let messages = [assistantToolTurn()]
      const { enforcer, dispatches } = harness({
        getMessages: async () => ({ data: messages }),
      })
      await enforcer.handleIdle(SESSION)

      messages = [userText(`${dispatches[0].text}\nand more from the user`)]
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })

      const state = enforcer.getState(SESSION)
      expect(state.continuationBlockReason).toBe("user-interruption")
      expect(state.continuationResponseObserved).toBe(false)
      expect(state.pendingInboxClassification).toBe(false)
    })

    test("#then a delivered message differing from the directive is an interruption", async () => {
      let messages = [assistantToolTurn()]
      const { enforcer } = harness({
        getMessages: async () => ({ data: messages }),
      })
      await enforcer.handleIdle(SESSION)

      messages = [userText("please stop and do something else")]
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })

      const state = enforcer.getState(SESSION)
      expect(state.continuationBlockReason).toBe("user-interruption")
      expect(state.pendingInboxClassification).toBe(false)
      expect(state.idleEdgeConsumed).toBe(false)
    })

    test("#then a transcript read failure during user classification fails closed to interruption", async () => {
      const { enforcer } = harness({
        getMessages: async () => { throw new Error("transcript unavailable") },
      })
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })

      const state = enforcer.getState(SESSION)
      expect(state.continuationBlockReason).toBe("user-interruption")
      expect(state.pendingInboxClassification).toBe(false)
    })
  })

  describe("#given runtime background and recovery callbacks", () => {
    test("#then a pending parent wake reported by hasBackgroundWork skips", async () => {
      const { enforcer, dispatches } = harness({ hasBackgroundWork: () => true })
      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "background work active",
      })
      expect(dispatches).toHaveLength(0)
    })

    test("#then a recovering session reported by isRecovering skips", async () => {
      const { enforcer, dispatches } = harness({ isRecovering: () => true })
      expect(enforcer.isCompactionGuardActive(SESSION)).toBe(true)
      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "in recovery",
      })
      expect(dispatches).toHaveLength(0)
    })
  })

  describe("#given transcript signals for the waiting guard", () => {
    test("#then a pending tool turn blocks the internal prompt", async () => {
      const messages = [{
        type: "assistant",
        finish: "tool-calls",
        content: [{ type: "tool", tool: "read", state: { status: "pending" } }],
      }]
      const analysis = analyzeSessionMessages({ data: messages })
      expect(analysis.hasPendingInternalTurn).toBe(true)

      const { enforcer, dispatches } = harness({ getMessages: async () => ({ data: messages }) })
      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "pending internal turn",
      })
      expect(dispatches).toHaveLength(0)
    })

    test("#then an in-flight Task tool blocks the internal prompt", async () => {
      const messages = [{
        type: "assistant",
        finish: "tool-calls",
        content: [{ type: "tool", tool: "Task", state: { status: "running" } }],
      }]
      const analysis = analyzeSessionMessages({ data: messages })
      expect(analysis.hasPendingInternalTurn).toBe(true)

      const { enforcer, dispatches } = harness({ getMessages: async () => ({ data: messages }) })
      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "pending internal turn",
      })
      expect(dispatches).toHaveLength(0)
    })

    test("#then a background shell in the last assistant turn skips until its end is notified", async () => {
      const backgroundPart = {
        type: "tool",
        tool: "shell",
        state: { status: "completed" },
        input: { background: true },
      }
      const waiting = [{ type: "assistant", finish: "stop", content: [backgroundPart] }]
      const waitingAnalysis = analyzeSessionMessages({ data: waiting })
      expect(waitingAnalysis.hasWaitingBackgroundTool).toBe(true)

      const first = harness({ getMessages: async () => ({ data: waiting }) })
      expect(await first.enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "waiting background tool",
      })
      expect(first.dispatches).toHaveLength(0)

      const notified = [...waiting, userText("background shell finished")]
      const notifiedAnalysis = analyzeSessionMessages({ data: notified })
      expect(notifiedAnalysis.hasWaitingBackgroundTool).toBe(false)

      const second = harness({ getMessages: async () => ({ data: notified }) })
      const decision = await second.enforcer.handleIdle(SESSION)
      expect(decision.action).toBe("continue")
      expect(second.dispatches).toHaveLength(1)
    })

    test("#then a final assistant text gives no positive stop signal", async () => {
      const messages = [{
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: "All done for now." }],
      }]
      expect(analyzeSessionMessages({ data: messages }).hasPositiveStopSignal).toBe(false)

      const { enforcer, dispatches } = harness({ getMessages: async () => ({ data: messages }) })
      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "no positive stop signal",
      })
      expect(dispatches).toHaveLength(0)
    })

    test("#then a tool-only assistant turn gives the positive stop signal", async () => {
      const messages = [assistantToolTurn()]
      expect(analyzeSessionMessages({ data: messages }).hasPositiveStopSignal).toBe(true)

      const { enforcer, dispatches } = harness({ getMessages: async () => ({ data: messages }) })
      expect((await enforcer.handleIdle(SESSION)).action).toBe("continue")
      expect(dispatches).toHaveLength(1)
    })

    test("#then a transcript read failure fails closed on idle", async () => {
      const { enforcer, dispatches } = harness({
        getMessages: async () => { throw new Error("transcript unavailable") },
      })
      const decision = await enforcer.handleIdle(SESSION)
      expect(decision.action).toBe("skip")
      expect(dispatches).toHaveLength(0)
    })
  })

  describe("#given genuine user interruption cleanup", () => {
    test("#then a real user message clears terminal abort and error latches and allows continuation after progress", async () => {
      let todos = [
        { id: "t-1", content: "first", status: "pending", priority: "medium" },
        { id: "t-2", content: "second", status: "pending", priority: "medium" },
      ]
      let messages = [assistantToolTurn()]
      const { enforcer, dispatches } = harness({
        readTodos: async () => todos,
        getMessages: async () => ({ data: messages }),
      })
      await enforcer.onEvent({ type: "session.error", sessionID: SESSION, error: { message: "prompt is too long" } })
      await enforcer.onEvent({ type: "session.error", sessionID: SESSION, error: { message: "invalid api key" } })
      await enforcer.onEvent({ type: "session.execution.interrupted", data: { sessionID: SESSION } })
      expect(enforcer.getState(SESSION).tokenLimitDetected).toBe(true)
      expect(enforcer.getState(SESSION).unrecoverableErrorDetected).toBe(true)
      expect(enforcer.getState(SESSION).wasCancelled).toBe(true)

      messages = [userText("a real follow-up from the user")]
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })
      const state = enforcer.getState(SESSION)
      expect(state.tokenLimitDetected).toBe(false)
      expect(state.unrecoverableErrorDetected).toBe(false)
      expect(state.wasCancelled).toBe(false)
      expect(state.abortDetectedAt).toBeUndefined()
      expect(state.continuationBlockReason).toBe("user-interruption")
      messages = [...messages, assistantToolTurn()]

      expect((await enforcer.handleIdle(SESSION)).reason)
        .toBe("continuation block reason: user-interruption")
      todos = [
        { id: "t-1", content: "first", status: "completed", priority: "medium" },
        { id: "t-2", content: "second", status: "pending", priority: "medium" },
      ]
      expect((await enforcer.handleIdle(SESSION)).action).toBe("continue")
      expect(dispatches).toHaveLength(1)
    })
  })

  describe("#given the idle edge consumption latch", () => {
    test("#then a second idle skips while the latch is active and activity re-arms it", async () => {
      const { enforcer, dispatches, advance } = harness()
      await enforcer.handleIdle(SESSION)
      expect(dispatches).toHaveLength(1)
      expect(enforcer.getState(SESSION).idleEdgeConsumed).toBe(true)

      advance(10_000)
      expect(await enforcer.handleIdle(SESSION)).toEqual({
        action: "skip",
        reason: "idle edge already consumed",
      })
      expect(dispatches).toHaveLength(1)

      await enforcer.onEvent({ type: "session.text.delta", data: { sessionID: SESSION } })
      expect(enforcer.getState(SESSION).idleEdgeConsumed).toBe(false)

      advance(10_000)
      expect((await enforcer.handleIdle(SESSION)).action).toBe("continue")
      expect(dispatches).toHaveLength(2)
    })

    test("#then an echoed directive does not release the latch but a genuine user does", async () => {
      let messages = [assistantToolTurn()]
      const { enforcer } = harness({ getMessages: async () => ({ data: messages }) })
      await enforcer.handleIdle(SESSION)
      expect(enforcer.getState(SESSION).idleEdgeConsumed).toBe(true)

      messages = [userText(enforcer.getState(SESSION).lastInjectedText)]
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })
      expect(enforcer.getState(SESSION).idleEdgeConsumed).toBe(true)

      messages = [userText("genuine follow-up")]
      await enforcer.onEvent({ type: "session.inbox.delivered", data: { sessionID: SESSION } })
      expect(enforcer.getState(SESSION).idleEdgeConsumed).toBe(false)
    })

    test("#then an interrupted session resets epoch bookkeeping and latches", async () => {
      const { enforcer } = harness()
      await enforcer.handleIdle(SESSION)
      const state = enforcer.getState(SESSION)
      state.consecutiveFailures = 2
      state.stagnationCount = 2
      state.continuationBlockReason = "directive-response"
      state.idleEdgeConsumed = true

      await enforcer.onEvent({ type: "session.execution.interrupted", data: { sessionID: SESSION } })

      expect(state.lastInjectedAt).toBeUndefined()
      expect(state.stagnationCount).toBe(0)
      expect(state.consecutiveFailures).toBe(0)
      expect(state.continuationBlockReason).toBeUndefined()
      expect(state.idleEdgeConsumed).toBe(false)
      expect(state.wasCancelled).toBe(true)
      expect(state.abortDetectedAt).toBe(1_000_000)
    })

    test("#then clear releases the latch state", async () => {
      const { enforcer } = harness()
      await enforcer.handleIdle(SESSION)
      expect(enforcer.getState(SESSION).idleEdgeConsumed).toBe(true)
      enforcer.clear(SESSION)
      expect(enforcer.getState(SESSION).idleEdgeConsumed).toBe(false)
    })
  })

  describe("#when a countdown is configured", () => {
    test("#then the injection is deferred until the countdown fires", async () => {
      let scheduled
      const dispatches = []
      let resolveDispatched
      const dispatched = new Promise((resolve) => { resolveDispatched = resolve })
      const enforcer = createNativeTodoContinuationEnforcer({
        readTodos: async () => [todo()],
        getMessages: async () => ({ data: [assistantToolTurn()] }),
        resolveAgent: async () => "sisyphus",
        dispatch: async (input) => { dispatches.push(input); resolveDispatched() },
        countdownMs: 2000,
        schedule: (fn) => { scheduled = fn; return { unref() {} } },
      })

      await enforcer.handleIdle(SESSION)
      expect(dispatches).toHaveLength(0)
      expect(enforcer.getState(SESSION).inFlight).toBe(true)

      scheduled()
      await dispatched

      expect(dispatches).toHaveLength(1)
    })
  })
})

describe("#given a compaction failure followed by the paired execution failure", () => {
  test("#when session.compaction.failed arrives #then the guard arms and handleIdle skips", async () => {
    const { enforcer, dispatches } = harness()
    await enforcer.onEvent({ type: "session.compaction.failed", sessionID: SESSION })

    expect(enforcer.isCompactionGuardActive(SESSION)).toBe(true)
    expect(await enforcer.handleIdle(SESSION)).toEqual({ action: "skip", reason: "compaction guard active" })
    expect(dispatches).toEqual([])
  })

  test("#when session.execution.failed arrives during that compaction window #then no continue is dispatched", async () => {
    const { enforcer, dispatches } = harness()
    await enforcer.onEvent({ type: "session.compaction.failed", sessionID: SESSION })
    await enforcer.onEvent({ type: "session.execution.failed", sessionID: SESSION, error: { message: "provider failed" } })

    expect(await enforcer.handleIdle(SESSION)).toEqual({ action: "skip", reason: "compaction guard active" })
    expect(dispatches).toEqual([])
  })
})

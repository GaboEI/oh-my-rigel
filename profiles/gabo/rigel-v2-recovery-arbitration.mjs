/**
 * N18 recovery arbitration: one failure event has ONE recovery owner.
 *
 * Claims are keyed by the EVENT OBJECT itself (WeakMap), so a claim is scoped
 * to the exact event delivered by the host and cannot leak memory past that
 * object's lifetime. The runtime reactive fallback registers itself as the
 * owner; the event loop opens the claim before dispatching hooks, settles it
 * with the reactive outcome, and the background manager branch awaits that
 * decision. Only an explicit `declined` decision authorizes a competing
 * relaunch. A timeout NEVER authorizes competing recovery, and without a
 * registered owner every claim is declined immediately.
 */

const claims = new WeakMap()
let ownerRegistrations = 0

const DECISIONS = new Set(["retry-owned", "declined"])

function hasOwner() {
  return ownerRegistrations > 0
}

/**
 * Register the runtime reactive fallback as the recovery owner. Returns an
 * idempotent release function; claims are declined while no owner is registered.
 */
export function registerRuntimeFallbackRecoveryOwner() {
  ownerRegistrations += 1
  let released = false
  return () => {
    if (released) return
    released = true
    ownerRegistrations = Math.max(0, ownerRegistrations - 1)
  }
}

/**
 * Open the recovery claim for one event object. Returns true when the claim is
 * pending for the registered owner, false when it was declined immediately
 * (no owner registered) or already existed in a declined state.
 */
export function openClaim(event, sessionID) {
  if (!event || typeof event !== "object") return false
  const existing = claims.get(event)
  if (existing) return existing.status === "pending"
  if (!hasOwner()) {
    claims.set(event, { sessionID, status: "declined", waiters: [] })
    return false
  }
  claims.set(event, { sessionID, status: "pending", waiters: [] })
  return true
}

/**
 * Settle the claim for an event with `retry-owned` (the reactive owner handled
 * the failure, including exhaustion) or `declined` (the manager may relaunch).
 * The first settlement wins; later settlements are ignored.
 */
export function settleClaim(event, decision) {
  if (!DECISIONS.has(decision)) {
    throw new TypeError(`settleClaim decision must be "retry-owned" or "declined", got ${String(decision)}`)
  }
  if (!event || typeof event !== "object") return false
  const claim = claims.get(event)
  if (!claim) return false
  if (claim.status !== "pending") return false
  claim.status = decision
  const waiters = claim.waiters
  claim.waiters = []
  for (const resolve of waiters) resolve(decision)
  return true
}

/**
 * Wait for the claim decision. Returns `"declined"` immediately when no claim
 * exists or no owner is registered. On timeout it returns `"timeout"`, which is
 * NOT `"declined"` and therefore never authorizes a competing recovery.
 */
export function awaitClaim(event, { timeoutMs = 20_000 } = {}) {
  if (!event || typeof event !== "object") return Promise.resolve("declined")
  const claim = claims.get(event)
  if (!claim) return Promise.resolve("declined")
  if (claim.status !== "pending") return Promise.resolve(claim.status)
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const waiter = (decision) => finish(decision)
    claim.waiters.push(waiter)
    const timer = setTimeout(() => {
      const index = claim.waiters.indexOf(waiter)
      if (index !== -1) claim.waiters.splice(index, 1)
      finish("timeout")
    }, timeoutMs)
  })
}

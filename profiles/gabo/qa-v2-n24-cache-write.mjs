#!/usr/bin/env node
/**
 * N24: preemptive-compaction usage counts `cache.write`.
 *
 * Drives the real pure module in one process: the cold-cache turn ported from
 * the V1 parent commit `58e4244b0d` (`33 + 79_711 + 800_000 = 879_744` over a
 * 1M window → ratio 0.879744 ≥ threshold 0.78 → compact), a control without
 * `cache.write` (400), and the small-write case (100/300/7 → 407).
 *
 * Run: node profiles/gabo/qa-v2-n24-cache-write.mjs
 */
import {
  PREEMPTIVE_COMPACTION_THRESHOLD,
  contextUsage,
  usageRatio,
} from "./opencode/rigel-v2-native-preemptive-compaction.mjs"

function fail(reason) {
  process.stdout.write(`N24_CACHE_WRITE=FAIL ${reason}\n`)
  process.exit(1)
}

function assert(condition, reason) {
  if (!condition) fail(reason)
}

function check() {
  // Cold-cache case from the parent hook (`preemptive-compaction-trigger.ts`).
  const cold = { input: 33, cache: { read: 79_711, write: 800_000 } }
  const coldUsage = contextUsage(cold)
  assert(coldUsage.total === 879_744, `cold total expected 879744, got ${coldUsage.total}`)
  const coldRatio = usageRatio(cold, 1_000_000)
  assert(Math.abs(coldRatio - 0.879744) < 1e-6, `cold ratio expected ~0.879744, got ${coldRatio}`)
  const compact = coldRatio >= PREEMPTIVE_COMPACTION_THRESHOLD
  assert(compact === true, `cold veredicto expected compact at threshold ${PREEMPTIVE_COMPACTION_THRESHOLD}, got ratio ${coldRatio}`)

  // Control: no cache.write → input + cache.read only.
  const control = { input: 100, cache: { read: 300 } }
  const controlUsage = contextUsage(control)
  assert(controlUsage.total === 400, `control total expected 400, got ${controlUsage.total}`)

  // Small cache.write is counted too.
  const small = { input: 100, cache: { read: 300, write: 7 } }
  const smallUsage = contextUsage(small)
  assert(smallUsage.total === 407, `small-write total expected 407, got ${smallUsage.total}`)
}

try {
  check()
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

process.stdout.write("N24_CACHE_WRITE=PASS\n")
process.exit(0)

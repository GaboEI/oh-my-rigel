import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeBoulderStateDetailed } from "./rigel-v2-ulw-execute-boulder.mjs"

function createState(planName) {
  return {
    active_plan: `/plans/${planName}.md`,
    started_at: "2026-01-02T10:00:00.000Z",
    session_ids: ["ses-native-atomic"],
    plan_name: planName,
  }
}

function residualBoulderFiles(directory) {
  const omoDir = join(directory, ".omo")
  if (!existsSync(omoDir)) return []
  return readdirSync(omoDir).filter((name) => name.endsWith(".tmp") || name.endsWith(".bak"))
}

describe("native atomic boulder state writes", () => {
  let directory

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "rigel-native-boulder-atomic-"))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  test("restores previous bytes when the second fsync fails after rename", () => {
    // given
    const boulderFile = join(directory, ".omo", "boulder.json")
    writeBoulderStateDetailed(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)
    let fsyncCalls = 0

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      fsyncSync: () => {
        fsyncCalls += 1
        if (fsyncCalls === 2) {
          const error = new Error("i/o error")
          error.code = "EIO"
          throw error
        }
      },
    })

    // then
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("EIO")
      expect(result.error.path).toBe(boulderFile)
      expect(result.error.message).not.toContain("unchanged")
    }
    expect(fsyncCalls).toBe(2)
    expect(readFileSync(boulderFile)).toEqual(previousBytes)
    expect(residualBoulderFiles(directory)).toEqual([])
  })

  test("restores previous bytes when the win32 fallback second rename fails", () => {
    // given
    const boulderFile = join(directory, ".omo", "boulder.json")
    writeBoulderStateDetailed(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)
    let renameCalls = 0

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      platform: "win32",
      renameSync: (source, destination) => {
        renameCalls += 1
        if (renameCalls === 1) {
          const error = new Error("EPERM: operation not permitted")
          error.code = "EPERM"
          throw error
        }
        if (renameCalls === 2) {
          const error = new Error("EIO: i/o error")
          error.code = "EIO"
          throw error
        }
        renameSync(source, destination)
      },
    })

    // then
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("EIO")
      expect(result.error.path).toBe(boulderFile)
      expect(result.error.message).not.toContain("unchanged")
    }
    expect(renameCalls).toBe(3)
    expect(readFileSync(boulderFile)).toEqual(previousBytes)
    expect(residualBoulderFiles(directory)).toEqual([])
  })

  test("restores previous bytes when backup cleanup fails", () => {
    // given
    const boulderFile = join(directory, ".omo", "boulder.json")
    writeBoulderStateDetailed(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      rmSync: (path, options) => {
        if (path.endsWith(".bak")) {
          const error = new Error("EIO: backup cleanup failed")
          error.code = "EIO"
          throw error
        }
        rmSync(path, options)
      },
    })

    // then
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("EIO")
      expect(result.error.path).toBe(boulderFile)
      expect(result.error.message).not.toContain("unchanged")
    }
    expect(readFileSync(boulderFile)).toEqual(previousBytes)
    expect(residualBoulderFiles(directory)).toEqual([])
  })
})

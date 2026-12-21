import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { BoulderState } from "./types"
import { getBoulderFilePath } from "./storage/path"
import { writeBoulderState, writeBoulderStateDetailed } from "./storage/write-state"

function createState(planName: string): BoulderState {
  return {
    active_plan: `/plans/${planName}.md`,
    started_at: "2026-01-02T10:00:00.000Z",
    session_ids: ["ses-atomic"],
    plan_name: planName,
  }
}

function residualBoulderFiles(directory: string): string[] {
  const omoDir = join(directory, ".omo")
  if (!existsSync(omoDir)) return []
  return readdirSync(omoDir).filter((name) => name.endsWith(".tmp") || name.endsWith(".bak"))
}

describe("atomic boulder state writes", () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "boulder-atomic-"))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  test("writeBoulderStateDetailed reports ok true and the boolean caller still returns true", () => {
    // given
    const state = createState("typed-success")

    // when
    const detailed = writeBoulderStateDetailed(directory, state)
    const booleanResult = writeBoulderState(directory, createState("boolean-success"))

    // then
    expect(detailed).toEqual({ ok: true })
    expect(booleanResult).toBe(true)
    expect(JSON.parse(readFileSync(getBoulderFilePath(directory), "utf-8")).plan_name).toBe("boolean-success")
  })

  test("writeBoulderStateDetailed creates .omo/.gitignore on a fresh directory", () => {
    // given
    const freshDirectory = mkdtempSync(join(tmpdir(), "boulder-atomic-fresh-"))
    try {
      // when
      const result = writeBoulderStateDetailed(freshDirectory, createState("fresh"))

      // then
      expect(result).toEqual({ ok: true })
      expect(readFileSync(join(freshDirectory, ".omo", ".gitignore"), "utf-8")).toBe("*\n!/rules/\n!/rules/**\n")
    } finally {
      rmSync(freshDirectory, { recursive: true, force: true })
    }
  })

  test("writeBoulderStateDetailed preserves previous bytes when the temp write fails with ENOSPC", () => {
    // given
    const boulderFile = getBoulderFilePath(directory)
    writeBoulderState(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      writeFileSync: (path, data, encoding) => {
        writeFileSync(path, data.slice(0, 1), encoding)
        const error = new Error("no space left on device") as NodeJS.ErrnoException
        error.code = "ENOSPC"
        throw error
      },
    })

    // then
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("ENOSPC")
      expect(result.error.path).toBe(boulderFile)
      expect(result.error.message).toContain("Free disk space and retry")
    }
    expect(readFileSync(boulderFile)).toEqual(previousBytes)
    expect(residualBoulderFiles(directory)).toEqual([])
  })

  test("writeBoulderStateDetailed preserves previous bytes when fsync fails with ENOSPC", () => {
    // given
    const boulderFile = getBoulderFilePath(directory)
    writeBoulderState(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      fsyncSync: () => {
        const error = new Error("no space left on device") as NodeJS.ErrnoException
        error.code = "ENOSPC"
        throw error
      },
    })

    // then
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("ENOSPC")
      expect(result.error.path).toBe(boulderFile)
    }
    expect(readFileSync(boulderFile)).toEqual(previousBytes)
    expect(residualBoulderFiles(directory)).toEqual([])
  })

  test("writeBoulderStateDetailed preserves previous bytes when the second fsync fails after rename", () => {
    // given
    const boulderFile = getBoulderFilePath(directory)
    writeBoulderState(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)
    let fsyncCalls = 0

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      fsyncSync: () => {
        fsyncCalls += 1
        if (fsyncCalls === 2) {
          const error = new Error("i/o error") as NodeJS.ErrnoException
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

  test("writeBoulderStateDetailed restores previous bytes when the win32 fallback second rename fails", () => {
    // given
    const boulderFile = getBoulderFilePath(directory)
    writeBoulderState(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)
    let renameCalls = 0

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      platform: "win32",
      renameSync: (source, destination) => {
        renameCalls += 1
        if (renameCalls === 1) {
          const error = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException
          error.code = "EPERM"
          throw error
        }
        if (renameCalls === 2) {
          const error = new Error("EIO: i/o error") as NodeJS.ErrnoException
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

  test("writeBoulderStateDetailed preserves previous bytes when rename fails with EDQUOT", () => {
    // given
    const boulderFile = getBoulderFilePath(directory)
    writeBoulderState(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      renameSync: () => {
        const error = new Error("disk quota exceeded") as NodeJS.ErrnoException
        error.code = "EDQUOT"
        throw error
      },
    })

    // then
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("EDQUOT")
      expect(result.error.path).toBe(boulderFile)
      expect(result.error.message).toContain("Free disk quota and retry")
    }
    expect(readFileSync(boulderFile)).toEqual(previousBytes)
    expect(residualBoulderFiles(directory)).toEqual([])
  })

  test("writeBoulderStateDetailed restores previous bytes when backup cleanup fails", () => {
    // given
    const boulderFile = getBoulderFilePath(directory)
    writeBoulderState(directory, createState("previous"))
    const previousBytes = readFileSync(boulderFile)

    // when
    const result = writeBoulderStateDetailed(directory, createState("next"), {
      rmSync: (path, options) => {
        if (path.endsWith(".bak")) {
          const error = new Error("EIO: backup cleanup failed") as NodeJS.ErrnoException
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

  test("writeBoulderState returns false when the atomic write cannot prepare the target path", () => {
    // given - .omo is a regular file, so no boulder.json can be created under it
    writeFileSync(join(directory, ".omo"), "not a directory", "utf-8")

    // when
    const result = writeBoulderState(directory, createState("blocked"))

    // then
    expect(result).toBe(false)
  })
})

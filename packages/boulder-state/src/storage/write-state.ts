import { randomUUID } from "node:crypto"
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import type { BoulderState, BoulderWorkState } from "../types"
import { getBoulderFilePath } from "./path"
import { getPlanName } from "./plan-progress"
import { getBoulderWorks, readBoulderState } from "./read-state"
import { getElapsedMs, normalizeSessionId, nowIsoString, projectWorkToMirror, restoreDemotedWork } from "./shared"

const TOLERATED_FSYNC_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "ENOTSUP", "EINVAL"])

export interface BoulderWriteError { readonly code: string; readonly path: string; readonly message: string }

export type BoulderWriteResult = { readonly ok: true } | { readonly ok: false; readonly error: BoulderWriteError }

export interface BoulderWriteOptions { readonly platform?: NodeJS.Platform; readonly fsyncSync?: (fd: number) => void; readonly renameSync?: (source: string, destination: string) => void; readonly writeFileSync?: (path: string, data: string, encoding: BufferEncoding) => void; readonly rmSync?: (path: string, options?: { force?: boolean }) => void }

function tolerantFsyncSync(fileDescriptor: number, fsyncImpl: (fd: number) => void): void {
  try { fsyncImpl(fileDescriptor) } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
    if (!code || !TOLERATED_FSYNC_CODES.has(code)) throw error
  }
}

// Faithful inline copy of packages/utils/src/atomic-write.ts: boulder-state declares no
// dependencies and must not gain one on @oh-my-opencode/utils. Temp + backup live in the
// target directory; any error after replacement restores the backup before the temp and
// backup are cleaned up.
function writeFileAtomically(filePath: string, content: string, options: BoulderWriteOptions = {}): void {
  const platform = options.platform ?? process.platform
  const fsyncImpl = options.fsyncSync ?? fsyncSync
  const renameImpl = options.renameSync ?? renameSync
  const writeImpl = options.writeFileSync ?? ((path: string, data: string, encoding: BufferEncoding) => writeFileSync(path, data, encoding))
  const rmImpl = options.rmSync ?? rmSync
  const token = `${process.pid}.${randomUUID()}`
  const tempPath = `${filePath}.${token}.tmp`
  const backupPath = `${filePath}.${token}.bak`
  const hadTarget = existsSync(filePath)
  let targetState: "original" | "removed" | "replaced" = "original"
  let cleanupBackup = false
  try {
    writeImpl(tempPath, content, "utf-8")
    const tempFileDescriptor = openSync(tempPath, "r+")
    try { tolerantFsyncSync(tempFileDescriptor, fsyncImpl) } finally { closeSync(tempFileDescriptor) }
    if (hadTarget) {
      cleanupBackup = true
      copyFileSync(filePath, backupPath)
    }

    try {
      renameImpl(tempPath, filePath)
      targetState = "replaced"
    } catch (error) {
      const isPermissionError = error instanceof Error && (error.message.includes("EPERM") || error.message.includes("EACCES"))
      if (platform !== "win32" || !isPermissionError) throw error
      unlinkSync(filePath)
      targetState = "removed"
      renameImpl(tempPath, filePath)
      targetState = "replaced"
    }

    if (platform !== "win32") {
      const directoryFileDescriptor = openSync(dirname(filePath), "r")
      try { tolerantFsyncSync(directoryFileDescriptor, fsyncImpl) } finally { closeSync(directoryFileDescriptor) }
    }
    if (cleanupBackup) { rmImpl(backupPath, { force: true }); cleanupBackup = false }
  } catch (error) {
    let rollbackError: unknown
    if (targetState !== "original") {
      if (hadTarget && cleanupBackup) {
        try { renameImpl(backupPath, filePath); cleanupBackup = false } catch (restoreError) { cleanupBackup = false; rollbackError = restoreError }
      } else if (!hadTarget) { try { rmImpl(filePath, { force: true }) } catch (removeError) { rollbackError = removeError } }
    }
    if (rollbackError !== undefined) {
      const code = errorCode(error)
      const rollback = new Error(`Failed to write boulder state to ${filePath} (${code}), and restoring the previous file from ${backupPath} failed (${errorCode(rollbackError)}). Manual recovery is required; the backup was kept at ${backupPath}.`) as NodeJS.ErrnoException
      rollback.code = code
      throw rollback
    }
    throw error
  } finally {
    try { rmImpl(tempPath, { force: true }) } catch {}
    if (cleanupBackup) { try { rmImpl(backupPath, { force: true }) } catch {} }
  }
}

function errorCode(error: unknown): string { const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined; return typeof code === "string" && code.length > 0 ? code : "UNKNOWN" }

function writeErrorMessage(filePath: string, code: string, error: unknown): string {
  if (code === "ENOSPC") return `No space left on device while writing boulder state to ${filePath}. Free disk space and retry.`
  if (code === "EDQUOT") return `Disk quota exceeded while writing boulder state to ${filePath}. Free disk quota and retry.`
  const detail = error instanceof Error ? error.message : String(error)
  return `Failed to write boulder state to ${filePath} (${code}): ${detail}. Fix the filesystem issue and retry.`
}

export function writeBoulderStateDetailed(directory: string, state: BoulderState, options: BoulderWriteOptions = {}): BoulderWriteResult {
  const filePath = getBoulderFilePath(directory)
  try {
    const dir = dirname(filePath)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
      // Self-ignoring .gitignore - excludes rules/ which is tracked in git
      writeFileSync(join(dir, ".gitignore"), ["*", "!/rules/", "!/rules/**", ""].join("\n"), "utf-8")
    }

    const stateToWrite: BoulderState = { ...state }
    if (stateToWrite.works && stateToWrite.active_work_id) {
      const activeWork = stateToWrite.works[stateToWrite.active_work_id]
      if (activeWork) {
        stateToWrite.works = {
          ...stateToWrite.works,
          [stateToWrite.active_work_id]: {
            ...activeWork,
            active_plan: stateToWrite.active_plan,
            plan_name: stateToWrite.plan_name,
            status: stateToWrite.status,
            started_at: stateToWrite.started_at,
            ended_at: stateToWrite.ended_at,
            elapsed_ms: stateToWrite.elapsed_ms,
            updated_at: stateToWrite.updated_at,
            session_ids: [...stateToWrite.session_ids],
            session_origins: stateToWrite.session_origins ? { ...stateToWrite.session_origins } : {},
            agent: stateToWrite.agent,
            worktree_path: stateToWrite.worktree_path,
            task_sessions: stateToWrite.task_sessions ? { ...stateToWrite.task_sessions } : {},
          },
        }
      }
    }

    writeFileAtomically(filePath, JSON.stringify(stateToWrite, null, 2), options)
    return { ok: true }
  } catch (error) {
    const code = errorCode(error)
    return { ok: false, error: { code, path: filePath, message: writeErrorMessage(filePath, code, error) } }
  }
}

export function writeBoulderState(directory: string, state: BoulderState): boolean {
  return writeBoulderStateDetailed(directory, state).ok
}

export function clearBoulderState(directory: string): boolean {
  const filePath = getBoulderFilePath(directory)
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath)
    }
    return true
  } catch {
    return false
  }
}

export function generateWorkId(planName: string): string {
  const slug = planName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  const randomHex = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0")
  return `${slug.length > 0 ? slug : "work"}-${randomHex}`
}

export function createBoulderState(planPath: string, sessionId: string, agent?: string, worktreePath?: string): BoulderState {
  const startedAt = nowIsoString()
  const normalizedSessionId = normalizeSessionId(sessionId)
  const workId = generateWorkId(getPlanName(planPath))
  const work: BoulderWorkState = {
    work_id: workId,
    active_plan: planPath,
    plan_name: getPlanName(planPath),
    status: "active",
    started_at: startedAt,
    updated_at: startedAt,
    session_ids: [normalizedSessionId],
    session_origins: { [normalizedSessionId]: "direct" },
    ...(agent !== undefined ? { agent } : {}),
    ...(worktreePath !== undefined ? { worktree_path: worktreePath } : {}),
    task_sessions: {},
  }

  return {
    schema_version: 2,
    active_work_id: workId,
    works: { [workId]: work },
    active_plan: planPath,
    started_at: startedAt,
    status: "active",
    updated_at: startedAt,
    session_ids: [normalizedSessionId],
    session_origins: { [normalizedSessionId]: "direct" },
    plan_name: getPlanName(planPath),
    task_sessions: {},
    ...(agent !== undefined ? { agent } : {}),
    ...(worktreePath !== undefined ? { worktree_path: worktreePath } : {}),
  }
}

export function selectActiveWork(directory: string, workId: string): BoulderState | null {
  const state = readBoulderState(directory)
  if (!state) {
    return null
  }

  const works = getBoulderWorks(state)
  const selectedWork = works.find((work) => work.work_id === workId)
  if (!selectedWork) {
    return null
  }

  const nextWork = restoreDemotedWork(selectedWork)
  const nextState: BoulderState = {
    ...state,
    schema_version: 2,
    active_work_id: workId,
    works: { ...Object.fromEntries(works.map((work) => [work.work_id, work])), [workId]: nextWork },
  }
  projectWorkToMirror(nextState, nextWork)
  return writeBoulderState(directory, nextState) ? nextState : null
}

export function addBoulderWork(
  directory: string,
  input: { planPath: string; sessionId: string; agent?: string; worktreePath?: string; startedAt?: string },
): BoulderState | null {
  const state = readBoulderState(directory)
  if (!state) {
    return null
  }

  const workId = generateWorkId(getPlanName(input.planPath))
  const startedAt = input.startedAt ?? nowIsoString()
  const normalizedSessionId = normalizeSessionId(input.sessionId)
  const nextWork: BoulderWorkState = {
    work_id: workId,
    active_plan: input.planPath,
    plan_name: getPlanName(input.planPath),
    status: "active",
    started_at: startedAt,
    updated_at: startedAt,
    session_ids: [normalizedSessionId],
    session_origins: { [normalizedSessionId]: "direct" },
    ...(input.agent !== undefined ? { agent: input.agent } : {}),
    ...(input.worktreePath !== undefined ? { worktree_path: input.worktreePath } : {}),
    task_sessions: {},
  }

  const nextState: BoulderState = {
    ...state,
    schema_version: 2,
    works: { ...Object.fromEntries(getBoulderWorks(state).map((work) => [work.work_id, work])), [workId]: nextWork },
    active_work_id: workId,
  }
  projectWorkToMirror(nextState, nextWork)
  return writeBoulderState(directory, nextState) ? nextState : null
}

export function completeBoulder(directory: string, workId?: string, endedAt?: string): BoulderState | null {
  const state = readBoulderState(directory)
  if (!state) {
    return null
  }

  const targetWorkId = workId ?? state.active_work_id
  if (!targetWorkId) {
    return null
  }

  const work = state.works?.[targetWorkId] ?? getBoulderWorks(state).find((candidate) => candidate.work_id === targetWorkId)
  if (!work) {
    return null
  }

  if (work.status === "completed" && work.ended_at !== undefined && work.elapsed_ms !== undefined) {
    return state
  }

  const endAt = endedAt ?? nowIsoString()
  work.ended_at = endAt
  work.elapsed_ms = getElapsedMs(work.started_at, endAt)
  work.status = "completed"
  work.updated_at = nowIsoString()

  if (state.active_work_id === targetWorkId) {
    projectWorkToMirror(state, work)
  }

  return writeBoulderState(directory, state) ? state : null
}

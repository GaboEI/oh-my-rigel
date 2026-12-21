import { randomUUID } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

const TOLERATED_FSYNC_CODES = new Set(["EPERM", "EACCES", "ENOTSUP", "EINVAL"])

function isToleratedFsyncError(error) {
  if (!(error instanceof Error)) return false
  return typeof error.code === "string" && TOLERATED_FSYNC_CODES.has(error.code)
}

function tolerantFsyncSync(fileDescriptor, fsyncImpl) {
  try {
    fsyncImpl(fileDescriptor)
  } catch (error) {
    if (!isToleratedFsyncError(error)) throw error
  }
}

export function writeFileAtomically(filePath, content, options = {}) {
  const platform = options.platform ?? process.platform
  const fsyncImpl = options.fsyncSync ?? fsyncSync
  const renameImpl = options.renameSync ?? renameSync
  const writeImpl = options.writeFileSync ?? writeFileSync
  const rmImpl = options.rmSync ?? rmSync
  const token = `${process.pid}.${randomUUID()}`
  const tempPath = `${filePath}.${token}.tmp`
  const backupPath = `${filePath}.${token}.bak`
  const hadTarget = existsSync(filePath)
  let targetState = "original"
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
    let rollbackError
    if (targetState !== "original") {
      if (hadTarget && cleanupBackup) {
        try { renameImpl(backupPath, filePath); cleanupBackup = false } catch (restoreError) { cleanupBackup = false; rollbackError = restoreError }
      } else if (!hadTarget) { try { rmImpl(filePath, { force: true }) } catch (removeError) { rollbackError = removeError } }
    }
    if (rollbackError !== undefined) {
      const code = errorCode(error)
      const rollback = new Error(`Failed to write boulder state to ${filePath} (${code}), and restoring the previous file from ${backupPath} failed (${errorCode(rollbackError)}). Manual recovery is required; the backup was kept at ${backupPath}.`)
      rollback.code = code
      throw rollback
    }
    throw error
  } finally {
    try { rmImpl(tempPath, { force: true }) } catch {}
    if (cleanupBackup) { try { rmImpl(backupPath, { force: true }) } catch {} }
  }
}

function errorCode(error) {
  if (error instanceof Error && typeof error.code === "string" && error.code.length > 0) return error.code
  return "UNKNOWN"
}

function writeErrorMessage(filePath, code, error) {
  if (code === "ENOSPC") return `No space left on device while writing boulder state to ${filePath}. Free disk space and retry.`
  if (code === "EDQUOT") return `Disk quota exceeded while writing boulder state to ${filePath}. Free disk quota and retry.`
  const detail = error instanceof Error ? error.message : String(error)
  return `Failed to write boulder state to ${filePath} (${code}): ${detail}. Fix the filesystem issue and retry.`
}

export function writeBoulderStateDetailed(directory, state, options = {}) {
  const filePath = join(directory, ".omo", "boulder.json")
  try {
    const dir = dirname(filePath)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, ".gitignore"), ["*", "!/rules/", "!/rules/**", ""].join("\n"), "utf-8")
    }
    writeFileAtomically(filePath, `${JSON.stringify(state, null, 2)}\n`, options)
    return { ok: true }
  } catch (error) {
    const code = errorCode(error)
    return { ok: false, error: { code, path: filePath, message: writeErrorMessage(filePath, code, error) } }
  }
}

export function writeBoulderState(directory, state) {
  return writeBoulderStateDetailed(directory, state).ok
}

export function reconcileStaleWorks(state, now, thresholdMs = 6 * 60 * 60 * 1000) {
  if (!state?.works) return state
  let changed = false
  for (const work of Object.values(state.works)) {
    if (work.status !== "active") continue
    const activity = Date.parse(work.updated_at ?? work.started_at ?? "")
    if (!Number.isFinite(activity) || now.getTime() - activity >= thresholdMs) {
      work.status = "paused"
      work.stale_since = now.toISOString()
      changed = true
    }
  }
  if (!changed) return state
  const active = state.works[state.active_work_id]
  if (active) Object.assign(state, active)
  return state
}

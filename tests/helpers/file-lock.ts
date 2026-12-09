import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { mkdir, open, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// The cross-process lock files of the suite (docs/testing.md §7.8), one implementation for every lock: the timestamp
// logs of the limiters (helpers/limiter.ts, helpers/mcp-limiter.ts), the run state of the e2e runtime specs
// (helpers/e2e-runtime-run.ts), the master-wide singletons and the opt-out domain list (helpers/singletons.ts) and the
// serial address coverage (helpers/opt-outs.ts). Playwright workers are separate processes, and concurrent
// `just test-exec` runs against one kept-alive stack share the runner's .auth/ and its process table.
//
// A lock file's first line is its holder's token, its second names the holder (worker, pid, since). The holder refreshes
// the file's mtime while it holds it, so a lock goes stale only when its holder's process is gone or stopped refreshing
// it for `staleMs`; a waiter takes a stale lock over. A release removes the file only while it still holds the holder's
// token (a holder that stalled may have lost it to another), and a process that exits removes the files it holds.
// This module imports nothing of the suite, so tests/scripts/file-lock.test.mjs runs it without a stack.

/** How often a holder refreshes its lock files; every `staleMs` is well above it. */
export const HEARTBEAT_MS = 2_000

export interface FileLockOptions {
  /** what the lock guards, for the error of a wait that timed out */
  name: string
  /** how long acquireFileLock waits before it throws */
  waitMs: number
  /** a lock its holder did not refresh for this long belongs to a crashed or stuck holder and is taken over */
  staleMs: number
  /** the pause between two attempts, a random value in [min, max] */
  pollMs: readonly [number, number]
}

interface LockFile {
  token: string
  pid: number | null
  holder: string
}

/** The lock files this process holds (token → file), removed when the process exits. */
const held = new Map<string, string>()

process.on('exit', () => {
  for (const [token, file] of held) {
    try {
      if (readFileSync(file, 'utf8').split('\n')[0] === token) rmSync(file, { force: true })
    } catch {
      // The process is exiting: a lock left behind goes stale and is taken over.
    }
  }
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A new token for createLockFile. */
export function lockToken(): string {
  return randomUUID()
}

function lockContent(token: string): string {
  return `${token}\nworker ${process.env.TEST_WORKER_INDEX ?? '0'}, pid ${process.pid}, since ${new Date().toISOString()}\n`
}

async function readLockFile(file: string): Promise<LockFile | null> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const [token = '', holder = ''] = text.split('\n')
  const pid = Number(/\bpid (\d+)\b/.exec(holder)?.[1] ?? NaN)
  return { token, pid: Number.isInteger(pid) && pid > 0 ? pid : null, holder: holder.trim() || 'unknown holder' }
}

/** Whether a process of the runner exists (a holder's, or a producer's of helpers/e2e-runtime-run.ts). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Creates a lock file holding `token` (with `exclusive`, only when it does not exist yet: false when it does). Keep it
 * with keepLockFile.
 */
export async function createLockFile(file: string, token: string, options: { exclusive: boolean }): Promise<boolean> {
  if (!options.exclusive) {
    await writeFile(file, lockContent(token))
    return true
  }
  let handle
  try {
    handle = await open(file, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    await handle.writeFile(lockContent(token))
  } finally {
    await handle.close()
  }
  return true
}

/**
 * Keeps a lock file this process created with `token`: refreshes its mtime until the returned release, which removes
 * the file only while it still holds the token.
 */
export function keepLockFile(file: string, token: string): () => Promise<void> {
  held.set(token, file)
  const heartbeat = setInterval(() => {
    const now = new Date()
    utimes(file, now, now).catch(() => undefined)
  }, HEARTBEAT_MS)
  heartbeat.unref()
  return async () => {
    clearInterval(heartbeat)
    held.delete(token)
    if ((await readLockFile(file))?.token === token) await rm(file, { force: true })
  }
}

/**
 * Whether a lock file exists and its holder still holds it. A stale one (its holder's process is gone, or it was not
 * refreshed for `staleMs`) is removed, unless another waiter replaced it meanwhile.
 */
export async function liveLockFile(file: string, staleMs: number): Promise<boolean> {
  const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) return false
  const lock = await readLockFile(file)
  if (!lock) return false
  const gone = lock.pid !== null && lock.pid !== process.pid && !processAlive(lock.pid)
  if (!gone && Date.now() - info.mtimeMs <= staleMs) return true
  if ((await readLockFile(file))?.token === lock.token) await rm(file, { force: true })
  return false
}

/** Takes the lock file `file`, waiting for its holder or taking a stale lock over; returns the release. */
export async function acquireFileLock(file: string, options: FileLockOptions): Promise<() => Promise<void>> {
  await mkdir(dirname(file), { recursive: true })
  const token = lockToken()
  const deadline = Date.now() + options.waitMs
  for (;;) {
    if (await createLockFile(file, token, { exclusive: true })) return keepLockFile(file, token)
    // Released or stale (and removed) since the attempt: try again at once.
    if (!(await liveLockFile(file, options.staleMs))) continue
    if (Date.now() > deadline) {
      const holder = (await readLockFile(file))?.holder ?? 'released meanwhile'
      throw new Error(`the ${options.name} lock ${file} is held for more than ${options.waitMs / 1000} s: ${holder}`)
    }
    const [min, max] = options.pollMs
    await sleep(min + Math.random() * (max - min))
  }
}

/** Runs `fn` while this process holds the lock file `file` (acquireFileLock). */
export async function withFileLock<T>(file: string, options: FileLockOptions, fn: () => Promise<T>): Promise<T> {
  const release = await acquireFileLock(file, options)
  try {
    return await fn()
  } finally {
    await release()
  }
}

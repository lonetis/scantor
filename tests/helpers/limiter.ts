import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { env } from './env'
import { withFileLock, type FileLockOptions } from './file-lock'

// Cross-worker sliding-window limiter for the rate-limited better-auth endpoints (docs/testing.md §7.8, §9).
// better-auth allows 10 sign-ins and 10 dynamic registrations per minute per client IP (docs/auth.md §2.7) and the
// whole suite reaches Traefik from one IP, so every Playwright worker (a separate process) reserves a slot in a
// timestamp log per path under .auth/limiter/, guarded by a lock file (helpers/file-lock.ts). The budgets stay below the
// server limits, leaving room for window-boundary effects and the runner's own remote-node sign-in; both are
// multiplied by the stack's SCANTOR_AUTH_RATE_LIMIT_SCALE.

export const LIMITED_PATHS = {
  '/sign-in/email': 8,
  '/oauth2/register': 8,
  '/passkey/verify-authentication': 16,
} as const satisfies Record<string, number>

export type LimitedPath = keyof typeof LIMITED_PATHS

const WINDOW_MS = 60_000
/** A log update takes milliseconds: a lock not refreshed for 10 s belongs to a crashed worker. */
const LOCK: Omit<FileLockOptions, 'name'> = { waitMs: 30_000, staleMs: 10_000, pollMs: [20, 50] }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function files(path: LimitedPath): { log: string; lock: string } {
  const name = path.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')
  return { log: join(env.paths.limiter, `${name}.json`), lock: join(env.paths.limiter, `${name}.lock`) }
}

async function readLog(log: string): Promise<number[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(log, 'utf8'))
    if (!Array.isArray(parsed) || !parsed.every((t) => typeof t === 'number')) throw new Error(`limiter log ${log} is corrupt`)
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Blocks until a request to `path` fits the suite's budget, then records it. Call right before the request. */
export async function reserve(path: LimitedPath): Promise<void> {
  const limit = LIMITED_PATHS[path] * env.authRateLimitScale
  const { log, lock } = files(path)
  await mkdir(env.paths.limiter, { recursive: true })
  for (;;) {
    const waitMs = await withFileLock(lock, { ...LOCK, name: `limiter ${path}` }, async () => {
      const now = Date.now()
      const recent = (await readLog(log)).filter((t) => t > now - WINDOW_MS)
      if (recent.length < limit) {
        recent.push(now)
        await writeFile(log, JSON.stringify(recent))
        return 0
      }
      return Math.min(...recent) + WINDOW_MS - now + 100
    })
    if (waitMs === 0) return
    await sleep(waitMs)
  }
}

/** Removes stale lock files (global setup). The timestamp logs stay, so back-to-back runs share the budget. */
export async function resetLocks(): Promise<void> {
  await mkdir(env.paths.limiter, { recursive: true })
  for (const path of Object.keys(LIMITED_PATHS) as LimitedPath[]) await rm(files(path).lock, { force: true })
}

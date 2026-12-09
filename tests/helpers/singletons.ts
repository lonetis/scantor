import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { request, test } from '@playwright/test'
import type { DisclaimerFormat } from '#shared/utils/enums'
import { env, workerIndex } from './env'
import { acquireFileLock, createLockFile, keepLockFile, liveLockFile, lockToken, type FileLockOptions } from './file-lock'

// The master-wide singletons of the shared test stack (docs/testing.md §7.8): the disclaimer page is one document per
// master, and the projects api, authz, security, mcp, e2e and ui run in parallel processes against one stack, so a
// serial describe serializes nothing. Global setup publishes SHARED_DISCLAIMER_PAGE (enabled, Markdown, with the
// opt-out form); a spec that changes the page holds withDisclaimer for the whole change and leaves the page published
// with the form, and tests of other states (defaults, unpublished, first save) use a throwaway orchestrator.
//
// The lock is a file under .auth/singletons/ (helpers/file-lock.ts): its holder refreshes it while it runs, so only the
// lock of a crashed or stuck worker goes stale and is taken over, and a worker that exits while holding it removes it.

/** The disclaimer page global setup publishes on the shared stack: what every spec may rely on. */
export const SHARED_DISCLAIMER_PAGE = {
  enabled: true,
  format: 'markdown',
  title: 'Research scans of the scantor test suite',
  content: [
    '# About these connections',
    '',
    'The scantor test suite scans the fake hosts of its own stack.',
    '',
    '- Your address as we see it: `{{visitorIp}}`',
    '- This page: {{disclaimerUrl}}',
    '',
    '## Opt out',
    '',
    '{{optOutForm}}',
    '',
  ].join('\n'),
} as const satisfies { enabled: boolean; format: DisclaimerFormat; title: string; content: string }

/**
 * SCANTOR_DISCLAIMER_URL of the test stack (tests/docker/stack.env): the Traefik host `disclaimer.<domain>`. Global
 * setup checks it against the `url` of getDisclaimer.
 */
export const DISCLAIMER_URL = `https://disclaimer.${env.domain}`

/** The disclaimer page through the stand-in Cloudflare Tunnel: its second route, on the tunnel URL's port. */
export const DISCLAIMER_TUNNEL_URL = `https://disclaimer.${env.domain}:${new URL(env.tunnelUrl).port}`

export type Singleton = 'disclaimer'

/** A lock that nobody refreshed for this long belongs to a crashed or stuck worker. */
const STALE_LOCK_MS = 15_000
/** Longer than any holder needs; a waiting test usually ends at its own timeout first. */
const WAIT_MS = 600_000
const SINGLETON_LOCK: Omit<FileLockOptions, 'name'> = { waitMs: WAIT_MS, staleMs: STALE_LOCK_MS, pollMs: [100, 250] }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const lockDir = () => join(env.paths.auth, 'singletons')
const lockFile = (name: Singleton) => join(lockDir(), `${name}.lock`)

/** Calls nested in a holder's `fn` run at once instead of waiting for themselves. */
const holding = new AsyncLocalStorage<Set<Singleton>>()
/** Callers of one process take their turn here before they compete for the file with other processes. */
const queues = new Map<Singleton, Promise<void>>()

async function withSingleton<T>(name: Singleton, fn: () => Promise<T>): Promise<T> {
  const mine = holding.getStore()
  if (mine?.has(name)) return fn()
  const previous = queues.get(name) ?? Promise.resolve()
  let done!: () => void
  const turn = new Promise<void>((resolve) => {
    done = resolve
  })
  queues.set(
    name,
    previous.then(() => turn),
  )
  await previous
  try {
    const release = await acquireFileLock(lockFile(name), { ...SINGLETON_LOCK, name })
    try {
      return await holding.run(new Set([...(mine ?? []), name]), fn)
    } finally {
      await release()
    }
  } finally {
    done()
  }
}

/**
 * Runs `fn` while no other Playwright worker changes the disclaimer page: the specs that save it (revision conflicts,
 * the admin page, `update_disclaimer`, the CLI's `disclaimer set`) hold it for the whole change, and leave the page
 * published with the opt-out form. Reentrant within `fn`.
 */
export function withDisclaimer<T>(fn: () => Promise<T>): Promise<T> {
  return withSingleton('disclaimer', fn)
}

/** Removes the lock files a crashed run left behind (global setup, before any worker starts). */
export async function resetSingletonLocks(): Promise<void> {
  await mkdir(lockDir(), { recursive: true })
  await rm(lockFile('disclaimer'), { force: true })
  await rm(domainListDir(), { recursive: true, force: true })
}

// ── the opt-out domain list ─────────────────────────────────────────────────────────────────────────────────
//
// Every node resolver's spec includes the opted-out domains (docs/nodes.md §6.11), so each change of the domain list
// replaces the resolver of every node, throwaway nodes included (docs/testing.md §9 rule 19). Specs that change the list
// hold it shared and specs that compare a resolver's identity (its spec hash, its container, the answer of its probe
// name) hold it exclusively (helpers/opt-outs.ts withDomainListChange and withQuietDomainList, which also wait for the
// compile). Shared holders run side by side; an exclusive holder first keeps new shared holders out, then waits until
// the others left. One lock file per holder under .auth/singletons/domain-list/ (helpers/file-lock.ts), so only the
// holds of a crashed or stuck worker go stale.

export type DomainListHold = 'shared' | 'exclusive'

const domainListDir = () => join(lockDir(), 'domain-list')
const EXCLUSIVE_HOLD = 'exclusive.lock'

/**
 * The holds of this process: one shared hold file serves all its shared holders (a fixture's and a nested call's, which
 * do not share an async context), counted in `sharedHolders`; an exclusive hold is the test's own.
 */
let sharedHolders = 0
let sharedHold: Promise<() => Promise<void>> | null = null
let exclusiveHeld = false

/** Whether another holder holds the domain list shared. */
async function sharedHolds(dir: string): Promise<boolean> {
  let live = false
  for (const name of await readdir(dir)) {
    if (name.startsWith('shared-') && (await liveLockFile(join(dir, name), STALE_LOCK_MS))) live = true
  }
  return live
}

async function acquireDomainList(hold: DomainListHold): Promise<() => Promise<void>> {
  const dir = domainListDir()
  await mkdir(dir, { recursive: true })
  const exclusive = join(dir, EXCLUSIVE_HOLD)
  const deadline = Date.now() + WAIT_MS
  const waited = () => {
    if (Date.now() > deadline) throw new Error(`the opt-out domain list is held for more than ${WAIT_MS / 1000} s (${dir})`)
  }
  if (hold === 'shared') {
    const token = lockToken()
    const file = join(dir, `shared-${token}.lock`)
    for (;;) {
      // Written, then checked again: an exclusive holder that came in between sees this file or is seen here.
      if (!(await liveLockFile(exclusive, STALE_LOCK_MS))) {
        await createLockFile(file, token, { exclusive: false })
        if (!(await liveLockFile(exclusive, STALE_LOCK_MS))) return keepLockFile(file, token)
        await rm(file, { force: true })
      }
      waited()
      await sleep(250 + Math.random() * 250)
    }
  }
  const release = await acquireFileLock(exclusive, { ...SINGLETON_LOCK, name: 'opt-out domain list', pollMs: [250, 500] })
  try {
    while (await sharedHolds(dir)) {
      waited()
      await sleep(250 + Math.random() * 250)
    }
  } catch (error) {
    await release()
    throw error
  }
  return release
}

/**
 * Runs `fn` while this process holds the opt-out domain list `hold` (shared or exclusive). The time a test waits for
 * the hold is added to its timeout. Holds within this process's exclusive hold and shared holds within its shared hold
 * run at once; an exclusive hold while this process holds the list shared would wait for itself and throws.
 */
export async function holdDomainList<T>(hold: DomainListHold, fn: () => Promise<T>): Promise<T> {
  if (exclusiveHeld) return fn()
  const startedAt = Date.now()
  if (hold === 'exclusive') {
    if (sharedHolders > 0) throw new Error('an exclusive hold of the opt-out domain list inside a shared one would wait for itself')
    const release = await acquireDomainList('exclusive')
    extendTimeout(Date.now() - startedAt)
    exclusiveHeld = true
    try {
      return await fn()
    } finally {
      exclusiveHeld = false
      await release()
    }
  }
  sharedHolders++
  try {
    sharedHold ??= acquireDomainList('shared')
    await sharedHold
    extendTimeout(Date.now() - startedAt)
    return await fn()
  } finally {
    if (--sharedHolders === 0 && sharedHold) {
      const pending = sharedHold
      sharedHold = null
      const release = await pending.catch(() => null)
      await release?.()
    }
  }
}

/** Adds `ms` to the timeout of the running test (a worker fixture or global setup has none to extend). */
function extendTimeout(ms: number): void {
  let info: ReturnType<typeof test.info>
  try {
    info = test.info()
  } catch {
    return
  }
  if (info.timeout > 0 && ms > 0) info.setTimeout(info.timeout + ms)
}

// ── the opt-out form of the shared page ─────────────────────────────────────────────────────────────────────

export interface OptOutFormSubmission {
  /** one target per line */
  targets: string
  name?: string
  email?: string
  message?: string
}

/**
 * Submits the opt-out form of the shared page through Traefik as a browser does (a same-origin urlencoded POST) and
 * returns the reference of the request it created; throws unless the form accepted it.
 */
export async function submitOptOutForm(submission: OptOutFormSubmission): Promise<string> {
  const context = await request.newContext({ baseURL: DISCLAIMER_URL })
  try {
    const response = await context.post('/opt-out', {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: DISCLAIMER_URL,
        'Sec-Fetch-Site': 'same-origin',
        'User-Agent': `scantor-tests/${workerIndex()}`,
      },
      data: new URLSearchParams({
        targets: submission.targets,
        name: submission.name ?? '',
        email: submission.email ?? '',
        message: submission.message ?? '',
        website: '',
      }).toString(),
      maxRedirects: 0,
    })
    const html = await response.text()
    const reference = /Reference: <code>([0-9a-f-]{36})<\/code>/.exec(html)?.[1]
    if (response.status() !== 200 || !reference) throw new Error(`the opt-out form answered ${response.status()} without a reference: ${html.slice(0, 1000)}`)
    return reference
  } finally {
    await context.dispose()
  }
}

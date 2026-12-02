import { randomUUID } from 'node:crypto'
import type Docker from 'dockerode'
import { type Config, useConfig } from '../../utils/config'
import { ApiError, apiError } from '../../utils/errors'
import { scantorImageRef, useDocker } from '../../utils/docker'
import { isLiveGroup } from '../../utils/groups'
import { type Logger, useLogger } from '../../utils/logger'
import { observeHelperRun, setHelpersRunning } from '../metrics/catalogue'
import { KeyedRwLock, KeyedSemaphore, type Release, Semaphore, SemaphoreTimeoutError } from './concurrency'
import { parseHelperStdout, stderrTail } from './protocol'
import { HelperOutputTooLargeError, HelperTimeoutError, runHelperContainer } from './runner'
import { helperContainerSpec, helperMountFor } from './spec'
import { personalSpace, spaceFlags, spaceKey, type WorkspaceSpace } from './space'
import { EXCLUSIVE_OPS, GIT_OPS, type HelperOp, type HelperResult, type HelperRunOptions, type HelperStreamOptions } from './types'

// The workspace helper runner of the api component (docs/architecture.md §4.1, docs/editor.md §9.8). Every helper
// that mounts a workspace takes the read/write lock of its space (exclusive for writers; keyed `user:<id>` or
// `group:<id>`, so two members writing one group folder are serialized), then one of the acting user's
// SCANTOR_HELPER_CONCURRENCY_PER_USER slots (system work without an actor: the space's; waiting at most 30 s, else 429
// tooManyRequests), then one of SCANTOR_HELPER_CONCURRENCY global slots (waiting at most 30 s, else 503 unavailable),
// and runs its container with the per-operation profile. The per-user cap keeps one user's slow uploads or git clones
// from holding every global slot, also across the groups the user works in. The first helper of a space in this
// process runs `init` first, which creates the space's volume directories (a group's only while the group exists and
// is not being deleted, else 404, so no helper call recreates a purged group workspace); the first `init`, `purge` or
// `move` of the process runs the root `prepare` helper first, which gives the volume roots to the helper user that they
// run as. `move` takes the exclusive locks of both spaces in sorted key order, so two opposite moves never deadlock.

export const SLOT_WAIT_MS = 30_000

export interface HelperRuntime {
  docker: Docker
  config: Config
  log: Logger
  slots: Semaphore
  /** SCANTOR_HELPER_CONCURRENCY_PER_USER slots per acting user (system work: per space), taken before a global slot */
  userSlots: KeyedSemaphore
  /** the read/write lock of each workspace space, keyed by spaceKey */
  spaceLocks: KeyedRwLock
  /** spaces (spaceKey) whose directories `init` has created in this process */
  initialized: Set<string>
  /** in-flight `init` runs by space key, so concurrent first requests share one run */
  initializing: Map<string, Promise<void>>
  /** the `prepare` run of this process, shared by concurrent callers; cleared when it fails */
  preparing?: Promise<void> | null
  /** whether a group exists and is not being deleted (`isLiveGroup`); `init` of a group space checks it */
  isLiveGroup: (groupId: string) => Promise<boolean>
}

/**
 * 404 of an operation on the workspace of a group that is gone or being deleted: `init` refuses to create its
 * directories again (the group's deletion purges them). Cleanup operations treat it as done.
 */
export class GroupGoneError extends ApiError {
  constructor() {
    super('notFound', 'group not found')
    this.name = 'GroupGoneError'
  }
}

let runtime: HelperRuntime | null = null

export function useHelperRuntime(): HelperRuntime {
  if (!runtime) {
    const config = useConfig()
    runtime = {
      docker: useDocker(),
      config,
      log: useLogger('helpers'),
      slots: new Semaphore(config.helperConcurrency),
      userSlots: new KeyedSemaphore(config.helperConcurrencyPerUser),
      spaceLocks: new KeyedRwLock(),
      initialized: new Set(),
      initializing: new Map(),
      isLiveGroup,
    }
  }
  return runtime
}

/** Test seam: replaces the runtime (docker client, configuration, limits). */
export function setHelperRuntimeForTesting(value: HelperRuntime | null): void {
  runtime = value
}

export function lockModeOf(op: HelperOp): 'shared' | 'exclusive' {
  return EXCLUSIVE_OPS.has(op) ? 'exclusive' : 'shared'
}

/**
 * The key of the per-user slots of a run: the acting user (`user:<id>`, the same key as the user's personal space, so
 * system work on that space shares the user's slots), else the space, else one shared key for system work without
 * either (`prepare`).
 */
export function slotKeyOf(options: Pick<HelperRunOptions, 'space' | 'actorId'>): string {
  if (options.actorId) return spaceKey(personalSpace(options.actorId))
  if (options.space) return spaceKey(options.space)
  return 'system'
}

/** Log fields of a run. */
function runFields(op: HelperOp, options: HelperRunOptions): Record<string, unknown> {
  return { op, space: options.space ? spaceKey(options.space) : undefined, actorId: options.actorId }
}

/** Runs one helper container without locks (the caller holds them). */
async function runContainer(rt: HelperRuntime, op: HelperOp, options: HelperRunOptions, stream?: HelperStreamOptions): Promise<HelperResult> {
  const args = options.args ?? []
  const network = options.network ?? (GIT_OPS.has(op) ? 'egress' : 'none')
  const spec = helperContainerSpec({
    op,
    space: options.space,
    actorId: options.actorId,
    args,
    network,
    mount: helperMountFor(op, args),
    env: options.env ?? {},
    image: scantorImageRef('scantor'),
    memoryBytes: rt.config.helperMemoryLimitBytes,
    pidsLimit: rt.config.helperPidsLimit,
    id: randomUUID(),
  })
  let releaseUser: Release
  try {
    releaseUser = await rt.userSlots.acquire(slotKeyOf(options), { timeoutMs: SLOT_WAIT_MS, signal: options.signal })
  } catch (error) {
    if (error instanceof SemaphoreTimeoutError) {
      const limit = rt.config.helperConcurrencyPerUser
      throw apiError('tooManyRequests', `at most ${limit} workspace operations of one user run at once, and none finished within 30 s; retry later`, { limit })
    }
    throw error
  }
  let releaseGlobal: Release
  try {
    releaseGlobal = await rt.slots.acquire({ timeoutMs: SLOT_WAIT_MS, signal: options.signal })
  } catch (error) {
    releaseUser()
    if (error instanceof SemaphoreTimeoutError) {
      throw apiError('unavailable', 'no workspace helper slot became free within 30 s; retry later')
    }
    throw error
  }
  const release = () => {
    releaseGlobal()
    releaseUser()
  }
  setHelpersRunning(rt.slots.inUse)
  const started = Date.now()
  let outcome: 'ok' | 'error' | 'timeout' = 'error'
  const fields = runFields(op, options)
  try {
    const result = await runHelperContainer({
      docker: rt.docker,
      spec,
      stdin: options.stdin,
      stdoutSink: stream?.stdout,
      timeoutMs: rt.config.helperTimeoutMs,
      signal: options.signal,
      log: rt.log,
    })
    rt.log.debug('workspace helper finished', { ...fields, exitCode: result.exitCode, durationMs: Date.now() - started })
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      rt.log.error('workspace helper failed', { ...fields, exitCode: result.exitCode, stderr: stderrTail(result.stderr) })
    }
    if (result.exitCode === 0) outcome = 'ok'
    return result
  } catch (error) {
    if (error instanceof HelperTimeoutError) {
      outcome = 'timeout'
      rt.log.warn('workspace helper timed out', { ...fields, timeoutMs: error.timeoutMs })
      if (GIT_OPS.has(op)) throw apiError('gitFailed', `git ${op === 'git-clone' ? 'clone' : 'fetch'} timed out`, { message: 'timed out' })
      throw apiError('internal', `workspace ${op} timed out`)
    }
    if (error instanceof HelperOutputTooLargeError) {
      rt.log.error('workspace helper output too large', fields)
      throw apiError('internal', `workspace ${op} returned too much output`)
    }
    if (isDockerUnavailable(error)) throw apiError('unavailable', 'the Docker daemon is not reachable')
    throw error
  } finally {
    release()
    setHelpersRunning(rt.slots.inUse)
    observeHelperRun(op, outcome, (Date.now() - started) / 1000)
  }
}

function isDockerUnavailable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'EACCES'
}

/**
 * Gives the roots of both volumes to the helper user with the root `prepare` helper, once per process (docs/editor.md
 * §9.4). Where the filesystem refuses chown, the roots become writable for every host user instead, which is logged.
 */
function ensureVolumesPrepared(rt: HelperRuntime): Promise<void> {
  rt.preparing ??= runContainer(rt, 'prepare', {})
    .then((result) => {
      if (result.exitCode !== 0) {
        rt.log.error('workspace prepare failed', { exitCode: result.exitCode, stderr: stderrTail(result.stderr) })
        throw apiError('internal', 'preparing the workspace volumes failed')
      }
      const output = parseHelperStdout<{ volumes: { volume: string; shared: boolean }[] }>('prepare', result)
      const shared = output.volumes.filter((v) => v.shared).map((v) => v.volume)
      if (shared.length > 0) {
        rt.log.warn('the workspace volumes refuse chown; their roots are writable for every host user (mode 1777)', { volumes: shared })
      }
    })
    .catch((error: unknown) => {
      rt.preparing = null
      throw error
    })
  return rt.preparing
}

/**
 * Runs `init` for a space (helper user, whole volumes) under the space's exclusive lock. A group space must be live:
 * `deleteGroup` marks the group before its job purges the workspace under the same exclusive lock, so an `init` after
 * the mark refuses (GroupGoneError) and one before it finishes first and the purge removes what it created. Without the
 * check a late helper call on a deleted group (the discard of a failed upload) recreated `groups/<groupId>` for good.
 */
async function runInit(rt: HelperRuntime, space: WorkspaceSpace): Promise<HelperResult> {
  const key = spaceKey(space)
  const result = await rt.spaceLocks.run(key, 'exclusive', async () => {
    if (space.kind === 'group' && !(await rt.isLiveGroup(space.id))) throw new GroupGoneError()
    await ensureVolumesPrepared(rt)
    return runContainer(rt, 'init', { space, args: spaceFlags(space) })
  })
  if (result.exitCode === 0) rt.initialized.add(key)
  return result
}

/**
 * Creates the directories of a space with the `init` helper once per process (docs/editor.md §9.4, §9.8): a user's
 * workspace and editor home directories, or a group's workspace `groups/<groupId>`.
 */
export async function ensureSpaceDirsWith(rt: HelperRuntime, space: WorkspaceSpace, options: { force?: boolean } = {}): Promise<void> {
  const key = spaceKey(space)
  if (!options.force && rt.initialized.has(key)) return
  const running = rt.initializing.get(key)
  if (running) return running
  const run = runInit(rt, space)
    .then((result) => {
      if (result.exitCode !== 0) {
        rt.log.error('workspace init failed', { space: key, exitCode: result.exitCode, stderr: stderrTail(result.stderr) })
        throw apiError('internal', 'preparing the workspace failed')
      }
    })
    .finally(() => rt.initializing.delete(key))
  rt.initializing.set(key, run)
  return run
}

function requireSpace(op: HelperOp, options: HelperRunOptions): WorkspaceSpace {
  if (!options.space) throw new Error(`workspace helper ${op} needs the space whose workspace it acts on`)
  return options.space
}

/**
 * Runs `scantor workspace <op>` on a space's workspace under the space's lock and a global slot. Operations that mount
 * the space's subpath run `init` first (once per process). Returns the raw outcome; callers check it with
 * server/services/helpers/protocol.ts. `move` acts on two spaces and runs only through executeMove.
 */
export async function executeHelper(op: HelperOp, options: HelperRunOptions, stream?: HelperStreamOptions): Promise<HelperResult> {
  const rt = useHelperRuntime()
  if (op === 'move') throw new Error('workspace move runs through executeMove')
  const mount = helperMountFor(op, options.args ?? [])
  if (mount === 'none') return runContainer(rt, op, options, stream)
  if (op === 'prepare') return ensureVolumesPrepared(rt).then(() => ({ stdout: Buffer.from('{}'), stderr: '', exitCode: 0 }))
  const space = requireSpace(op, options)
  if (op === 'init') return runInit(rt, space)
  if (op !== 'purge') await ensureSpaceDirsWith(rt, space)
  const key = spaceKey(space)
  const result = await rt.spaceLocks.run(key, lockModeOf(op), async () => {
    if (op === 'purge') await ensureVolumesPrepared(rt)
    return runContainer(rt, op, options, stream)
  })
  if (op === 'purge' && result.exitCode === 0) rt.initialized.delete(key)
  return result
}

export interface MoveRunInput {
  from: WorkspaceSpace
  to: WorkspaceSpace
  actorId?: string
  /** the flags after `scantor workspace move` */
  args: string[]
}

/**
 * Runs `scantor workspace move` (docs/editor.md §9.4): `init` of the target space first, then the exclusive locks of
 * both spaces in sorted key order (opposite moves never deadlock, in-flight snapshots of either space finish first),
 * then one slot of the actor and a global slot.
 */
export async function executeMove(input: MoveRunInput): Promise<HelperResult> {
  const rt = useHelperRuntime()
  const keys = [spaceKey(input.from), spaceKey(input.to)]
  if (keys[0] === keys[1]) throw new Error(`a workspace move needs two different spaces, got ${keys[0]} twice`)
  await ensureSpaceDirsWith(rt, input.to)
  const [first, second] = keys.sort()
  return rt.spaceLocks.run(first!, 'exclusive', () =>
    rt.spaceLocks.run(second!, 'exclusive', async () => {
      await ensureVolumesPrepared(rt)
      return runContainer(rt, 'move', { space: input.to, actorId: input.actorId, args: input.args })
    }),
  )
}

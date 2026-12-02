import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { RevisionDoc, TaskDoc } from '../../types/documents'
import { resolveTargetSpace, type TargetSpace } from '../../utils/authz'
import { ByteCap } from '../../utils/byte-cap'
import { type ApiError, apiError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { isKnownLanguage } from '../catalog/languages'
import { commit, discard, extract, snapshotHash } from '../helpers/ops'
import { type HelperTarget, helperTarget } from '../helpers/space'
import type { ExtractOutput, WorkspaceSummary } from '../helpers/types'
import { publishRevision } from '../revisions/publish'
import { applyWorkspaceSummary, assertLiveTargetSpace, findTaskByName, insertTask, isMovingOut, loadTask, newTaskDoc } from './store'

// Task upload (`uploadTask`, `scantor push`; docs/api.md §4.6, §5.3; docs/tasks.md §13; docs/editor.md §9.6, §9.9):
// the target space (`?group`, default: the caller's personal space) is resolved first, because the staging directory
// lives in that space's workspace and `commit` renames within it; the tar.gz streams into helper `extract`, the
// manifest name selects or creates the task of that space, the orchestrator decides on conflicts from the current
// workspace hash, helper `commit --expect <hash>` replaces the folder atomically (a concurrent edit still fails),
// `lastSyncSha256` becomes the uploaded hash, and a revision is published unless `publish=false`. A new task of a
// group space commits with `--expect absent`: a folder without a task document there is most likely another member's
// work in progress, so it is 409 workspaceDirty unless `force`. The `extract` helper holds a helper slot while it reads the body, so a body that sends nothing for
// UPLOAD_IDLE_MS fails the upload (400 badRequest) instead of holding the slot until the helper timeout.

/** How long a task upload's body may send nothing while none of it is buffered, before the upload fails. */
export const UPLOAD_IDLE_MS = 30_000

export interface UploadInput {
  /** the target space: a group id or name; omitted = the caller's personal space */
  group?: string
  body: Readable
  /** cap of the compressed stream (SCANTOR_TASK_MAX_PACK_BYTES) */
  maxBytes: number
  /** test seam: UPLOAD_IDLE_MS */
  idleMs?: number
  publish: boolean
  force: boolean
  message?: string
}

/** The media types accepted for a task upload. */
export const TASK_UPLOAD_CONTENT_TYPES = ['application/gzip', 'application/x-gzip'] as const

export function assertTaskUploadContentType(header: string | undefined): void {
  const type = (header ?? '').split(';')[0]!.trim().toLowerCase()
  if (!(TASK_UPLOAD_CONTENT_TYPES as readonly string[]).includes(type)) {
    throw apiError('unsupportedMediaType', 'the task upload body must be application/gzip (a tar.gz of the task folder)')
  }
}

export function tooLarge(cap: ByteCap): ApiError {
  return apiError('payloadTooLarge', `the upload exceeds ${cap.maxBytes} bytes`, { limit: cap.maxBytes })
}

export function stalledError(idleMs: number): ApiError {
  return apiError('badRequest', `the upload sent no data for ${Math.round(idleMs / 1000)} s`, { idleMs })
}

/**
 * Ends the helper's input once the body sends nothing for `idleMs` while nothing of it waits in `cap`: then the
 * client, not the helper, is slow. Data buffered behind a helper that has not started yet (waiting for a slot) keeps
 * the guard quiet. Ending (not destroying) the input lets the helper fail at once on the truncated archive.
 */
export class StallGuard {
  stalled = false
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly body: Readable,
    private readonly cap: ByteCap,
    private readonly idleMs: number,
  ) {
    body.once('end', () => this.stop())
    this.touch()
  }

  touch(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.check(), this.idleMs)
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private check(): void {
    this.timer = null
    if (this.body.readableLength + this.cap.readableLength + this.cap.writableLength > 0) {
      this.touch()
      return
    }
    this.stalled = true
    this.body.unpipe(this.cap)
    this.cap.end()
  }
}

export interface UploadOutcome {
  task: TaskDoc
  revision: RevisionDoc | null
  created: boolean
}

/**
 * The conflict rule of docs/api.md §5.3: no conflict when the folder is absent, or the current workspace hash equals
 * the uploaded hash, `latestRevision.packSha256` (any state) or `workspace.lastSyncSha256`.
 */
export function uploadConflicts(current: WorkspaceSummary | null, uploadedSha256: string, task: Pick<TaskDoc, 'latestRevision' | 'workspace'>): boolean {
  if (!current) return false
  const hash = current.packSha256
  if (hash === uploadedSha256) return false
  if (task.latestRevision && hash === task.latestRevision.packSha256) return false
  if (task.workspace.lastSyncSha256 !== null && hash === task.workspace.lastSyncSha256) return false
  return true
}

async function discardQuietly(target: HelperTarget, stagingId: string): Promise<void> {
  await discard(target, stagingId).catch((error: unknown) => useLogger('tasks').warn('discarding a staging directory failed', { stagingId, err: error }))
}

function usableExisting(existing: TaskDoc, name: string): TaskDoc {
  if (existing.deletingAt) throw apiError('alreadyExists', `task ${name} is being deleted; retry when the deletion finished`)
  if (existing.moving) throw apiError('invalidState', `task ${name} is being moved; retry when the move finished`)
  return existing
}

/** Finds the task of the target space by manifest name or creates it there (`source.kind = upload`). */
async function taskForManifest(
  principal: UserPrincipal,
  target: TargetSpace,
  manifest: ExtractOutput['manifest'],
): Promise<{ task: TaskDoc; created: boolean }> {
  const existing = await findTaskByName(target.spaceId, manifest.name)
  if (existing) return { task: usableExisting(existing, manifest.name), created: false }
  if (!isKnownLanguage(manifest.language)) {
    throw apiError('manifestInvalid', `unknown language ${manifest.language}`, {
      errors: [{ phase: 'static', file: 'scantor.yaml', message: `unknown language "${manifest.language}"` }],
    })
  }
  let task: TaskDoc
  try {
    task = await insertTask(
      newTaskDoc({
        userId: principal.user.id,
        spaceId: target.spaceId,
        groupId: target.groupId,
        name: manifest.name,
        language: manifest.language,
        description: typeof manifest.description === 'string' ? manifest.description : null,
        source: { kind: 'upload' },
      }),
      target.group?.name,
    )
  } catch (error) {
    // A concurrent upload created it first: continue with that task.
    const raced = (error as { code?: unknown }).code === 'alreadyExists' ? await findTaskByName(target.spaceId, manifest.name) : null
    if (raced && !raced.deletingAt && !raced.moving) return { task: raced, created: false }
    throw error
  }
  try {
    await assertLiveTargetSpace(task)
  } catch (error) {
    await useCollections().tasks.deleteOne({ _id: task._id, revisionSeq: 0 })
    throw error
  }
  return { task, created: true }
}

/**
 * The `--expect` of the commit that creates the folder of a new task: a personal space replaces a folder without a
 * task document (debris of a crashed request), a group space never does without `force`, and a space a task of that
 * name is being moved out of never does, not even with `force` (its folder is about to move: replacing it would lose
 * the moved task's code and move the upload into the other space). `movingOut` is checked after the insert: the name
 * became free in this space only once a task holding it left the space, so the marker of an unfinished move is visible.
 */
async function newFolderExpectation(task: TaskDoc, force: boolean): Promise<{ expect: string; movingOut: boolean }> {
  if (await isMovingOut(task.spaceId, task.name)) return { expect: 'absent', movingOut: true }
  if (force) return { expect: 'any', movingOut: false }
  return { expect: task.groupId !== null ? 'absent' : 'any', movingOut: false }
}

export async function uploadTask(principal: UserPrincipal, input: UploadInput): Promise<UploadOutcome> {
  const space = await resolveTargetSpace(principal, input.group)
  const helper = helperTarget(space, principal.user.id)
  const stagingId = randomUUID()
  const idleMs = input.idleMs ?? UPLOAD_IDLE_MS
  const cap: ByteCap = new ByteCap(input.maxBytes, () => guard.touch())
  const guard = new StallGuard(input.body, cap, idleMs)
  input.body.on('error', (error) => cap.destroy(error))
  let extracted: ExtractOutput
  try {
    extracted = await extract(helper, stagingId, input.body.pipe(cap))
  } catch (error) {
    await discardQuietly(helper, stagingId)
    throw cap.exceeded ? tooLarge(cap) : guard.stalled ? stalledError(idleMs) : error
  } finally {
    guard.stop()
  }
  if (cap.exceeded || guard.stalled) {
    await discardQuietly(helper, stagingId)
    throw cap.exceeded ? tooLarge(cap) : stalledError(idleMs)
  }
  let committed = false
  try {
    const { task, created } = await taskForManifest(principal, space, extracted.manifest)
    let expect: string
    let movingOut = false
    if (created) {
      const folder = await newFolderExpectation(task, input.force)
      expect = folder.expect
      movingOut = folder.movingOut
    } else {
      const current = await snapshotHash(helper, task.name)
      if (!input.force && uploadConflicts(current, extracted.summary.packSha256, task)) {
        throw apiError('workspaceDirty', `the workspace of task ${task.name} has unpublished changes; retry with force=true to replace them`, {
          current: current?.packSha256 ?? null,
          uploaded: extracted.summary.packSha256,
        })
      }
      expect = input.force ? 'any' : (current?.packSha256 ?? 'absent')
    }
    let result: Awaited<ReturnType<typeof commit>>
    try {
      result = await commit(helper, { stagingId, task: task.name, expect })
    } catch (error) {
      if (created) await useCollections().tasks.deleteOne({ _id: task._id, revisionSeq: 0 })
      if (movingOut && (error as { code?: unknown }).code === 'workspaceDirty') {
        throw apiError('invalidState', `a task named ${task.name} is being moved out of this space; retry when the move finished`)
      }
      throw error
    }
    committed = true
    const updated = (await applyWorkspaceSummary(task._id, result.workspace, { lastSyncSha256: result.workspace.packSha256 })) ?? task
    const revision = input.publish ? (await publishRevision(updated, { actorId: principal.user.id, message: input.message, viaUpload: true })).revision : null
    return { task: revision ? ((await loadTask(updated._id)) ?? updated) : updated, revision, created }
  } finally {
    if (!committed) await discardQuietly(helper, stagingId)
  }
}

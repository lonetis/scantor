import type { Collection, Filter } from 'mongodb'
import type { JobDoc, SpaceFieldsDoc, TaskDoc } from '../../types/documents'
import { resolveTargetSpace } from '../../utils/authz'
import type { Config } from '../../utils/config'
import { apiError } from '../../utils/errors'
import { type Logger, useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { SLOT_WAIT_MS } from '../helpers/executor'
import { moveFolder } from '../helpers/ops'
import { HelperError, isHelperCode } from '../helpers/protocol'
import { spaceOfDoc } from '../helpers/space'
import { writeEvent } from '../scans/events'
import { assertLiveTargetSpace, assertTaskNotMoving, spaceLabel, taskMovingError } from './store'

// Moving a task into another space (docs/api.md moveTask, docs/tasks.md "Moving a task", docs/data-model.md §4.1):
//   1. the task document gets the target space and a `moving: {from, to, at}` marker in one conditional update; the
//      unique (spaceId, name) index reserves the name in the target (409 alreadyExists when it is taken);
//   2. a task moved into a group re-checks that the group is not being deleted (deleteGroup counts the moved task);
//   3. helper `move` renames the folder `<name>/` from the source workspace to the target workspace under both spaces'
//      locks; a refusal before the rename rolls the document back: an existing target folder (another member's work,
//      never overwritten) is 409 alreadyExists, a full target workspace 413 payloadTooLarge, a symlink or non-directory
//      422 invalidPath, no free helper slot 429 (`folderDidNotMove`);
//   4. the derived documents follow (revisions, test runs, bundles and the jobs of the task and of them);
//   5. the marker is removed and a `task.moved` event is written into the new space.
// Scans of the task stay in their spaces; snapshots, images and bundle archives are keyed by task id and do not move.
// The creator (`userId`) never changes. A step 3 failure whose outcome is unknown (a timeout, lost helper output,
// Docker failing after the start) and a crash leave the marker: the tasks GC takes the marker over once it is stale,
// then finishes the move (the helper is idempotent: the source gone and the target present counts as moved) or rolls it
// back (`recoverTaskMove`). Whoever finds the marker no longer its own (a rollback, or the GC that took it over) makes
// the derived documents follow the task's current space instead (`settleTaskSpace`). Tasks being deleted or moved
// cannot move; a task being moved cannot be deleted.

/** How long a move marker may exist before the tasks GC treats its request as gone. */
export function staleMoveMs(config: Pick<Config, 'helperTimeoutMs'>): number {
  return config.helperTimeoutMs + 2 * SLOT_WAIT_MS + 5 * 60_000
}

/** How often the derived documents follow a task whose space keeps changing before the last space read is kept. */
const SETTLE_ROUNDS = 5

function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

/** Sets the target space and the marker (step 1). */
async function markMove(task: TaskDoc, from: SpaceFieldsDoc, to: SpaceFieldsDoc, at: Date, targetName: string | undefined): Promise<TaskDoc> {
  const { tasks } = useCollections()
  let marked: TaskDoc | null
  try {
    marked = await tasks.findOneAndUpdate(
      { _id: task._id, spaceId: from.spaceId, deletingAt: null, moving: null },
      { $set: { spaceId: to.spaceId, groupId: to.groupId, moving: { from, to, at }, updatedAt: at } },
      { returnDocument: 'after' },
    )
  } catch (error) {
    if (isDuplicateKey(error)) throw apiError('alreadyExists', `a task named ${task.name} already exists ${spaceLabel(to.groupId ? targetName : null)}`)
    throw error
  }
  if (marked) return marked
  const current = await tasks.findOne({ _id: task._id }, { projection: { deletingAt: 1 } })
  if (!current || current.deletingAt) throw apiError('notFound', 'task not found')
  throw taskMovingError(task.name)
}

/**
 * Puts the document back into its source space (the folder did not move). Derived documents created meanwhile may have
 * followed the target space (services/tasks/follow.ts), so the source space is cascaded again.
 */
async function rollbackMove(taskId: string, from: SpaceFieldsDoc, at: Date, log: Logger): Promise<boolean> {
  try {
    const rolledBack = await useCollections().tasks.updateOne(
      { _id: taskId, 'moving.at': at },
      { $set: { spaceId: from.spaceId, groupId: from.groupId, moving: null, updatedAt: new Date() } },
    )
    if (rolledBack.matchedCount > 0) await cascadeTaskSpace(taskId, from)
    return true
  } catch (error) {
    // A task of the same name was created in the source meanwhile: the marker stays, the GC tries again (and logs).
    log.error('rolling back a task move failed', { taskId, err: error })
    return false
  }
}

/** Step 3: the folder; a folder that exists in neither workspace is nothing to move. */
async function moveTaskFolder(task: Pick<TaskDoc, 'name'>, from: SpaceFieldsDoc, to: SpaceFieldsDoc, actorId?: string): Promise<void> {
  try {
    await moveFolder({ from: spaceOfDoc(from), to: spaceOfDoc(to), ...(actorId === undefined ? {} : { actorId }) }, task.name)
  } catch (error) {
    if (isHelperCode(error, 'notFound')) return
    if (isHelperCode(error, 'exists')) throw apiError('alreadyExists', `a folder named ${task.name} already exists in the target workspace`)
    throw error
  }
}

/** The jobs of a task and of its revisions, test runs and bundles. */
async function taskJobsFilter(taskId: string): Promise<Filter<JobDoc>> {
  const { revisions, testRuns, bundles } = useCollections()
  const ids = async <T extends { _id: string; taskId: string }>(collection: Collection<T>) =>
    (await collection.find({ taskId } as Filter<T>, { projection: { _id: 1 } }).toArray()).map((doc) => doc._id)
  return {
    $or: [
      { 'subject.kind': 'task', 'subject.id': taskId },
      { 'subject.kind': 'revision', 'subject.id': { $in: await ids(revisions) } },
      { 'subject.kind': 'testRun', 'subject.id': { $in: await ids(testRuns) } },
      { 'subject.kind': 'bundle', 'subject.id': { $in: await ids(bundles) } },
    ],
  }
}

/** Step 4: revisions, test runs, bundles and jobs of the task get the task's space (idempotent). */
export async function cascadeTaskSpace(taskId: string, to: SpaceFieldsDoc): Promise<void> {
  const { revisions, testRuns, bundles, jobs } = useCollections()
  const space = { $set: { spaceId: to.spaceId, groupId: to.groupId } }
  await revisions.updateMany({ taskId }, space)
  await testRuns.updateMany({ taskId }, space)
  await bundles.updateMany({ taskId }, space)
  await jobs.updateMany(await taskJobsFilter(taskId), space)
}

/**
 * After a cascade of `cascaded` by someone who no longer owns the marker: the derived documents take the task's current
 * space until a read after the last cascade finds it unchanged (a move or rollback that changes it later cascades after
 * that read itself). Returns the task as last read.
 */
async function settleTaskSpace(taskId: string, cascaded: SpaceFieldsDoc): Promise<TaskDoc | null> {
  const { tasks } = useCollections()
  let space = cascaded
  let current = await tasks.findOne({ _id: taskId })
  for (let round = 0; current && current.spaceId !== space.spaceId && round < SETTLE_ROUNDS; round++) {
    space = { spaceId: current.spaceId, groupId: current.groupId }
    await cascadeTaskSpace(taskId, space)
    current = await tasks.findOne({ _id: taskId })
  }
  return current
}

/**
 * Steps 4 and 5 (without the event). `finished` is false when the marker is no longer this move's (the request rolled
 * back after the tasks GC read it, or the GC took it over): the derived documents then follow the task's current space.
 */
async function finishMove(task: TaskDoc, to: SpaceFieldsDoc, at: Date): Promise<{ task: TaskDoc; finished: boolean }> {
  const { tasks } = useCollections()
  await cascadeTaskSpace(task._id, to)
  const done = await tasks.findOneAndUpdate({ _id: task._id, 'moving.at': at }, { $set: { moving: null, updatedAt: new Date() } }, { returnDocument: 'after' })
  if (done) return { task: done, finished: true }
  return { task: (await settleTaskSpace(task._id, to)) ?? task, finished: false }
}

async function movedEvent(task: TaskDoc, from: SpaceFieldsDoc, to: SpaceFieldsDoc, by: string | null): Promise<void> {
  await writeEvent({
    type: 'task.moved',
    level: 'info',
    userId: task.userId,
    spaceId: to.spaceId,
    groupId: to.groupId,
    taskId: task._id,
    message: `task ${task.name} was moved into this space`,
    data: { from: { groupId: from.groupId }, to: { groupId: to.groupId }, by },
  })
}

/**
 * moveTask: moves `task` (resolved by the caller, so accessible) into the group `group` (id or name; the caller must be
 * a member, admins: any group) or, for null, into the caller's personal space. A task already there is returned
 * unchanged.
 */
export async function moveTask(principal: UserPrincipal, task: TaskDoc, group: string | null): Promise<TaskDoc> {
  const log = useLogger('tasks')
  // Before the no-op check: a task being moved already carries its target space, so a second move there is 409 too.
  assertTaskNotMoving(task)
  const target = await resolveTargetSpace(principal, group)
  if (target.spaceId === task.spaceId) return task
  const from: SpaceFieldsDoc = { spaceId: task.spaceId, groupId: task.groupId }
  const to: SpaceFieldsDoc = { spaceId: target.spaceId, groupId: target.groupId }
  const at = new Date()
  const marked = await markMove(task, from, to, at, target.group?.name)
  try {
    await assertLiveTargetSpace(to)
  } catch (error) {
    await rollbackMove(task._id, from, at, log)
    throw error
  }
  try {
    await moveTaskFolder(marked, from, to, principal.user.id)
  } catch (error) {
    if (!folderDidNotMove(error)) {
      // The folder may have moved (a timeout racing the rename, lost output, Docker failing after the start): the
      // marker stays (409 invalidState meanwhile) and the tasks GC settles the move once it is stale.
      log.error('moving a task folder failed; the tasks GC settles the move', { taskId: task._id, err: error })
      throw error
    }
    await rollbackMove(task._id, from, at, log)
    throw error
  }
  const { task: moved, finished } = await finishMove(marked, to, at)
  log.info('task moved', { taskId: task._id, name: task.name, fromGroupId: from.groupId, toGroupId: to.groupId, by: principal.user.id })
  if (finished) await movedEvent(moved, from, to, principal.user.id)
  return moved
}

export type MoveRecovery = 'completed' | 'rolledBack' | 'gone'

/** A failure that repeating the folder move cannot fix: a helper user error (exit 1) or a target folder that exists. */
function isDefinitiveFailure(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code === 'alreadyExists') return true
  return error instanceof HelperError && error.helperCode !== null && error.code !== 'internal'
}

/**
 * The step 3 failures that guarantee the folder did not move: the helper refused before renaming (a definitive
 * failure), or it never ran because the acting user had no free helper slot. Anything else (a timeout, a helper without
 * result, Docker failing) may have come after the rename.
 */
function folderDidNotMove(error: unknown): boolean {
  return isDefinitiveFailure(error) || (error as { code?: unknown } | null)?.code === 'tooManyRequests'
}

/**
 * Takes over the stale marker of `task` for the tasks GC: `moving.at` becomes now, so the request that set the marker
 * (if it still runs, e.g. waiting for a space lock) can neither roll the move back nor finish it any more. Null when the
 * marker is gone or another sweep took it over.
 */
async function claimStaleMove(task: TaskDoc): Promise<TaskDoc | null> {
  if (!task.moving) return null
  return useCollections().tasks.findOneAndUpdate(
    { _id: task._id, 'moving.at': task.moving.at },
    { $set: { 'moving.at': new Date() } },
    { returnDocument: 'after' },
  )
}

/**
 * Finishes or rolls back the move of a task whose marker outlived its request (the tasks GC), after taking the marker
 * over. The folder move is repeated: done or nothing to move completes the move; a failure the move cannot overcome (an
 * existing target folder, a full target workspace, a rejected path) rolls the document back into its source space.
 * Other failures throw, and the marker stays until it is stale again. 'gone' when the marker ended meanwhile.
 */
export async function recoverTaskMove(task: TaskDoc, log: Logger): Promise<MoveRecovery> {
  const claimed = await claimStaleMove(task)
  const marker = claimed?.moving
  if (!claimed || !marker) return 'gone'
  try {
    await moveTaskFolder(claimed, marker.from, marker.to)
  } catch (error) {
    if (!isDefinitiveFailure(error)) throw error
    if (!(await rollbackMove(claimed._id, marker.from, marker.at, log))) throw error
    return 'rolledBack'
  }
  const { task: moved, finished } = await finishMove(claimed, marker.to, marker.at)
  if (!finished) return 'gone'
  await movedEvent(moved, marker.from, marker.to, null)
  return 'completed'
}

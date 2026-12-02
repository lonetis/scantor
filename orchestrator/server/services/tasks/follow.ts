import type { SpaceFieldsDoc, TaskDoc } from '../../types/documents'
import { type ApiError, apiError } from '../../utils/errors'
import { useCollections } from '../../utils/mongo'
import { isHelperCode } from '../helpers/protocol'
import { helperTarget } from '../helpers/space'
import { discardTmpSnapshot, snapshotToTmp, type StoredSnapshot } from '../pipeline/snapshot'
import { loadTask } from './store'

// Work that resolved a task just before the task moved into another space (docs/tasks.md "Moving a task") follows the
// task: a snapshot counts only when the task, read again after it, is still in the snapshotted space and not being
// moved (otherwise the folder read may be another one: a folder recreated in the old space, or another member's folder
// in the target); a task that moved meanwhile is snapshotted once more from its new space, one being moved is 409. A
// revision, test run or bundle inserted after the move's cascade takes the task's current space (with its job). Moves
// update the task document first, then the folder, then the derived documents (services/tasks/move.ts), so the task
// document is authoritative.

/** How often a derived document follows a task whose space keeps changing before the last space read is kept. */
const FOLLOW_ROUNDS = 5

function movingError(name: string): ApiError {
  return apiError('invalidState', `task ${name} is being moved; retry when the move finished`)
}

type SnapshotAttempt = { snapshot: StoredSnapshot; missing?: undefined } | { snapshot?: undefined; missing: Error }

async function attemptSnapshot(task: TaskDoc, actorId: string | undefined, signal?: AbortSignal): Promise<SnapshotAttempt> {
  try {
    return { snapshot: await snapshotToTmp(helperTarget(task, actorId), task.name, signal) }
  } catch (error) {
    if (!isHelperCode(error, 'notFound')) throw error
    return { missing: error as Error }
  }
}

/**
 * Snapshots the task's folder into a temporary S3 object, acting as `actorId`, and returns it with the task it belongs
 * to. The task is read again after every snapshot: when it moved into another space meanwhile, the snapshot (or the
 * missing folder) of the old space is discarded and the task's new space is snapshotted once more; a task being moved
 * is 409 invalidState; a task that is gone is 404.
 */
export async function snapshotTaskToTmp(
  task: TaskDoc,
  actorId: string | undefined,
  signal?: AbortSignal,
): Promise<{ task: TaskDoc; snapshot: StoredSnapshot }> {
  if (task.moving) throw movingError(task.name)
  let read = task
  for (let attempt = 1; ; attempt++) {
    const outcome = await attemptSnapshot(read, actorId, signal)
    // markMove writes the task before the rename, which needs the exclusive lock of the old space that the snapshot
    // held shared: the same space and no marker now prove that the snapshot read the task's own folder.
    const current = await loadTask(read._id)
    if (current && current.spaceId === read.spaceId && !current.moving) {
      if (outcome.snapshot) return { task: read, snapshot: outcome.snapshot }
      throw outcome.missing
    }
    if (outcome.snapshot) await discardTmpSnapshot(outcome.snapshot)
    if (!current || current.deletingAt) throw apiError('notFound', 'task not found')
    if (current.moving || attempt > 1) throw movingError(current.name)
    read = current
  }
}

/** A document derived from a task, inserted with the space the task had when it was read. */
export interface DerivedRef {
  collection: 'revisions' | 'testRuns' | 'bundles'
  id: string
  /** its job, which lives in the same space */
  jobId?: string | null
}

/**
 * After inserting a derived document: when the task's space is no longer `inserted` (a move cascaded before the
 * insert), the document and its job take the task's current space, which is returned. The task is read again after
 * every write until the space written is still the task's: a move or rollback that changes it after that read
 * cascades the document itself, so a rollback racing this write never leaves the document in the target space.
 */
export async function followTaskSpace(taskId: string, inserted: SpaceFieldsDoc, derived: DerivedRef): Promise<SpaceFieldsDoc> {
  const collections = useCollections()
  let space: SpaceFieldsDoc = { spaceId: inserted.spaceId, groupId: inserted.groupId }
  for (let round = 0; round < FOLLOW_ROUNDS; round++) {
    const current = await collections.tasks.findOne({ _id: taskId }, { projection: { spaceId: 1, groupId: 1 } })
    if (!current || current.spaceId === space.spaceId) return space
    space = { spaceId: current.spaceId, groupId: current.groupId }
    const set = { $set: { spaceId: space.spaceId, groupId: space.groupId } }
    if (derived.collection === 'revisions') await collections.revisions.updateOne({ _id: derived.id }, set)
    else if (derived.collection === 'testRuns') await collections.testRuns.updateOne({ _id: derived.id }, set)
    else await collections.bundles.updateOne({ _id: derived.id }, set)
    if (derived.jobId) await collections.jobs.updateOne({ _id: derived.jobId }, set)
  }
  return space
}

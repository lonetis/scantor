import type { Filter } from 'mongodb'
import type { TaskDoc } from '../../types/documents'
import { JobDeferredError } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import type { UserPurgeContext, UserPurgeStep } from '../../utils/user-purge'
import { purgeUserDirs } from '../helpers/ops'
import {
  deleteTaskImages,
  deleteTaskStorage,
  deleteTestRuns,
  SCAN_IN_USE_RECHECK_MS,
  scanUsingTask,
  STOP_SETTLE_MS,
  stopTaskWork,
  type TaskIdsFilter,
} from './delete'

// The task-domain steps of the userPurge job (docs/data-model.md §5, server/utils/user-purge.ts): 50 test runs,
// 60 revisions, bundles and task images, 70 tasks, 80 the user's workspace and editor-home directories (helper
// `purge`). Only the user's PERSONAL space is purged (`spaceId: userId, groupId: null`): its tasks and everything
// derived from them, selected by task id (whoever created the revisions, test runs and bundles). Group tasks the user
// created, and revisions, test runs and bundles the user created for group tasks, belong to their group and stay; group
// workspaces live under `groups/<groupId>`, which the purge of `<userId>` never touches. A scan of another space that
// still runs on a personal revision defers the purge at step 60 until it is finished.
// Every step is idempotent; the user is locked out and no longer a member of any group (step 5), so no new tasks,
// revisions or test runs of the personal space appear meanwhile.

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

/** The tasks of the user's personal space (also those being deleted). */
export function personalTasksFilter(userId: string): Filter<TaskDoc> {
  return { spaceId: userId, groupId: null }
}

async function personalTaskIds(userId: string): Promise<string[]> {
  const tasks = await useCollections()
    .tasks.find(personalTasksFilter(userId), { projection: { _id: 1 } })
    .toArray()
  return tasks.map((task) => task._id)
}

function byTaskIds(ids: string[]): TaskIdsFilter {
  return { taskId: { $in: ids } }
}

async function stopPersonalWork({ log, signal }: UserPurgeContext, ids: string[]): Promise<void> {
  const stopped = await stopTaskWork(byTaskIds(ids), log)
  if (stopped.running) await sleep(STOP_SETTLE_MS, signal)
}

export async function purgeUserTestRuns(ctx: UserPurgeContext): Promise<void> {
  const ids = await personalTaskIds(ctx.userId)
  if (ids.length === 0) return
  await stopPersonalWork(ctx, ids)
  const count = await deleteTestRuns(byTaskIds(ids), ctx.signal)
  ctx.log.info('deleted the test runs of the personal tasks of a purged user', { userId: ctx.userId, tasks: ids.length, testRuns: count })
}

/**
 * Defers the purge while a scan still uses one of the personal tasks, like the taskDelete job before its images and
 * revisions phases: the personal scans are gone since step 40, but a scan of another space (started into a group from
 * the personal revision, or moved there) keeps running on the revisions and images until it is finished. The cursor
 * names this step, so the job resumes here.
 */
async function deferWhileScansUseTasks(ids: string[]): Promise<void> {
  for (const taskId of ids) {
    const scan = await scanUsingTask(taskId)
    if (scan) throw new JobDeferredError(new Date(Date.now() + SCAN_IN_USE_RECHECK_MS), `scan ${scan._id} (${scan.state}) still uses task ${taskId}`)
  }
}

export async function purgeUserRevisions(ctx: UserPurgeContext): Promise<void> {
  // Step 50 usually stopped the builds already; deleteTaskImages finds those stopped builds in the failed revisions
  // and sweeps the registry for the manifests they may still have pushed.
  const ids = await personalTaskIds(ctx.userId)
  if (ids.length === 0) return
  await deferWhileScansUseTasks(ids)
  await stopPersonalWork(ctx, ids)
  const { revisions, bundles } = useCollections()
  for (const taskId of ids) {
    ctx.signal.throwIfAborted()
    await deleteTaskImages(taskId, ctx.log)
    await deleteTaskStorage(taskId, ctx.signal)
  }
  await bundles.deleteMany({ taskId: { $in: ids } })
  await revisions.deleteMany({ taskId: { $in: ids } })
}

export async function purgeUserTasks({ userId }: UserPurgeContext): Promise<void> {
  await useCollections().tasks.deleteMany(personalTasksFilter(userId))
}

export async function purgeUserWorkspace({ userId }: UserPurgeContext): Promise<void> {
  await purgeUserDirs(userId)
}

export const taskPurgeSteps: UserPurgeStep[] = [
  { name: 'test-runs', order: 50, run: purgeUserTestRuns },
  { name: 'revisions', order: 60, run: purgeUserRevisions },
  { name: 'tasks', order: 70, run: purgeUserTasks },
  { name: 'workspace', order: 80, run: purgeUserWorkspace },
]

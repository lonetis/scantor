import type { Filter } from 'mongodb'
import type { CreateTaskBody, ListTasksQuery } from '#shared/schemas/tasks'
import { CUSTOM_TEMPLATE } from '#shared/schemas/tasks'
import type { JobRef, Page } from '#shared/types/common'
import type { Task, TaskWorkspaceStatus } from '#shared/types/tasks'
import type { TaskDoc } from '../../types/documents'
import { accessFilter, resolveTargetSpace, spacesOf } from '../../utils/authz'
import { apiError, validationError } from '../../utils/errors'
import { createJob } from '../../utils/jobs'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { findPage } from '../../utils/pagination'
import type { UserPrincipal } from '../../utils/principal'
import { templateNames } from '../catalog/templates'
import { helperTarget } from '../helpers/space'
import { scaffold, snapshotHash } from '../helpers/ops'
import { toJobRef } from '../jobs/mappers'
import { scanUsingTask } from './delete'
import { apiTask, apiTasks, toWorkspaceStatus } from './mappers'
import { applyWorkspaceSummary, assertLiveTargetSpace, insertTask, newTaskDoc } from './store'

// Tasks (docs/api.md §4.6, docs/tasks.md §12.2, §13): creation from a scaffold into a space, listing, the cached and
// fresh workspace status, and deletion (a `taskDelete` job). Workspace content is only ever touched by helpers, in the
// workspace of the task's space (services/helpers/space.ts) on behalf of the acting user.

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** listTasks: the tasks of every accessible space, or of the space the query selects (`group`, `userId`, `mine`). */
export async function listTasks(principal: UserPrincipal, query: ListTasksQuery): Promise<Page<Task>> {
  const space = await accessFilter(principal, { group: query.group, userId: query.userId, mine: query.mine })
  const clauses: Filter<TaskDoc>[] = [space, { deletingAt: null }]
  if (query.language) clauses.push({ language: query.language })
  if (query.q) {
    const pattern = new RegExp(escapeRegex(query.q), 'i')
    clauses.push({ $or: [{ name: pattern }, { description: pattern }] })
  }
  const page = await findPage(useCollections().tasks, { $and: clauses }, { limit: query.limit, cursor: query.cursor }, (doc) => doc)
  return { items: await apiTasks(page.items), nextCursor: page.nextCursor }
}

/**
 * createTask: inserts the task (`source.kind = scaffold`) into the target space (`group`, default: the caller's
 * personal space) and renders the scaffold into its folder `<name>/` of that space's workspace.
 */
export async function createTask(principal: UserPrincipal, body: CreateTaskBody): Promise<Task> {
  if (body.template !== CUSTOM_TEMPLATE && !(await templateNames()).includes(body.template)) {
    throw validationError([{ path: 'template', message: `unknown template "${body.template}"` }])
  }
  const target = await resolveTargetSpace(principal, body.group)
  const doc = await insertTask(
    newTaskDoc({
      userId: principal.user.id,
      spaceId: target.spaceId,
      groupId: target.groupId,
      name: body.name,
      language: body.language,
      description: body.description || null,
      source: { kind: 'scaffold', template: body.template },
    }),
    target.group?.name,
  )
  try {
    await assertLiveTargetSpace(doc)
    const { workspace } = await scaffold(helperTarget(doc, principal.user.id), {
      task: doc.name,
      language: doc.language,
      template: body.template,
      description: body.description || undefined,
    })
    const updated = await applyWorkspaceSummary(doc._id, workspace)
    return apiTask(updated ?? doc)
  } catch (error) {
    await useCollections()
      .tasks.deleteOne({ _id: doc._id, revisionSeq: 0 })
      .catch((deleteError: unknown) => useLogger('tasks').error('removing a task whose scaffold failed failed', { taskId: doc._id, err: deleteError }))
    throw error
  }
}

/** getTaskWorkspace: a fresh `snapshot --hash-only`, which also refreshes the cached `tasks.workspace`. */
export async function getWorkspaceStatus(task: TaskDoc, actorId: string): Promise<TaskWorkspaceStatus> {
  const summary = await snapshotHash(helperTarget(task, actorId), task.name)
  if (!summary) throw apiError('notFound', `the workspace folder of task ${task.name} does not exist`)
  const updated = await applyWorkspaceSummary(task._id, summary)
  return toWorkspaceStatus(updated ?? task, summary, updated?.workspace.checkedAt ?? new Date())
}

/**
 * deleteTask: 409 taskInUse while a non-terminal scan uses the task; otherwise the task becomes invisible at once
 * (`deletingAt`) and a `taskDelete` job (created by the requesting user, in the task's space) removes the workspace
 * folder, revisions, snapshots, images and test runs. A task being moved is 409 invalidState (retry once the move
 * finished). The mark is written before the scans are checked (a found scan rolls it back): from the mark on, revision
 * references no longer resolve, so no scan can start on the task; a start that resolved just before the mark and is
 * inserted after this check is caught by the job, which waits for such scans before removing revisions or images.
 * Scans of the task may live in other spaces (a scan stays where it is when its task moves): the 409 names a scan
 * only when the caller can access its space, otherwise it gives no id.
 */
export async function requestTaskDeletion(principal: UserPrincipal, task: TaskDoc): Promise<JobRef> {
  const { tasks } = useCollections()
  const deletingAt = new Date()
  const marked = await tasks.findOneAndUpdate(
    { _id: task._id, deletingAt: null, moving: null },
    { $set: { deletingAt, updatedAt: deletingAt } },
    { returnDocument: 'after' },
  )
  if (!marked) {
    const current = await tasks.findOne({ _id: task._id }, { projection: { deletingAt: 1, moving: 1 } })
    if (current && !current.deletingAt && current.moving) throw apiError('invalidState', `task ${task.name} is being moved; retry when the move finished`)
    throw apiError('notFound', 'task not found')
  }
  const active = await scanUsingTask(task._id)
  if (active) {
    await tasks.updateOne({ _id: task._id, deletingAt }, { $set: { deletingAt: null, updatedAt: new Date() } })
    const visible = principal.isAdmin || spacesOf(principal).includes(active.spaceId)
    if (visible) throw apiError('taskInUse', `scan ${active._id} (${active.state}) uses task ${task.name}`, { scanId: active._id })
    throw apiError('taskInUse', `a scan of another space (${active.state}) uses task ${task.name}`)
  }
  const { job } = await createJob({
    kind: 'taskDelete',
    userId: principal.user.id,
    spaceId: marked.spaceId,
    groupId: marked.groupId,
    subject: { kind: 'task', id: task._id },
    params: {},
  })
  return toJobRef(job)
}

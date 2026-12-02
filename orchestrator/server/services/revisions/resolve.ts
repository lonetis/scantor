import type { RevisionDoc, SpaceFieldsDoc, TaskDoc } from '../../types/documents'
import { resolveRevisionRef as resolveVisibleRevision, resolveTask } from '../../utils/authz'
import { apiError } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'

// Revision references in create bodies (docs/api.md §1.4, §5.1 steps 2–3): `<task>@<N>`, `<task>@latest`, `<task>`
// (= latest) or a revision id, where `<task>` may be qualified (`team-a/echo@3`). A top-level create may reference
// only revisions of tasks in a space the caller can create in (docs/api.md §1.3): the caller's personal space or a
// group the caller is a member of (admins: any group), never another user's personal space, also for admins. Anything
// else is 404, and so is a revision of a task being deleted (also when it is addressed by its id, docs/data-model.md
// §4.1). A resolved revision must be `ready`, else 409 revisionNotReady; `@latest` of a task whose revisions are all
// still building or failed is revisionNotReady as well. The returned revision carries the task's current space
// (`spaceId`, `groupId`), the default space of a scan started on it.

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'notFound'
}

/** The task part of a reference when it addresses `@latest` (explicitly or as a bare name/id). */
function latestTaskPart(ref: string): string | null {
  const at = ref.lastIndexOf('@')
  if (at > 0) return ref.slice(at + 1) === 'latest' ? ref.slice(0, at) : null
  return ref
}

/** Whether the caller may create in (and so reference from) the space: their personal space or one of their groups. */
export async function isCreatableSpace(user: UserPrincipal, space: SpaceFieldsDoc): Promise<boolean> {
  if (space.groupId === null) return space.spaceId === user.user.id
  if (user.groupIds.includes(space.groupId)) return true
  return user.isAdmin && (await isLiveGroup(space.groupId))
}

export async function resolveRevisionRef(user: UserPrincipal, ref: string): Promise<RevisionDoc> {
  let revision: RevisionDoc
  try {
    revision = await resolveVisibleRevision(user, ref)
  } catch (error) {
    if (!isNotFound(error)) throw error
    await assertLatestNotReady(user, ref)
    throw error
  }
  // The taskDelete job removes the images and revisions of a task with `deletingAt`; nothing may start on them.
  const task = await useCollections().tasks.findOne({ _id: revision.taskId, deletingAt: null }, { projection: { _id: 1, spaceId: 1, groupId: 1 } })
  if (!task || !(await isCreatableSpace(user, task))) throw apiError('notFound', 'revision not found')
  if (revision.state !== 'ready') {
    throw apiError('revisionNotReady', `revision ${revision.taskName}@${revision.number} is ${revision.state}`, {
      state: revision.state,
      allowed: ['ready'],
    })
  }
  return { ...revision, spaceId: task.spaceId, groupId: task.groupId }
}

/** For `@latest` without a ready revision: 409 revisionNotReady when the referenced task has unfinished revisions. */
async function assertLatestNotReady(user: UserPrincipal, ref: string): Promise<void> {
  const taskPart = latestTaskPart(ref)
  if (!taskPart) return
  let task: TaskDoc
  try {
    task = await resolveTask(user, taskPart)
  } catch (error) {
    if (isNotFound(error)) return
    throw error
  }
  if (!(await isCreatableSpace(user, task))) return
  const latest = task.latestRevision
  if (latest && latest.state !== 'ready') {
    throw apiError('revisionNotReady', `task ${task.name} has no ready revision; its latest revision @${latest.number} is ${latest.state}`, {
      state: latest.state,
      allowed: ['ready'],
    })
  }
}

import { randomUUID } from 'node:crypto'
import type { TaskSourceKind } from '#shared/utils/enums'
import type { GitSourceDoc, RevisionPointerDoc, RevisionDoc, TaskDoc } from '../../types/documents'
import { type ApiError, apiError } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { useCollections } from '../../utils/mongo'
import type { WorkspaceSummary } from '../helpers/types'

// Persistence of `tasks` (docs/data-model.md §4.1): creation with the unique (spaceId, name) index (names are unique
// per space), the workspace cache every helper summary refreshes, and the revision pointers.

export interface NewTaskInput {
  /** the creator */
  userId: string
  /** the space the task lives in (docs/data-model.md §2.2) */
  spaceId: string
  groupId: string | null
  name: string
  language: string
  description?: string | null
  source: { kind: TaskSourceKind; template?: string; git?: GitSourceDoc }
}

export function newTaskDoc(input: NewTaskInput, now = new Date()): TaskDoc {
  return {
    _id: randomUUID(),
    userId: input.userId,
    spaceId: input.spaceId,
    groupId: input.groupId,
    name: input.name,
    language: input.language,
    description: input.description ?? null,
    source: input.source,
    workspace: { packSha256: null, fileCount: 0, bytes: 0, checkedAt: null, lastSyncSha256: null },
    revisionSeq: 0,
    latestRevision: null,
    latestReadyRevision: null,
    privileged: false,
    deletingAt: null,
    moving: null,
    createdAt: now,
    updatedAt: now,
  }
}

/** The 409 while a move of the task is in progress (moveTask); `details` like the script's (assertScriptNotMoving). */
export function taskMovingError(name: string): ApiError {
  return apiError('invalidState', `task ${name} is being moved; retry when the move finished`, { state: 'moving', allowed: ['idle'] })
}

/**
 * 409 invalidState while a move of the task is in progress: file writes and deletes, git pulls and further moves wait
 * until the move finished (or the tasks GC settled a stale one), instead of failing in the old space's folder.
 */
export function assertTaskNotMoving(task: Pick<TaskDoc, 'name' | 'moving'>): void {
  if (task.moving) throw taskMovingError(task.name)
}

function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

/** Where a task name is taken, for messages: "in group team-a" or "in your personal space". */
export function spaceLabel(groupName: string | null | undefined): string {
  return groupName ? `in group ${groupName}` : 'in your personal space'
}

/**
 * Inserts a task; a name taken in its space (also by a task being deleted or moved in) is 409 alreadyExists.
 * `groupName` names a group space in the message.
 */
export async function insertTask(doc: TaskDoc, groupName?: string | null): Promise<TaskDoc> {
  try {
    await useCollections().tasks.insertOne(doc)
    return doc
  } catch (error) {
    if (isDuplicateKey(error)) throw apiError('alreadyExists', `a task named ${doc.name} already exists ${spaceLabel(doc.groupId ? groupName : null)}`)
    throw error
  }
}

/**
 * After an insert or a move into a group space: 404 'group not found' when the group is being deleted meanwhile; the
 * caller rolls back. deleteGroup marks the group before it counts the space's documents, so either its count sees the
 * new document or this check sees the mark.
 */
export async function assertLiveTargetSpace(doc: { groupId: string | null }): Promise<void> {
  if (doc.groupId !== null && !(await isLiveGroup(doc.groupId))) throw apiError('notFound', 'group not found')
}

/** The task of a space by name, including tasks being deleted (callers decide how to treat those). */
export async function findTaskByName(spaceId: string, name: string): Promise<TaskDoc | null> {
  return useCollections().tasks.findOne({ spaceId, name })
}

/**
 * True while a task named `name` is being moved out of the space (its document already lives in the target space, its
 * folder may not have moved yet): a new task of that name must not take over the folder (services/tasks/move.ts).
 */
export async function isMovingOut(spaceId: string, name: string): Promise<boolean> {
  return (await useCollections().tasks.findOne({ 'moving.from.spaceId': spaceId, name, moving: { $ne: null } }, { projection: { _id: 1 } })) !== null
}

export async function loadTask(taskId: string): Promise<TaskDoc | null> {
  return useCollections().tasks.findOne({ _id: taskId })
}

/**
 * Copies a helper summary into the workspace cache (null = the task folder does not exist). Upload, git import and
 * git pull also set `lastSyncSha256`; editor and file-route writes never do.
 */
export async function applyWorkspaceSummary(
  taskId: string,
  summary: WorkspaceSummary | null,
  options: { lastSyncSha256?: string | null; extra?: Record<string, unknown> } = {},
): Promise<TaskDoc | null> {
  const now = new Date()
  const set: Record<string, unknown> = {
    'workspace.packSha256': summary?.packSha256 ?? null,
    'workspace.fileCount': summary?.fileCount ?? 0,
    'workspace.bytes': summary?.bytes ?? 0,
    'workspace.checkedAt': now,
    updatedAt: now,
    ...options.extra,
  }
  if (options.lastSyncSha256 !== undefined) set['workspace.lastSyncSha256'] = options.lastSyncSha256
  return useCollections().tasks.findOneAndUpdate({ _id: taskId }, { $set: set }, { returnDocument: 'after' })
}

export function revisionPointer(revision: Pick<RevisionDoc, '_id' | 'number' | 'state' | 'source' | 'createdAt'>): RevisionPointerDoc {
  return { id: revision._id, number: revision.number, state: revision.state, packSha256: revision.source.packSha256, createdAt: revision.createdAt }
}

/** Allocates the next revision number atomically (`$inc` on `revisionSeq`); numbers are never reused. */
export async function allocateRevisionNumber(taskId: string): Promise<number> {
  const task = await useCollections().tasks.findOneAndUpdate(
    { _id: taskId, deletingAt: null },
    { $inc: { revisionSeq: 1 }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after', projection: { revisionSeq: 1 } },
  )
  if (!task) throw apiError('notFound', 'task not found')
  return task.revisionSeq
}

/** Points `latestRevision` at a revision unless a higher-numbered one is already there. */
export async function setLatestRevision(taskId: string, revision: RevisionDoc): Promise<void> {
  await useCollections().tasks.updateOne(
    { _id: taskId, $or: [{ latestRevision: null }, { 'latestRevision.number': { $lte: revision.number } }] },
    { $set: { latestRevision: revisionPointer(revision), updatedAt: new Date() } },
  )
}

/**
 * Records the final state of a revision on its task: the `latestRevision` pointer's state, and for a ready revision
 * `latestReadyRevision`, `privileged`, and the language and description of the manifest of every successful publish.
 */
export async function recordRevisionOutcome(revision: RevisionDoc): Promise<void> {
  const { tasks } = useCollections()
  const now = new Date()
  await tasks.updateOne(
    { _id: revision.taskId, 'latestRevision.id': revision._id },
    { $set: { 'latestRevision.state': revision.state, updatedAt: now } },
  )
  if (revision.state !== 'ready') return
  const manifest = revision.manifest ?? {}
  const set: Record<string, unknown> = {
    latestReadyRevision: revisionPointer(revision),
    privileged: revision.settingsDefaults?.privileged ?? revision.privileged,
    updatedAt: now,
  }
  if (typeof revision.language === 'string') set.language = revision.language
  if (typeof manifest.description === 'string') set.description = manifest.description
  else set.description = null
  await tasks.updateOne(
    { _id: revision.taskId, $or: [{ latestReadyRevision: null }, { 'latestReadyRevision.number': { $lte: revision.number } }] },
    { $set: set },
  )
}

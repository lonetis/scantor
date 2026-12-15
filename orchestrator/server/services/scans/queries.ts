import type { Filter } from 'mongodb'
import type { ListScanEventsQuery, ListScansQuery } from '#shared/schemas/scans'
import type { ItemList, Page } from '#shared/types/common'
import type { Event } from '#shared/types/events'
import type { Revision } from '#shared/types/revisions'
import type { Condition, Scan, ScanSummary } from '#shared/types/scans'
import { isUuid, QUALIFIED_NAME_SEPARATOR } from '#shared/utils/slug'
import type { EventDoc, ScanDoc } from '../../types/documents'
import { accessFilter, resolveTask, spacesOf } from '../../utils/authz'
import { apiError } from '../../utils/errors'
import { decodeCursor, encodeCursor, findPage, pageLimit } from '../../utils/pagination'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { isoDate } from '../../utils/serialize'
import { loadGroupRefs } from '../groups/refs'
import { toApiRevision } from '../revisions/mappers'
import { sortConditions } from './conditions'
import { type ScanContext, toApiCondition, toApiScan, toScanSummary } from './mappers'
import { loadAllocationNodeNames } from './node-allocations'
import { workerStateCounts } from './workers'

// Read side of the scans tag (docs/api.md §4.13): listScans, the Scan representation, conditions and events.

/** `listScans` hides `deleting`/`deleted` scans unless the state filter names them. */
export const LISTED_BY_DEFAULT = ['creating', 'running', 'paused', 'completed', 'failed', 'cancelled'] as const

/**
 * `?task` of listScans: a task id; a qualified name `<group>/<name>` resolved to that group task's id (404 for an
 * unknown task or a group the caller cannot see); a bare name matches `task.name` in the listed spaces (scans of a
 * deleted task included).
 */
async function taskClause(principal: UserPrincipal, task: string): Promise<Filter<ScanDoc>> {
  if (isUuid(task)) return { 'task.id': task.toLowerCase() }
  if (task.includes(QUALIFIED_NAME_SEPARATOR)) return { 'task.id': (await resolveTask(principal, task))._id }
  return { 'task.name': task }
}

/**
 * The filter of listScans: the spaces (accessFilter: every accessible space, or the one selected by `group`, `userId`
 * or `mine`), states (deleting and deleted hidden by default), task, and `q` as an escaped substring of the name.
 */
export async function listScansFilter(principal: UserPrincipal, query: ListScansQuery): Promise<Filter<ScanDoc>> {
  const access = await accessFilter(principal, { group: query.group, userId: query.userId, mine: query.mine })
  const clauses: Filter<ScanDoc>[] = [access]
  clauses.push({ state: { $in: query.state && query.state.length > 0 ? query.state : [...LISTED_BY_DEFAULT] } })
  if (query.task) clauses.push(await taskClause(principal, query.task))
  if (query.q) clauses.push({ name: { $regex: escapeRegex(query.q), $options: 'i' } })
  return { $and: clauses }
}

/** Whether `viewer` may learn the group of a space: its members and admins (no viewer: internal use, always). */
function canSeeGroup(viewer: UserPrincipal | undefined, groupId: string): boolean {
  return viewer === undefined || viewer.isAdmin || viewer.groupIds.includes(groupId)
}

/**
 * The context of the representations of `scans` (mappers.ts ScanContext): the current group of each scan's task and
 * the `{id, name}` of every group involved, in two batched queries. The task can be in another space than the scan,
 * one `viewer` (the caller) cannot access: its group then counts as unknown (the ref keeps the bare task name), so a
 * scan never discloses the name of a group the caller is not a member of (admins see every group). Without a viewer
 * (internal messages) every group qualifies.
 */
export async function loadScanContext(scans: readonly Pick<ScanDoc, 'groupId' | 'task'>[], viewer?: UserPrincipal): Promise<ScanContext> {
  const taskIds = [...new Set(scans.map((scan) => scan.task.id))]
  const tasks =
    taskIds.length === 0
      ? []
      : await useCollections()
          .tasks.find({ _id: { $in: taskIds } }, { projection: { _id: 1, groupId: 1 } })
          .toArray()
  const taskGroups = new Map<string, string | null>()
  for (const task of tasks) {
    const groupId = task.groupId ?? null
    taskGroups.set(task._id, groupId !== null && canSeeGroup(viewer, groupId) ? groupId : null)
  }
  const groups = await loadGroupRefs([...scans.map((scan) => scan.groupId), ...taskGroups.values()])
  return { groups, taskGroups }
}

export async function listScans(principal: UserPrincipal, query: ListScansQuery): Promise<Page<ScanSummary>> {
  const page = await findPage(useCollections().scans, await listScansFilter(principal, query), { limit: query.limit, cursor: query.cursor }, (scan) => scan)
  const context = await loadScanContext(page.items, principal)
  return { items: page.items.map((scan) => toScanSummary(scan, context)), nextCursor: page.nextCursor }
}

/**
 * The full `Scan` representation for `viewer` (with the worker summary, the space fields and the node allocations with
 * their node names, which every reader of the scan sees: members already see the nodes of the scan's workers).
 */
export async function scanRepresentation(scan: ScanDoc, viewer: UserPrincipal): Promise<Scan> {
  const [counts, context, nodeNames] = await Promise.all([workerStateCounts(scan._id), loadScanContext([scan], viewer), loadAllocationNodeNames(scan)])
  return toApiScan(scan, counts, context, nodeNames)
}

/**
 * getScanRevision: the revision the scan pinned at start, read through the scan (the caller can see the scan; the
 * task may live in another space). 404 when the revision was deleted. A revision outside the caller's spaces (the
 * task is in a space the caller cannot access; admins access every space) has `groupId`, `group` and `ownerId` null
 * and a bare `ref`, so it never discloses another space.
 */
export async function scanRevisionRepresentation(scan: Pick<ScanDoc, 'revision'>, viewer: UserPrincipal): Promise<Revision> {
  const revision = await useCollections().revisions.findOne({ _id: scan.revision.id })
  if (!revision) throw apiError('notFound', 'revision not found')
  if (viewer.isAdmin || spacesOf(viewer).includes(revision.spaceId)) return toApiRevision(revision, await loadGroupRefs([revision.groupId]))
  return { ...toApiRevision({ ...revision, groupId: null }, new Map()), groupId: null, group: null, ownerId: null }
}

/** Settled for `getScan?wait`: not creating or running (docs/api.md §1.9). */
export function scanSettled(scan: Pick<ScanDoc, 'state'>): boolean {
  return scan.state !== 'creating' && scan.state !== 'running'
}

export function scanConditions(scan: ScanDoc): ItemList<Condition> {
  return { items: sortConditions(scan.conditions).map(toApiCondition) }
}

// ── events ──────────────────────────────────────────────────────────────────

interface AtCursor {
  t: number
  i: string
}

function isAtCursor(value: unknown): value is AtCursor {
  const candidate = value as AtCursor | null
  return typeof candidate === 'object' && candidate !== null && Number.isSafeInteger(candidate.t) && typeof candidate.i === 'string' && candidate.i.length <= 128
}

export function toApiEvent(doc: EventDoc): Event {
  const event: Event = { id: doc._id, at: isoDate(doc.at), type: doc.type, level: doc.level, userId: doc.userId, message: doc.message }
  if (doc.scanId) event.scanId = doc.scanId
  if (doc.taskId) event.taskId = doc.taskId
  if (doc.revisionId) event.revisionId = doc.revisionId
  if (doc.scriptId) event.scriptId = doc.scriptId
  if (doc.scriptRunId) event.scriptRunId = doc.scriptRunId
  if (doc.workerId) event.workerId = doc.workerId
  if (doc.nodeId) event.nodeId = doc.nodeId
  if (doc.data) event.data = doc.data
  return event
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** listScanEvents: newest first (index {scanId: 1, at: -1}); `type` is exact or a prefix ending in a dot. */
export async function listScanEvents(scan: Pick<ScanDoc, '_id'>, query: ListScanEventsQuery): Promise<Page<Event>> {
  const { events } = useCollections()
  const limit = pageLimit(query.limit)
  const clauses: Filter<EventDoc>[] = [{ scanId: scan._id }]
  if (query.type) clauses.push({ type: query.type.endsWith('.') ? { $regex: `^${escapeRegex(query.type)}` } : query.type })
  if (query.cursor) {
    const cursor = decodeCursor(query.cursor, isAtCursor)
    const at = new Date(cursor.t)
    clauses.push({ $or: [{ at: { $lt: at } }, { at, _id: { $lt: cursor.i } }] })
  }
  const docs = await events.find({ $and: clauses }).sort({ at: -1, _id: -1 }).limit(limit + 1).toArray()
  const page = docs.slice(0, limit)
  const last = page.at(-1)
  return {
    items: page.map(toApiEvent),
    nextCursor: docs.length > limit && last ? encodeCursor({ t: last.at.getTime(), i: last._id } satisfies AtCursor) : null,
  }
}

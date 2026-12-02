import type { GroupRef, GroupUsage } from '#shared/types/groups'
import { formatQualifiedName, isUuid, isValidGroupName } from '#shared/utils/slug'
import { ApiError } from './errors'
import { plural } from './format'

// Groups and spaces in the UI (docs/ui.md §5, docs/data-model.md §2.2): the group filter of the lists, the space query
// of the pickers, qualified labels, the new-scan default and the texts of the move dialog. Pure functions; the data
// lives in composables/useGroups.ts.

/** Group filter values besides a group id: everything, the caller's personal space, the caller's spaces (admins). */
export const GROUP_FILTER_ALL = 'all'
export const GROUP_FILTER_PERSONAL = 'personal'
export const GROUP_FILTER_MINE = 'mine'

/** The space selector of a list query (docs/api.md §1.3): one group, one personal space, or the caller's spaces. */
export interface SpaceListQuery {
  group?: string
  userId?: string
  mine?: true
}

/** The space a resource lives in, as its representation carries it (`SpaceFields`). */
export interface SpaceOf {
  groupId: string | null
  ownerId: string | null
}

/**
 * The list query of a group filter value: `all` → every accessible space (no selector), `personal` → the caller's
 * personal space (`userId` = the caller), `mine` → the caller's personal space and groups, a group id → that group.
 */
export function groupFilterQuery(filter: string, callerId: string | null | undefined): SpaceListQuery {
  if (filter === GROUP_FILTER_ALL) return {}
  if (filter === GROUP_FILTER_MINE) return { mine: true }
  if (filter === GROUP_FILTER_PERSONAL) return callerId ? { userId: callerId } : {}
  return { group: filter }
}

/**
 * A `?group=` link value as a filter value: `personal`, `mine` and `all` as such, a group id, or a group name of
 * `groups` (mapped to its id). Anything else is null (the link is ignored).
 */
export function parseGroupFilter(value: unknown, groups: readonly GroupRef[]): string | null {
  const first = Array.isArray(value) ? value[0] : value
  if (typeof first !== 'string' || first === '') return null
  if ([GROUP_FILTER_ALL, GROUP_FILTER_PERSONAL, GROUP_FILTER_MINE].includes(first)) return first
  if (isUuid(first)) return first.toLowerCase()
  if (!isValidGroupName(first)) return null
  return groups.find((group) => group.name === first)?.id ?? null
}

/**
 * A filter value that is still meaningful for the caller: a group id the caller no longer belongs to (or that was
 * deleted) and `mine` for a non-admin fall back to `all`, so a remembered filter never lists nothing forever.
 */
export function sanitizeGroupFilter(value: unknown, context: { groups: readonly Pick<GroupRef, 'id'>[]; isAdmin: boolean }): string {
  if (value === GROUP_FILTER_ALL || value === GROUP_FILTER_PERSONAL) return value
  if (value === GROUP_FILTER_MINE) return context.isAdmin ? value : GROUP_FILTER_ALL
  if (typeof value === 'string' && context.groups.some((group) => group.id === value)) return value
  return GROUP_FILTER_ALL
}

/**
 * The GroupSelect value of a create form's `?group=` link: the id of one of the caller's `groups`, named by id or
 * name, else null (the caller's personal space; also for `personal`, `mine`, `all` and a group the caller cannot bind
 * to). Until the groups are `loaded` (a cold load renders before them), an id is taken as is and a group name is
 * undefined: not resolvable yet.
 */
export function linkedGroupChoice(value: unknown, groups: readonly Pick<GroupRef, 'id' | 'name'>[], loaded: boolean): string | null | undefined {
  const filter = parseGroupFilter(value, groups)
  if (filter !== null && [GROUP_FILTER_ALL, GROUP_FILTER_PERSONAL, GROUP_FILTER_MINE].includes(filter)) return null
  if (loaded) return filter !== null && groups.some((group) => group.id === filter) ? filter : null
  if (filter !== null) return filter
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' && isValidGroupName(first) ? undefined : null
}

/** The space selector that lists the resources of one space: a group, or a personal space by its owner. */
export function spaceQuery(space: SpaceOf): { group?: string; userId?: string } {
  if (space.groupId) return { group: space.groupId }
  return space.ownerId ? { userId: space.ownerId } : {}
}

/**
 * The owner of `space` when it is another user's personal space, else null (a group, the caller's own personal space,
 * or an unknown caller). Admins open such resources, but nothing lands there for them: a create into "personal" means
 * the caller's own space, and a scan can be started only in the caller's personal space or a group.
 */
export function foreignPersonalOwner(space: SpaceOf | null | undefined, callerId: string | null | undefined): string | null {
  if (!space || space.groupId || !space.ownerId || !callerId) return null
  return space.ownerId === callerId ? null : space.ownerId
}

/**
 * The space query of a reference picker (listUploads, listCredentials) for a resource in `space` (null: the caller's
 * personal space): its group, another user's personal space by its owner (admins), else none (the caller's personal
 * space). These are exactly the uploads and credentials the server accepts for that resource.
 */
export function referenceQuery(space: SpaceOf | null | undefined, callerId: string | null | undefined): { group?: string; userId?: string } {
  if (space?.groupId) return { group: space.groupId }
  const owner = foreignPersonalOwner(space, callerId)
  return owner ? { userId: owner } : {}
}

/** "this group", "your personal space" or "the owner's personal space": where the references of a picker come from. */
export function referenceSpaceText(space: SpaceOf | null | undefined, callerId: string | null | undefined): string {
  if (space?.groupId) return 'this group'
  return foreignPersonalOwner(space, callerId) ? 'the owner’s personal space' : 'your personal space'
}

/** True when a resource lives in `space` (the space picker of a script run accepts only scans of its space). */
export function inSpace(resource: SpaceOf, space: SpaceOf): boolean {
  return space.groupId ? resource.groupId === space.groupId : resource.groupId === null && resource.ownerId === space.ownerId
}

/** `team-a/echo` for a resource of a group, `echo` for a personal one: names repeat across spaces. */
export function qualifiedLabel(resource: { name: string; group?: GroupRef | null }): string {
  return formatQualifiedName(resource.group?.name ?? null, resource.name)
}

/**
 * The editor page opening a task's or script's folder (docs/ui.md §5.10): `?task=<name>` or `?script=<name>`, plus
 * `&group=<group name>` for a group's folder (mounted at /home/coder/groups/<group name>).
 */
export function editorLink(kind: 'task' | 'script', resource: { name: string; group?: GroupRef | null }): string {
  const params = new URLSearchParams({ [kind]: resource.name })
  if (resource.group) params.set('group', resource.group.name)
  return `/editor?${params.toString()}`
}

/** The list of one kind filtered to a space: the target of a group badge. */
export function groupListLink(kind: 'tasks' | 'scripts' | 'scans' | 'credentials', groupId: string | null): string {
  const base = kind === 'credentials' ? '/account/credentials' : `/${kind}`
  return `${base}?group=${groupId ?? GROUP_FILTER_PERSONAL}`
}

/** The group a new scan of `revision` lands in by default (docs/ui.md §5.12): the revision's group, else personal. */
export function defaultScanGroup(revision: SpaceOf): string | null {
  return revision.groupId ?? null
}

/**
 * Why a scan of `revision` cannot be started, or null. startScan accepts only revisions of tasks in a space the caller
 * can create in (docs/api.md §1.3): the caller's personal space or a group (admins: any group), never another user's
 * personal space, also for admins, who list and open those tasks.
 */
export function scanStartProblem(revision: SpaceOf, callerId: string | null | undefined): string | null {
  if (!foreignPersonalOwner(revision, callerId)) return null
  return 'This task is in another user’s personal space. Scans start only on tasks of your personal space or of a group.'
}

// ── move ─────────────────────────────────────────────────────────────────────

export type MoveKind = 'task' | 'script' | 'scan' | 'credential'

const MOVE_COLLECTIONS: Record<MoveKind, string> = { task: 'tasks', script: 'scripts', scan: 'scans', credential: 'credentials' }

/** `POST /api/<kind>s/<id>/move` (moveTask, moveScript, moveScan, moveCredential); always by id. */
export function movePath(kind: MoveKind, id: string): string {
  return `/api/${MOVE_COLLECTIONS[kind]}/${encodeURIComponent(id)}/move`
}

/** What a move takes along and who loses access, per kind (docs/ui.md §5.25). */
export function moveNotice(kind: MoveKind): string {
  switch (kind) {
    case 'task':
      return 'The task folder moves to the target workspace with its revisions, test runs and bundles. Members of the current space lose access; open editors show the folder after a restart. Scans of the task keep their space.'
    case 'script':
      return 'The script folder moves to the target workspace with its runs. Members of the current space lose access; open editors show the folder after a restart. Scripts read only scans of their own space.'
    case 'scan':
      return 'The scan moves with its analyses, workers, exports and events. Members of the current space lose access; the task keeps its space.'
    case 'credential':
      return 'Only tasks of the target space can pull with the credential: the move is refused while a task of another space uses it. Its token stays write-only.'
  }
}

/** The target of a move or create for a toast or an error: a group name or the caller's personal space. */
export function spaceLabel(groupId: string | null, groups: readonly GroupRef[]): string {
  if (!groupId) return 'your personal space'
  return groups.find((group) => group.id === groupId)?.name ?? 'the group'
}

/** True when moving `resource` to `target` (a group id or null for the caller's personal space) changes nothing. */
export function isCurrentSpace(resource: SpaceOf, target: string | null, callerId: string | null | undefined): boolean {
  if (target) return resource.groupId === target
  return resource.groupId === null && resource.ownerId === callerId
}

/** The inline message of a failed move. */
export function moveErrorMessage(kind: MoveKind, name: string, target: string, error: ApiError): string {
  if (error.code === 'alreadyExists') return `A ${kind} named ${name} already exists in ${target}. ${error.message}`
  if (error.code === 'notFound') return `The ${kind} or the target group was not found: it was deleted, or you lost access.`
  return error.message
}

// ── groups ───────────────────────────────────────────────────────────────────

/** The name prefix listGroups accepts as `q`, or null: lowercase letters, digits and hyphens. */
export function groupSearchQuery(text: string): string | null {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 64)
  return cleaned === '' ? null : cleaned
}

const USAGE_KINDS: [keyof GroupUsage, string][] = [
  ['tasks', 'task'],
  ['scripts', 'script'],
  ['scans', 'scan'],
  ['uploads', 'upload'],
  ['credentials', 'credential'],
]

/** "2 tasks, 1 scan" of a group's usage (or the details of a 409 groupInUse); null when it holds nothing. */
export function groupUsageText(usage: Partial<Record<keyof GroupUsage, unknown>> | null | undefined): string | null {
  if (!usage) return null
  const parts = USAGE_KINDS.flatMap(([key, singular]) => {
    const count = usage[key]
    return typeof count === 'number' && count > 0 ? [plural(count, singular)] : []
  })
  return parts.length > 0 ? parts.join(', ') : null
}

/** True while a group still holds resources (delete answers 409 groupInUse). */
export function groupInUse(usage: GroupUsage | null | undefined): boolean {
  return groupUsageText(usage) !== null
}

/**
 * The delete action of a group on the admin pages (docs/ui.md §5.25). A group marked for deletion offers "Resume
 * deletion", always enabled: deleteGroup answers with its running groupDelete job, resumes a deletion whose request
 * ended before it created the job, or clears the mark with 409 groupInUse while the group still holds resources. Any
 * other group offers "Delete group", disabled while its usage (only the group page knows it) shows resources.
 */
export function groupDeleteAction(group: { deleting: boolean; usage?: GroupUsage | null }): { label: string; resume: boolean; disabled: boolean } {
  if (group.deleting) return { label: 'Resume deletion', resume: true, disabled: false }
  return { label: 'Delete group', resume: false, disabled: groupInUse(group.usage) }
}

/** The confirmation of "Resume deletion": the deletion was confirmed already, so no name to type. */
export function resumeGroupDeletionConfirm(name: string): { title: string; description: string; confirmLabel: string } {
  return {
    title: `Resume deleting group ${name}`,
    description:
      'The group is marked for deletion: its members have no access. If its deletion stopped before it finished, this resumes it: an empty group is deleted, and a group that still holds resources is unmarked, so its members regain access.',
    confirmLabel: 'Resume deletion',
  }
}

/** A not-found error of the client itself (a qualified name that matched no task of the group). */
export function notFoundError(message: string): ApiError {
  return new ApiError({ status: 404, code: 'notFound', message })
}

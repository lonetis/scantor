import type { H3Event } from 'h3'
import type { Collection, Document, Filter } from 'mongodb'
import { SCRIPT_RUN_MAX_SCANS } from '#shared/schemas/scripts'
import { REFERENCE_SELECTOR_MESSAGE, SPACE_SELECTOR_MESSAGE } from '#shared/schemas/groups'
import { isUuid, isValidGroupName, parseQualifiedName } from '#shared/utils/slug'
import type { ScanState, WorkerRole } from '#shared/utils/enums'
import type { AnalysisDoc, GroupDoc, RevisionDoc, ScanDoc, ScriptDoc, ScriptRunDoc, TaskDoc } from '../types/documents'
import { apiError, validationError } from './errors'
import { useCollections } from './mongo'
import type {
  NodePrincipal,
  Principal,
  RegistryPrincipal,
  ScriptRunPrincipal,
  SetupPrincipal,
  ToolsPrincipal,
  UserPrincipal,
  WorkerPrincipal,
} from './principal'

// Ownership helpers (docs/auth.md §9). Route handlers never inspect `event.context.principal` directly. Every task,
// script, scan, upload and credential lives in a space (docs/data-model.md §2.2): the personal space of one user
// (`spaceId` = the user id, `groupId` null) or a group space (`spaceId` = `groupId` = the group id). "Owner" means the
// space: a user accesses their personal space and the groups they are a member of (`spacesOf`, memberships read
// fresh per request); admins (effective admin power) access every space. Order of checks: authenticate (401), then
// visibility (404), then operation permission (403). A resource of a space the caller cannot access is 404
// `notFound`, never 403, and so is a group the caller is not a member of. References inside a create body must lie in
// the target space of the new resource (`spaceRef`), never "anything the caller can see". Request objects are never
// placed into MongoDB filters: ids and names are validated before use.

function principalOf(event: H3Event): Principal | null {
  return (event.context.principal as Principal | null | undefined) ?? null
}

export function requireUser(event: H3Event, options: { editorKey?: boolean } = {}): UserPrincipal {
  const principal = principalOf(event)
  if (!principal || principal.kind !== 'user') throw apiError('unauthorized', 'authentication required')
  if (options.editorKey === false && principal.apiKey?.configId === 'editor') {
    throw apiError('forbidden', 'the editor API key cannot be used for this operation')
  }
  return principal
}

export function requireAdmin(event: H3Event): UserPrincipal {
  const principal = requireUser(event)
  if (!principal.isAdmin) throw apiError('adminRequired', 'this operation requires an admin')
  return principal
}

export function requireSession(event: H3Event): UserPrincipal {
  const principal = requireUser(event)
  if (principal.via !== 'session') throw apiError('sessionRequired', 'this operation requires a browser session')
  return principal
}

export function requireNode(event: H3Event): NodePrincipal {
  const principal = principalOf(event)
  if (!principal || principal.kind !== 'node') throw apiError('unauthorized', 'node token required')
  return principal
}

export function requireWorker(event: H3Event, options: { role?: WorkerRole } = {}): WorkerPrincipal {
  const principal = principalOf(event)
  if (!principal || principal.kind !== 'worker') throw apiError('unauthorized', 'worker token required')
  if (options.role && principal.worker.role !== options.role) {
    throw apiError('forbidden', `this operation requires the ${options.role} role`)
  }
  return principal
}

/** For scheduler routes: 409 staleEpoch when the request's epoch is not the scan's current one. */
export function assertCurrentEpoch(requestEpoch: number, currentEpoch: number): void {
  if (requestEpoch !== currentEpoch) {
    throw apiError('staleEpoch', `scheduler epoch ${requestEpoch} was superseded`, { currentEpoch })
  }
}

export function requireTools(event: H3Event): ToolsPrincipal {
  const principal = principalOf(event)
  if (!principal || principal.kind !== 'tools') throw apiError('unauthorized', 'tools cookie required')
  return principal
}

export function requireSetup(event: H3Event): SetupPrincipal {
  const principal = principalOf(event)
  if (!principal || principal.kind !== 'setup') throw apiError('setupTokenInvalid', 'setup token required')
  return principal
}

export function requireScriptRun(event: H3Event): ScriptRunPrincipal {
  const principal = principalOf(event)
  if (!principal || principal.kind !== 'scriptRun') throw apiError('unauthorized', 'script-run token required')
  return principal
}

export function requireRegistryCredential(event: H3Event): RegistryPrincipal | NodePrincipal {
  const principal = principalOf(event)
  if (!principal || (principal.kind !== 'registry' && principal.kind !== 'node')) throw apiError('unauthorized', 'registry credential required')
  return principal
}

// ── spaces and groups ───────────────────────────────────────────────────────

/** The space fields of a document or a create target (docs/data-model.md §2.2). */
export interface Space {
  spaceId: string
  groupId: string | null
}

/** The space a create or a move lands in; `group` is the group document of a group space. */
export interface TargetSpace extends Space {
  group?: GroupDoc
}

/** The spaces a user can access: the personal space and every live group the user is a member of (fresh). */
export function spacesOf(principal: UserPrincipal): string[] {
  return [principal.user.id, ...principal.groupIds]
}

export interface ResolveGroupOptions {
  /**
   * Admins also resolve a group that is being deleted (`getGroup` shows it, `deleteGroup` resumes its deletion). It
   * never applies to anyone else, and never to creates, moves, lists or qualified names: nothing lands in or reads from
   * a group that is being deleted.
   */
  includeDeleting?: boolean
}

/** The group `ref` (an id or a name) when it is live and the caller is a member or an admin, else null. */
async function accessibleGroup(principal: UserPrincipal, ref: string, options: ResolveGroupOptions = {}): Promise<GroupDoc | null> {
  let filter: Filter<GroupDoc>
  if (isUuid(ref)) filter = { _id: ref.toLowerCase() }
  else if (isValidGroupName(ref)) filter = { name: ref }
  else return null
  if (!(options.includeDeleting === true && principal.isAdmin)) filter.deletingAt = null
  const group = await useCollections().groups.findOne(filter)
  if (!group) return null
  // the request's own membership snapshot (spacesOf), so every check of one request agrees
  return principal.isAdmin || principal.groupIds.includes(group._id) ? group : null
}

/**
 * `{group}` (an id or a name): a live group the caller is a member of, any live group for admins (with
 * `includeDeleting`, admins also reach a group that is being deleted); anything else (unknown, being deleted, another
 * group) is the same 404.
 */
export async function resolveGroup(principal: UserPrincipal, ref: string, options: ResolveGroupOptions = {}): Promise<GroupDoc> {
  const group = await accessibleGroup(principal, ref, options)
  if (!group) throw apiError('notFound', 'group not found')
  return group
}

/**
 * Where a create or a move lands: omitted or null is the caller's personal space (admins too), a group (id or name)
 * must be one the caller is a member of (admins: any live group), else 404.
 */
export async function resolveTargetSpace(principal: UserPrincipal, group: string | null | undefined): Promise<TargetSpace> {
  if (group === undefined || group === null) return { spaceId: principal.user.id, groupId: null }
  const doc = await resolveGroup(principal, group)
  return { spaceId: doc._id, groupId: doc._id, group: doc }
}

/** The space selectors of a list query (shared/schemas/groups.ts `spaceListQueryShape`); at most one of them. */
export interface SpaceSelector {
  /** a group id or name: that group space */
  group?: string
  /** that user's personal space (non-admins: only their own id) */
  userId?: string
  /** the caller's personal space and groups (meaningful for admins) */
  mine?: boolean
}

export type AccessFilter = { spaceId?: string | { $in: string[] }; groupId?: null }

/**
 * The space filter of a list operation. Users: every space they can access, or one of them (`userId` = their own id:
 * the personal space; `group`: a group they are a member of, else 404; another user's id: 403 adminRequired).
 * Admins: everything, or the selected space (any user's personal space, any group, or `mine`). A `userId` that is not
 * a uuid is 400 validationFailed (the route schemas refuse it first; this keeps it out of the filter regardless).
 * Callers always `await` the result and never cast it: a filter that is a pending Promise matches every document.
 */
export async function accessFilter(principal: UserPrincipal, selector: SpaceSelector = {}): Promise<AccessFilter> {
  const selected = [selector.group !== undefined, selector.userId !== undefined, selector.mine === true].filter(Boolean).length
  if (selected > 1) throw validationError([{ path: 'group', message: SPACE_SELECTOR_MESSAGE }], SPACE_SELECTOR_MESSAGE)
  if (selector.group !== undefined) return { spaceId: (await resolveGroup(principal, selector.group))._id }
  if (selector.userId !== undefined) return { spaceId: selectedPersonalSpace(principal, selector.userId), groupId: null }
  if (principal.isAdmin && selector.mine !== true) return {}
  return { spaceId: { $in: spacesOf(principal) } }
}

/**
 * The personal space a `userId` selector names: any user's for admins, only the caller's own for users (else 403
 * adminRequired). A `userId` that is not a uuid is 400 validationFailed (the route schemas refuse it first; this keeps
 * it out of the filter regardless).
 */
function selectedPersonalSpace(principal: UserPrincipal, userId: unknown): string {
  if (typeof userId !== 'string' || !isUuid(userId)) throw validationError([{ path: 'userId', message: 'must be a user id (uuid)' }])
  const id = userId.toLowerCase()
  if (!principal.isAdmin && id !== principal.user.id) throw apiError('adminRequired', "only admins may list other users' resources")
  return id
}

/** The space selectors of the reference lists (shared/schemas/groups.ts `referenceListQueryShape`); at most one. */
export interface ReferenceSelector {
  /** a group id or name: that group space */
  group?: string | null
  /** that user's personal space (non-admins: only their own id) */
  userId?: string
}

/**
 * The filter of the reference lists `listCredentials` and `listUploads` (docs/api.md §1.3): the items of ONE space,
 * which are exactly what `spaceRef` accepts for a resource of that space. Default: the caller's personal space (admins
 * too); `group`: a group the caller is a member of (admins: any group), else 404; `userId`: that user's personal space,
 * for admins who pick the references of another user's task (users: only their own id, else 403 adminRequired). Only
 * the listing reaches another user's space: creates still land where `resolveTargetSpace` puts them.
 */
export async function referenceFilter(principal: UserPrincipal, selector: ReferenceSelector = {}): Promise<{ spaceId: string }> {
  const { group, userId } = selector
  if (userId !== undefined) {
    if (group !== undefined && group !== null) {
      throw validationError([{ path: 'group', message: REFERENCE_SELECTOR_MESSAGE }], REFERENCE_SELECTOR_MESSAGE)
    }
    return { spaceId: selectedPersonalSpace(principal, userId) }
  }
  return { spaceId: (await resolveTargetSpace(principal, group)).spaceId }
}

export interface LoadOwnedOptions<T> {
  /** extra visibility rule (for example: tasks being deleted are invisible) */
  visible?: (doc: T) => boolean
  /** name used in the 404 message */
  what?: string
  /** a projection of the read, to leave out large fields the caller never uses (for example an export's parts) */
  projection?: Document
}

/**
 * Loads one document of an accessible space with a single query: `{_id}` for admins, `{_id, spaceId ∈ spacesOf}` for
 * users. A malformed id, a missing document, a document of another space or an invisible document are all 404.
 */
export async function loadOwned<T extends Document & { _id: string; spaceId: string | null }>(
  collection: Collection<T>,
  id: string,
  principal: UserPrincipal,
  options: LoadOwnedOptions<T> = {},
): Promise<T> {
  const what = options.what ?? 'resource'
  if (!isUuid(id)) throw apiError('notFound', `${what} not found`)
  const filter = (principal.isAdmin ? { _id: id } : { _id: id, spaceId: { $in: spacesOf(principal) } }) as Filter<T>
  const doc = (await (options.projection ? collection.findOne(filter, { projection: options.projection }) : collection.findOne(filter))) as T | null
  if (!doc || (options.visible && !options.visible(doc))) throw apiError('notFound', `${what} not found`)
  return doc
}

/**
 * A reference inside a create body (upload, credential, …): a document of the target space of the resource being
 * created, never "anything the caller can see" and never by admin power; anything else is 404.
 */
export async function spaceRef<T extends Document & { _id: string; spaceId: string }>(
  collection: Collection<T>,
  id: string,
  targetSpaceId: string,
  what = 'resource',
): Promise<T> {
  if (!isUuid(id)) throw apiError('notFound', `${what} not found`)
  const doc = (await collection.findOne({ _id: id.toLowerCase(), spaceId: targetSpaceId } as Filter<T>)) as T | null
  if (!doc) throw apiError('notFound', `${what} not found`)
  return doc
}

/**
 * A task or script by name: `<group>/<name>` in a group the caller is a member of (admins: any group), a bare name in
 * the caller's personal space only (admins too; they address other spaces by id or qualified name). A group the caller
 * cannot see gives the same 404 as an unknown name.
 */
async function findByName<T extends TaskDoc | ScriptDoc>(collection: Collection<T>, principal: UserPrincipal, ref: string, what: string): Promise<T> {
  const parsed = parseQualifiedName(ref)
  if (!parsed) throw apiError('notFound', `${what} not found`)
  let spaceId = principal.user.id
  if (parsed.group !== undefined) {
    const group = await accessibleGroup(principal, parsed.group)
    if (!group) throw apiError('notFound', `${what} not found`)
    spaceId = group._id
  }
  const doc = (await collection.findOne({ spaceId, name: parsed.name, deletingAt: null } as Filter<T>)) as T | null
  if (!doc) throw apiError('notFound', `${what} not found`)
  return doc
}

const taskVisible = (task: TaskDoc) => !task.deletingAt

/**
 * `{task}`: a task id (any accessible space), `<group>/<name>` (a group's task) or a bare name (the caller's personal
 * space only, admins included). Tasks being deleted are invisible.
 */
export async function resolveTask(principal: UserPrincipal, ref: string): Promise<TaskDoc> {
  const { tasks } = useCollections()
  if (isUuid(ref)) return loadOwned(tasks, ref.toLowerCase(), principal, { visible: taskVisible, what: 'task' })
  return findByName(tasks, principal, ref, 'task')
}

async function latestReadyRevision(task: TaskDoc): Promise<RevisionDoc> {
  const { revisions } = useCollections()
  const revision = await revisions.findOne({ taskId: task._id, state: 'ready' }, { sort: { number: -1 } })
  if (!revision) throw apiError('notFound', `task ${task.name} has no ready revision`)
  return revision
}

/** `{revision}` of a task: a number, `latest` (highest-numbered ready revision) or a revision id. */
export async function resolveTaskRevision(task: TaskDoc, ref: string): Promise<RevisionDoc> {
  const { revisions } = useCollections()
  if (ref === 'latest') return latestReadyRevision(task)
  if (/^\d{1,9}$/.test(ref)) {
    const revision = await revisions.findOne({ taskId: task._id, number: Number(ref) })
    if (!revision) throw apiError('notFound', 'revision not found')
    return revision
  }
  if (isUuid(ref)) {
    const revision = await revisions.findOne({ _id: ref.toLowerCase(), taskId: task._id })
    if (!revision) throw apiError('notFound', 'revision not found')
    return revision
  }
  throw apiError('notFound', 'revision not found')
}

/**
 * A revision reference (body field `revision`, CLI, MCP): `<task>@<N>`, `<task>@latest`, `<task>` (= latest) or a
 * revision id, where `<task>` may be qualified (`team-a/echo@3`, split at the last `@`); a bare uuid is tried as a
 * revision id of an accessible space first, then as a task id (`@latest`).
 *
 * This is visibility only: an admin's bare revision id (or task id) resolves a revision of ANY space, also of another
 * user's personal space. A caller that creates something referencing the revision (startScan) must also check that the
 * revision's task is in a space the caller may create in, as services/revisions/resolve.ts does (isCreatableSpace).
 */
export async function resolveRevisionRef(principal: UserPrincipal, ref: string): Promise<RevisionDoc> {
  const { revisions } = useCollections()
  const at = ref.lastIndexOf('@')
  if (at > 0) {
    const task = await resolveTask(principal, ref.slice(0, at))
    return resolveTaskRevision(task, ref.slice(at + 1))
  }
  if (isUuid(ref)) {
    const id = ref.toLowerCase()
    const revision = await revisions.findOne(principal.isAdmin ? { _id: id } : { _id: id, spaceId: { $in: spacesOf(principal) } })
    if (revision) return revision
  }
  const task = await resolveTask(principal, ref)
  return latestReadyRevision(task)
}

export async function loadOwnedScan(principal: UserPrincipal, scanId: string): Promise<ScanDoc> {
  return loadOwned(useCollections().scans, scanId.toLowerCase(), principal, { what: 'scan' })
}

// ── scripts and script runs (docs/scripts.md) ──────────────────────────────

const scriptVisible = (script: ScriptDoc) => !script.deletingAt

/**
 * `{script}`: a script id (any accessible space), `<group>/<name>` (a group's script) or a bare name (the caller's
 * personal space only, admins included). Scripts being deleted are invisible. Names follow the task name rules.
 */
export async function resolveScript(principal: UserPrincipal, ref: string): Promise<ScriptDoc> {
  const { scripts } = useCollections()
  if (isUuid(ref)) return loadOwned(scripts, ref.toLowerCase(), principal, { visible: scriptVisible, what: 'script' })
  return findByName(scripts, principal, ref, 'script')
}

/** `{scriptRunId}`: a run lives in its script's space; members of that space and admins see it. */
export async function loadOwnedScriptRun(principal: UserPrincipal, scriptRunId: string): Promise<ScriptRunDoc> {
  return loadOwned(useCollections().scriptRuns, scriptRunId.toLowerCase(), principal, { what: 'script run' })
}

const LIVE_SCAN_STATES: { $nin: ScanState[] } = { $nin: ['deleting', 'deleted'] }

/**
 * The scans a script run of `script` may read (start and restart): the ids deduplicated in request order, each one a
 * scan of the script's space that is not being deleted, else 404. There is no admin bypass: the space is the script's,
 * never the caller's admin power (so this is not loadOwnedScan).
 */
export async function loadScansForScriptRun(script: Pick<ScriptDoc, 'spaceId'>, scanIds: readonly string[]): Promise<ScanDoc[]> {
  const ids = [...new Set(scanIds.map((id) => id.toLowerCase()))]
  if (ids.length === 0 || ids.length > SCRIPT_RUN_MAX_SCANS || !ids.every(isUuid)) throw apiError('notFound', 'scan not found')
  const found = await useCollections()
    .scans.find({ _id: { $in: ids }, spaceId: script.spaceId, state: LIVE_SCAN_STATES })
    .toArray()
  const byId = new Map(found.map((scan) => [scan._id, scan]))
  const missing = ids.find((id) => !byId.has(id))
  if (missing) throw apiError('notFound', `scan ${missing} not found`)
  return ids.map((id) => byId.get(id)!)
}

/**
 * A scan read by a script-run container: one of the run's scans, still in the run's space (a scan moved away is 404
 * from then on) and not being deleted, else 404. Every script runtime route that touches a scan goes through this check.
 */
export async function loadRunScan(principal: ScriptRunPrincipal, scanId: string): Promise<ScanDoc> {
  const id = scanId.toLowerCase()
  if (!isUuid(id) || !principal.scriptRun.scanIds.includes(id)) throw apiError('notFound', 'scan not found')
  const scan = await useCollections().scans.findOne({ _id: id, spaceId: principal.scriptRun.spaceId, state: LIVE_SCAN_STATES })
  if (!scan) throw apiError('notFound', 'scan not found')
  return scan
}

const ANALYSIS_ID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})-(\d{1,16})$/

/** `<scanId>-<seq>` split into the scan id and the seq, or 404. */
function parseAnalysisId(analysisId: string): { scanId: string; seq: number } {
  const match = ANALYSIS_ID.exec(analysisId)
  const seq = Number(match?.[2])
  if (!match || !Number.isSafeInteger(seq)) throw apiError('notFound', 'analysis not found')
  return { scanId: match[1]!, seq }
}

async function analysisOf(scan: ScanDoc, seq: number): Promise<AnalysisDoc> {
  const analysis = await useCollections().analyses.findOne({ _id: `${scan._id}-${seq}`, scanId: scan._id })
  if (!analysis) throw apiError('notFound', 'analysis not found')
  return analysis
}

/** `<scanId>-<seq>`: loads the accessible scan first, then the analysis of that scan. */
export async function loadOwnedAnalysis(principal: UserPrincipal, analysisId: string): Promise<{ scan: ScanDoc; analysis: AnalysisDoc }> {
  const { scanId, seq } = parseAnalysisId(analysisId)
  const scan = await loadOwnedScan(principal, scanId)
  return { scan, analysis: await analysisOf(scan, seq) }
}

/** `<scanId>-<seq>` read by a script-run container: the scan passes loadRunScan first, then the analysis of that scan. */
export async function loadRunAnalysis(principal: ScriptRunPrincipal, analysisId: string): Promise<{ scan: ScanDoc; analysis: AnalysisDoc }> {
  const { scanId, seq } = parseAnalysisId(analysisId)
  const scan = await loadRunScan(principal, scanId)
  return { scan, analysis: await analysisOf(scan, seq) }
}

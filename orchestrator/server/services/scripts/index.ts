import type { Filter } from 'mongodb'
import type { CreateScriptBody, ListScriptsQuery } from '#shared/schemas/scripts'
import type { JobRef, Page } from '#shared/types/common'
import type { Script } from '#shared/types/scripts'
import type { ScriptDoc, ScriptRunDoc } from '../../types/documents'
import { accessFilter, resolveTargetSpace } from '../../utils/authz'
import { apiError } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { createJob } from '../../utils/jobs'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { findPage } from '../../utils/pagination'
import type { UserPrincipal } from '../../utils/principal'
import { loadGroupRefs } from '../groups/refs'
import { helperTarget } from '../helpers/space'
import { scaffold } from '../helpers/ops'
import { toJobRef } from '../jobs/mappers'
import { RECENT_RUNS_LIMIT, RUN_SUMMARY_PROJECTION, toApiScript } from './mappers'
import { applyScriptWorkspaceSummary, assertScriptNotMoving, defaultScriptLanguage, insertScript, newScriptDoc, removeUnusedScript } from './store'

// Scripts (docs/api.md tag `scripts`, docs/scripts.md): creation from the language's script scaffold into a space (the
// caller's personal space or a group), listing by space, the Script representation with its newest runs, and deletion
// (a `scriptDelete` job). Workspace content is only ever touched by helpers; the folder of a script is
// `.scripts/<name>/` in the workspace of its space (the helpers map the name and the space to it).

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The filter of listScripts: the spaces the caller may list (accessFilter with the query's space selector), scripts
 * being deleted hidden, `q` as an escaped substring. Scripts being moved stay listed.
 */
export async function listScriptsFilter(principal: UserPrincipal, query: ListScriptsQuery): Promise<Filter<ScriptDoc>> {
  const space = await accessFilter(principal, { group: query.group, userId: query.userId, mine: query.mine })
  const clauses: Filter<ScriptDoc>[] = [space, { deletingAt: null }]
  if (query.q) {
    const pattern = new RegExp(escapeRegex(query.q), 'i')
    clauses.push({ $or: [{ name: pattern }, { description: pattern }] })
  }
  return { $and: clauses }
}

/** Script representations of several documents with one group lookup (no `recentRuns`). */
export async function toApiScripts(docs: readonly ScriptDoc[]): Promise<Script[]> {
  const groups = await loadGroupRefs(docs.map((doc) => doc.groupId))
  return docs.map((doc) => toApiScript(doc, groups))
}

export async function listScripts(principal: UserPrincipal, query: ListScriptsQuery): Promise<Page<Script>> {
  const page = await findPage(useCollections().scripts, await listScriptsFilter(principal, query), { limit: query.limit, cursor: query.cursor }, (doc) => doc)
  return { ...page, items: await toApiScripts(page.items) }
}

/** The newest runs of a script, newest first, with the fields of a summary only. */
export async function recentScriptRuns(scriptId: string): Promise<ScriptRunDoc[]> {
  return useCollections()
    .scriptRuns.find({ scriptId }, { projection: RUN_SUMMARY_PROJECTION })
    .sort({ createdAt: -1, _id: -1 })
    .limit(RECENT_RUNS_LIMIT)
    .toArray()
}

/** One Script representation (uploads, moves): without `recentRuns` unless they are given. */
export async function scriptSummary(script: ScriptDoc, recentRuns?: ScriptRunDoc[]): Promise<Script> {
  return toApiScript(script, await loadGroupRefs([script.groupId]), recentRuns ? { recentRuns } : {})
}

/** getScript: the Script with `recentRuns`. */
export async function scriptRepresentation(script: ScriptDoc): Promise<Script> {
  return scriptSummary(script, await recentScriptRuns(script._id))
}

/**
 * Removes a script that a create or upload just inserted into a group space that began to be deleted meanwhile (the
 * group deletion marks the group before it counts the space's documents, so one of both sides sees the other), and
 * answers 404 like a group that is gone. A no-op for a personal space or a live group.
 */
export async function assertScriptGroupLive(script: Pick<ScriptDoc, '_id' | 'groupId'>): Promise<void> {
  if (script.groupId === null || (await isLiveGroup(script.groupId))) return
  await removeUnusedScript(script._id)
  throw apiError('notFound', 'group not found')
}

/**
 * createScript: inserts the script into the target space (`group`: a group the caller is a member of, admins any group;
 * omitted or null: the caller's personal space) with `source.kind = scaffold` and the first script language of
 * languages.json, then renders the script scaffold into `.scripts/<name>/` of that space's workspace (the helper
 * refuses a folder that already exists and is not empty, 409 alreadyExists, so a group member's untracked folder is never
 * overwritten). A failed scaffold removes the document again, so the name stays free.
 */
export async function createScript(principal: UserPrincipal, body: CreateScriptBody): Promise<Script> {
  const target = await resolveTargetSpace(principal, body.group)
  const groupName = target.group?.name ?? null
  const doc = await insertScript(
    newScriptDoc({
      userId: principal.user.id,
      spaceId: target.spaceId,
      groupId: target.groupId,
      name: body.name,
      language: defaultScriptLanguage(),
      description: body.description || null,
      source: { kind: 'scaffold' },
    }),
    groupName,
  )
  await assertScriptGroupLive(doc)
  let updated: ScriptDoc | null
  try {
    const { workspace } = await scaffold(helperTarget(doc, principal.user.id), {
      script: doc.name,
      language: doc.language,
      description: body.description || undefined,
    })
    updated = await applyScriptWorkspaceSummary(doc._id, workspace)
  } catch (error) {
    await removeUnusedScript(doc._id).catch((deleteError: unknown) =>
      useLogger('scripts').error('removing a script whose scaffold failed failed', { scriptId: doc._id, err: deleteError }),
    )
    throw error
  }
  return scriptSummary(updated ?? doc, [])
}

/**
 * deleteScript: the script becomes invisible at once (`deletingAt`: name lookups, run starts and the editor no longer
 * find it) and a `scriptDelete` job cancels its active runs, then removes the runs' data, the script's images, the
 * workspace folder and the document. Active runs never block the request: the job stops them. Refused with 409
 * invalidState while the script is being moved. The job belongs to the caller (its creator) and the script's space.
 */
export async function requestScriptDeletion(principal: UserPrincipal, script: ScriptDoc): Promise<JobRef> {
  assertScriptNotMoving(script)
  const deletingAt = new Date()
  const marked = await useCollections().scripts.findOneAndUpdate(
    { _id: script._id, deletingAt: null, moving: null },
    { $set: { deletingAt, updatedAt: deletingAt } },
    { returnDocument: 'after' },
  )
  if (!marked) {
    const current = await useCollections().scripts.findOne({ _id: script._id }, { projection: { name: 1, moving: 1, deletingAt: 1 } })
    if (current && !current.deletingAt) assertScriptNotMoving(current)
    throw apiError('notFound', 'script not found')
  }
  const { job } = await createJob({
    kind: 'scriptDelete',
    userId: principal.user.id,
    spaceId: marked.spaceId,
    groupId: marked.groupId,
    subject: { kind: 'script', id: script._id },
    params: {},
  })
  return toJobRef(job)
}

import { request } from '@playwright/test'
import type { JobAccepted, Page } from '#shared/types/common'
import type { Credential } from '#shared/types/credentials'
import type { Group } from '#shared/types/groups'
import type { ScanSummary } from '#shared/types/scans'
import type { Script, ScriptRunSummary, UploadScriptResult } from '#shared/types/scripts'
import type { Task, UploadTaskResult } from '#shared/types/tasks'
import type { Upload } from '#shared/types/uploads'
import { ApiClient, ApiError, ok, type ApiResponse, type QueryParams } from '../helpers/api-client'
import { finishScanDeletion } from '../helpers/api-results'
import { cancelIfActive, LONG_POLL_TIMEOUT_MS, waitForJob } from '../helpers/api-scans'
import { createPlatformTenant, deletePlatformTenant, type PlatformTenant } from '../helpers/api-platform-tenant'
import { env } from '../helpers/env'
import type { OpenApiIndex } from '../helpers/openapi'
import { deleteScriptAndWait, scriptArchive, renameScript, type ScriptFiles } from '../helpers/scripts'
import { TERMINAL_STATES, waitForScanState } from '../helpers/scans'
import { packTask } from '../helpers/tasks'
import { unique } from '../helpers/unique'

// Shared code of api/groups.spec.ts (docs/api.md §4 groups, docs/data-model.md §2): the members of a worker, the
// group requests by operationId, uploads into a space, and the release of a group at teardown.
//
// A group space outlives its members' purge (GROUP-017), so a group a test creates is released explicitly: one of the
// worker's members (added again if a test removed it) moves everything the group holds into its personal space, which
// the member's purge at worker teardown removes, and the admin deletes the group and waits for its groupDelete job.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A user of the worker with a `default` API key and an ApiClient that authenticates with it. */
export interface Member extends PlatformTenant {
  api: ApiClient
}

/** Creates a member (one sign-in) and runs `use` with it; the member is purged afterwards. */
export async function withMember(adminApi: ApiClient, openapi: OpenApiIndex, prefix: string, use: (member: Member) => Promise<void>): Promise<void> {
  const tenant = await createPlatformTenant(adminApi, openapi, { prefix })
  const context = await request.newContext({
    baseURL: env.publicUrl,
    extraHTTPHeaders: { Origin: env.publicUrl, Authorization: `Bearer ${tenant.apiKey}` },
    timeout: LONG_POLL_TIMEOUT_MS,
  })
  try {
    await use({ ...tenant, api: new ApiClient(context, openapi) })
  } finally {
    await context.dispose()
    await deletePlatformTenant(adminApi, tenant)
  }
}

// ── requests ────────────────────────────────────────────────────────────────

export interface CreateGroupOptions {
  name?: string
  description?: string | null
  members?: { id: string }[]
  canRunPrivileged?: boolean
  maxWorkers?: number
}

export function createGroupRequest(adminApi: ApiClient, options: CreateGroupOptions = {}): Promise<ApiResponse<Group>> {
  return adminApi.call<Group>('createGroup', {
    body: {
      name: options.name ?? unique('group'),
      description: options.description,
      memberIds: options.members?.map((member) => member.id),
      canRunPrivileged: options.canRunPrivileged,
      maxWorkers: options.maxWorkers,
    },
  })
}

export const getGroup = (api: ApiClient, group: string) => api.call<Group>('getGroup', { path: { group } })
export const addMember = (adminApi: ApiClient, group: string, userId: string) => adminApi.call<Group>('addGroupMember', { path: { group, userId } })
export const removeMember = (adminApi: ApiClient, group: string, userId: string) => adminApi.call('removeGroupMember', { path: { group, userId } })

/** POST /api/<kind>/<id>/move {group}; `group` null is the caller's personal space. */
export function move<T>(api: ApiClient, kind: 'task' | 'script' | 'scan' | 'upload' | 'credential', id: string, group: string | null): Promise<ApiResponse<T>> {
  const path: Record<typeof kind, Record<string, string>> = {
    task: { task: id },
    script: { script: id },
    scan: { scanId: id },
    upload: { uploadId: id },
    credential: { credentialId: id },
  }
  const operation = { task: 'moveTask', script: 'moveScript', scan: 'moveScan', upload: 'moveUpload', credential: 'moveCredential' }[kind]
  return api.call<T>(operation, { path: path[kind], body: { group } })
}

/** createUpload of a text list, into `group` (id or name) or the caller's personal space. */
export function createUpload(api: ApiClient, text: string, group?: string): Promise<ApiResponse<Upload>> {
  return api.call<Upload>('createUpload', { body: Buffer.from(text, 'utf8'), headers: { 'Content-Type': 'text/plain' }, query: { name: 'targets.txt', group } })
}

/** createCredential of a git token, into `group` or the caller's personal space. */
export function createCredential(api: ApiClient, name: string, group?: string | null): Promise<ApiResponse<Credential>> {
  return api.call<Credential>('createCredential', { body: { kind: 'gitToken', name, host: 'git.example.com', token: `tok-${name}`, group } })
}

/** createTask from the scaffold (python, template single), into `group` or the caller's personal space. */
export function createTask(api: ApiClient, name: string, group?: string | null): Promise<ApiResponse<Task>> {
  return api.call<Task>('createTask', { body: { name, language: 'python', group } })
}

/** uploadTask of a task folder under `name` into `query.group` (publish defaults to false here). */
export async function uploadTaskInto(
  api: ApiClient,
  dir: string,
  name: string,
  query: { group?: string; publish?: boolean; wait?: number; force?: boolean } = {},
): Promise<ApiResponse<UploadTaskResult>> {
  return api.call<UploadTaskResult>('uploadTask', {
    body: await packTask(dir, { name }),
    headers: { 'Content-Type': 'application/gzip' },
    query: { publish: false, ...query },
  })
}

/** uploadScript of a script folder under `name` into `group` (or the caller's personal space). */
export async function uploadScriptInto(api: ApiClient, files: ScriptFiles, name: string, group?: string): Promise<Script> {
  const response = await api.call<UploadScriptResult>('uploadScript', {
    body: await scriptArchive(renameScript(files, name)),
    headers: { 'Content-Type': 'application/gzip' },
    query: { group },
  })
  return ok(response, 'uploadScript').script
}

/** Every item of a paged list operation. */
export async function listAll<T>(api: ApiClient, operationId: string, query: QueryParams = {}, path?: Record<string, string>): Promise<T[]> {
  const items: T[] = []
  let cursor: string | undefined
  do {
    const page = ok(await api.call<Page<T>>(operationId, { path, query: { ...query, limit: 200, cursor } }), operationId)
    items.push(...page.items)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return items
}

/** The ids of `items` in list order. */
export const idsOf = (items: { id: string }[]) => items.map((item) => item.id)

/** The `{error}` of a non-2xx answer; fails with the response when the status or the code differ. */
export function errorOf(response: ApiResponse, status: number, code: string): { code: string; message: string; details?: Record<string, unknown> } {
  const error = (response.body as { error?: { code: string; message: string; details?: Record<string, unknown> } }).error
  if (response.status !== status || error?.code !== code) {
    throw new Error(`expected ${status} ${code}, got ${response.status}: ${response.raw.toString('utf8').slice(0, 2000)}`)
  }
  return error
}

// ── release ─────────────────────────────────────────────────────────────────

/** Repeats `attempt` while it answers 409 (a run or job still winding down), for at most `timeoutMs`. */
async function retryConflict(attempt: () => Promise<ApiResponse>, timeoutMs = 90_000): Promise<ApiResponse> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const response = await attempt()
    // A name or a content hash that the target space holds already does not change by waiting.
    const code = (response.body as { error?: { code?: string } }).error?.code
    if (response.status !== 409 || code === 'alreadyExists' || Date.now() > deadline) return response
    await sleep(2000)
  }
}

/** Moves a resource into the mover's personal space; `fallback` removes it when the move cannot succeed. */
async function moveHome(api: ApiClient, kind: Parameters<typeof move>[1], id: string, fallback: () => Promise<void>): Promise<void> {
  const moved = await retryConflict(() => move(api, kind, id, null))
  if (moved.status === 200 || moved.status === 404) return
  if (moved.status === 409) return fallback()
  throw new ApiError(`move ${kind} ${id}`, moved)
}

/**
 * Empties a group into `mover`'s personal space (the mover is added as a member first) and deletes it. A group that is
 * gone counts as released; for a group that is being deleted the deletion is requested again (it answers with its job,
 * or resumes an interrupted deletion).
 */
export async function releaseGroup(adminApi: ApiClient, mover: Member, groupId: string): Promise<void> {
  const current = await getGroup(adminApi, groupId)
  if (current.status === 404) return
  const group = ok(current, 'getGroup')
  if (!group.deleting) {
    const added = await addMember(adminApi, groupId, mover.id)
    if (added.status === 404) return
    ok(added, 'addGroupMember')
    const api = mover.api
    const query = { group: groupId }

    // Runs first: an unfinished run holds its script (and its scans) in place.
    const scripts = await listAll<Script>(api, 'listScripts', query)
    for (const script of scripts) {
      for (const run of await listAll<ScriptRunSummary>(api, 'listScriptRuns', {}, { script: script.id })) {
        if (['queued', 'building', 'running'].includes(run.state)) await api.call('cancelScriptRun', { path: { scriptRunId: run.id } })
      }
    }
    // A scan that is being deleted still counts for the group until it is deleted (lists show it only on request).
    for (const scan of await listAll<ScanSummary>(api, 'listScans', { ...query, state: 'deleting' })) await finishScanDeletion(scan.id)
    for (const scan of await listAll<ScanSummary>(api, 'listScans', query)) {
      // A cancelled scan moves without the privileged check of active scans.
      await cancelIfActive(api, scan.id)
      if (!TERMINAL_STATES.includes(scan.state)) await waitForScanState(api, scan.id, TERMINAL_STATES, 90_000)
      await moveHome(api, 'scan', scan.id, async () => {
        throw new Error(`scan ${scan.id} of group ${groupId} cannot be moved out`)
      })
    }
    for (const script of scripts) await moveHome(api, 'script', script.id, () => deleteScriptAndWait(api, script.id))
    for (const task of await listAll<Task>(api, 'listTasks', query)) {
      await moveHome(api, 'task', task.id, async () => {
        const deleted = await api.call<JobAccepted>('deleteTask', { path: { task: task.id } })
        if (deleted.status === 202) await waitForJob(api, deleted.body.job.id, 120_000)
      })
    }
    for (const upload of await listAll<Upload>(api, 'listUploads', query)) {
      await moveHome(api, 'upload', upload.id, async () => void (await api.call('deleteUpload', { path: { uploadId: upload.id } })))
    }
    const credentials = ok(await api.call<{ items: Credential[] }>('listCredentials', { query }), 'listCredentials').items
    for (const credential of credentials) {
      await moveHome(api, 'credential', credential.id, async () => void (await api.call('deleteCredential', { path: { credentialId: credential.id } })))
    }
  }
  // Documents that are still being deleted (a task or script deletion of the test) hold the group for a moment. The
  // group is gone for everyone but admins with the 202; its groupDelete job (one at a time for the whole stack) is not
  // awaited here, GROUP-016 follows one to its end.
  const deleted = await retryConflict(() => adminApi.call('deleteGroup', { path: { group: groupId } }), 180_000)
  if (deleted.status !== 202 && deleted.status !== 404) throw new ApiError(`deleteGroup ${groupId}`, deleted)
}

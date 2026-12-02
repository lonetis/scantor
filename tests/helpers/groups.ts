import type { ItemList, JobAccepted, Page } from '#shared/types/common'
import type { Credential } from '#shared/types/credentials'
import type { Group, GroupSummary } from '#shared/types/groups'
import type { Job } from '#shared/types/jobs'
import type { ScanSummary } from '#shared/types/scans'
import type { Script } from '#shared/types/scripts'
import type { Task } from '#shared/types/tasks'
import type { Upload } from '#shared/types/uploads'
import { ApiError, ok, type ApiClient, type ApiResponse, type QueryParams } from './api-client'
import { deleteTaskAndWait, waitForJob } from './api-tasks-support'
import { cancelAndDeleteScan } from './scans'
import { deleteScriptAndWait } from './scripts'
import { unique } from './unique'

// Groups and their spaces in tests (docs/data-model.md §2, docs/api.md §4 groups): creating a group as an admin with a
// unique name, membership changes, qualified names, and the sweep that empties a group space and deletes the group.
// Group resources outlive their creators (a user purge removes only the personal space), so every test that creates a
// group deletes it again with `deleteGroupAndResources` (the authz teardown does it for the matrix's group).

export type { Group, GroupSummary }

/** The group part of a qualified name: a group document, a summary or a bare group name. */
type GroupLike = string | Pick<GroupSummary, 'name'>

const nameOf = (group: GroupLike) => (typeof group === 'string' ? group : group.name)

/** `<group>/<name>`: a group task or script (docs/api.md §1.4); the client sends the `/` as %2F. */
export const qualifiedName = (group: GroupLike, name: string) => `${nameOf(group)}/${name}`

/** `<group>/<task>@<revision>`: a revision reference of a group task (startScan, CLI, MCP). */
export const qualifiedRevision = (group: GroupLike, task: string, revision: number | 'latest' = 'latest') => `${qualifiedName(group, task)}@${revision}`

export interface CreateGroupOptions {
  /** what the group is for; the name is unique(prefix) */
  prefix?: string
  /** an exact name instead of unique(prefix) */
  name?: string
  description?: string
  memberIds?: string[]
  canRunPrivileged?: boolean
  maxWorkers?: number
}

/** Creates a group as an admin (201), with a unique name unless `name` is given. */
export async function createGroup(adminApi: ApiClient, options: CreateGroupOptions = {}): Promise<Group> {
  const body: Record<string, unknown> = { name: options.name ?? unique(options.prefix ?? 'group') }
  if (options.description !== undefined) body.description = options.description
  if (options.memberIds !== undefined) body.memberIds = options.memberIds
  if (options.canRunPrivileged !== undefined) body.canRunPrivileged = options.canRunPrivileged
  if (options.maxWorkers !== undefined) body.maxWorkers = options.maxWorkers
  return ok(await adminApi.call<Group>('createGroup', { body }), 'createGroup')
}

export function getGroup(api: ApiClient, group: string): Promise<ApiResponse<Group>> {
  return api.call<Group>('getGroup', { path: { group } })
}

/** Adds a member as an admin (idempotent); returns the group. */
export async function addGroupMember(adminApi: ApiClient, group: string, userId: string): Promise<Group> {
  return ok(await adminApi.call<Group>('addGroupMember', { path: { group, userId } }), 'addGroupMember')
}

/** Removes a member as an admin (idempotent, 204); the member loses access with the next request. */
export async function removeGroupMember(adminApi: ApiClient, group: string, userId: string): Promise<void> {
  const response = await adminApi.call('removeGroupMember', { path: { group, userId } })
  if (response.status !== 204) throw new ApiError(`removeGroupMember ${userId}`, response)
}

/** Every item of a cursor-paged list (200 per page). */
export async function listAll<T>(api: ApiClient, operationId: string, query: QueryParams = {}, path: Record<string, string> = {}): Promise<T[]> {
  const items: T[] = []
  let cursor: string | undefined
  for (let page = 0; page < 100; page++) {
    const body = ok(await api.call<Page<T>>(operationId, { path, query: { ...query, limit: 200, cursor }, validate: false }), operationId)
    items.push(...body.items)
    if (!body.nextCursor) return items
    cursor = body.nextCursor
  }
  throw new Error(`${operationId}: more than 100 pages`)
}

/** Scan states a group sweep must see: everything but `deleted` (listScans hides deleting scans by default). */
const UNDELETED_SCAN_STATES = 'creating,running,paused,completed,failed,cancelled,deleting'

/** Waits until a scan is deleted (its scanDelete job ran) or gone. */
async function waitForScanDeleted(adminApi: ApiClient, scanId: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const scan = await adminApi.getScan(scanId)
    if (scan.status === 404 || scan.body.state === 'deleted') return
    if (Date.now() > deadline) throw new Error(`scan ${scanId} is still ${scan.body.state} after ${timeoutMs / 1000} s`)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

/** Cancels and deletes a scan and waits until it is deleted; a scan that is gone or already deleted counts as deleted. */
async function removeScan(adminApi: ApiClient, scan: Pick<ScanSummary, 'id' | 'state'>): Promise<void> {
  if (scan.state === 'deleted') return
  if (scan.state !== 'deleting') await cancelAndDeleteScan(adminApi, scan.id, { waitForJob: true })
  await waitForScanDeleted(adminApi, scan.id)
}

/**
 * Empties a group space as an admin: every scan of the space and every scan (of any space) that runs one of its tasks,
 * then its scripts (their runs with them), tasks, uploads and credentials, each deletion waited for. Throws when a
 * resource cannot be deleted, naming it.
 */
export async function deleteGroupResources(adminApi: ApiClient, group: string): Promise<void> {
  const scans = await listAll<ScanSummary>(adminApi, 'listScans', { group, state: UNDELETED_SCAN_STATES })
  const tasks = await listAll<Task>(adminApi, 'listTasks', { group })
  // A scan of another space may run a revision of a group task (startScan with `group: null`): it holds the task.
  const scansOfTasks = (
    await Promise.all(tasks.map((task) => listAll<ScanSummary>(adminApi, 'listScans', { task: task.id, state: UNDELETED_SCAN_STATES })))
  ).flat()
  const byId = new Map([...scans, ...scansOfTasks].map((scan) => [scan.id, scan]))
  await Promise.all([...byId.values()].map((scan) => removeScan(adminApi, scan)))

  const scripts = await listAll<Script>(adminApi, 'listScripts', { group })
  await Promise.all(scripts.map((script) => deleteScriptAndWait(adminApi, script.id)))
  await Promise.all(tasks.map((task) => deleteTaskAndWait(adminApi, task.id)))

  const uploads = await listAll<Upload>(adminApi, 'listUploads', { group })
  for (const upload of uploads) {
    const response = await adminApi.call('deleteUpload', { path: { uploadId: upload.id } })
    if (![200, 204, 404].includes(response.status)) throw new ApiError(`deleteUpload ${upload.id} of group ${group}`, response)
  }
  const credentials = ok(await adminApi.call<ItemList<Credential>>('listCredentials', { query: { group }, validate: false }), 'listCredentials').items
  for (const credential of credentials) {
    const response = await adminApi.call('deleteCredential', { path: { credentialId: credential.id } })
    if (![200, 204, 404].includes(response.status)) throw new ApiError(`deleteCredential ${credential.id} of group ${group}`, response)
  }
}

/**
 * Deletes a group as an admin: retries while the space still holds documents that are being deleted (409 groupInUse)
 * and waits for the groupDelete job unless `wait` is false. A group that is gone (404) counts as deleted.
 */
export async function deleteGroup(adminApi: ApiClient, group: string, options: { wait?: boolean; timeoutMs?: number } = {}): Promise<Job | undefined> {
  const deadline = Date.now() + (options.timeoutMs ?? 120_000)
  for (;;) {
    const response = await adminApi.call<JobAccepted>('deleteGroup', { path: { group } })
    if (response.status === 404) return undefined
    if (response.status === 202) {
      if (options.wait === false) return undefined
      const job = await waitForJob(adminApi, response.body.job.id)
      if (job.state !== 'succeeded') throw new Error(`the groupDelete job of ${group} ended ${job.state}: ${JSON.stringify(job.error)}`)
      return job
    }
    const code = (response.body as { error?: { code?: string } }).error?.code
    if (response.status !== 409 || code !== 'groupInUse' || Date.now() > deadline) throw new ApiError(`deleteGroup ${group}`, response)
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
}

/** Empties a group space and deletes the group (the cleanup of every test that created a group). */
export async function deleteGroupAndResources(adminApi: ApiClient, group: string): Promise<void> {
  const exists = await getGroup(adminApi, group)
  if (exists.status === 404) return
  // A group that is being deleted is empty already; deleteGroup answers with its job.
  if (!ok(exists, 'getGroup').deleting) await deleteGroupResources(adminApi, group)
  await deleteGroup(adminApi, group)
}

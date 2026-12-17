import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ApiKey } from '#shared/types/account'
import type { Credential } from '#shared/types/credentials'
import type { ItemList } from '#shared/types/common'
import type { OptOut } from '#shared/types/opt-outs'
import type { TestInfo } from '@playwright/test'
import { ApiClient, ApiError, ok, type ApiResponse } from './api-client'
import { env } from './env'
import type { OpenApiIndex } from './openapi'
import { withDomainListChange } from './opt-outs'
import { submitOptOutForm } from './singletons'
import { newApiContext } from './users'

// The seeded principals and resources of the authorization matrix (docs/security.md §7, docs/testing.md §8.5): the
// `authz-setup` project (authz/seed.setup.ts) writes them to .auth/authz.json, the matrix reads them, and the
// `authz-teardown` project deletes them. Also the fingerprints of A's and of group G's GET representations that must
// survive every attempt of a non-member unchanged.

/**
 * The id of one run: a hash of the run's output directory, which `just test-exec` makes unique per run and which the
 * setup, matrix and teardown projects share.
 */
export function runId(testInfo: TestInfo): string {
  return createHash('sha256').update(testInfo.project.outputDir).digest('hex').slice(0, 12)
}

/**
 * The files of one run: .auth/authz-<run>-<name>.json. Concurrent runs against the kept-alive stack therefore never
 * read or delete each other's tenants.
 */
export function runFile(testInfo: TestInfo, name: string): string {
  return join(env.paths.auth, `authz-${runId(testInfo)}-${name}.json`)
}

/**
 * The name prefix of every group a run creates (`authz-<run>-…`): groups are global and outlive their members, so the
 * teardown deletes the run's groups by this prefix (also those a failed case left behind), never another run's.
 */
export const groupPrefix = (testInfo: TestInfo) => `authz-${runId(testInfo)}`

/** The seed of this run (.auth/authz-<run>-seed.json; it holds credentials, so it never goes into test-results). */
export const seedFile = (testInfo: TestInfo) => runFile(testInfo, 'seed')

/** A seeded user: session (storage state), password and `default` API key. */
export interface SeededUser {
  id: string
  email: string
  name: string
  password: string
  storageState: string
  key: string
  keyId: string
}

/** A worker of A's completed scan, with its token derived by helpers/keys.ts (the worker is stopped). */
export interface SeededWorker {
  id: string
  scanId: string
  role: string
  nodeId: string
  token: string
}

/**
 * A's resources (docs/security.md §7): task `alpha` with a ready revision, test run, scan, a jsonl and a parquet export,
 * upload, …, and script `alpha` with a completed run of A's scan (an output, its source, a log).
 */
export interface TenantA extends SeededUser {
  taskId: string
  taskName: string
  revisionId: string
  revisionNumber: number
  testRunId: string
  testRunFileId: string
  scanId: string
  analysisId: string
  fileId: string
  /** a ready jsonl export of the scan */
  exportId: string
  /** a ready parquet export of the scan (the export links operations) */
  exportParquetId: string
  uploadId: string
  credentialId: string
  jobId: string
  workers: SeededWorker[]
  /** the `sleep` example, for scans whose workers stay active (the worker-scope case) */
  sleepTaskId: string
  sleepRevisionId: string
  scriptId: string
  scriptName: string
  /** a completed run of the script on A's scan */
  scriptRunId: string
  /** the run's stored output (helpers/security-scripts.ts AUTHZ_SCRIPT_OUTPUT) */
  outputId: string
  /** the run's `ssr_` token, derived by helpers/keys.ts (the run ended, so it is refused everywhere) */
  scriptRunToken: string
}

/** B owns a task and a script with the same name `alpha` (name lookups are caller-scoped). */
export interface TenantB extends SeededUser {
  taskId: string
  taskName: string
  revisionId: string
  revisionNumber: number
  scriptId: string
  scriptName: string
}

/**
 * Group G (docs/security.md §7): created by the admin with members A, M and X; X was removed again (the ex-member).
 * Its space holds a resource of every kind, made by different members: A uploaded the task `alpha` (the name of A's
 * personal task too: names are unique per space) and published its ready revision, and created the upload, the git
 * credential, the script `alpha` and the jsonl export; M ran the test run, the scan of A's revision, the script run of
 * A's script on M's scan, the parquet export and the bundle; X created an upload and started (and cancelled) a scan
 * while still a member.
 */
export interface SeededGroup {
  id: string
  name: string
  taskId: string
  taskName: string
  revisionId: string
  revisionNumber: number
  testRunId: string
  testRunFileId: string
  scanId: string
  analysisId: string
  fileId: string
  /** A's ready jsonl export of M's scan */
  exportId: string
  /** M's ready parquet export of M's scan (the export links operations) */
  exportParquetId: string
  uploadId: string
  credentialId: string
  jobId: string
  /** the workers of G's (completed) scan */
  workerIds: string[]
  scriptId: string
  scriptName: string
  scriptRunId: string
  outputId: string
  /** the upload X created while a member */
  xUploadId: string
  /** the scan X started (and cancelled) while a member */
  xScanId: string
}

export interface Seed {
  version: string
  /** the name prefix of the run's groups (groupPrefix) */
  groupPrefix: string
  admin: { id: string; email: string; storageState: string; key: string; keyId: string }
  a: TenantA
  b: TenantB
  /** M: a member of G only (never promoted), with no personal resources */
  m: SeededUser
  /** X: a former member of G (removed during the seed) */
  x: SeededUser
  g: SeededGroup
  /** remote-1, used read-only as node N1 */
  n1: { id: string; name: string; pool: string; token: string }
  /**
   * The admin-only opt-out resources the admin operations address (no space; master-wide): a DNS-only domain opt-out
   * (never address coverage) and a pending opt-out request submitted through the shared disclaimer page's form. The
   * teardown deletes both.
   */
  optOutId: string
  optOutRequestId: string
  /** fingerprint of A's GET representations right after seeding, and the representations (for a diff) */
  fingerprint: string
  representations: Record<string, unknown>
  /** fingerprint of G's GET representations (read as M) right after seeding, and the representations */
  groupFingerprint: string
  groupRepresentations: Record<string, unknown>
}

/** The opt-out and the opt-out request that the admin operations of the matrix address. */
export interface MatrixOptOuts {
  optOutId: string
  optOutRequestId: string
}

/**
 * A DNS-only domain opt-out `<label>.example` (no address coverage, so it never gates placement) and a pending opt-out
 * request for `<label>.request.example`, submitted through the shared disclaimer page's form like a visitor's (an
 * opt-out request is created only that way). `label` is a DNS label (at most 63 characters). The opt-out's creation
 * and deletion change the domain list (withDomainListChange).
 */
export async function createMatrixOptOuts(adminApi: ApiClient, label: string): Promise<MatrixOptOuts> {
  const optOut = await withDomainListChange(async () =>
    ok(
      await adminApi.call<OptOut>('createOptOut', { body: { target: `${label}.example`, blockAddresses: false, note: 'authorization matrix' } }),
      'createOptOut',
    ),
  )
  try {
    const optOutRequestId = await submitOptOutForm({ targets: `${label}.request.example`, message: 'authorization matrix' })
    return { optOutId: optOut.id, optOutRequestId }
  } catch (error) {
    await deleteMatrixOptOuts(adminApi, { optOutId: optOut.id })
    throw error
  }
}

/** Deletes the matrix's opt-out and opt-out request (an absent one counts as deleted). */
export async function deleteMatrixOptOuts(adminApi: ApiClient, ids: Partial<MatrixOptOuts>): Promise<void> {
  const answers: [string, ApiResponse][] = []
  const { optOutId } = ids
  if (optOutId) answers.push(['deleteOptOut', await withDomainListChange(() => adminApi.call('deleteOptOut', { path: { optOutId } }))])
  if (ids.optOutRequestId) answers.push(['deleteOptOutRequest', await adminApi.call('deleteOptOutRequest', { path: { optOutRequestId: ids.optOutRequestId } })])
  for (const [operation, answer] of answers) if (answer.status !== 204 && answer.status !== 404) throw new ApiError(operation, answer)
}

export async function saveSeed(testInfo: TestInfo, seed: Seed): Promise<void> {
  await writeFile(seedFile(testInfo), JSON.stringify(seed, null, 2), { mode: 0o600 })
}

const cache = new Map<string, Seed>()
/** The seed authz/seed.setup.ts wrote for this run (the `authz` project depends on it). */
export function loadSeed(testInfo: TestInfo): Seed {
  const file = seedFile(testInfo)
  let seed = cache.get(file)
  if (!seed) {
    seed = JSON.parse(readFileSync(file, 'utf8')) as Seed
    cache.set(file, seed)
  }
  return seed
}

/** A client on a new request context with a storage state or an Authorization header; dispose its `request`. */
export async function clientFor(
  openapi: OpenApiIndex,
  credential: { storageState?: string; bearer?: string; headers?: Record<string, string> } = {},
): Promise<ApiClient> {
  const headers = { ...credential.headers, ...(credential.bearer ? { Authorization: `Bearer ${credential.bearer}` } : {}) }
  return new ApiClient(await newApiContext({ storageState: credential.storageState, headers }), openapi)
}

/**
 * Keys whose values change without any write to the resource: caches, presigned links, request bookkeeping, the
 * reconciler's final recount of a terminal scan two minutes after its completion (`stats.recountedAt`; a recount that
 * changed a count would still show in the counters), and the ingestor's rate of the scan, which decays to 0 once its
 * results stopped (`stats.ratePerMin`, docs/queue.md §6.8), with the ETA derived from it.
 */
const VOLATILE_KEYS = new Set(['checkedAt', 'lastRequest', 'download', 'serverTime', 'recountedAt', 'ratePerMin', 'etaSeconds'])

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) if (!VOLATILE_KEYS.has(key)) out[key] = normalize((value as Record<string, unknown>)[key])
  return out
}

function part(response: ApiResponse): unknown {
  const body = (response.headers['content-type'] ?? '').includes('json') ? normalize(response.body) : response.raw.toString('base64')
  return { status: response.status, body }
}

/**
 * A task or script without `updatedAt`: getTaskWorkspace and downloadScriptWorkspace, reads that A and the admin
 * legitimately call in parallel tests, refresh the cached `workspace` and with it `updatedAt` (docs/api.md §4.6,
 * docs/scripts.md). Every write B could make shows in the workspace summary, the file list, the manifest, the
 * revisions or the runs instead.
 */
function withoutUpdatedAt(response: ApiResponse): unknown {
  const value = part(response) as { status: number; body: unknown }
  if (value.body && typeof value.body === 'object') delete (value.body as Record<string, unknown>).updatedAt
  return value
}

/**
 * A's GET representations, read as A: task, revision, manifest and file list, scan, analysis, test run, both exports,
 * upload, credential, job, API key, and script (with its manifest, files, runs, the run and its log). Normalized
 * (volatile keys dropped, the parquet export's presigned `parquet.manifest.download` with them) so that only real
 * changes alter the fingerprint; revoking the parquet export's links changes its `updatedAt`.
 */
export async function representationsOfA(api: ApiClient, a: TenantA): Promise<Record<string, unknown>> {
  const task = { task: a.taskId }
  const script = { script: a.scriptId }
  const scriptRun = { scriptRunId: a.scriptRunId }
  const credentials = await api.call<ItemList<Credential>>('listCredentials')
  const keys = await api.call<ItemList<ApiKey>>('listApiKeys')
  return {
    task: withoutUpdatedAt(await api.call('getTask', { path: task })),
    revision: part(await api.call('getRevision', { path: { ...task, revision: a.revisionId } })),
    revisions: part(await api.call('listRevisions', { path: task })),
    manifest: part(await api.call('readTaskFile', { path: task, query: { path: 'scantor.yaml' } })),
    files: part(await api.call('listTaskFiles', { path: task, query: { recursive: true } })),
    scan: part(await api.call('getScan', { path: { scanId: a.scanId } })),
    analysis: part(await api.call('getAnalysis', { path: { analysisId: a.analysisId } })),
    testRun: part(await api.call('getTestRun', { path: { testRunId: a.testRunId }, query: { analyses: true } })),
    export: part(await api.call('getExport', { path: { exportId: a.exportId } })),
    exportParquet: part(await api.call('getExport', { path: { exportId: a.exportParquetId } })),
    upload: part(await api.call('getUpload', { path: { uploadId: a.uploadId } })),
    credential: normalize(credentials.body.items?.find((c) => c.id === a.credentialId) ?? null),
    job: part(await api.call('getJob', { path: { jobId: a.jobId } })),
    apiKey: normalize(keys.body.items?.find((k) => k.id === a.keyId) ?? null),
    script: withoutUpdatedAt(await api.call('getScript', { path: script })),
    scriptManifest: part(await api.call('readScriptFile', { path: script, query: { path: 'scantor-script.yaml' } })),
    scriptFiles: part(await api.call('listScriptFiles', { path: script, query: { recursive: true } })),
    scriptRuns: part(await api.call('listScriptRuns', { path: script })),
    scriptRun: part(await api.call('getScriptRun', { path: scriptRun })),
    scriptRunLogs: part(await api.call('getScriptRunLogs', { path: scriptRun })),
  }
}

/**
 * G's GET representations, read by a member: the group, its task, revision, manifest and file list, scan, analysis,
 * test run, both exports, both uploads, credential (listCredentials of G), job, and script with its manifest, files,
 * runs, the run and its log. Normalized like A's.
 */
export async function representationsOfGroup(api: ApiClient, g: SeededGroup): Promise<Record<string, unknown>> {
  const task = { task: g.taskId }
  const script = { script: g.scriptId }
  const scriptRun = { scriptRunId: g.scriptRunId }
  const credentials = await api.call<ItemList<Credential>>('listCredentials', { query: { group: g.id } })
  return {
    group: part(await api.call('getGroup', { path: { group: g.id } })),
    task: withoutUpdatedAt(await api.call('getTask', { path: task })),
    revision: part(await api.call('getRevision', { path: { ...task, revision: g.revisionId } })),
    revisions: part(await api.call('listRevisions', { path: task })),
    manifest: part(await api.call('readTaskFile', { path: task, query: { path: 'scantor.yaml' } })),
    files: part(await api.call('listTaskFiles', { path: task, query: { recursive: true } })),
    scan: part(await api.call('getScan', { path: { scanId: g.scanId } })),
    analysis: part(await api.call('getAnalysis', { path: { analysisId: g.analysisId } })),
    testRun: part(await api.call('getTestRun', { path: { testRunId: g.testRunId }, query: { analyses: true } })),
    export: part(await api.call('getExport', { path: { exportId: g.exportId } })),
    exportParquet: part(await api.call('getExport', { path: { exportId: g.exportParquetId } })),
    upload: part(await api.call('getUpload', { path: { uploadId: g.uploadId } })),
    xUpload: part(await api.call('getUpload', { path: { uploadId: g.xUploadId } })),
    credential: normalize(credentials.body.items?.find((c) => c.id === g.credentialId) ?? null),
    job: part(await api.call('getJob', { path: { jobId: g.jobId } })),
    script: withoutUpdatedAt(await api.call('getScript', { path: script })),
    scriptManifest: part(await api.call('readScriptFile', { path: script, query: { path: 'scantor-script.yaml' } })),
    scriptFiles: part(await api.call('listScriptFiles', { path: script, query: { recursive: true } })),
    scriptRuns: part(await api.call('listScriptRuns', { path: script })),
    scriptRun: part(await api.call('getScriptRun', { path: scriptRun })),
    scriptRunLogs: part(await api.call('getScriptRunLogs', { path: scriptRun })),
  }
}

export function fingerprint(representations: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(representations)).digest('hex')
}

import type { EndpointProfile } from '#shared/utils/enums'
import type { ScanDoc, ScriptRunOutputDoc } from '../../types/documents'
import type { Config } from '../../utils/config'
import { apiError, validationError } from '../../utils/errors'
import { useCollections } from '../../utils/mongo'
import type { WorkerPrincipal } from '../../utils/principal'
import { presignPut, safeName } from '../../utils/s3'
import { isoDate } from '../../utils/serialize'

// POST /api/runtime/uploads/presign (docs/api.md §8.3, docs/architecture.md §11.5, security.md ING-5, RES-5): the
// scan comes from the worker token, never from the body; the server validates the runtime-generated file ids,
// checks the limits and the storage quota of the scan's space, generates every key itself and presigns PUTs for the
// node's S3 endpoint with Content-Type, Content-Length and the object metadata (docs/data-model.md §9) signed as
// headers. The runtime must send exactly the returned headers.

export interface PresignFileInput {
  fileId: string
  name: string
  size: number
  sha256: string
  contentType: string
}

export interface PresignInput {
  seq: number
  round: number
  attempt: number
  executionId: string
  files: PresignFileInput[]
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * The S3 key of an analysis file (docs/data-model.md §9). The ingestor recomputes keys with this function, so the
 * keys stored on analyses always match the presigned uploads.
 */
export function analysisFileKey(scanId: string, seq: number, executionId: string, fileId: string, name: string): string {
  return `files/${scanId}/${seq}/${executionId}/${fileId}/${safeName(name)}`
}

export type PresignLimits = Pick<Config, 'maxFileBytes' | 'maxFilesPerAnalysis' | 'maxAnalysesPerScan'>

/** Validation of a presign request against the scan and the limits (docs/api.md §8.3 errors). */
export function presignProblems(input: PresignInput, scan: Pick<ScanDoc, 'round'>, limits: PresignLimits): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = []
  if (input.seq >= limits.maxAnalysesPerScan) issues.push({ path: 'seq', message: `seq must be below ${limits.maxAnalysesPerScan}` })
  if (input.round > scan.round) issues.push({ path: 'round', message: `round ${input.round} is newer than the scan's round ${scan.round}` })
  if (input.files.length > limits.maxFilesPerAnalysis) {
    issues.push({ path: 'files', message: `at most ${limits.maxFilesPerAnalysis} files per analysis` })
  }
  const ids = new Set<string>()
  const names = new Set<string>()
  input.files.forEach((file, index) => {
    if (!UUID_V4.test(file.fileId)) issues.push({ path: `files.${index}.fileId`, message: 'must be a uuid v4' })
    else if (ids.has(file.fileId)) issues.push({ path: `files.${index}.fileId`, message: 'duplicate fileId' })
    ids.add(file.fileId)
    if (names.has(file.name)) issues.push({ path: `files.${index}.name`, message: 'duplicate file name' })
    names.add(file.name)
    if (file.size > limits.maxFileBytes) issues.push({ path: `files.${index}.size`, message: `files may be at most ${limits.maxFileBytes} bytes` })
  })
  return issues
}

// ── storage quota ───────────────────────────────────────────────────────────

/** How long a measured usage is reused before it is aggregated again. */
export const USAGE_CACHE_MS = 60_000

/**
 * The space a quota applies to (docs/data-model.md §2.2): SCANTOR_USER_STORAGE_QUOTA_BYTES limits every space, the
 * personal space of a user and each group space, never the creator of a document. Any document with space fields is
 * one (a scan, a test run, a script run).
 */
export interface StorageSpace {
  spaceId: string
  groupId: string | null
}

interface UsageEntry {
  /** bytes measured from the space's scans, test runs and script runs */
  measured: number
  /** bytes presigned in this process since the measurement */
  presigned: number
  at: number
}

const usage = new Map<string, UsageEntry>()

/** The usage-cache key of a space (`user:<id>` or `group:<id>`). */
export function storageSpaceKey(space: StorageSpace): string {
  return space.groupId === null ? `user:${space.spaceId}` : `group:${space.groupId}`
}

/** Bytes of analysis files of the space's scans (files of succeeded analyses; deleted scans have none). */
export async function measureScanUsage(space: StorageSpace): Promise<number> {
  const { scans, analyses } = useCollections()
  const scanIds = (await scans.find({ spaceId: space.spaceId, state: { $nin: ['deleting', 'deleted'] } }, { projection: { _id: 1 } }).toArray()).map(
    (scan) => scan._id,
  )
  if (scanIds.length === 0) return 0
  const [result] = await analyses
    .aggregate<{ bytes: number }>([
      { $match: { scanId: { $in: scanIds }, status: 'succeeded', 'files.0': { $exists: true } } },
      { $project: { bytes: { $sum: '$files.size' } } },
      { $group: { _id: null, bytes: { $sum: '$bytes' } } },
    ])
    .toArray()
  return result?.bytes ?? 0
}

/** Bytes of the stored files (those with a `key`) of the space's test runs, until their retention ends. */
export async function measureTestRunUsage(space: StorageSpace): Promise<number> {
  const { testRuns, testRunAnalyses } = useCollections()
  const testRunIds = (await testRuns.find({ spaceId: space.spaceId }, { projection: { _id: 1 } }).toArray()).map((testRun) => testRun._id)
  if (testRunIds.length === 0) return 0
  const [result] = await testRunAnalyses
    .aggregate<{ bytes: number }>([
      { $match: { testRunId: { $in: testRunIds }, 'files.key': { $exists: true } } },
      { $project: { bytes: { $sum: { $map: { input: { $filter: { input: '$files', cond: { $gt: ['$$this.key', null] } } }, in: '$$this.size' } } } } },
      { $group: { _id: null, bytes: { $sum: '$bytes' } } },
    ])
    .toArray()
  return result?.bytes ?? 0
}

/** Bytes an output counts against the quota: its size once stored, the part presigns it reserved while pending. */
export function outputUsageBytes(outputs: readonly Pick<ScriptRunOutputDoc, 'state' | 'size' | 'reservedBytes'>[]): number {
  return outputs.reduce((sum, output) => sum + (output.state === 'stored' ? (output.size ?? 0) : (output.reservedBytes ?? 0)), 0)
}

/** Bytes of the outputs of the space's script runs, until the runs are deleted (retention, script deletion, purge). */
export async function measureScriptRunUsage(space: StorageSpace): Promise<number> {
  const runs = await useCollections()
    .scriptRuns.find(
      { spaceId: space.spaceId, 'outputs.0': { $exists: true } },
      { projection: { 'outputs.state': 1, 'outputs.size': 1, 'outputs.reservedBytes': 1 } },
    )
    .toArray()
  return runs.reduce((sum, run) => sum + outputUsageBytes(run.outputs ?? []), 0)
}

/** Bytes the space stores: analysis files of its scans, test-run files and script-run outputs. */
export async function measureUsage(space: StorageSpace): Promise<number> {
  const [scanBytes, testRunBytes, scriptRunBytes] = await Promise.all([measureScanUsage(space), measureTestRunUsage(space), measureScriptRunUsage(space)])
  return scanBytes + testRunBytes + scriptRunBytes
}

/**
 * Reserves `bytes` of the quota of `space` (scan file presigns, test-run file uploads, script-run output parts; pass
 * the scan, test run or script run itself); throws 403 quotaExceeded when it would be exceeded. 0 = unlimited.
 */
export async function reserveStorage(space: StorageSpace, bytes: number, quotaBytes: number, now = Date.now()): Promise<void> {
  if (quotaBytes <= 0) return
  const key = storageSpaceKey(space)
  let entry = usage.get(key)
  if (!entry || now - entry.at > USAGE_CACHE_MS) {
    entry = { measured: await measureUsage(space), presigned: 0, at: now }
    usage.set(key, entry)
  }
  if (entry.measured + entry.presigned + bytes > quotaBytes) {
    const holder = space.groupId === null ? 'the personal space' : 'the group'
    throw apiError('quotaExceeded', `the storage quota of ${holder} is exhausted`, { limit: quotaBytes, used: entry.measured + entry.presigned })
  }
  entry.presigned += bytes
}

export function resetStorageUsageCache(): void {
  usage.clear()
}

// ── presigning ──────────────────────────────────────────────────────────────

/** The object metadata of an analysis file (docs/data-model.md §9); header values must be ASCII. */
export function analysisFileMetadata(fileId: string, name: string): Record<string, string> {
  return { 'file-id': fileId, name: encodeURIComponent(name) }
}

// ── handler ─────────────────────────────────────────────────────────────────

export type PresignConfig = PresignLimits & Pick<Config, 'userStorageQuotaBytes' | 'uploadTimeoutMs'>

export async function handlePresign(principal: WorkerPrincipal, input: PresignInput, config: PresignConfig) {
  const { scans, nodes } = useCollections()
  const { worker } = principal
  const scan = await scans.findOne({ _id: worker.scanId }, { projection: { _id: 1, spaceId: 1, groupId: 1, round: 1, state: 1 } })
  if (!scan || scan.state === 'deleting' || scan.state === 'deleted') throw apiError('notFound', 'the scan of this worker no longer exists')
  const issues = presignProblems(input, scan, config)
  if (issues.length > 0) throw validationError(issues)
  if (input.files.length === 0) return { files: [] }

  await reserveStorage(
    scan,
    input.files.reduce((sum, file) => sum + file.size, 0),
    config.userStorageQuotaBytes,
  )
  const node = await nodes.findOne({ _id: worker.nodeId }, { projection: { endpointProfile: 1 } })
  const profile: EndpointProfile = node?.endpointProfile ?? 'public'
  const expiresInSeconds = Math.max(1, Math.round(config.uploadTimeoutMs / 1000))
  const files = await Promise.all(
    input.files.map(async (file) => {
      const signed = await presignPut({
        key: analysisFileKey(scan._id, input.seq, input.executionId, file.fileId, file.name),
        contentType: file.contentType,
        contentLength: file.size,
        metadata: analysisFileMetadata(file.fileId, file.name),
        expiresInSeconds,
        profile,
      })
      return { fileId: file.fileId, name: file.name, url: signed.url, method: 'PUT' as const, headers: signed.headers, expiresAt: isoDate(signed.expiresAt) }
    }),
  )
  return { files }
}

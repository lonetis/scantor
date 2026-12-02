import { randomUUID } from 'node:crypto'
import type { Collection, Filter } from 'mongodb'
import type { ExportScanBody } from '#shared/schemas/analyses'
import type { Page } from '#shared/types/common'
import type { Export } from '#shared/types/exports'
import type { ExportFormat } from '#shared/utils/enums'
import type { GroupRef } from '#shared/types/groups'
import type { ExportDoc, JobDoc, ScanDoc } from '../../types/documents'
import type { AccessFilter } from '../../utils/authz'
import type { Config } from '../../utils/config'
import { apiError, invalidState } from '../../utils/errors'
import { cancelActiveJobs, createJob } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { findPage, type PageOptions } from '../../utils/pagination'
import { deleteObject, isS3NotFound, presignDownload } from '../../utils/s3'
import { isoDate, isoDateOrNull } from '../../utils/serialize'
import { normalizeFieldPaths } from '../analyses/fields'
import { loadGroupRefs, spaceFieldsOf } from '../groups/refs'
import { analysisSecretSegments } from '../analyses/masking'
import { assertNoSecretReference } from '../query/secrets'
import { validateFilter } from '../query/validator'
import { followScanSpace } from '../scans/follow'

// Background exports (docs/api.md §4.15, docs/data-model.md §4.14, §6.9): an `exports` document plus an `export`
// job that writes `exports/<scanId>/<exportId>.<format>` to S3. Exports live in their scan's space (copied at create,
// cascaded by a scan move, followed after the insert and again before the export is marked ready, followScanSpace);
// `userId` is the user who requested the export. The key names neither the space nor the
// creator, so moves never touch S3; exports of older versions keep their stored `key` (`exports/<userId>/…`), and
// every delete goes by the stored key of each document, never by a prefix. A ready export carries a presigned
// download (10 minutes, attachment), created anew for every representation.

export function exportKey(scanId: string, exportId: string, format: ExportFormat): string {
  return `exports/${scanId}/${exportId}.${format}`
}

/** The download file name: `scantor-<scanId>-<first 8 of exportId>.<format>`. */
export function exportFileName(doc: Pick<ExportDoc, '_id' | 'scanId' | 'format'>): string {
  return `scantor-${doc.scanId}-${doc._id.slice(0, 8)}.${doc.format}`
}

/** `groups`: the group refs of the response (loadGroupRefs), holding the export's group. */
export async function toApiExport(doc: ExportDoc, groups?: ReadonlyMap<string, GroupRef>): Promise<Export> {
  const refs = groups ?? (await loadGroupRefs([doc.groupId]))
  const representation: Export = {
    id: doc._id,
    userId: doc.userId,
    ...spaceFieldsOf(doc, refs),
    scanId: doc.scanId,
    format: doc.format,
    filter: doc.filter,
    fields: doc.fields,
    afterSeq: doc.afterSeq,
    state: doc.state,
    bytes: doc.bytes,
    rows: doc.rows,
    error: doc.error,
    jobId: doc.jobId,
    createdAt: isoDate(doc.createdAt),
    finishedAt: isoDateOrNull(doc.finishedAt),
    updatedAt: isoDate(doc.updatedAt),
    expiresAt: isoDate(doc.expiresAt),
  }
  if (doc.state === 'ready') {
    const { url, expiresAt } = await presignDownload({
      key: doc.key,
      name: exportFileName(doc),
      contentType: 'application/octet-stream',
    })
    representation.download = { url, expiresAt: isoDate(expiresAt) }
  }
  return representation
}

/** `wait` on exportScan and getExport settles when the export is `ready` or `failed` (docs/api.md §1.9). */
export function exportSettled(doc: Pick<ExportDoc, 'state'>): boolean {
  return doc.state === 'ready' || doc.state === 'failed'
}

/**
 * Re-reads an export during a wait. A document that disappeared meanwhile (deleted, expired by TTL) is 404, like
 * any other export that does not exist.
 */
export async function loadExportForWait(doc: Pick<ExportDoc, '_id'>, exports: Collection<ExportDoc> = useCollections().exports): Promise<ExportDoc> {
  const current = await exports.findOne({ _id: doc._id })
  if (!current) throw apiError('notFound', 'export not found')
  return current
}

/** Validates an export selection against the query allowlist and the scan's secret paths. */
export function validateExportSelection(
  scan: Pick<ScanDoc, 'secretPaths'>,
  filter: Record<string, unknown>,
  fields: readonly string[] | undefined,
): string[] | null {
  validateFilter(filter)
  assertNoSecretReference(filter, analysisSecretSegments(scan.secretPaths), { keysAreReferences: true }, 'filter')
  return fields ? normalizeFieldPaths(fields) : null
}

const UNEXPORTABLE_STATES = ['deleting', 'deleted'] as const

export function assertExportable(scan: Pick<ScanDoc, 'state'>): void {
  if ((UNEXPORTABLE_STATES as readonly string[]).includes(scan.state)) {
    throw invalidState('scan', scan.state, ['creating', 'running', 'paused', 'completed', 'failed', 'cancelled'], 'an export')
  }
}

/** exportScan: inserts the export `queued` (in the scan's space, created by `actorId`) and its job. */
export async function createExport(
  scan: ScanDoc,
  body: ExportScanBody,
  config: Pick<Config, 'exportRetentionDays'>,
  actorId: string,
  exports: Collection<ExportDoc> = useCollections().exports,
): Promise<ExportDoc> {
  assertExportable(scan)
  const filter = body.filter ?? {}
  const fields = validateExportSelection(scan, filter, body.fields)
  const now = new Date()
  const id = randomUUID()
  const doc: ExportDoc = {
    _id: id,
    userId: actorId,
    spaceId: scan.spaceId,
    groupId: scan.groupId,
    scanId: scan._id,
    format: body.format,
    filter,
    fields,
    afterSeq: body.afterSeq ?? null,
    state: 'queued',
    key: exportKey(scan._id, id, body.format),
    bytes: 0,
    rows: 0,
    error: null,
    // Set right after the job exists; the job reads only the export id.
    jobId: '',
    createdAt: now,
    finishedAt: null,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + config.exportRetentionDays * 86_400_000),
  }
  await exports.insertOne(doc)
  let job: JobDoc
  try {
    ;({ job } = await createJob({
      kind: 'export',
      userId: actorId,
      spaceId: scan.spaceId,
      groupId: scan.groupId,
      subject: { kind: 'export', id },
      params: { exportId: id },
    }))
  } catch (error) {
    // Without its job the export would stay queued forever.
    await exports.deleteOne({ _id: id }).catch(() => undefined)
    throw error
  }
  await exports.updateOne({ _id: id }, { $set: { jobId: job._id } })
  doc.jobId = job._id
  // A move of the scan that cascaded after the route read the scan left the export and its job in the old space.
  const space = await followScanSpace(scan._id, doc, { exportIds: [id], jobIds: [job._id] })
  doc.spaceId = space.spaceId
  doc.groupId = space.groupId
  return doc
}

/** listExports: `access` is the caller's space filter (accessFilter, awaited by the route). */
export async function listExports(
  access: AccessFilter,
  scanId: string | undefined,
  options: PageOptions,
  exports: Collection<ExportDoc> = useCollections().exports,
): Promise<Page<Export>> {
  const clauses: Filter<ExportDoc>[] = [access]
  if (scanId) clauses.push({ scanId: scanId.toLowerCase() })
  const page = await findPage(exports, { $and: clauses }, options, (doc) => doc)
  const groups = await loadGroupRefs(page.items.map((doc) => doc.groupId))
  return { items: await Promise.all(page.items.map((doc) => toApiExport(doc, groups))), nextCursor: page.nextCursor }
}

/** deleteExport: the S3 object (if written), then the document; a running export job is cancelled first. */
export async function deleteExport(doc: ExportDoc, exports: Collection<ExportDoc> = useCollections().exports): Promise<void> {
  await cancelActiveJobs('export', doc._id)
  try {
    await deleteObject(doc.key)
  } catch (error) {
    if (!isS3NotFound(error)) throw error
  }
  const result = await exports.deleteOne({ _id: doc._id })
  if (result.deletedCount === 0) throw apiError('notFound', 'export not found')
}

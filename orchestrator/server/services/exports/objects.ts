import type { Filter } from 'mongodb'
import type { ExportDoc } from '../../types/documents'
import { cancelActiveJobs } from '../../utils/jobs'
import type { Logger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { deleteObject, deletePrefix, isS3NotFound } from '../../utils/s3'

// The S3 objects of one export (docs/data-model.md §9, decision 23). Every delete goes by the stored key of each
// document: a jsonl or csv export is the one object `exports/<scanId>/<exportId>.<format>` (legacy
// `exports/<userId>/…`); a parquet export's stored key is its own prefix `exports/<scanId>/<exportId>/`, deleted only after EXPORT_PREFIX
// matched and the prefix ends in the export's own id, so a corrupted key can never widen a delete to other exports.
// deleteExport, the scanDelete job (deleteScanExports, also used by purgeUserScans), the user purge step and a failing
// parquet export (job.ts onFailed) all delete through here. Before the objects of an export that may still be written
// go, stopExportWrites ends its writes.

/** The stored key of a parquet export: `exports/<scanId>/<exportId>/`. */
export const EXPORT_PREFIX = /^exports\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/$/

/**
 * True when `key` is exactly the prefix of the parquet export `exportId`, and, when `scanId` is given, of that export
 * of that scan (the export's own `scanId`: /dl serves objects only below its own prefix).
 */
export function isExportPrefix(key: string, exportId: string, scanId?: string): boolean {
  const match = EXPORT_PREFIX.exec(key)
  return match !== null && match[2] === exportId && (scanId === undefined || match[1] === scanId)
}

/**
 * Deletes the objects of one export by its stored key: the prefix of a parquet export, the one object otherwise.
 * Objects that are already gone count as deleted (`log` notes them at debug). Throws for a key that ends with `/`
 * but is not the export's own prefix.
 */
export async function deleteExportObjects(doc: Pick<ExportDoc, '_id' | 'key'>, log?: Logger): Promise<void> {
  try {
    if (doc.key.endsWith('/')) {
      if (!isExportPrefix(doc.key, doc._id)) throw new Error(`refusing to delete prefix ${JSON.stringify(doc.key)} of export ${doc._id}`)
      await deletePrefix(doc.key)
    } else {
      await deleteObject(doc.key)
    }
  } catch (error) {
    if (!isS3NotFound(error)) throw error
    log?.debug('export objects already gone', { exportId: doc._id })
  }
}

/** The error of an export whose writes were stopped because it is being deleted. */
export const EXPORT_DELETED = { code: 'exportDeleted', message: 'the export is being deleted' } as const
/** The error of an export whose writes were stopped because its scan is being deleted (job.ts uses the same code). */
export const EXPORT_SCAN_DELETED = { code: 'scanUnavailable', message: 'the scan of this export was deleted' } as const

/**
 * Stops every write of the exports matching `filter`, before their objects are deleted: queued and running ones become
 * `failed` with `error`, then their active export jobs are cancelled. A handler that has not noticed the cancellation
 * yet (it does at its next lease renewal) can then neither commit a part nor become ready, because both need the
 * export `running`, and deletes the objects of its uncommitted write itself; without this, a part committed between
 * the listing of the prefix and the deletion of the document would stay behind. Returns the ids of the matching exports.
 */
export async function stopExportWrites(filter: Filter<ExportDoc>, error: { code: string; message: string }): Promise<string[]> {
  const { exports } = useCollections()
  const ids = (await exports.find(filter, { projection: { _id: 1 } }).toArray()).map((doc) => doc._id)
  if (ids.length === 0) return ids
  const now = new Date()
  await exports.updateMany(
    { _id: { $in: ids }, state: { $in: ['queued', 'running'] } },
    { $set: { state: 'failed', error: { code: error.code, message: error.message }, finishedAt: now, updatedAt: now } },
  )
  for (const id of ids) await cancelActiveJobs('export', id)
  return ids
}

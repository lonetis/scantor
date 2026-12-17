import { Readable } from 'node:stream'
import type { JobDoc } from '../../types/documents'
import type { Config } from '../../utils/config'
import { ApiError } from '../../utils/errors'
import { FatalJobError, type JobContext, type JobKindDefinition } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { uploadStream } from '../../utils/s3'
import { queryAnalysesCollection } from '../query/execute'
import { followScanSpace } from '../scans/follow'
import { deleteExportObjects } from './objects'
import { runParquetExport } from './parquet-job'
import { createRowFormatter, EXPORT_CONTENT_TYPES, exportDocuments, exportLines, type ExportCounters } from './rows'
import { validateExportSelection } from './service'

/*
 * The `export` job kind (reconciler component; docs/data-model.md §4.12, §6.9; security.md Q-8). A JSONL or CSV
 * export streams the selected analyses from the `scantor_query` client into the export's stored `key`
 * (`exports/<scanId>/<exportId>.<format>`; multipart upload) and marks the export `ready` with its row and byte counts.
 * The cursor `{afterSeq, part}` records progress through the scan's seq space; a job restarted after a lease expiry
 * writes the object again from the start (the upload overwrites it), because a partially uploaded object cannot be
 * resumed. A parquet export runs runParquetExport (parquet-job.ts), which commits parts and resumes at the next one;
 * when it fails, its objects are deleted (a failed export is never downloadable, so its committed parts would only hold
 * storage outside the per-scan cap). Stopping the runner refunds the attempt, so orchestrator restarts never use up the
 * attempts of a long export.
 *
 * Concurrency: a parquet export runs only while it holds one of the SCANTOR_EXPORT_PARQUET_WRITERS export writer slots
 * (it defers itself otherwise), so the kind runs that many jobs plus EXPORT_INLINE_JOB_SLOTS per process: the parquet
 * exports holding every writer still leave that many jobs to JSONL and CSV exports.
 */

/** The export jobs per process beyond one per export writer slot: what JSONL and CSV exports always have. */
export const EXPORT_INLINE_JOB_SLOTS = 4

/** The export jobs that run at once in one process. */
export function exportJobConcurrency(config: Pick<Config, 'exportParquetWriters'>): number {
  return config.exportParquetWriters + EXPORT_INLINE_JOB_SLOTS
}

function exportIdOf(job: JobDoc): string {
  const id = job.params.exportId
  if (typeof id !== 'string' || id !== job.subject.id) throw new FatalJobError('invalidParams', 'export job without a matching exportId')
  return id
}

/** Query rejections and timeouts cannot succeed on a retry: they end the job at once. */
function asJobError(error: unknown): unknown {
  if (error instanceof ApiError && (error.statusCode < 500 || error.code === 'queryTimeout')) {
    return new FatalJobError(error.code, error.message)
  }
  return error
}

async function runExport(job: JobDoc, ctx: JobContext): Promise<void> {
  const { exports, scans } = useCollections()
  const exportId = exportIdOf(job)
  const doc = await exports.findOne({ _id: exportId })
  if (!doc) throw new FatalJobError('notFound', `export ${exportId} no longer exists`)
  if (doc.state === 'ready') return
  const scan = await scans.findOne({ _id: doc.scanId })
  if (!scan || scan.state === 'deleting' || scan.state === 'deleted') {
    throw new FatalJobError('scanUnavailable', 'the scan of this export was deleted')
  }
  // Re-checked here: the scan's secret paths are authoritative at run time.
  const fields = validateExportSelection(scan, doc.filter, doc.fields ?? undefined)
  if (doc.format === 'parquet') {
    try {
      return await runParquetExport(job, ctx, doc, scan)
    } catch (error) {
      throw asJobError(error)
    }
  }

  const now = new Date()
  await exports.updateOne({ _id: exportId }, { $set: { state: 'running', error: null, updatedAt: now } })
  await ctx.saveCursor({ afterSeq: doc.afterSeq ?? -1, part: 0 }, { done: 0, total: null })

  const limits = { queryMaxTimeMs: ctx.config.queryMaxTimeMs, queryMaxDocs: ctx.config.queryMaxDocs }
  const collection = await queryAnalysesCollection()
  const counters: ExportCounters = { rows: 0, bytes: 0 }
  const selection = { scan, filter: doc.filter, afterSeq: doc.afterSeq, fields }
  const documents = exportDocuments(selection, doc.format, collection, limits, async ({ afterSeq, maxSeq }) => {
    if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error('export job aborted')
    await ctx.saveCursor({ afterSeq, part: 0 }, { done: afterSeq + 1, total: maxSeq + 1 })
  })
  const formatter = createRowFormatter(doc.format, fields, scan)
  try {
    // The signal aborts the multipart upload of a stopped attempt.
    await uploadStream(doc.key, Readable.from(exportLines(documents, formatter, counters)), EXPORT_CONTENT_TYPES[doc.format], undefined, ctx.signal)
  } catch (error) {
    throw asJobError(error)
  }

  // Never offer the download in a space the scan left (an export inserted from a scan read before a move whose
  // createExport did not follow it, e.g. after a crash): the export and its job take the scan's current space first.
  await followScanSpace(doc.scanId, doc, { exportIds: [exportId], jobIds: [job._id] })
  const finished = new Date()
  await exports.updateOne(
    { _id: exportId, state: 'running' },
    { $set: { state: 'ready', rows: counters.rows, bytes: counters.bytes, finishedAt: finished, updatedAt: finished } },
  )
  ctx.log.info('export ready', { exportId, scanId: doc.scanId, rows: counters.rows, bytes: counters.bytes })
}

export const exportJobKind: JobKindDefinition = {
  component: 'reconciler',
  concurrency: exportJobConcurrency,
  perUserConcurrency: (config) => config.userMaxConcurrentQueries,
  // Parquet exports are created with PARQUET_EXPORT_MAX_ATTEMPTS (service.ts).
  maxAttempts: 3,
  refundAttemptOnStop: true,
  handler: runExport,
  async onFailed(job, error, { log }) {
    const now = new Date()
    const failed = await useCollections().exports.findOneAndUpdate(
      { _id: String(job.params.exportId), state: { $in: ['queued', 'running'] } },
      { $set: { state: 'failed', error, finishedAt: now, updatedAt: now } },
      { projection: { _id: 1, format: 1, key: 1 } },
    )
    // A failed parquet export is never downloadable: its committed parts and snapshot go now (the lifecycle rule is the
    // backstop when this delete fails).
    if (failed?.format !== 'parquet') return
    await deleteExportObjects(failed, log).catch((err: unknown) =>
      log.warn('deleting the objects of a failed parquet export failed', { exportId: failed._id, err }),
    )
  },
}

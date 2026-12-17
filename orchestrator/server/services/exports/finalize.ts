import type { ExportDoc, ExportManifestInputsDoc, ExportParquetDoc, ObjectRefDoc } from '../../types/documents'
import { FatalJobError, type JobContext } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { putObject } from '../../utils/s3'
import { scantorVersion } from '../../utils/version'
import {
  INDEX_ARIA2_PATH,
  INDEX_PATH,
  indexAria2Text,
  indexEntries,
  indexText,
  JSON_CONTENT_TYPE,
  LIST_CONTENT_TYPE,
  MANIFEST_PATH,
  objectRef,
  sha256Sums,
  SUMS_PATH,
} from './lists'
import { buildExportManifest, manifestBytes, manifestInputsOf, storedManifestInputs } from './manifest'
import type { ExportSource } from './parquet-job'

// The finalize step of a parquet export (docs/data-model.md §4.14.3): once every part is committed it writes, in this
// order, the export manifest, SHA256SUMS (which covers the manifest, every table part and every list) and the two
// index lists (which name SHA256SUMS with its hash, so they come last). Each object's hash is known before the next is
// written, and every write is preceded by a lease check, so a handler that lost its job never overwrites what the one
// that took over wrote. All four are built from the export document and its schema snapshot alone: the first finalize
// freezes what the manifest takes from the scan, the build and the configuration into the document
// (`parquet.manifestInputs`, a write guarded by its absence), so a finalize that runs again after a crash or in a
// handler that took the job over writes the same keys with the same content, and the hashes the export stores always
// match the objects whichever handler marks it ready.

type ParquetExportDoc = ExportDoc & { parquet: ExportParquetDoc }

export interface FinalizedExport {
  final: NonNullable<ExportParquetDoc['final']>
  complete: boolean
  /** bytes of every own object: the committed parts and the final objects (the schema snapshot is internal and not counted) */
  bytes: number
  rows: number
  parts: number
  files: number
}

export interface FinalizeInput {
  exportId: string
  source: ExportSource
  ctx: JobContext
  /** the job progress to keep while the lease is checked */
  progress: { done: number; total: number }
}

/**
 * The frozen manifest inputs of a running export: stored by the first finalize from the scan as it is then (re-read,
 * so `scan` and `stats` describe it when the export became ready); a finalize that lost the race uses the stored ones.
 * Null when the export is no longer running.
 */
async function frozenManifestInputs(doc: ParquetExportDoc, ctx: JobContext): Promise<{ doc: ParquetExportDoc; inputs: ExportManifestInputsDoc } | null> {
  if (doc.parquet.manifestInputs) return { doc, inputs: doc.parquet.manifestInputs }
  const { exports, scans } = useCollections()
  const scan = await scans.findOne({ _id: doc.scanId })
  if (!scan || scan.state === 'deleting' || scan.state === 'deleted') throw new FatalJobError('scanUnavailable', 'the scan of this export was deleted')
  const inputs = storedManifestInputs(manifestInputsOf({ scan, config: ctx.config, scantorVersion }))
  const frozen = await exports.updateOne(
    { _id: doc._id, state: 'running', 'parquet.manifestInputs': null },
    { $set: { 'parquet.manifestInputs': inputs, updatedAt: new Date() } },
  )
  if (frozen.matchedCount > 0) return { doc, inputs }
  const current = (await exports.findOne({ _id: doc._id, state: 'running' })) as ParquetExportDoc | null
  return current?.parquet?.manifestInputs ? { doc: current, inputs: current.parquet.manifestInputs } : null
}

/** Writes the final objects of a running parquet export; null when it is no longer running (deleted, failed). */
export async function finalizeParquetExport(input: FinalizeInput): Promise<FinalizedExport | null> {
  const { ctx } = input
  const running = (await useCollections().exports.findOne({ _id: input.exportId, state: 'running' })) as ParquetExportDoc | null
  if (!running?.parquet) return null
  const frozen = await frozenManifestInputs(running, ctx)
  if (!frozen) return null
  const { doc, inputs } = frozen
  const parts = [...doc.parquet.parts].sort((a, b) => a.n - b.n)
  const store = async (path: string, body: Buffer, contentType: string): Promise<ObjectRefDoc> => {
    const ref = objectRef(path, body)
    // Throws LeaseLostError for a handler whose job another runner took over or that was cancelled.
    await ctx.setProgress(input.progress.done, input.progress.total)
    await putObject(doc.key + path, body, contentType)
    return ref
  }

  const manifest = buildExportManifest({ doc, source: input.source, inputs })
  const manifestRef = await store(MANIFEST_PATH, manifestBytes(manifest), JSON_CONTENT_TYPE)
  const sums = await store(SUMS_PATH, sha256Sums(manifestRef, parts), LIST_CONTENT_TYPE)
  const entries = indexEntries(manifestRef, sums, parts)
  const index = await store(INDEX_PATH, indexText(entries), LIST_CONTENT_TYPE)
  const indexAria2 = await store(INDEX_ARIA2_PATH, indexAria2Text(entries), LIST_CONTENT_TYPE)

  return {
    final: { manifest: manifestRef, sums, index, indexAria2 },
    complete: manifest.export.complete,
    bytes: doc.bytes + manifestRef.bytes + sums.bytes + index.bytes + indexAria2.bytes,
    rows: doc.rows,
    parts: parts.length,
    files: manifest.files.count,
  }
}

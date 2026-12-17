import type { DownloadLocation } from '#shared/types/common'
import type { ParquetExportSummary } from '#shared/types/exports'
import type { ExportDoc, ExportParquetDoc, ExportParquetTotals } from '../../types/documents'

// The state of a parquet export in its document (`parquet`, docs/data-model.md §4.14) and its summary in the Export
// representation (docs/api.md §2). The export job grows the state part by part; representations never read
// `parquet.parts` or `parquet.columnTree` (EXPORT_REPRESENTATION_PROJECTION, ./service.ts), so the summary is built from
// the counters alone and holds no link and no task-derived text.

/** The sums of an export without parts. */
export function emptyParquetTotals(): ExportParquetTotals {
  return {
    analysesBytes: 0,
    filesTableBytes: 0,
    listsBytes: 0,
    filesRows: 0,
    fileCount: 0,
    fileBytes: 0,
    listed: 0,
    listedBytes: 0,
    unlisted: 0,
    unverifiable: 0,
    nonconformingConfig: 0,
    nonconformingResult: 0,
    statuses: {},
  }
}

/** The state a parquet export is inserted with: no snapshot, no parts, zero totals. */
export function emptyParquetState(): ExportParquetDoc {
  return {
    source: null,
    snapshotAt: null,
    scanStateAtStart: null,
    untilSeq: null,
    schemaSource: null,
    columns: null,
    columnTree: null,
    partCount: 0,
    lastSeq: null,
    parts: [],
    totals: emptyParquetTotals(),
    manifestInputs: null,
    final: null,
    complete: null,
  }
}

/**
 * The seqs the export has covered of the range it reads, `(afterSeq ?? -1, untilSeq]`: up to `parquet.lastSeq`, where
 * the next part starts, all of it once the export is ready (a filter may leave the end of the range without rows). Null
 * before the first start, which fixes `untilSeq`.
 */
function progressOf(doc: Pick<ExportDoc, 'state' | 'afterSeq'>, parquet: Pick<ExportParquetDoc, 'untilSeq' | 'lastSeq'>): ParquetExportSummary['progress'] {
  if (parquet.untilSeq === null) return null
  const start = doc.afterSeq ?? -1
  const total = Math.max(0, parquet.untilSeq - start)
  if (doc.state === 'ready') return { done: total, total }
  const done = (parquet.lastSeq ?? start) - start
  return { done: Math.min(Math.max(0, done), total), total }
}

/**
 * The `parquet` summary of the representation. `manifestDownload` is the presigned GET of the export manifest, given
 * only for a ready export; without it (or before the finalize step stored the manifest) `manifest` is null.
 */
export function toParquetSummary(
  doc: Pick<ExportDoc, 'state' | 'afterSeq' | 'rows' | 'parquet'>,
  manifestDownload: DownloadLocation | null = null,
): ParquetExportSummary {
  const parquet = doc.parquet ?? emptyParquetState()
  const totals = { ...emptyParquetTotals(), ...parquet.totals }
  const manifest = doc.state === 'ready' ? parquet.final?.manifest : undefined
  return {
    parts: parquet.partCount,
    untilSeq: parquet.untilSeq,
    progress: progressOf(doc, parquet),
    tables: {
      analyses: { rows: doc.rows, bytes: totals.analysesBytes },
      files: { rows: totals.filesRows, bytes: totals.filesTableBytes },
    },
    files: { count: totals.fileCount, bytes: totals.fileBytes, listed: totals.listed, listedBytes: totals.listedBytes, unlisted: totals.unlisted },
    lists: { bytes: totals.listsBytes },
    schemaSource: parquet.schemaSource,
    columns: parquet.columns ? { config: parquet.columns.config, result: parquet.columns.result } : null,
    complete: parquet.complete,
    manifest: manifest && manifestDownload ? { bytes: manifest.bytes, sha256: manifest.sha256, download: manifestDownload } : null,
  }
}

import type { Collection, Document } from 'mongodb'
import { DEFAULT_CSV_COLUMNS } from '#shared/schemas/analyses'
import type { AnalysisStatus, ExportFormat, InlineExportFormat } from '#shared/utils/enums'
import type { AnalysisDoc } from '../../types/documents'
import { ApiError } from '../../utils/errors'
import { inclusionProjection, pickPaths, valueAtPath } from '../analyses/fields'
import { analysisMaskPatterns } from '../analyses/masking'
import { toApiAnalysis, toApiDocument } from '../analyses/representation'
import { mapQueryError } from '../query/errors'
import type { QueryLimits, QueryScan } from '../query/execute'
import { scopedFilter } from '../query/scope'
import { csvRow } from './csv'

/*
 * Export rows (docs/api.md §4.15, security.md DL-2, Q-8). Both the inline export and the background export job read
 * the scan's analyses in seq order from the `scantor_query` client, in seq ranges of EXPORT_SEQ_RANGE so every
 * query touches a bounded slice of the `{scanId, seq}` index and stays within SCANTOR_QUERY_MAX_TIME no matter how
 * selective the filter is. JSONL rows are whole (masked) analysis representations or the `fields` projection;
 * CSV rows hold the `fields` columns (default columns otherwise). Parquet exports read whole documents in smaller
 * ranges (EXPORT_PARQUET_RANGE) that shrink after a query timeout (shrinkOnTimeout) and turn them into rows of their
 * own (parquet-rows.ts).
 */

export const EXPORT_SEQ_RANGE = 10_000
/** The seq range of one query of a parquet export: whole documents, up to about 1.2 MiB each. */
export const EXPORT_PARQUET_RANGE = 2_000

export const EXPORT_CONTENT_TYPES: Record<InlineExportFormat, string> = {
  jsonl: 'application/x-ndjson',
  csv: 'text/csv; charset=utf-8',
}

export interface ExportSelection {
  scan: QueryScan
  /** the user filter, already validated by the query allowlist */
  filter: Record<string, unknown>
  status?: AnalysisStatus[]
  /** start after this seq (-1 or null: from the beginning) */
  afterSeq: number | null
  /** end with this seq (absent or null: with the newest analysis at the start; script analysis streams) */
  untilSeq?: number | null
  /** normalized representation paths, or null for whole documents / default CSV columns */
  fields: string[] | null
}

export interface ExportProgress {
  afterSeq: number
  maxSeq: number
}

/** The highest seq of the scan's analyses, or null when it has none. */
export async function highestSeq(collection: Collection<Document>, scan: QueryScan, limits: QueryLimits): Promise<number | null> {
  const doc = await collection.findOne(scopedFilter(scan), {
    sort: { seq: -1 },
    projection: { seq: 1 },
    maxTimeMS: limits.queryMaxTimeMs,
  })
  return typeof doc?.seq === 'number' ? doc.seq : null
}

function projectionFor(format: ExportFormat, fields: string[] | null): Document | undefined {
  if (fields) return inclusionProjection(fields)
  return format === 'csv' ? inclusionProjection([...DEFAULT_CSV_COLUMNS]) : undefined
}

export interface ExportDocumentsOptions {
  /** the seq range of one query (default EXPORT_SEQ_RANGE) */
  rangeSize?: number
  /**
   * A query timeout inside a range restarts the range after the last yielded seq with half the range (at least 1; a
   * timeout at 1 is rethrown); every range that completes doubles it again, up to `rangeSize`. Only for whole
   * documents (the restart needs their `seq`).
   */
  shrinkOnTimeout?: boolean
}

function isQueryTimeout(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'queryTimeout'
}

/**
 * The analyses of a selection in seq order. `onRange` runs after each completed seq range (progress, cursors,
 * cancellation checks).
 */
export async function* exportDocuments(
  selection: ExportSelection,
  format: ExportFormat,
  collection: Collection<Document>,
  limits: QueryLimits,
  onRange?: (progress: ExportProgress) => Promise<void> | void,
  options: ExportDocumentsOptions = {},
): AsyncGenerator<Document> {
  const rangeSize = options.rangeSize ?? EXPORT_SEQ_RANGE
  let maxSeq: number | null
  try {
    maxSeq = await highestSeq(collection, selection.scan, limits)
  } catch (error) {
    throw mapQueryError(error, 'filter')
  }
  if (maxSeq === null) return
  if (selection.untilSeq !== undefined && selection.untilSeq !== null) maxSeq = Math.min(maxSeq, selection.untilSeq)
  const projection = projectionFor(format, selection.fields)
  let after = selection.afterSeq ?? -1
  let range = rangeSize
  while (after < maxSeq) {
    const upper = Math.min(after + range, maxSeq)
    const clauses: Document[] = [selection.filter, { seq: { $gt: after, $lte: upper } }]
    if (selection.status && selection.status.length > 0) clauses.push({ status: { $in: selection.status } })
    const cursor = collection.find(scopedFilter(selection.scan, ...clauses), {
      projection,
      sort: { seq: 1 },
      maxTimeMS: limits.queryMaxTimeMs,
      allowDiskUse: false,
    })
    let yielded = after
    try {
      for await (const doc of cursor) {
        yield doc
        if (typeof doc.seq === 'number') yielded = doc.seq
      }
    } catch (error) {
      const mapped = mapQueryError(error, 'filter')
      if (!options.shrinkOnTimeout || !isQueryTimeout(mapped) || range <= 1) throw mapped
      // What was yielded stays yielded: the smaller range starts after it.
      after = yielded
      range = Math.max(1, Math.floor(range / 2))
      continue
    } finally {
      await cursor.close().catch(() => undefined)
    }
    after = upper
    if (options.shrinkOnTimeout) range = Math.min(rangeSize, range * 2)
    await onRange?.({ afterSeq: after, maxSeq })
  }
}

export interface RowFormatter {
  /** the first line of the file (CSV header), or null */
  header(): string | null
  row(doc: Document): string
}

/** The line formatter of a JSONL or CSV export (parquet exports write rows of their own, parquet-rows.ts). */
export function createRowFormatter(format: InlineExportFormat, fields: string[] | null, scan: QueryScan): RowFormatter {
  const patterns = analysisMaskPatterns(scan.secretPaths)
  switch (format) {
    case 'jsonl':
      return {
        header: () => null,
        row: (doc) => {
          const value = fields ? pickPaths(toApiDocument(doc, patterns), fields) : toApiAnalysis(doc as AnalysisDoc, patterns)
          return `${JSON.stringify(value)}\n`
        },
      }
    case 'csv': {
      const columns = fields ?? [...DEFAULT_CSV_COLUMNS]
      return {
        header: () => csvRow(columns),
        row: (doc) => {
          const representation = toApiDocument(doc, patterns)
          return csvRow(columns.map((column) => valueAtPath(representation, column)))
        },
      }
    }
    default:
      throw new Error(`no row formatter for the export format ${String(format satisfies never)}`)
  }
}

export interface ExportCounters {
  rows: number
  bytes: number
}

/** The lines of an export file; `counters` are updated as lines are produced. */
export async function* exportLines(
  documents: AsyncIterable<Document>,
  formatter: RowFormatter,
  counters: ExportCounters,
): AsyncGenerator<string> {
  const header = formatter.header()
  if (header !== null) {
    counters.bytes += Buffer.byteLength(header)
    yield header
  }
  for await (const doc of documents) {
    const line = formatter.row(doc)
    counters.rows += 1
    counters.bytes += Buffer.byteLength(line)
    yield line
  }
}

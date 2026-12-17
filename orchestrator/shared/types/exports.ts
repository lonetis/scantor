import type { ExportFormat, ExportState } from '../utils/enums'
import type { DownloadLocation, IsoDate } from './common'
import type { SpaceFields } from './groups'

// Export and download representations (docs/api.md §2, §4.15; docs/data-model.md §4.14). An export lives in its
// scan's space (`SpaceFields`, follows a scan move); `userId` is the user who requested it. A parquet export carries a
// `parquet` summary instead of `download`; its export links come only from getExportLinks (types/export-links.ts).

/** How a `config` or `result` column is typed: from the revision's schema, or as one JSON column (docs/data-model.md §4.14.2). */
export type ExportColumnMode = 'typed' | 'json'

/** Where the column types of a parquet export come from: the revision's schemas, or none (the revision was gone). */
export type ExportSchemaSource = 'revision' | 'none'

/** The summary of a parquet export (docs/api.md §2). Holds no link and no task-derived text. */
export interface ParquetExportSummary {
  /** parts committed so far */
  parts: number
  /** the scan's highest seq at the first start; null before it, -1 when the scan had no analyses */
  untilSeq: number | null
  /** seqs covered (running and ready); null before the first start */
  progress: { done: number; total: number } | null
  tables: { analyses: { rows: number; bytes: number }; files: { rows: number; bytes: number } }
  /**
   * the scan's files of the selected analyses, linked, never copied: `bytes` = the sizes of all `count` entries
   * (worker-reported, unlisted ones included); `listedBytes` = the sizes of the `listed` files, which the download lists
   * fetch (the same value as ExportLinks.files.bytes)
   */
  files: { count: number; bytes: number; listed: number; listedBytes: number; unlisted: number }
  /** the download lists */
  lists: { bytes: number }
  schemaSource: ExportSchemaSource | null
  columns: { config: ExportColumnMode; result: ExportColumnMode } | null
  /** every analysis of a terminal scan, densely (docs/data-model.md §4.14.3); null until `ready` */
  complete: boolean | null
  /** `ready` only: the export manifest, presigned GET (attachment, 10 minutes, DL-1), and its hash */
  manifest: { bytes: number; sha256: string; download: DownloadLocation } | null
}

export interface Export extends SpaceFields {
  id: string
  /** the creator: the user who requested the export */
  userId: string
  scanId: string
  format: ExportFormat
  filter: Record<string, unknown>
  /** always null for parquet */
  fields: string[] | null
  afterSeq: number | null
  state: ExportState
  /** parquet: bytes of the export's own objects so far (tables, lists, then the final objects) */
  bytes: number
  /** parquet: analyses rows so far */
  rows: number
  error: { code: string; message: string } | null
  jobId: string
  /** jsonl and csv: set when `ready`. */
  download?: DownloadLocation
  /** parquet only */
  parquet?: ParquetExportSummary
  createdAt: IsoDate
  finishedAt: IsoDate | null
  updatedAt: IsoDate
  expiresAt: IsoDate
}

export interface FileDownload {
  url: string
  expiresAt: IsoDate
  name: string
  size: number
  sha256: string
  contentType: string
  inline: boolean
}

export type FileContentEncoding = 'utf8' | 'base64'

/** One byte range of a stored file, inline (readAnalysisFile, readTestRunFile; docs/api.md §2, §4.15). */
export interface FileContent {
  name: string
  contentType: string
  /** of the whole file */
  size: number
  /** of the whole file */
  sha256: string
  /** the first byte returned */
  offset: number
  /** bytes returned; can be fewer than requested (a text page never ends inside a character) */
  length: number
  encoding: FileContentEncoding
  content: string
  /** `offset + length < size` */
  truncated: boolean
  /** `offset + length` when truncated, else null */
  nextOffset: number | null
}

import type { Analysis } from '#shared/types/analyses'
import type { FileRef } from '#shared/types/common'
import { exportFilePath, isExportFileId, LOWERCASE_UUID_PATTERN } from '#shared/utils/export-paths'
import type { AnalysisDoc } from '../../types/documents'
import { fileSeal } from '../../utils/export-links'
import { safeName } from '../../utils/s3'
import { toApiAnalysis } from '../analyses/representation'
import { analysisFileKey } from '../runtime/uploads'
import { SHA256_HEX } from './lists'

// The rows a parquet export feeds to its writer (docs/data-model.md §4.14.1, security.md SEC-2, DL-14). A row is the
// masked `Analysis` representation without `userId` (the scan's creator, constant per scan), with a `path` on each
// file: masking happens here, before the writer types anything, so secret positions reach it only as `***`.
//
// A `files[]` entry is listed (gets a path, a file seal and a line in the part's download lists) only when its stored
// key is exactly the key the server derives for it (services/runtime/uploads.ts), the analysis' execution id is a
// lowercase uuid, the file id is a lowercase uuid v4 and the id occurs first at this position of the analysis. Every
// other entry is unlisted (`path` null): a forged or duplicate FileRef can never put a path into a list. A listed file
// whose stored `sha256` is no lowercase SHA-256 is unverifiable: listed without a checksum.

/** One listed file of an analysis. */
export interface ListedFile {
  /** the position of the entry in the analysis' `files` */
  index: number
  seq: number
  fileId: string
  safeName: string
  /** `files/<seq>/<fileId>/<safeName>`: the local path and the tail of its link */
  path: string
  /** the file seal (utils/export-links.ts), minted only here */
  seal: string
  size: number
  /** lowercase hex, or null when unverifiable */
  sha256: string | null
}

/** A `files` element of a row: the FileRef and its path (null when unlisted). */
export type ParquetFileRow = FileRef & { path: string | null }

/** One row of the analyses table, as JSON on the writer's stdin. */
export type ParquetRow = Omit<Analysis, 'userId' | 'files'> & { files: ParquetFileRow[] }

/** The listed `files[]` entries of an analysis of `scanId`, with their seals for export `exportId` (§3.4 listing rule). */
export function listFiles(doc: Pick<AnalysisDoc, 'seq' | 'executionId' | 'files'>, scanId: string, exportId: string): ListedFile[] {
  const files = doc.files ?? []
  const executionId = doc.executionId
  if (typeof executionId !== 'string' || !LOWERCASE_UUID_PATTERN.test(executionId) || !Number.isSafeInteger(doc.seq) || doc.seq < 0) return []
  const seen = new Set<unknown>()
  const listed: ListedFile[] = []
  files.forEach((file, index) => {
    const first = !seen.has(file.id)
    seen.add(file.id)
    if (!first || typeof file.id !== 'string' || !isExportFileId(file.id) || typeof file.name !== 'string') return
    if (file.key !== analysisFileKey(scanId, doc.seq, executionId, file.id, file.name)) return
    const name = safeName(file.name)
    let path: string
    try {
      path = exportFilePath(doc.seq, file.id, name)
    } catch {
      return
    }
    listed.push({
      index,
      seq: doc.seq,
      fileId: file.id,
      safeName: name,
      path,
      seal: fileSeal(exportId, doc.seq, executionId, file.id, name),
      size: Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0,
      sha256: typeof file.sha256 === 'string' && SHA256_HEX.test(file.sha256) ? file.sha256 : null,
    })
  })
  return listed
}

/** The row of an analysis: masked with `patterns` (analysisMaskPatterns), without `userId`, files with their paths. */
export function parquetRow(doc: AnalysisDoc, patterns: readonly string[], listed: readonly ListedFile[]): ParquetRow {
  const { userId: _userId, ...row } = toApiAnalysis(doc, patterns)
  const paths = new Map(listed.map((file) => [file.index, file.path]))
  return { ...row, files: row.files.map((file, index) => ({ ...file, path: paths.get(index) ?? null })) }
}

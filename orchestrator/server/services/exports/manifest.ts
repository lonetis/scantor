import type { Scan } from '#shared/types/scans'
import type { AnalysisStatus, ScanState } from '#shared/utils/enums'
import { EXPORT_LINK_CUT_DIRS, EXPORT_PART_MAX_INPUT_BYTES } from '#shared/utils/export-paths'
import type { ColumnNode, ExportDoc, ExportManifestInputsDoc, ExportParquetDoc, ExportPartDoc, ScanDoc } from '../../types/documents'
import type { Config } from '../../utils/config'
import { isoDate } from '../../utils/serialize'
import { toApiScan } from '../scans/mappers'
import { INDEX_ARIA2_PATH, INDEX_PATH } from './lists'
import type { ExportSource } from './parquet-job'

// The export manifest `manifest.json` of a parquet export (schemas/export-manifest.schema.json, formatVersion 1;
// docs/data-model.md §4.14.3): the selection and how complete it is, a masked snapshot of the scan (picked from the
// `Scan` representation, so masking follows the API), the schema snapshot, the layout and column tree of the export
// tables, and every part and download list with size and SHA-256. What it takes from outside the export document (the
// scan, the build version, the part bounds and the files origin: manifestInputsOf) is frozen into the document by the
// first finalize step (`parquet.manifestInputs`), and it holds no time of the finalize step, so it is built from the
// export document and its schema snapshot alone: every finalize of the export writes the same bytes, whichever handler
// runs it and whatever changed meanwhile. It never holds a URL, an export link, a file seal or a secret
// (`downloads.filesOrigin` is only the origin of SCANTOR_S3_PUBLIC_URL).

export const EXPORT_FORMAT_VERSION = 1

/** Bounds of the writer's row groups (the header's limits), recorded in `layout.rowGroup`. */
export const EXPORT_ROW_GROUP = { analysesMaxRows: 65_536, analysesMaxInputBytes: 32 * 1024 ** 2, filesMaxRows: 262_144 } as const

/** Columns the analyses table leaves out. */
export const EXPORT_OMITTED_COLUMNS = ['userId'] as const

const TERMINAL_SCAN_STATES: readonly ScanState[] = ['completed', 'failed', 'cancelled']

type Statuses = Partial<Record<AnalysisStatus, number>>

interface ManifestObject {
  path: string
  bytes: number
  sha256: string
}

export interface ExportManifest {
  formatVersion: 1
  kind: 'scantor-parquet-export'
  scantorVersion: string
  export: {
    id: string
    createdAt: string
    expiresAt: string
    snapshotAt: string
    filter: Record<string, unknown>
    afterSeq: number | null
    untilSeq: number
    complete: boolean
    completeness: {
      selection: 'all' | 'filtered'
      scanStateAtStart: ScanState
      scanTerminal: boolean
      confirmed: number
      rows: number
      seqDense: boolean
    }
  }
  scan: Pick<Scan, 'id' | 'name' | 'state' | 'round' | 'createdAt' | 'startedAt' | 'completedAt' | 'task' | 'scanConfig'> & {
    revision: { id: string; number: number; ref: string; language: string }
    settings: Omit<Scan['settings'], 'nodeSelector'>
    scheduling: Pick<Scan['scheduling'], 'confirmed' | 'resolved'>
    stats: Omit<Scan['stats'], 'expectedTotal' | 'ratePerMin'>
  }
  schemas: {
    source: ExportSource['schemaSource']
    analysisConfig: Record<string, unknown> | null
    result: Record<string, unknown> | null
    fileRefPaths: string[]
    secretPaths: { analysisConfig: string[]; result: string[] }
  }
  layout: {
    sortedBy: ['seq']
    compression: 'zstd'
    structFieldOrder: 'schema' | 'alphabetical'
    rowGroup: { analysesMaxRows: number; analysesMaxInputBytes: number; filesMaxRows: number }
    part: { maxRows: number; maxFiles: number; maxInputBytes: number }
    filePath: 'files/{seq}/{fileId}/{safeName}'
    omittedColumns: string[]
  }
  columns: {
    config: { mode: 'typed' | 'json'; jsonPaths: string[] }
    result: { mode: 'typed' | 'json'; jsonPaths: string[] }
    analyses: ColumnNode[]
    files: ColumnNode[]
  }
  tables: {
    analyses: {
      rows: number
      bytes: number
      nonconforming: { config: number; result: number }
      parts: (ManifestObject & {
        part: number
        rows: number
        firstSeq: number | null
        lastSeq: number | null
        statuses: Statuses
        nonconforming: { config: number; result: number }
      })[]
    }
    files: {
      rows: number
      bytes: number
      parts: (ManifestObject & {
        part: number
        rows: number
        firstSeq: number | null
        lastSeq: number | null
        fileBytes: number
        listed: number
        unlisted: number
        unverifiable: number
      })[]
    }
  }
  statuses: Statuses
  files: { count: number; bytes: number; listed: number; listedBytes: number; unlisted: number; unverifiable: number }
  lists: (ManifestObject & { part: number; kind: 'txt' | 'aria2' | 'sha256'; lines: number })[]
  downloads: { filesOrigin: string; cutDirs: number; index: string; indexAria2: string }
}

type ManifestScan = ExportManifest['scan']

/** What the manifest takes from outside the export document, as frozen in `parquet.manifestInputs`. */
export interface ManifestInputs extends Omit<ExportManifestInputsDoc, 'scan'> {
  scan: ManifestScan
}

export interface ManifestInput {
  /** the export with its committed parts (`parquet.parts`) */
  doc: Pick<ExportDoc, '_id' | 'filter' | 'afterSeq' | 'createdAt' | 'expiresAt'> & { parquet: ExportParquetDoc }
  source: ExportSource
  /** the frozen inputs (`parquet.manifestInputs`) */
  inputs: ExportManifestInputsDoc
}

/**
 * The manifest inputs of the scan as it is now: its masked representation (omitted: taskConfig, nodeAllocations,
 * conditions, user ids, space fields and node data), the build version, the part bounds and the files origin.
 */
export function manifestInputsOf(input: {
  scan: ScanDoc
  config: Pick<Config, 's3PublicUrl' | 'exportParquetPartRows' | 'exportParquetPartFiles'>
  scantorVersion: string
}): ManifestInputs {
  const scan = toApiScan(input.scan, {})
  const { nodeSelector: _nodeSelector, ...settings } = scan.settings
  return {
    scan: {
      id: scan.id,
      name: scan.name,
      state: scan.state,
      round: scan.round,
      createdAt: scan.createdAt,
      startedAt: scan.startedAt,
      completedAt: scan.completedAt,
      task: { id: scan.task.id, name: scan.task.name },
      // Always the bare `<task>@<n>`: the manifest names no space.
      revision: { id: scan.revision.id, number: scan.revision.number, ref: `${scan.task.name}@${scan.revision.number}`, language: scan.revision.language },
      scanConfig: scan.scanConfig,
      settings,
      scheduling: { confirmed: scan.scheduling.confirmed, resolved: scan.scheduling.resolved },
      stats: {
        pending: scan.stats.pending,
        retrying: scan.stats.retrying,
        succeeded: scan.stats.succeeded,
        failed: scan.stats.failed,
        lost: scan.stats.lost,
        cancelled: scan.stats.cancelled,
        recountedAt: scan.stats.recountedAt,
      },
    },
    confirmed: input.scan.scheduling.confirmed,
    scantorVersion: input.scantorVersion,
    part: { maxRows: input.config.exportParquetPartRows, maxFiles: input.config.exportParquetPartFiles, maxInputBytes: EXPORT_PART_MAX_INPUT_BYTES },
    filesOrigin: new URL(input.config.s3PublicUrl).origin,
  }
}

/** The inputs in the form the export document stores them. */
export function storedManifestInputs(inputs: ManifestInputs): ExportManifestInputsDoc {
  return { ...inputs, scan: inputs.scan as unknown as Record<string, unknown> }
}

function addStatuses(target: Statuses, add: Statuses): void {
  for (const [status, count] of Object.entries(add) as [AnalysisStatus, number][]) if (count > 0) target[status] = (target[status] ?? 0) + count
}

function sum(parts: readonly ExportPartDoc[], value: (part: ExportPartDoc) => number): number {
  return parts.reduce((total, part) => total + value(part), 0)
}

/** True when the parts hold every analysis of a terminal scan, densely from seq 0 (docs/data-model.md §4.14.3). */
export function exportCompleteness(input: {
  filter: Record<string, unknown>
  afterSeq: number | null
  scanStateAtStart: ScanState
  confirmed: number
  parts: readonly Pick<ExportPartDoc, 'rows' | 'firstSeq' | 'lastSeq'>[]
}): ExportManifest['export']['completeness'] & { complete: boolean } {
  const rows = input.parts.reduce((total, part) => total + part.rows, 0)
  const selection = Object.keys(input.filter).length === 0 && input.afterSeq === null ? 'all' : 'filtered'
  const scanTerminal = TERMINAL_SCAN_STATES.includes(input.scanStateAtStart)
  const first = input.parts.at(0)
  const last = input.parts.at(-1)
  const seqDense = rows === 0 || (first?.firstSeq === 0 && last?.lastSeq === rows - 1)
  const complete = selection === 'all' && scanTerminal && rows === input.confirmed && seqDense
  return { selection, scanStateAtStart: input.scanStateAtStart, scanTerminal, confirmed: input.confirmed, rows, seqDense, complete }
}

/** The export manifest of a parquet export whose parts are all committed, from its document and schema snapshot alone. */
export function buildExportManifest(input: ManifestInput): ExportManifest {
  const { doc, source, inputs } = input
  const parquet = doc.parquet
  const parts = [...parquet.parts].sort((a, b) => a.n - b.n)
  if (parts.length === 0 || !parquet.columns || !parquet.columnTree || !parquet.snapshotAt || !parquet.scanStateAtStart || parquet.untilSeq === null) {
    throw new Error('the export manifest needs the snapshot and at least part 0')
  }
  const { complete, ...completeness } = exportCompleteness({
    filter: doc.filter,
    afterSeq: doc.afterSeq,
    scanStateAtStart: parquet.scanStateAtStart,
    confirmed: inputs.confirmed,
    parts,
  })
  const statuses: Statuses = {}
  for (const part of parts) addStatuses(statuses, part.statuses)

  return {
    formatVersion: EXPORT_FORMAT_VERSION,
    kind: 'scantor-parquet-export',
    scantorVersion: inputs.scantorVersion,
    export: {
      id: doc._id,
      createdAt: isoDate(doc.createdAt),
      expiresAt: isoDate(doc.expiresAt),
      snapshotAt: isoDate(parquet.snapshotAt),
      filter: doc.filter,
      afterSeq: doc.afterSeq,
      untilSeq: parquet.untilSeq,
      complete,
      completeness,
    },
    scan: inputs.scan as unknown as ManifestScan,
    schemas: {
      source: source.schemaSource,
      analysisConfig: source.schemas.analysisConfig,
      result: source.schemas.result,
      fileRefPaths: source.fileRefPaths,
      secretPaths: source.secretPaths,
    },
    layout: {
      sortedBy: ['seq'],
      compression: 'zstd',
      structFieldOrder: parquet.columnTree.structFieldOrder,
      rowGroup: { ...EXPORT_ROW_GROUP },
      part: { ...inputs.part },
      filePath: 'files/{seq}/{fileId}/{safeName}',
      omittedColumns: [...EXPORT_OMITTED_COLUMNS],
    },
    columns: {
      config: { mode: parquet.columns.config, jsonPaths: parquet.columns.configJsonPaths },
      result: { mode: parquet.columns.result, jsonPaths: parquet.columns.resultJsonPaths },
      analyses: parquet.columnTree.analyses,
      files: parquet.columnTree.files,
    },
    tables: {
      analyses: {
        rows: sum(parts, (part) => part.rows),
        bytes: sum(parts, (part) => part.analyses.bytes),
        nonconforming: { config: sum(parts, (part) => part.nonconforming.config), result: sum(parts, (part) => part.nonconforming.result) },
        parts: parts.map((part) => ({
          part: part.n,
          path: part.analyses.path,
          rows: part.rows,
          bytes: part.analyses.bytes,
          sha256: part.analyses.sha256,
          firstSeq: part.firstSeq,
          lastSeq: part.lastSeq,
          statuses: { ...part.statuses },
          nonconforming: { config: part.nonconforming.config, result: part.nonconforming.result },
        })),
      },
      files: {
        rows: sum(parts, (part) => part.files.rows),
        bytes: sum(parts, (part) => part.files.bytes),
        parts: parts.map((part) => ({
          part: part.n,
          path: part.files.path,
          rows: part.files.rows,
          bytes: part.files.bytes,
          sha256: part.files.sha256,
          firstSeq: part.firstSeq,
          lastSeq: part.lastSeq,
          fileBytes: part.files.fileBytes,
          listed: part.files.listed,
          unlisted: part.files.unlisted,
          unverifiable: part.files.unverifiable,
        })),
      },
    },
    statuses,
    files: {
      count: sum(parts, (part) => part.files.rows),
      bytes: sum(parts, (part) => part.files.fileBytes),
      listed: sum(parts, (part) => part.files.listed),
      listedBytes: sum(parts, (part) => part.files.listedBytes),
      unlisted: sum(parts, (part) => part.files.unlisted),
      unverifiable: sum(parts, (part) => part.files.unverifiable),
    },
    lists: parts.flatMap((part) =>
      part.lists
        ? (['txt', 'aria2', 'sha256'] as const).map((kind) => {
            const list = part.lists![kind]
            return { part: part.n, kind, path: list.path, lines: list.lines, bytes: list.bytes, sha256: list.sha256 }
          })
        : [],
    ),
    downloads: { filesOrigin: inputs.filesOrigin, cutDirs: EXPORT_LINK_CUT_DIRS, index: INDEX_PATH, indexAria2: INDEX_ARIA2_PATH },
  }
}

/** The bytes of manifest.json (pretty-printed JSON with a final newline). */
export function manifestBytes(manifest: ExportManifest): Buffer {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

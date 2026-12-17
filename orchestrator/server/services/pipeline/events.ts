import { Transform, type TransformCallback } from 'node:stream'
import type { BuildErrorPhase, ExportJsonReason } from '#shared/utils/enums'
import type { ExportColumnMode } from '#shared/types/exports'
import type { BuildErrorDoc, ColumnNode, DescriptionDoc, ScanSettingsDefaultsDoc } from '../../types/documents'

// Task-pipeline events (docs/tasks.md §9.8): NDJSON on the stdout of `scantor task build` (and `script build`,
// `task bundle`, `exports write-parquet`), one event per line, in order. The final event is always a `result`: a
// BuildResult for task builds, a BundleResult for `task bundle`, an ExportWriterResult for the export writer.

export type PipelinePhase = Exclude<BuildErrorPhase, 'config' | 'schedule'>
export type PipelineStream = 'pipeline' | 'build' | 'stdout' | 'stderr' | 'check'

export interface PackSummary {
  packSha256: string
  packBytes: number
  fileCount: number
  bytes: number
}

export interface BuildResultImage {
  ref: string
  id: string
  repository?: string
  tag?: string
  digest?: string
  bytes: number
  platform: { os: string; arch: string; variant?: string }
}

export interface BuildResult {
  ok: boolean
  pack: PackSummary | null
  manifest: Record<string, unknown> | null
  settingsDefaults: ScanSettingsDefaultsDoc | null
  language: string | null
  privileged: boolean | null
  baseImage: { ref: string; digest: string } | null
  image: BuildResultImage | null
  description: DescriptionDoc | null
  errors: BuildErrorDoc[]
  warnings: string[]
  durationsMs: Record<string, number>
}

/** The archive `scantor task bundle` wrote to its output (docs/tasks.md §9.11). */
export interface BundleArchive {
  /** `localhost/scantor/<task>:<number>`, the name inside the archive */
  image: string
  platform: { os: string; arch: string; variant?: string }
  /** size of the derived image */
  imageBytes: number
  /** size of the gzip archive written to the output */
  bytes: number
  /** SHA-256 (hex) of the gzip archive */
  sha256: string
  /** version of the runtime baked into the image */
  scantorVersion: string
}

/** The final `result` of `scantor task bundle`: phase `build` for content errors, `platform` for the rest. */
export interface BundleResult {
  ok: boolean
  bundle: BundleArchive | null
  errors: BuildErrorDoc[]
  warnings: string[]
  durationsMs: Record<string, number>
}

/** Bounds of one export writer run, all from the header (the writer reads no configuration of its own). */
export interface ExportWriterLimits {
  /** an analyses row group closes after this many rows */
  rowGroupRows: number
  /** an analyses row group closes after this many bytes of input JSON */
  rowGroupInputBytes: number
  /** a files row group closes after this many rows */
  filesRowGroupRows: number
  /** more leaves under one root make the whole root JSON */
  maxLeafColumns: number
  /** a deeper schema node becomes JSON */
  maxDepth: number
  /** a longer row line is invalid input (exit 2) */
  maxLineBytes: number
}

/**
 * The first stdin line of `scantor exports write-parquet` (schemas/export-writer.schema.json, docs/data-model.md
 * §4.14): the schema snapshot of the export and the bounds; one masked row per line follows, `seq` strictly increasing.
 * It carries no key, credential or link: the writer neither signs nor links.
 */
export interface ExportWriterHeader {
  v: 1
  exportId: string
  scanId: string
  /** the part number */
  part: number
  /** 8 lowercase hex characters, in the part's object names and footer metadata */
  writeId: string
  /** the revision's analysis config (input mode) and result (output mode) schemas; null maps the root to JSON */
  schemas: { analysisConfig: Record<string, unknown> | null; result: Record<string, unknown> | null }
  /** the scan's secret pointers of each root: those nodes become STRING (`***`) */
  secretPaths: { analysisConfig: string[]; result: string[] }
  limits: ExportWriterLimits
  /** written into the footer key-value `scantor.export` */
  metadata: { formatVersion: 1 }
}

/** The column mode of a `config` or `result` root and the paths that became JSON inside a typed root (sorted). */
export interface ExportWriterColumns {
  mode: ExportColumnMode
  jsonPaths: string[]
}

/**
 * The final `result` of `scantor exports write-parquet` (schemas/export-writer.schema.json): exit 0 with `ok`, or exit 2
 * (invalid input) with `errors`. `rows` and `files` count what was written to fd 3 and fd 4; the caller compares them
 * with what it sent.
 */
export interface ExportWriterResult {
  ok: boolean
  /** analyses rows written */
  rows: number
  /** files rows written */
  files: number
  nonconforming: { config: number; result: number }
  /** null when the writer failed before planning the columns */
  columns: { config: ExportWriterColumns; result: ExportWriterColumns } | null
  tree: { structFieldOrder: 'schema' | 'alphabetical'; analyses: ColumnNode[]; files: ColumnNode[] } | null
  /** schema nodes typed as JSON: the root column, the pointer inside its schema and the reason */
  warnings: { column: 'config' | 'result'; pointer: string; reason: ExportJsonReason }[]
  errors: BuildErrorDoc[]
  durationsMs: Record<string, number>
}

export interface PipelineEvent {
  v: number
  seq: number
  at: string
  phase: PipelinePhase
  type: 'log' | 'error' | 'result'
  stream?: PipelineStream
  level?: 'info' | 'warning'
  text?: string
  error?: BuildErrorDoc
  result?: BuildResult
}

/** The `log` event the binary emits before it blocks on the push gate (docs/tasks.md §9.7). */
export const PUSH_GATE_TEXT = 'waiting for push gate'

export function isPushGateEvent(event: PipelineEvent): boolean {
  return event.phase === 'push' && event.type === 'log' && event.text === PUSH_GATE_TEXT
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validates the shape of one decoded event line; null for anything that is not an event. */
export function parsePipelineEvent(line: string): PipelineEvent | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  if (typeof value.seq !== 'number' || typeof value.phase !== 'string' || typeof value.type !== 'string') return null
  if (value.type !== 'log' && value.type !== 'error' && value.type !== 'result') return null
  return value as unknown as PipelineEvent
}

/**
 * Splits a byte stream into lines (without the newline). Lines longer than `maxLineBytes` are dropped and
 * reported through `onOversized` instead of growing the buffer without bound.
 */
export class LineSplitter extends Transform {
  private buffer = ''
  private dropping = false

  constructor(
    private readonly maxLineBytes: number,
    private readonly onOversized: (length: number) => void = () => {},
  ) {
    super({ readableObjectMode: true })
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    const text = this.buffer + chunk.toString('utf8')
    const lines = text.split('\n')
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (this.dropping) {
        this.dropping = false
        continue
      }
      if (line.length > 0) this.push(line.endsWith('\r') ? line.slice(0, -1) : line)
    }
    if (this.buffer.length > this.maxLineBytes) {
      this.onOversized(this.buffer.length)
      this.buffer = ''
      this.dropping = true
    }
    callback()
  }

  override _flush(callback: TransformCallback): void {
    if (this.buffer.length > 0 && !this.dropping) this.push(this.buffer)
    this.buffer = ''
    callback()
  }
}

/** A BuildError of phase `platform` (Docker unreachable, internal failures, driver timeouts). */
export function platformError(message: string): BuildErrorDoc {
  return { phase: 'platform', message: message.slice(0, 4096) }
}

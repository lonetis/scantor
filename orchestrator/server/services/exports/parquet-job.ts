import { randomBytes } from 'node:crypto'
import { pipeline, Readable } from 'node:stream'
import type { UpdateFilter } from 'mongodb'
import type { ExportSchemaSource } from '#shared/types/exports'
import type { AnalysisStatus } from '#shared/utils/enums'
import { EXPORT_MAX_PARTS, EXPORT_PART_MAX_INPUT_BYTES } from '#shared/utils/export-paths'
import type { AnalysisDoc, ExportDoc, ExportParquetDoc, ExportPartDoc, JobDoc, ObjectRefDoc, ScanDoc } from '../../types/documents'
import { FatalJobError, type JobContext, JobDeferredError } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { deleteObject, getObjectStream, isS3NotFound, putObject, uploadStream } from '../../utils/s3'
import { analysisMaskPatterns } from '../analyses/masking'
import { ArchiveCounter } from '../pipeline/counter'
import type { ExportWriterHeader, ExportWriterLimits, ExportWriterResult } from '../pipeline/events'
import type { OutputReader, PipelineCommandOutcome } from '../pipeline/task-build'
import { mapQueryError } from '../query/errors'
import { queryAnalysesCollection } from '../query/execute'
import { followScanSpace } from '../scans/follow'
import { finalizeParquetExport } from './finalize'
import {
  type BuiltList,
  JSON_CONTENT_TYPE,
  LIST_CONTENT_TYPE,
  objectRef,
  PARQUET_CONTENT_TYPE,
  PartListBuilder,
  partObjects,
  partPaths,
  sourcePath,
} from './lists'
import { EXPORT_FORMAT_VERSION, EXPORT_ROW_GROUP } from './manifest'
import { listFiles, parquetRow } from './parquet-rows'
import { EXPORT_PARQUET_RANGE, exportDocuments, highestSeq } from './rows'
import { EXPORT_PART_TIMEOUT_MS, runExportWriter } from './writer'
import { useExportWriterSlots } from './writer-slots'

/*
 * Parquet exports (docs/data-model.md §4.14, §6.9; docs/architecture.md §11.12; security.md DL-14…DL-16): the `export`
 * job of an export of format `parquet` (job.ts dispatches here).
 *
 * 1. The first start takes the schema snapshot `source-<id>.json` (the revision's analysisConfig and result schemas,
 *    the scan's secret paths and FileRef paths; a random id per write, so the stored reference always names the bytes of
 *    the handler that stored it) and the scan's highest seq (`untilSeq`), so every part gets the same columns even when
 *    the revision is deleted meanwhile and no analysis added later is exported. Later starts read the snapshot back and
 *    check its SHA-256.
 * 2. Parts follow one another in seq order from the last committed one. Each part takes an export writer slot
 *    (writer-slots.ts: tryAcquire; without a free slot the job saves its cursor and defers itself, and the slots go
 *    round part by part between the exports that want one), feeds the masked rows of up to
 *    SCANTOR_EXPORT_PARQUET_PART_ROWS analyses, EXPORT_PART_MAX_INPUT_BYTES of row lines or
 *    SCANTOR_EXPORT_PARQUET_PART_FILES listed files to one `scantor exports write-parquet` subprocess (writer.ts), which
 *    writes both tables, streamed through a byte counter into S3, then stores the part's download lists. A part also
 *    closes at the end of a seq range once it has read analyses for EXPORT_PART_FEED_BUDGET_MS, so a selective filter
 *    on a large scan never keeps one part past the wall-clock limit (EXPORT_PART_TIMEOUT_MS, which covers reading the
 *    analyses too); the next part starts after that range.
 * 3. registerPart commits the part into the export document with a `$push` guarded by the number of committed parts.
 *    Every object of a write carries a random `writeId`, so a handler that lost its lease can neither overwrite nor
 *    commit a part a newer handler committed; it deletes what it wrote instead. A refused commit checks the lease: a
 *    handler that still holds it continues after the parts committed meanwhile. The document's parts are the truth;
 *    the job cursor `{afterSeq, part}` is advisory.
 * 4. Finalize (finalize.ts) writes the export manifest, SHA256SUMS and the index lists, and after a last lease check
 *    the export becomes `ready`.
 *
 * Content errors (writer exit 2, query rejections, more than EXPORT_MAX_PARTS parts) fail the export at once; writer
 * kills, timeouts, count mismatches and S3 or MongoDB errors are retried (PARQUET_EXPORT_MAX_ATTEMPTS of service.ts;
 * stopping the runner refunds the attempt).
 */

/** How long a parquet export waits before it tries again for a writer slot. */
export const EXPORT_WRITER_DEFER_MS = 15_000

/** The bounds the writer gets in its header (schemas/export-writer.schema.json). */
export const EXPORT_WRITER_LIMITS: ExportWriterLimits = {
  rowGroupRows: EXPORT_ROW_GROUP.analysesMaxRows,
  rowGroupInputBytes: EXPORT_ROW_GROUP.analysesMaxInputBytes,
  filesRowGroupRows: EXPORT_ROW_GROUP.filesMaxRows,
  maxLeafColumns: 1024,
  maxDepth: 16,
  maxLineBytes: 8 * 1024 ** 2,
}

/**
 * How long a part reads analyses before it closes at the end of the current seq range: half of the part's wall clock,
 * which leaves the writer and the uploads the other half.
 */
export const EXPORT_PART_FEED_BUDGET_MS = EXPORT_PART_TIMEOUT_MS / 2

let partMaxInputBytes = EXPORT_PART_MAX_INPUT_BYTES
let partFeedBudgetMs = EXPORT_PART_FEED_BUDGET_MS

/** Test seam: the input-bytes bound of a part (null restores EXPORT_PART_MAX_INPUT_BYTES). */
export function setPartMaxInputBytesForTesting(bytes: number | null): void {
  partMaxInputBytes = bytes ?? EXPORT_PART_MAX_INPUT_BYTES
}

/** Test seam: the feed budget of a part (null restores EXPORT_PART_FEED_BUDGET_MS). */
export function setPartFeedBudgetMsForTesting(ms: number | null): void {
  partFeedBudgetMs = ms ?? EXPORT_PART_FEED_BUDGET_MS
}

/** The schema snapshot of a parquet export, `source-<id>.json` (internal, never served). */
export interface ExportSource {
  formatVersion: 1
  schemaSource: ExportSchemaSource
  revision: { id: string; number: number }
  capturedAt: string
  schemas: { analysisConfig: Record<string, unknown> | null; result: Record<string, unknown> | null }
  /** the scan's secret paths of both roots: rows are masked with them, and the writer types those nodes as strings */
  secretPaths: { analysisConfig: string[]; result: string[] }
  fileRefPaths: string[]
}

/** One part written to S3 but not yet committed. */
export interface WrittenPart {
  part: ExportPartDoc
  /** the analyses ended before any bound of the part */
  exhausted: boolean
  /**
   * the seq the next part starts after: the part's lastSeq, or the end of the seq range it read when it closed at its
   * feed budget (every selected analysis up to it is in the part); null for an empty part 0
   */
  readThrough: number | null
  writerResult: ExportWriterResult
}

type ParquetExportDoc = ExportDoc & { parquet: ExportParquetDoc }

interface StoredObject {
  bytes: number
  sha256: string
}

export type WriterVerdict =
  | { state: 'ok'; result: ExportWriterResult; analyses: StoredObject; files: StoredObject }
  | { state: 'failed'; message: string }
  | { state: 'retry'; message: string; killed: boolean }

function firstLine(text: string | undefined): string | undefined {
  const line = text?.split('\n')[0]?.trim()
  return line ? line : undefined
}

/** Classifies the outcome of `scantor exports write-parquet` and of the uploads of both tables (pure). */
export function classifyWriterRun(
  outcome: PipelineCommandOutcome<ExportWriterResult>,
  stored: { analyses: StoredObject | null; files: StoredObject | null },
  sent: { rows: number; files: number },
  timeoutMs: number = EXPORT_PART_TIMEOUT_MS,
): WriterVerdict {
  const result = outcome.result
  const firstError = firstLine(result?.errors?.[0]?.message)
  const detail = outcome.stderrTail.trim().split('\n').at(-1) ?? ''
  const retry = (message: string, killed = false): WriterVerdict => ({ state: 'retry', message, killed })
  if (outcome.timedOut) return retry(`the Parquet writer exceeded ${Math.round(timeoutMs / 1000)} s`)
  // Exit 2 is rejected input only with the writer's failed result: without one it is a crash of the Go runtime (a
  // fatal error such as running out of memory, or a panic on another goroutine), which exits 2 as well.
  if (outcome.exitCode === 2 && result && !result.ok) {
    return { state: 'failed', message: firstError ?? (detail || 'the Parquet writer rejected its input') }
  }
  if (outcome.exitCode === 2) return retry(`the Parquet writer crashed (exit 2 without a result)${detail ? `: ${detail}` : ''}`)
  if (outcome.outputError) return retry(`storing the part failed: ${outcome.outputError.message}`)
  if (outcome.exitCode === 0 && result?.ok && result.columns && result.tree) {
    if (!stored.analyses || !stored.files) return retry('the part was not stored completely')
    if (result.rows !== sent.rows || result.files !== sent.files) {
      return retry(`the Parquet writer wrote ${result.rows} analyses and ${result.files} files rows of ${sent.rows} and ${sent.files} sent`)
    }
    return { state: 'ok', result, analyses: stored.analyses, files: stored.files }
  }
  if (outcome.exitCode === 0) return retry('the Parquet writer finished without a result')
  if (outcome.exitCode === null && !outcome.aborted) return retry(`the Parquet writer was killed${detail ? `: ${detail}` : ''}`, true)
  return retry(firstError ?? `the Parquet writer failed (exit ${outcome.exitCode ?? 'none'})${detail ? `: ${detail}` : ''}`)
}

/** The schema snapshot of `scan` (projection of script-runtime/bootstrap.ts): `none` without the revision's description. */
async function buildExportSource(scan: ScanDoc): Promise<ExportSource> {
  const revision = (await useCollections().revisions.findOne(
    { _id: scan.revision.id },
    { projection: { 'description.schemas.analysisConfig': 1, 'description.schemas.result': 1, 'description.fileRefPaths': 1 } },
  )) as { description?: { schemas?: { analysisConfig?: Record<string, unknown>; result?: Record<string, unknown> }; fileRefPaths?: string[] } | null } | null
  const description = revision?.description ?? null
  return {
    formatVersion: EXPORT_FORMAT_VERSION,
    schemaSource: description ? 'revision' : 'none',
    revision: { id: scan.revision.id, number: scan.revision.number },
    capturedAt: new Date().toISOString(),
    schemas: { analysisConfig: description?.schemas?.analysisConfig ?? null, result: description?.schemas?.result ?? null },
    secretPaths: { analysisConfig: [...(scan.secretPaths?.analysisConfig ?? [])], result: [...(scan.secretPaths?.result ?? [])] },
    fileRefPaths: description ? [...(description.fileRefPaths ?? [])] : [],
  }
}

/** Reads the schema snapshot back; a changed or missing snapshot fails the export (its parts would not match). */
async function readExportSource(prefix: string, ref: ObjectRefDoc): Promise<ExportSource> {
  const chunks: Buffer[] = []
  try {
    for await (const chunk of await getObjectStream(prefix + ref.path)) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  } catch (error) {
    if (isS3NotFound(error)) throw new FatalJobError('internal', 'the schema snapshot of the export is missing')
    throw error
  }
  const body = Buffer.concat(chunks)
  const read = objectRef(ref.path, body)
  if (read.bytes !== ref.bytes || read.sha256 !== ref.sha256) throw new FatalJobError('internal', 'the schema snapshot of the export changed')
  return JSON.parse(body.toString('utf8')) as ExportSource
}

/** Takes the snapshot at the first start or reads it back; returns it with the export's parquet state. */
async function exportSnapshot(doc: ParquetExportDoc, scan: ScanDoc, ctx: JobContext): Promise<{ source: ExportSource; parquet: ExportParquetDoc }> {
  if (doc.parquet.source) return { source: await readExportSource(doc.key, doc.parquet.source), parquet: doc.parquet }
  const { exports } = useCollections()
  const source = await buildExportSource(scan)
  const body = Buffer.from(`${JSON.stringify(source)}\n`, 'utf8')
  // A key of its own: a handler whose commit below loses can never overwrite the bytes the winner's reference names.
  const ref = objectRef(sourcePath(randomBytes(4).toString('hex')), body)
  let untilSeq: number
  try {
    untilSeq = (await highestSeq(await queryAnalysesCollection(), scan, ctx.config)) ?? -1
  } catch (error) {
    throw mapQueryError(error, 'filter')
  }
  // A handler that lost its lease writes no snapshot at all.
  await ctx.setProgress(0)
  await putObject(doc.key + ref.path, body, JSON_CONTENT_TYPE)
  const snapshotAt = new Date()
  const taken = await exports.updateOne(
    { _id: doc._id, 'parquet.source': null },
    {
      $set: {
        'parquet.source': ref,
        'parquet.snapshotAt': snapshotAt,
        'parquet.scanStateAtStart': scan.state,
        'parquet.untilSeq': untilSeq,
        'parquet.schemaSource': source.schemaSource,
      },
    },
  )
  if (taken.matchedCount > 0) {
    return { source, parquet: { ...doc.parquet, source: ref, snapshotAt, scanStateAtStart: scan.state, untilSeq, schemaSource: source.schemaSource } }
  }
  // Another handler took the snapshot first: drop ours and use its snapshot.
  await deleteWrittenObjects(doc.key, [ref.path], ctx)
  const current = await exports.findOne({ _id: doc._id })
  if (!current?.parquet?.source) throw new FatalJobError('notFound', `export ${doc._id} no longer exists`)
  return { source: await readExportSource(doc.key, current.parquet.source), parquet: current.parquet }
}

/** Deletes objects of a write that was not committed (best effort, by exact key). */
async function deleteWrittenObjects(prefix: string, paths: readonly string[], ctx: JobContext): Promise<void> {
  await Promise.all(
    paths.map((path) =>
      deleteObject(prefix + path).catch((error: unknown) => ctx.log.debug('deleting an uncommitted export object failed', { path, err: error })),
    ),
  )
}

/** The columns of a writer result in the form the export document stores them (from part 0). */
function storedColumns(result: ExportWriterResult): Pick<ExportParquetDoc, 'columns' | 'columnTree'> {
  if (!result.columns || !result.tree) return { columns: null, columnTree: null }
  const { config, result: resultColumn } = result.columns
  return {
    columns: { config: config.mode, result: resultColumn.mode, configJsonPaths: config.jsonPaths, resultJsonPaths: resultColumn.jsonPaths },
    columnTree: result.tree,
  }
}

/** JSON with sorted object keys: stored columns compare equal whatever order MongoDB returns their keys in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) =>
    node !== null && typeof node === 'object' && !Array.isArray(node)
      ? Object.fromEntries(Object.entries(node as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : node,
  )
}

/** Commits part `n` unless another handler committed it (or the export stopped running); false then. */
export async function registerPart(exportId: string, n: number, out: WrittenPart): Promise<boolean> {
  const { part, writerResult } = out
  const listsBytes = part.lists ? part.lists.txt.bytes + part.lists.aria2.bytes + part.lists.sha256.bytes : 0
  const inc: Record<string, number> = {
    rows: part.rows,
    bytes: part.analyses.bytes + part.files.bytes + listsBytes,
    'parquet.partCount': 1,
    'parquet.totals.analysesBytes': part.analyses.bytes,
    'parquet.totals.filesTableBytes': part.files.bytes,
    'parquet.totals.listsBytes': listsBytes,
    'parquet.totals.filesRows': part.files.rows,
    'parquet.totals.fileCount': part.files.rows,
    'parquet.totals.fileBytes': part.files.fileBytes,
    'parquet.totals.listed': part.files.listed,
    'parquet.totals.listedBytes': part.files.listedBytes,
    'parquet.totals.unlisted': part.files.unlisted,
    'parquet.totals.unverifiable': part.files.unverifiable,
    'parquet.totals.nonconformingConfig': part.nonconforming.config,
    'parquet.totals.nonconformingResult': part.nonconforming.result,
  }
  for (const [status, count] of Object.entries(part.statuses)) inc[`parquet.totals.statuses.${status}`] = count
  const set: Record<string, unknown> = { updatedAt: new Date() }
  if (out.readThrough !== null) set['parquet.lastSeq'] = out.readThrough
  if (n === 0) {
    const { columns, columnTree } = storedColumns(writerResult)
    set['parquet.columns'] = columns
    set['parquet.columnTree'] = columnTree
  }
  const committed = await useCollections().exports.updateOne({ _id: exportId, state: 'running', 'parquet.parts': { $size: n } }, {
    $push: { 'parquet.parts': part },
    $inc: inc,
    $set: set,
  } as UpdateFilter<ExportDoc>)
  return committed.matchedCount > 0
}

interface WritePartInput {
  doc: ParquetExportDoc
  scan: ScanDoc
  source: ExportSource
  n: number
  afterSeq: number
  untilSeq: number
  ctx: JobContext
}

interface PartCounts {
  rows: number
  inputBytes: number
  firstSeq: number | null
  lastSeq: number | null
  statuses: Partial<Record<AnalysisStatus, number>>
  fileRows: number
  fileBytes: number
  listed: number
  listedBytes: number
  unlisted: number
  unverifiable: number
}

function aborted(ctx: JobContext): unknown {
  return ctx.signal.reason ?? new Error('export job aborted')
}

/** Thrown at the end of a seq range when a part's feed budget is spent: the part closes there. */
class FeedBudgetSpent extends Error {
  constructor(readonly readThrough: number) {
    super(`the part read analyses for ${Math.round(partFeedBudgetMs / 1000)} s`)
    this.name = 'FeedBudgetSpent'
  }
}

/** Stores one built download list: a single chunk in one PUT, a longer list streamed from its chunks. */
async function storeList(key: string, list: BuiltList, signal: AbortSignal): Promise<void> {
  if (list.chunks.length <= 1) {
    signal.throwIfAborted()
    await putObject(key, list.chunks[0] ?? Buffer.alloc(0), LIST_CONTENT_TYPE)
    return
  }
  await uploadStream(key, Readable.from(list.chunks, { objectMode: false }), LIST_CONTENT_TYPE, undefined, signal)
}

/**
 * Writes part `n` (the analyses after `afterSeq`, up to `untilSeq` and the part's bounds) to S3: both tables through one
 * writer subprocess, then the download lists. Null when nothing is left after part 0; an empty export writes an empty
 * part 0, so readers' globs always match.
 */
export async function writePart(input: WritePartInput): Promise<WrittenPart | null> {
  const { doc, scan, source, n, ctx } = input
  const prefix = doc.key
  // Set when the writer starts reading rows: the peek before it does not count.
  let feedStartedAt: number | null = null
  const documents = exportDocuments(
    { scan, filter: doc.filter, afterSeq: input.afterSeq, untilSeq: input.untilSeq, fields: null },
    'parquet',
    await queryAnalysesCollection(),
    ctx.config,
    ({ afterSeq, maxSeq }) => {
      if (ctx.signal.aborted) throw aborted(ctx)
      // Every selected analysis up to afterSeq is in the part: it can close here and the next one start after it.
      if (feedStartedAt !== null && afterSeq < maxSeq && Date.now() - feedStartedAt >= partFeedBudgetMs) throw new FeedBudgetSpent(afterSeq)
    },
    { rangeSize: EXPORT_PARQUET_RANGE, shrinkOnTimeout: true },
  )
  const iterator = documents[Symbol.asyncIterator]()
  // Peeked before the writer starts: a part after part 0 is never empty.
  const first = await iterator.next()
  if (first.done && n > 0) return null

  const writeId = randomBytes(4).toString('hex')
  const paths = partPaths(n, writeId)
  const patterns = analysisMaskPatterns(source.secretPaths)
  const bounds = { rows: ctx.config.exportParquetPartRows, files: ctx.config.exportParquetPartFiles, inputBytes: partMaxInputBytes }
  const counts: PartCounts = {
    rows: 0,
    inputBytes: 0,
    firstSeq: null,
    lastSeq: null,
    statuses: {},
    fileRows: 0,
    fileBytes: 0,
    listed: 0,
    listedBytes: 0,
    unlisted: 0,
    unverifiable: 0,
  }
  const lists = new PartListBuilder()
  // Stops the writer when the job stops or reading the analyses fails (the error then fails the attempt).
  const stop = new AbortController()
  const onStop = () => stop.abort(aborted(ctx))
  const feed: { exhausted: boolean; failed: boolean; error: unknown; readThrough: number | null } = {
    exhausted: true,
    failed: false,
    error: undefined,
    readThrough: null,
  }

  async function* partLines(): AsyncGenerator<string> {
    feedStartedAt = Date.now()
    try {
      for (let next = first; !next.done; next = await iterator.next()) {
        const analysis = next.value as AnalysisDoc
        const listed = listFiles(analysis, doc.scanId, doc._id)
        const line = `${JSON.stringify(parquetRow(analysis, patterns, listed))}\n`
        const files = analysis.files ?? []
        counts.rows += 1
        counts.inputBytes += Buffer.byteLength(line)
        counts.firstSeq ??= analysis.seq
        counts.lastSeq = analysis.seq
        counts.statuses[analysis.status] = (counts.statuses[analysis.status] ?? 0) + 1
        counts.fileRows += files.length
        counts.fileBytes += files.reduce((total, file) => total + (Number.isSafeInteger(file.size) && file.size > 0 ? file.size : 0), 0)
        counts.listed += listed.length
        counts.listedBytes += listed.reduce((total, file) => total + file.size, 0)
        counts.unlisted += files.length - listed.length
        counts.unverifiable += listed.filter((file) => file.sha256 === null).length
        for (const file of listed) lists.add(file)
        yield line
        // A part closes after the analysis at which a bound is reached.
        if (counts.rows >= bounds.rows || counts.inputBytes >= bounds.inputBytes || counts.listed >= bounds.files) {
          feed.exhausted = false
          return
        }
      }
    } catch (error) {
      if (error instanceof FeedBudgetSpent) {
        feed.exhausted = false
        feed.readThrough = error.readThrough
        return
      }
      feed.failed = true
      feed.error = error
      stop.abort(error)
      throw error
    } finally {
      // Closes the analyses cursor of a part that ended at a bound or whose writer stopped reading.
      await iterator.return(undefined).catch(() => undefined)
    }
  }

  const counters: { analyses: ArchiveCounter | null; files: ArchiveCounter | null } = { analyses: null, files: null }
  const output =
    (table: 'analyses' | 'files'): OutputReader =>
    async (stream, signal) => {
      const counting = new ArchiveCounter()
      counters[table] = counting
      // A cut output destroys the counter with the error, so the upload aborts instead of completing.
      pipeline(stream, counting, () => {})
      try {
        await uploadStream(prefix + paths[table], counting, PARQUET_CONTENT_TYPE, undefined, signal)
      } finally {
        if (!counting.readableEnded) counting.destroy()
      }
    }

  const header: ExportWriterHeader = {
    v: 1,
    exportId: doc._id,
    scanId: doc.scanId,
    part: n,
    writeId,
    schemas: source.schemas,
    secretPaths: source.secretPaths,
    limits: EXPORT_WRITER_LIMITS,
    metadata: { formatVersion: EXPORT_FORMAT_VERSION },
  }
  let outcome: PipelineCommandOutcome<ExportWriterResult>
  try {
    ctx.signal.addEventListener('abort', onStop, { once: true })
    if (ctx.signal.aborted) onStop()
    outcome = await runExportWriter({
      header,
      rows: Readable.from(partLines()),
      analysesOutput: output('analyses'),
      filesOutput: output('files'),
      memoryBytes: ctx.config.exportParquetWriterMemoryBytes,
      timeoutMs: EXPORT_PART_TIMEOUT_MS,
      signal: stop.signal,
      log: ctx.log,
    })
  } finally {
    ctx.signal.removeEventListener('abort', onStop)
  }

  const discard = () => deleteWrittenObjects(prefix, [paths.analyses, paths.files], ctx)
  if (ctx.signal.aborted) {
    await discard()
    throw aborted(ctx)
  }
  if (feed.failed) {
    await discard()
    throw feed.error
  }
  const verdict = classifyWriterRun(
    outcome,
    { analyses: counters.analyses?.result() ?? null, files: counters.files?.result() ?? null },
    { rows: counts.rows, files: counts.fileRows },
  )
  if (verdict.state === 'failed') {
    await discard()
    throw new FatalJobError('exportWriterFailed', verdict.message)
  }
  if (verdict.state === 'retry') {
    await discard()
    if (ctx.job.attempts < ctx.job.maxAttempts) throw new Error(verdict.message)
    // The last attempt: a writer the kernel killed most likely ran out of memory.
    const hint = verdict.killed ? ' (raise SCANTOR_EXPORT_PARQUET_WRITER_MEMORY if it ran out of memory)' : ''
    throw new FatalJobError('exportWriterFailed', `${verdict.message}${hint}`)
  }

  let partLists: ExportPartDoc['lists'] = null
  if (counts.listed > 0) {
    const built = lists.build()
    try {
      for (const kind of ['txt', 'aria2', 'sha256'] as const) {
        if (ctx.signal.aborted) throw aborted(ctx)
        await storeList(prefix + paths[kind], built[kind], ctx.signal)
      }
    } catch (error) {
      await deleteWrittenObjects(prefix, [paths.analyses, paths.files, paths.txt, paths.aria2, paths.sha256], ctx)
      throw error
    }
    const ref = (kind: 'txt' | 'aria2' | 'sha256') => ({ path: paths[kind], bytes: built[kind].bytes, sha256: built[kind].sha256, lines: built[kind].lines })
    partLists = { txt: ref('txt'), aria2: ref('aria2'), sha256: ref('sha256') }
  }

  const result = verdict.result
  return {
    part: {
      n,
      writeId,
      firstSeq: counts.firstSeq,
      lastSeq: counts.lastSeq,
      rows: counts.rows,
      inputBytes: counts.inputBytes,
      statuses: counts.statuses,
      nonconforming: { config: result.nonconforming.config, result: result.nonconforming.result },
      analyses: { path: paths.analyses, bytes: verdict.analyses.bytes, sha256: verdict.analyses.sha256 },
      files: {
        path: paths.files,
        bytes: verdict.files.bytes,
        sha256: verdict.files.sha256,
        rows: counts.fileRows,
        fileBytes: counts.fileBytes,
        listed: counts.listed,
        listedBytes: counts.listedBytes,
        unlisted: counts.unlisted,
        unverifiable: counts.unverifiable,
      },
      lists: partLists,
      writtenAt: new Date(),
    },
    exhausted: feed.exhausted,
    readThrough: feed.readThrough ?? counts.lastSeq,
    writerResult: result,
  }
}

/** Runs (or resumes) the parquet export `doc` of `scan` to `ready`. */
export async function runParquetExport(job: JobDoc, ctx: JobContext, doc: ExportDoc, scan: ScanDoc): Promise<void> {
  const { exports } = useCollections()
  if (!doc.parquet || !doc.key.endsWith('/')) throw new FatalJobError('internal', 'the parquet export has no parquet state')
  const started = await exports.updateOne(
    { _id: doc._id, state: { $in: ['queued', 'running'] } },
    { $set: { state: 'running', error: null, updatedAt: new Date() } },
  )
  // Deleted or failed meanwhile.
  if (started.matchedCount === 0) return

  const { source, parquet } = await exportSnapshot(doc as ParquetExportDoc, scan, ctx)
  const untilSeq = parquet.untilSeq ?? -1
  const start = doc.afterSeq ?? -1
  const progressOf = (afterSeq: number) => ({ done: Math.max(0, afterSeq - start), total: Math.max(0, untilSeq - start) })
  let n = parquet.partCount
  let afterSeq = parquet.lastSeq ?? start
  // Every part must have the columns of part 0: one Parquet schema per table.
  let columns = parquet.columns && parquet.columnTree ? canonicalJson({ columns: parquet.columns, columnTree: parquet.columnTree }) : null
  const current = { ...doc, parquet } as ParquetExportDoc

  for (;;) {
    if (n >= EXPORT_MAX_PARTS) {
      throw new FatalJobError('exportTooLarge', `the export needs more than ${EXPORT_MAX_PARTS} parts; narrow it with filter or afterSeq`)
    }
    const release = useExportWriterSlots().tryAcquire(doc._id, job._id)
    if (!release) {
      await ctx.saveCursor({ afterSeq, part: n })
      throw new JobDeferredError(new Date(Date.now() + EXPORT_WRITER_DEFER_MS), 'waiting for a Parquet writer slot')
    }
    let out: WrittenPart | null
    try {
      out = await writePart({ doc: current, scan, source, n, afterSeq, untilSeq, ctx })
    } finally {
      release()
    }
    if (!out) break
    const written = out.part
    const partColumns = canonicalJson(storedColumns(out.writerResult))
    if (columns !== null && partColumns !== columns) {
      await deleteWrittenObjects(
        doc.key,
        partObjects(written).map(({ path }) => path),
        ctx,
      )
      throw new FatalJobError('internal', `the columns of part ${n} differ from those of the parts before it`)
    }
    if (!(await registerPart(doc._id, n, out))) {
      await deleteWrittenObjects(
        doc.key,
        partObjects(written).map(({ path }) => path),
        ctx,
      )
      // Another handler committed part n first, or the export stopped running. A lost lease ends here (LeaseLostError);
      // a handler that still holds it goes on from what the document holds now.
      await ctx.setProgress(progressOf(afterSeq).done, progressOf(afterSeq).total)
      const now = await exports.findOne(
        { _id: doc._id },
        { projection: { state: 1, 'parquet.partCount': 1, 'parquet.lastSeq': 1, 'parquet.columns': 1, 'parquet.columnTree': 1 } },
      )
      // Deleted, failed or made ready meanwhile.
      if (!now?.parquet || now.state !== 'running') return
      if (now.parquet.partCount <= n) throw new Error(`part ${n} of the export could not be committed`)
      n = now.parquet.partCount
      afterSeq = now.parquet.lastSeq ?? start
      columns = now.parquet.columns && now.parquet.columnTree ? canonicalJson({ columns: now.parquet.columns, columnTree: now.parquet.columnTree }) : null
      continue
    }
    columns ??= partColumns
    afterSeq = out.readThrough ?? afterSeq
    n += 1
    await ctx.saveCursor({ afterSeq, part: n }, progressOf(afterSeq))
    if (out.exhausted) break
    if (ctx.signal.aborted) throw aborted(ctx)
  }

  if (ctx.signal.aborted) throw aborted(ctx)
  const finalized = await finalizeParquetExport({ exportId: doc._id, source, ctx, progress: progressOf(afterSeq) })
  // Deleted or failed meanwhile.
  if (!finalized) return
  // Never offer the export in a space the scan left (see job.ts).
  await followScanSpace(doc.scanId, doc, { exportIds: [doc._id], jobIds: [job._id] })
  // A handler that lost its job never marks the export ready (the content of the final objects is the same either way).
  await ctx.setProgress(progressOf(afterSeq).done, progressOf(afterSeq).total)
  const finished = new Date()
  const ready = await exports.updateOne(
    { _id: doc._id, state: 'running' },
    {
      $set: {
        state: 'ready',
        'parquet.final': finalized.final,
        'parquet.complete': finalized.complete,
        bytes: finalized.bytes,
        finishedAt: finished,
        updatedAt: finished,
      },
    },
  )
  if (ready.matchedCount === 0) return
  ctx.log.info('export ready', { exportId: doc._id, scanId: doc.scanId, rows: finalized.rows, parts: finalized.parts, files: finalized.files })
}

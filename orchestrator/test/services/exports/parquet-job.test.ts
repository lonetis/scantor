import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseExportListLine } from '#shared/utils/export-paths'
import type { AnalysisDoc, ExportDoc, ExportParquetDoc, ExportPartDoc, JobDoc, RevisionDoc, ScanDoc } from '../../../server/types/documents'
import type { JobContext } from '../../../server/utils/jobs'
import { FakeCollection } from '../../helpers/fake-collection'
import { readRepoFile } from '../../helpers/repo'
import { scanDoc } from '../scans/fixtures'
import { analysis, OWNER, SCAN, streamableAnalyses, type StreamableAnalyses } from '../script-runtime/helpers'

// The parquet export job (docs/data-model.md §4.14, §6.9; docs/architecture.md §11.12) with a fake
// `scantor exports write-parquet` (fake-export-writer.mjs, through setScantorBinaryForTesting) and S3 in memory: parts
// closed at analysis boundaries by rows, listed files and input bytes, and at a seq range once their feed budget is
// spent; an empty export as part 0 alone; the schema snapshot taken once under a key of its own and reused; resuming
// after the last committed part; writeId object names; the `$size` guard and what a refused commit does; deferral
// without a writer slot and handing the slot to a waiting export after a part; a stopped job killing the writer; the
// failure classes; the exact bytes of the lists, the index lists and SHA256SUMS; and the export manifest of a ready
// export, the same bytes whenever its finalize runs again.

const FAKE = fileURLToPath(new URL('./fake-export-writer.mjs', import.meta.url))
const EXPORT_ID = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const TASK_ID = '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c'
const REVISION_ID = 'c2a9e4b1-7d3f-4e5a-9b8c-1d2e3f4a5b6c'
const PREFIX = `exports/${SCAN}/${EXPORT_ID}/`
const T0 = new Date('2026-12-17T10:00:00.000Z')
const RESULT_SCHEMA = { type: 'object', properties: { title: { type: 'string' } } }

type Doc = Record<string, unknown>

/** The exports collection with the `$push` and `$size` registerPart uses (the shared fake has neither). */
class ExportsFake extends FakeCollection<ExportDoc> {
  /**
   * runs once, before the next guarded commit is matched; `commitForeign(writeId)` commits the same part as the write
   * `writeId` of another handler (a racing handler commits first)
   */
  beforeCommit: ((commitForeign: (writeId: string) => Promise<void>) => Promise<void>) | null = null

  override async updateOne(filter: Doc, update: Doc | Doc[], options: { upsert?: boolean; arrayFilters?: Doc[] } = {}) {
    const { 'parquet.parts': guard, ...rest } = filter
    const { $push, ...others } = update as Record<string, Doc>
    if (guard === undefined && $push === undefined) return super.updateOne(filter, update, options)
    const part = $push!['parquet.parts'] as unknown as ExportPartDoc
    const hook = this.beforeCommit
    this.beforeCommit = null
    await hook?.(async (writeId) => {
      const foreign = JSON.parse(JSON.stringify(part).replaceAll(part.writeId, writeId)) as ExportPartDoc
      await this.commit(rest, guard, others, { ...foreign, writtenAt: new Date() })
    })
    return this.commit(rest, guard, others, part)
  }

  private async commit(rest: Doc, guard: unknown, others: Record<string, Doc>, part: ExportPartDoc) {
    const target = await this.findOne(rest)
    const parts = (target?.parquet?.parts ?? []) as ExportPartDoc[]
    if (!target || (guard && parts.length !== (guard as { $size: number }).$size)) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 }
    return super.updateOne(rest, { ...others, $set: { ...(others.$set ?? {}), 'parquet.parts': [...parts, part] } })
  }
}

const store = {
  exports: new ExportsFake('exports'),
  scans: new FakeCollection<ScanDoc>('scans'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  workers: new FakeCollection('workers'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
}
const state: { analyses: StreamableAnalyses } = { analyses: streamableAnalyses() }
const objects = new Map<string, { body: Buffer; contentType: string }>()
/** keys in the order their writes completed */
const writes: string[] = []
const deleted: string[] = []
const uploads: { key: string; aborted: boolean }[] = []
let onUploadChunk: ((key: string) => void) | null = null

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/query/execute', () => ({ queryAnalysesCollection: async () => state.analyses.collection }))
vi.mock('../../../server/utils/s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/utils/s3')>()),
  uploadStream: async (key: string, body: Readable, contentType: string, _metadata?: Record<string, string>, signal?: AbortSignal) => {
    const upload = { key, aborted: false }
    uploads.push(upload)
    const chunks: Buffer[] = []
    try {
      for await (const chunk of body) {
        chunks.push(chunk as Buffer)
        onUploadChunk?.(key)
      }
      signal?.throwIfAborted()
    } catch (error) {
      upload.aborted = true
      throw error
    }
    objects.set(key, { body: Buffer.concat(chunks), contentType })
    writes.push(key)
  },
  putObject: async (key: string, body: Buffer | string, contentType: string) => {
    objects.set(key, { body: Buffer.from(body), contentType })
    writes.push(key)
  },
  deleteObject: async (key: string) => {
    deleted.push(key)
    objects.delete(key)
  },
  getObjectStream: async (key: string) => {
    const object = objects.get(key)
    if (!object) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' })
    return Readable.from([object.body])
  },
  isS3NotFound: (error: unknown) => (error as Error | undefined)?.name === 'NoSuchKey',
}))
vi.mock('../../../server/utils/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/utils/keys')>()
  const keys = actual.createKeyring('parquet export job test secret')
  return { ...actual, useKeys: () => keys }
})

const { exportJobKind } = await import('../../../server/services/exports/job')
const { classifyWriterRun, setPartFeedBudgetMsForTesting, setPartMaxInputBytesForTesting } = await import('../../../server/services/exports/parquet-job')
const { PARQUET_EXPORT_MAX_ATTEMPTS } = await import('../../../server/services/exports/service')
const { emptyParquetState } = await import('../../../server/services/exports/parquet-state')
const { ExportWriterSlots, setExportWriterSlotsForTesting } = await import('../../../server/services/exports/writer-slots')
const { exportWriterArgs } = await import('../../../server/services/exports/writer')
const { setScantorBinaryForTesting } = await import('../../../server/services/pipeline/binary')
const { analysisFileKey } = await import('../../../server/services/runtime/uploads')
const { fileSeal } = await import('../../../server/utils/export-links')
const { parseConfig } = await import('../../../server/utils/config')
const { FatalJobError, JobDeferredError, LeaseLostError } = await import('../../../server/utils/jobs')

const validateManifest = new Ajv2020({ allErrors: true, strict: true }).compile(JSON.parse(readRepoFile('schemas/export-manifest.schema.json')))
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => quiet }
const baseConfig = { ...parseConfig({}).config, s3PublicUrl: 'https://s3.example.org' }
let config = baseConfig

// The fake writer behind a wrapper that tells it where to record its calls and read its mode (its environment is
// fixed by the driver).
const dir = mkdtempSync(join(tmpdir(), 'scantor-export-writer-'))
const wrapper = join(dir, 'scantor')
writeFileSync(wrapper, `#!/bin/sh\nexport FAKE_WRITER_DIR='${dir}'\nexec '${process.execPath}' '${FAKE}' "$@"\n`)
chmodSync(wrapper, 0o755)

interface WriterCall {
  args: string[]
  env: Record<string, string>
  mode: string
  header: { part: number; writeId: string; exportId: string; scanId: string; schemas: { analysisConfig: unknown; result: unknown }; secretPaths: unknown }
  rows: (Doc & { seq: number; files: (Doc & { path: string | null })[] })[] | null
}

function writerCalls(): WriterCall[] {
  const file = join(dir, 'calls.ndjson')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as WriterCall)
}

function setMode(mode: string, part?: number): void {
  writeFileSync(join(dir, part === undefined ? 'mode' : `mode.${part}`), mode)
}

function clearModes(): void {
  for (const name of ['mode', 'calls.ndjson', ...Array.from({ length: 8 }, (_, part) => `mode.${part}`)]) rmSync(join(dir, name), { force: true })
}

const hex = (value: number, width: number) => value.toString(16).padStart(width, '0')
const executionOf = (seq: number) => `e0000000-0000-4000-8000-${hex(seq, 12)}`
const fileIdOf = (seq: number, index: number) => `f${hex(seq, 7)}-${hex(index, 4)}-4000-8000-000000000000`

/** An analysis of SCAN with `fileCount` stored files (the derived keys) and one execution. */
function analysisWithFiles(seq: number, fileCount = 0, overrides: Partial<AnalysisDoc> = {}): AnalysisDoc {
  const executionId = executionOf(seq)
  const files = Array.from({ length: fileCount }, (_, index) => {
    const id = fileIdOf(seq, index)
    const name = `report ${index}.txt`
    const sha256 = createHash('sha256').update(`${seq}/${index}`).digest('hex')
    return { id, name, size: 10 + index, sha256, contentType: 'text/plain', key: analysisFileKey(SCAN, seq, executionId, id, name) }
  })
  return analysis(seq, { executionId, files, ...overrides })
}

function parquetExport(overrides: Partial<ExportDoc> = {}): ExportDoc {
  return {
    _id: EXPORT_ID,
    userId: OWNER,
    spaceId: OWNER,
    groupId: null,
    scanId: SCAN,
    format: 'parquet',
    filter: {},
    fields: null,
    afterSeq: null,
    state: 'queued',
    key: PREFIX,
    bytes: 0,
    rows: 0,
    error: null,
    jobId: 'job-1',
    linkEpoch: 0,
    parquet: emptyParquetState(),
    createdAt: T0,
    finishedAt: null,
    updatedAt: T0,
    expiresAt: new Date(T0.getTime() + 7 * 86_400_000),
    ...overrides,
  }
}

function job(attempts = 1): JobDoc {
  return {
    _id: 'job-1',
    kind: 'export',
    userId: OWNER,
    spaceId: OWNER,
    groupId: null,
    subject: { kind: 'export', id: EXPORT_ID },
    params: { exportId: EXPORT_ID },
    attempts,
    maxAttempts: PARQUET_EXPORT_MAX_ATTEMPTS,
  } as unknown as JobDoc
}

interface RunOptions {
  attempts?: number
  signal?: AbortSignal
  setProgress?: JobContext['setProgress']
}

function context(options: RunOptions = {}): JobContext {
  return {
    job: job(options.attempts),
    log: quiet as never,
    config,
    signal: options.signal ?? new AbortController().signal,
    saveCursor: vi.fn(async () => undefined),
    setProgress: vi.fn(options.setProgress ?? (async () => undefined)),
  }
}

async function run(options: RunOptions = {}): Promise<JobContext> {
  const ctx = context(options)
  await exportJobKind.handler(ctx.job, ctx)
  return ctx
}

async function failure(options: RunOptions = {}): Promise<unknown> {
  return run(options).then(
    () => null,
    (error: unknown) => error,
  )
}

function current(): ExportDoc & { parquet: ExportParquetDoc } {
  return store.exports.docs.find((doc) => doc._id === EXPORT_ID) as unknown as ExportDoc & { parquet: ExportParquetDoc }
}

function body(path: string): string {
  return objects.get(PREFIX + path)!.body.toString('utf8')
}

function sha256(text: Buffer | string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** A schema snapshot key: `source-<random id>.json`. */
const SOURCE_KEY = /\/source-[0-9a-f]{8}\.json$/

function sourceWrites(): string[] {
  return writes.filter((key) => SOURCE_KEY.test(key))
}

async function insertAnalyses(...docs: AnalysisDoc[]): Promise<void> {
  for (const doc of docs) await state.analyses.fake.insertOne(doc)
}

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  store.exports.beforeCommit = null
  state.analyses = streamableAnalyses()
  objects.clear()
  writes.length = 0
  deleted.length = 0
  uploads.length = 0
  onUploadChunk = null
  config = baseConfig
  clearModes()
  setScantorBinaryForTesting(wrapper)
  setExportWriterSlotsForTesting(new ExportWriterSlots(1, { wake: async () => undefined }))
  await store.scans.insertOne(
    scanDoc({
      _id: SCAN,
      userId: OWNER,
      state: 'completed',
      task: { id: TASK_ID, name: 'files' },
      revision: { ...scanDoc().revision, id: REVISION_ID, number: 3 },
      secretPaths: { taskConfig: [], scanConfig: [], analysisConfig: ['/token'], result: [] },
      scheduling: { confirmed: 5 },
    }),
  )
  await store.revisions.insertOne({
    _id: REVISION_ID,
    description: { schemas: { analysisConfig: { type: 'object' }, result: RESULT_SCHEMA }, fileRefPaths: ['/image'] },
  } as unknown as RevisionDoc)
  await store.exports.insertOne(parquetExport())
})

afterEach(() => {
  setPartMaxInputBytesForTesting(null)
  setPartFeedBudgetMsForTesting(null)
  setScantorBinaryForTesting(null)
  setExportWriterSlotsForTesting(null)
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('parquet export job', () => {
  it('writes parts of at most SCANTOR_EXPORT_PARQUET_PART_ROWS analyses, their lists and the final objects', async () => {
    config = { ...baseConfig, exportParquetPartRows: 2 }
    await insertAnalyses(...[0, 1, 2, 3, 4].map((seq) => analysisWithFiles(seq, seq === 2 ? 2 : 1)))
    const previousSecret = process.env.SCANTOR_SECRET
    process.env.SCANTOR_SECRET = 'must-not-reach-the-writer'
    let ctx: JobContext
    try {
      ctx = await run()
    } finally {
      process.env.SCANTOR_SECRET = previousSecret
      if (previousSecret === undefined) delete process.env.SCANTOR_SECRET
    }

    const doc = current()
    expect(doc).toMatchObject({ state: 'ready', rows: 5, parquet: { partCount: 3, lastSeq: 4, untilSeq: 4, schemaSource: 'revision', complete: true } })
    const parts = doc.parquet.parts
    expect(parts.map((part) => [part.n, part.firstSeq, part.lastSeq, part.rows])).toEqual([
      [0, 0, 1, 2],
      [1, 2, 3, 2],
      [2, 4, 4, 1],
    ])
    expect(parts[1]!.files).toMatchObject({ rows: 3, listed: 3, unlisted: 0, unverifiable: 0, fileBytes: 10 + 10 + 11 })
    expect(doc.parquet.totals).toMatchObject({ filesRows: 6, fileCount: 6, listed: 6, statuses: { succeeded: 5 } })
    expect(doc.parquet.columns).toEqual({ config: 'typed', result: 'typed', configJsonPaths: [], resultJsonPaths: ['/extra'] })

    // One writer per part, its header naming the part and the write id of its object names.
    const calls = writerCalls()
    expect(calls.map((call) => call.header.part)).toEqual([0, 1, 2])
    for (const [index, call] of calls.entries()) {
      expect(call.args).toEqual(exportWriterArgs())
      expect(call.header).toMatchObject({
        exportId: EXPORT_ID,
        scanId: SCAN,
        schemas: { result: RESULT_SCHEMA },
        secretPaths: { analysisConfig: ['/token'], result: [] },
      })
      expect(call.header.writeId).toMatch(/^[0-9a-f]{8}$/)
      const name = `part-${String(index).padStart(5, '0')}-${call.header.writeId}`
      expect(parts[index]!.analyses.path).toBe(`tables/analyses/${name}.parquet`)
      expect(parts[index]!.files.path).toBe(`tables/files/${name}.parquet`)
      expect(objects.get(PREFIX + parts[index]!.analyses.path)!.contentType).toBe('application/vnd.apache.parquet')
      // No key, credential or link in the writer's environment (the wrapper adds FAKE_*; sh may add PWD).
      const keys = Object.keys(call.env).filter((key) => !key.startsWith('FAKE_') && !['PWD', 'OLDPWD', 'SHLVL', '_'].includes(key))
      expect(keys.sort()).toEqual(['GOMAXPROCS', 'GOMEMLIMIT', 'HOME', 'PATH'])
      expect(call.env).toMatchObject({ GOMAXPROCS: '2', GOMEMLIMIT: String(config.exportParquetWriterMemoryBytes), HOME: '/tmp' })
    }
    // Masked rows without userId, files with their paths.
    const row = calls[0]!.rows![0]!
    expect(row).not.toHaveProperty('userId')
    expect(row.config).toEqual({ url: 'https://example.com/0', token: '***' })
    expect(row.files[0]!.path).toBe(`files/0/${fileIdOf(0, 0)}/report_0.txt`)

    // The order of the writes: the snapshot, per part its tables and then its lists, the final objects last.
    expect(writes[0]).toBe(PREFIX + doc.parquet.source!.path)
    expect(writes[0]).toMatch(SOURCE_KEY)
    expect(writes.slice(-4)).toEqual(['manifest.json', 'SHA256SUMS', 'index.txt', 'index.aria2'].map((path) => PREFIX + path))
    for (const part of parts) {
      const at = (path: string) => writes.indexOf(PREFIX + path)
      expect(Math.max(at(part.analyses.path), at(part.files.path))).toBeLessThan(at(part.lists!.txt.path))
      expect(at(part.lists!.txt.path)).toBeLessThan(at(part.lists!.aria2.path))
      expect(at(part.lists!.aria2.path)).toBeLessThan(at(part.lists!.sha256.path))
    }

    // The exact bytes of a download list (relative `<seal>/<path>` lines) and of its aria2 and sha256 twins.
    const listed = (seq: number, index: number) => {
      const id = fileIdOf(seq, index)
      const path = `files/${seq}/${id}/report_${index}.txt`
      return { line: `${fileSeal(EXPORT_ID, seq, executionOf(seq), id, `report_${index}.txt`)}/${path}`, path, sha: sha256(`${seq}/${index}`) }
    }
    const part1 = [listed(2, 0), listed(2, 1), listed(3, 0)]
    expect(body(parts[1]!.lists!.txt.path)).toBe(part1.map((file) => `${file.line}\n`).join(''))
    expect(body(parts[1]!.lists!.aria2.path)).toBe(part1.map((file) => `${file.line}\n  out=${file.path}\n  checksum=sha-256=${file.sha}\n`).join(''))
    expect(body(parts[1]!.lists!.sha256.path)).toBe(part1.map((file) => `${file.sha}  ${file.path}\n`).join(''))
    expect(parts[1]!.lists!.txt).toMatchObject({ lines: 3, bytes: Buffer.byteLength(body(parts[1]!.lists!.txt.path)) })
    for (const line of body(parts[1]!.lists!.txt.path).trimEnd().split('\n')) expect(parseExportListLine(line)).not.toBeNull()

    // index.txt and index.aria2: manifest, SHA256SUMS, then per part both tables and its lists; SHA256SUMS sorted by path.
    const final = doc.parquet.final!
    const own = parts.flatMap((part) => [part.analyses, part.files, part.lists!.txt, part.lists!.aria2, part.lists!.sha256])
    const entries = [final.manifest, final.sums, ...own]
    expect(body('index.txt')).toBe(entries.map((entry) => `o/${entry.path}\n`).join(''))
    expect(body('index.aria2')).toBe(entries.map((entry) => `o/${entry.path}\n  out=${entry.path}\n  checksum=sha-256=${entry.sha256}\n`).join(''))
    const summed = [final.manifest, ...own].sort((a, b) => (a.path < b.path ? -1 : 1))
    expect(body('SHA256SUMS')).toBe(summed.map((entry) => `${entry.sha256}  ${entry.path}\n`).join(''))
    for (const entry of [...entries, final.index, final.indexAria2]) {
      expect(sha256(objects.get(PREFIX + entry.path)!.body), entry.path).toBe(entry.sha256)
      expect(objects.get(PREFIX + entry.path)!.body.length).toBe(entry.bytes)
    }
    expect(objects.get(`${PREFIX}SHA256SUMS`)!.contentType).toBe('text/plain; charset=utf-8')
    // bytes: every own object but the internal snapshot.
    expect(doc.bytes).toBe([...entries, final.index, final.indexAria2].reduce((total, entry) => total + entry.bytes, 0))

    // The export manifest is valid, names the parts and holds no link.
    const manifest = JSON.parse(body('manifest.json'))
    expect(validateManifest(manifest), JSON.stringify(validateManifest.errors)).toBe(true)
    expect(manifest.tables.analyses.parts.map((part: { path: string }) => part.path)).toEqual(parts.map((part) => part.analyses.path))
    expect(body('manifest.json')).not.toContain('sdl_')
    // Progress in seqs covered, a lease check before every final write.
    expect(ctx!.saveCursor).toHaveBeenLastCalledWith({ afterSeq: 4, part: 3 }, { done: 5, total: 5 })
    expect(vi.mocked(ctx!.setProgress).mock.calls.length).toBeGreaterThanOrEqual(5)
  })

  it('closes a part after the analysis at which the listed files or the input bytes reach their bound', async () => {
    config = { ...baseConfig, exportParquetPartFiles: 3 }
    await insertAnalyses(...[0, 1, 2, 3, 4].map((seq) => analysisWithFiles(seq, 2)))
    await run()
    expect(current().parquet.parts.map((part) => [part.firstSeq, part.lastSeq, part.files.listed])).toEqual([
      [0, 1, 4],
      [2, 3, 4],
      [4, 4, 2],
    ])

    store.exports.docs.length = 0
    await store.exports.insertOne(parquetExport())
    objects.clear()
    config = baseConfig
    setPartMaxInputBytesForTesting(1)
    await run()
    expect(current().parquet.parts.map((part) => [part.firstSeq, part.lastSeq])).toEqual([0, 1, 2, 3, 4].map((seq) => [seq, seq]))
    expect(current().parquet.parts.every((part) => part.inputBytes > 1)).toBe(true)
  })

  it('writes only an empty part 0 for an export without analyses', async () => {
    await store.scans.updateOne({ _id: SCAN }, { $set: { 'scheduling.confirmed': 0 } })
    await run()
    const doc = current()
    expect(doc).toMatchObject({ state: 'ready', rows: 0, parquet: { partCount: 1, untilSeq: -1, lastSeq: null, complete: true } })
    expect(doc.parquet.parts[0]).toMatchObject({ n: 0, rows: 0, firstSeq: null, lastSeq: null, lists: null })
    expect(writerCalls().map((call) => call.rows)).toEqual([[]])
    expect(body('index.txt').trimEnd().split('\n')).toEqual([
      'o/manifest.json',
      'o/SHA256SUMS',
      `o/${doc.parquet.parts[0]!.analyses.path}`,
      `o/${doc.parquet.parts[0]!.files.path}`,
    ])
    expect(validateManifest(JSON.parse(body('manifest.json'))), JSON.stringify(validateManifest.errors)).toBe(true)
  })

  it('takes the snapshot once and resumes after the last committed part, also when the revision is gone', async () => {
    config = { ...baseConfig, exportParquetPartRows: 2 }
    await insertAnalyses(...[0, 1, 2, 3, 4].map((seq) => analysisWithFiles(seq, 1)))
    setMode('exit3', 1)
    const first = await failure()
    expect(first).toBeInstanceOf(Error)
    expect(first).not.toBeInstanceOf(FatalJobError)
    expect(current()).toMatchObject({ state: 'running', rows: 2, parquet: { partCount: 1, lastSeq: 1 } })
    // The failed write of part 1 deleted what it stored.
    const failedWrite = writerCalls()[1]!.header.writeId
    expect(deleted).toEqual(
      expect.arrayContaining([`${PREFIX}tables/analyses/part-00001-${failedWrite}.parquet`, `${PREFIX}tables/files/part-00001-${failedWrite}.parquet`]),
    )

    // An analysis added after the snapshot stays out; the revision's schemas live on in the snapshot.
    await insertAnalyses(analysisWithFiles(5, 1))
    store.revisions.docs.length = 0
    clearModes()
    await run()

    expect(sourceWrites()).toHaveLength(1)
    const calls = writerCalls()
    expect(calls.map((call) => [call.header.part, call.rows!.map((row) => row.seq)])).toEqual([
      [1, [2, 3]],
      [2, [4]],
    ])
    expect(calls.every((call) => JSON.stringify(call.header.schemas.result) === JSON.stringify(RESULT_SCHEMA))).toBe(true)
    expect(current()).toMatchObject({ state: 'ready', rows: 5, parquet: { partCount: 3, untilSeq: 4, schemaSource: 'revision', complete: true } })
    expect(new Set(current().parquet.parts.map((part) => part.writeId)).size).toBe(3)
  })

  it('maps the roots to JSON when the revision was gone at the first start', async () => {
    store.revisions.docs.length = 0
    await insertAnalyses(analysisWithFiles(0))
    await run()
    expect(writerCalls()[0]!.header.schemas).toEqual({ analysisConfig: null, result: null })
    expect(current().parquet).toMatchObject({ schemaSource: 'none', columns: { config: 'json', result: 'json' } })
    expect(JSON.parse(body('manifest.json')).schemas).toMatchObject({ source: 'none', analysisConfig: null, result: null, fileRefPaths: [] })
  })

  /** The objects of the write `writeId` of part `n`. */
  function partKeys(n: number, writeId: string): string[] {
    const name = `${String(n).padStart(5, '0')}-${writeId}`
    return [
      `tables/analyses/part-${name}.parquet`,
      `tables/files/part-${name}.parquet`,
      ...['txt', 'aria2', 'sha256'].map((kind) => `lists/files-${name}.${kind}`),
    ]
      .map((path) => PREFIX + path)
      .sort()
  }

  it('continues after a part another handler committed meanwhile, deleting its own write of it', async () => {
    config = { ...baseConfig, exportParquetPartRows: 1 }
    await insertAnalyses(analysisWithFiles(0, 1), analysisWithFiles(1, 1))
    store.exports.beforeCommit = (commitForeign) => commitForeign('aaaaaaaa')
    await run()
    const [own, next] = writerCalls().map((call) => call.header.writeId) as [string, string]
    expect(deleted.sort()).toEqual(partKeys(0, own))
    expect(current()).toMatchObject({ state: 'ready', rows: 2, parquet: { partCount: 2 } })
    expect(current().parquet.parts.map((part) => [part.n, part.writeId, part.firstSeq])).toEqual([
      [0, 'aaaaaaaa', 0],
      [1, next, 1],
    ])
    expect(writerCalls().map((call) => [call.header.part, call.rows!.map((row) => row.seq)])).toEqual([
      [0, [0]],
      [1, [1]],
    ])
  })

  it('gives up when its commit is refused and its lease is gone', async () => {
    await insertAnalyses(analysisWithFiles(0, 1))
    store.exports.beforeCommit = (commitForeign) => commitForeign('aaaaaaaa')
    let checks = 0
    const error = await failure({
      setProgress: async () => {
        // the first check guards the snapshot, the second follows the refused commit
        if (++checks === 2) throw new LeaseLostError('job-1')
      },
    })
    expect(error).toBeInstanceOf(LeaseLostError)
    expect(deleted.sort()).toEqual(partKeys(0, writerCalls()[0]!.header.writeId))
    expect(current().parquet.parts.map((part) => part.writeId)).toEqual(['aaaaaaaa'])
  })

  it('ends without an error when the export stopped running before its commit, deleting its write', async () => {
    await insertAnalyses(analysisWithFiles(0, 1))
    store.exports.beforeCommit = async () => {
      await store.exports.updateOne({ _id: EXPORT_ID }, { $set: { state: 'failed' } })
    }
    expect(await failure()).toBeNull()
    expect(deleted.sort()).toEqual(partKeys(0, writerCalls()[0]!.header.writeId))
    expect(current()).toMatchObject({ state: 'failed', parquet: { partCount: 0, parts: [] } })
  })

  it('retries a refused commit that no other handler explains', async () => {
    await insertAnalyses(analysisWithFiles(0, 1))
    const stray = { n: 0, writeId: 'aaaaaaaa' } as ExportPartDoc
    store.exports.beforeCommit = async () => {
      current().parquet.parts.push(stray)
    }
    const error = await failure()
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(FatalJobError)
    expect(error).not.toBeInstanceOf(LeaseLostError)
    expect((error as Error).message).toMatch(/part 0 of the export could not be committed/)
    expect(deleted.sort()).toEqual(partKeys(0, writerCalls()[0]!.header.writeId))
    expect(current().parquet).toMatchObject({ partCount: 0, parts: [stray] })
  })

  it('defers itself without a free writer slot, after saving its cursor', async () => {
    const slots = new ExportWriterSlots(1, { wake: async () => undefined })
    const held = slots.tryAcquire('another-export', 'job-2')!
    setExportWriterSlotsForTesting(slots)
    await insertAnalyses(analysisWithFiles(0))
    const ctx = context()
    const error = await exportJobKind.handler(ctx.job, ctx).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(JobDeferredError)
    expect((error as InstanceType<typeof JobDeferredError>).until.getTime()).toBeGreaterThan(Date.now())
    expect(ctx.saveCursor).toHaveBeenCalledWith({ afterSeq: -1, part: 0 })
    expect(writerCalls()).toEqual([])
    expect(current()).toMatchObject({ state: 'running', parquet: { partCount: 0, untilSeq: 0 } })
    held()
    await run()
    expect(current().state).toBe('ready')
    expect(sourceWrites()).toHaveLength(1)
  })

  it('hands the writer slot to a waiting export after a part, and continues once it gets the slot back', async () => {
    config = { ...baseConfig, exportParquetPartRows: 1 }
    const woken: string[] = []
    const slots = new ExportWriterSlots(1, { wake: async (jobId) => void woken.push(jobId) })
    setExportWriterSlotsForTesting(slots)
    await insertAnalyses(analysisWithFiles(0), analysisWithFiles(1))
    // While part 0 is written, another export asks for the slot and waits.
    let waiting: ReturnType<typeof slots.tryAcquire> | undefined
    onUploadChunk = () => {
      if (waiting === undefined) waiting = slots.tryAcquire('another-export', 'job-2')
    }
    const ctx = context()
    const error = await exportJobKind.handler(ctx.job, ctx).catch((caught: unknown) => caught)
    expect(waiting).toBeNull()
    expect(error).toBeInstanceOf(JobDeferredError)
    expect(woken).toEqual(['job-2'])
    expect(current().parquet.partCount).toBe(1)
    expect(ctx.saveCursor).toHaveBeenLastCalledWith({ afterSeq: 0, part: 1 })
    expect(slots.waiting).toEqual(['another-export', EXPORT_ID])

    // The other export writes its part; then this one is woken and continues where it stopped.
    onUploadChunk = null
    slots.tryAcquire('another-export', 'job-2')!()
    expect(woken).toEqual(['job-2', 'job-1'])
    await run()
    expect(current()).toMatchObject({ state: 'ready', parquet: { partCount: 2 } })
  })

  it('closes a part at the end of a seq range once its feed budget is spent, and starts the next one after it', async () => {
    // A selective filter: two matches far apart, in different seq ranges of EXPORT_PARQUET_RANGE (2 000).
    await insertAnalyses(analysisWithFiles(0, 0, { status: 'failed' }), analysisWithFiles(2500), analysisWithFiles(5000, 0, { status: 'failed' }))
    await store.exports.updateOne({ _id: EXPORT_ID }, { $set: { filter: { status: 'failed' } } })
    setPartFeedBudgetMsForTesting(0)
    const ctx = await run()
    expect(writerCalls().map((call) => [call.header.part, call.rows!.map((row) => row.seq)])).toEqual([
      [0, [0]],
      [1, [5000]],
    ])
    // The first part read through seq 1999: the next one started after it, not after seq 0.
    expect(ctx.saveCursor).toHaveBeenCalledWith({ afterSeq: 1999, part: 1 }, { done: 2000, total: 5001 })
    expect(current()).toMatchObject({ state: 'ready', rows: 2, parquet: { partCount: 2, lastSeq: 5000 } })
    expect(current().parquet.parts.map((part) => [part.firstSeq, part.lastSeq])).toEqual([
      [0, 0],
      [5000, 5000],
    ])

    // Without the budget spent the same selection is one part.
    store.exports.docs.length = 0
    await store.exports.insertOne(parquetExport({ filter: { status: 'failed' } }))
    clearModes()
    setPartFeedBudgetMsForTesting(null)
    await run()
    expect(writerCalls().map((call) => call.rows!.map((row) => row.seq))).toEqual([[0, 5000]])
  })

  it('stores the schema snapshot under a key of its own, and drops it when another handler’s snapshot won', async () => {
    await insertAnalyses(analysisWithFiles(0))
    const winner = Buffer.from(
      `${JSON.stringify({
        formatVersion: 1,
        schemaSource: 'revision',
        revision: { id: REVISION_ID, number: 3 },
        capturedAt: T0.toISOString(),
        schemas: { analysisConfig: { type: 'object' }, result: RESULT_SCHEMA },
        secretPaths: { analysisConfig: ['/token'], result: [] },
        fileRefPaths: ['/image'],
      })}\n`,
    )
    const winnerRef = { path: 'source-aaaaaaaa.json', bytes: winner.length, sha256: sha256(winner) }
    const updateOne = store.exports.updateOne.bind(store.exports)
    // The other handler stores its snapshot and its reference between this handler's write and its commit.
    const spy = vi.spyOn(store.exports, 'updateOne').mockImplementation(async (filter, update, options) => {
      if ((filter as Doc)['parquet.source'] === null && current().parquet.source === null) {
        objects.set(PREFIX + winnerRef.path, { body: winner, contentType: 'application/json' })
        await updateOne(
          { _id: EXPORT_ID },
          {
            $set: {
              'parquet.source': winnerRef,
              'parquet.snapshotAt': T0,
              'parquet.scanStateAtStart': 'completed',
              'parquet.untilSeq': 0,
              'parquet.schemaSource': 'revision',
            },
          },
        )
      }
      return updateOne(filter, update, options)
    })
    try {
      await run()
    } finally {
      spy.mockRestore()
    }
    const own = sourceWrites()
    expect(own).toHaveLength(1)
    expect(own[0]).not.toBe(PREFIX + winnerRef.path)
    expect(deleted).toContain(own[0])
    expect(objects.has(own[0]!)).toBe(false)
    expect(objects.get(PREFIX + winnerRef.path)!.body).toEqual(winner)
    expect(current()).toMatchObject({ state: 'ready', parquet: { source: winnerRef } })
  })

  it('kills the writer and aborts the uploads of a stopped job', async () => {
    setMode('hang')
    await insertAnalyses(analysisWithFiles(0, 1))
    const controller = new AbortController()
    onUploadChunk = () => controller.abort(new LeaseLostError('job-1'))
    const startedAt = Date.now()
    const error = await failure({ signal: controller.signal })
    expect(error).toBeInstanceOf(LeaseLostError)
    expect(Date.now() - startedAt).toBeLessThan(8000)
    expect(uploads.length).toBe(2)
    expect(uploads.every((upload) => upload.aborted)).toBe(true)
    expect(current().parquet.partCount).toBe(0)
    expect([...objects.keys()].filter((key) => key.includes('/tables/'))).toEqual([])
  })

  it('fails the export at once when the writer rejects its input (exit 2)', async () => {
    setMode('exit2')
    await insertAnalyses(analysisWithFiles(0))
    const error = await failure()
    expect(error).toBeInstanceOf(FatalJobError)
    expect(error).toMatchObject({ code: 'exportWriterFailed', message: 'line 2: seq 3 does not follow seq 7' })
  })

  it('retries a count mismatch and a killed writer, and names the writer memory after the last attempt', async () => {
    await insertAnalyses(analysisWithFiles(0), analysisWithFiles(1))
    setMode('miscount')
    const mismatch = await failure()
    expect(mismatch).not.toBeInstanceOf(FatalJobError)
    expect((mismatch as Error).message).toMatch(/wrote 1 analyses and 0 files rows of 2 and 0 sent/)

    setMode('kill')
    const killed = await failure()
    expect(killed).not.toBeInstanceOf(FatalJobError)
    expect((killed as Error).message).toMatch(/killed/)
    expect((killed as Error).message).not.toMatch(/SCANTOR_EXPORT_PARQUET_WRITER_MEMORY/)
    const last = await failure({ attempts: PARQUET_EXPORT_MAX_ATTEMPTS })
    expect(last).toBeInstanceOf(FatalJobError)
    expect(last).toMatchObject({ code: 'exportWriterFailed', message: expect.stringMatching(/SCANTOR_EXPORT_PARQUET_WRITER_MEMORY/) })
    expect(current().parquet.partCount).toBe(0)
  })

  it('fails when a part has other columns than part 0', async () => {
    config = { ...baseConfig, exportParquetPartRows: 1 }
    await insertAnalyses(analysisWithFiles(0), analysisWithFiles(1))
    setMode('drift')
    const error = await failure()
    expect(error).toMatchObject({ name: 'FatalJobError', code: 'internal' })
    const writeId = writerCalls()[1]!.header.writeId
    expect(deleted).toContain(`${PREFIX}tables/analyses/part-00001-${writeId}.parquet`)
    expect(current().parquet.partCount).toBe(1)
  })

  it('fails an export that needs more than EXPORT_MAX_PARTS parts', async () => {
    await insertAnalyses(analysisWithFiles(0))
    await run().catch(() => undefined)
    const sourceRef = current().parquet.source!
    store.exports.docs.length = 0
    const source = objects.get(PREFIX + sourceRef.path)!
    await store.exports.insertOne(
      parquetExport({
        state: 'running',
        parquet: {
          ...emptyParquetState(),
          source: { path: sourceRef.path, bytes: source.body.length, sha256: sha256(source.body) },
          untilSeq: 0,
          partCount: 10_000,
        },
      }),
    )
    const error = await failure()
    expect(error).toMatchObject({ name: 'FatalJobError', code: 'exportTooLarge' })
  })

  it('fails when the schema snapshot changed', async () => {
    await store.exports.updateOne(
      { _id: EXPORT_ID },
      { $set: { state: 'running', 'parquet.source': { path: 'source-aaaaaaaa.json', bytes: 2, sha256: sha256('{}') }, 'parquet.untilSeq': -1 } },
    )
    objects.set(`${PREFIX}source-aaaaaaaa.json`, { body: Buffer.from('[]'), contentType: 'application/json' })
    expect(await failure()).toMatchObject({ name: 'FatalJobError', code: 'internal', message: 'the schema snapshot of the export changed' })
  })

  it('checks the lease before every final write', async () => {
    await insertAnalyses(analysisWithFiles(0))
    let calls = 0
    const error = await failure({
      setProgress: async () => {
        // The first check guards the snapshot; the second precedes manifest.json.
        if (++calls === 2) throw new LeaseLostError('job-1')
      },
    })
    expect(error).toBeInstanceOf(LeaseLostError)
    expect(objects.has(`${PREFIX}manifest.json`)).toBe(false)
    expect(current().state).toBe('running')
  })

  it('never marks the export ready after its lease is gone', async () => {
    await insertAnalyses(analysisWithFiles(0))
    let checks = 0
    // snapshot, manifest.json, SHA256SUMS, index.txt, index.aria2, then the check before the ready update
    const error = await failure({
      setProgress: async () => {
        if (++checks === 6) throw new LeaseLostError('job-1')
      },
    })
    expect(error).toBeInstanceOf(LeaseLostError)
    expect(objects.has(`${PREFIX}index.aria2`)).toBe(true)
    expect(current()).toMatchObject({ state: 'running', parquet: { final: null } })
  })

  it('freezes what the manifest takes from the scan, the build and the configuration, so every finalize writes the same bytes', async () => {
    await insertAnalyses(analysisWithFiles(0, 1))
    let checks = 0
    // The first handler writes manifest.json and SHA256SUMS, then loses its lease before index.txt.
    const error = await failure({
      setProgress: async () => {
        if (++checks === 4) throw new LeaseLostError('job-1')
      },
    })
    expect(error).toBeInstanceOf(LeaseLostError)
    const first = body('manifest.json')
    expect(current().parquet.manifestInputs).toMatchObject({
      confirmed: 5,
      part: { maxRows: baseConfig.exportParquetPartRows, maxFiles: baseConfig.exportParquetPartFiles },
      filesOrigin: 'https://s3.example.org',
    })

    // The scan and the configuration change before the handler that took over finalizes again.
    await store.scans.updateOne({ _id: SCAN }, { $set: { name: 'renamed meanwhile', 'stats.succeeded': 99, 'scheduling.confirmed': 1 } })
    config = { ...baseConfig, exportParquetPartRows: 3, s3PublicUrl: 'https://elsewhere.example.org' }
    await run()
    expect(body('manifest.json')).toBe(first)
    expect(current()).toMatchObject({ state: 'ready', parquet: { complete: false, final: { manifest: { sha256: sha256(first) } } } })
    expect(body('SHA256SUMS')).toContain(`${sha256(first)}  manifest.json\n`)
  })

  it('fails the export when its scan is being deleted before the first finalize', async () => {
    await insertAnalyses(analysisWithFiles(0))
    store.exports.beforeCommit = async () => {
      await store.scans.updateOne({ _id: SCAN }, { $set: { state: 'deleting' } })
    }
    expect(await failure()).toMatchObject({ name: 'FatalJobError', code: 'scanUnavailable' })
    expect(objects.has(`${PREFIX}manifest.json`)).toBe(false)
  })

  it('leaves an export that is no longer queued or running alone', async () => {
    await store.exports.updateOne({ _id: EXPORT_ID }, { $set: { state: 'failed' } })
    await run()
    expect(writes).toEqual([])
    expect(writerCalls()).toEqual([])
  })

  it('is incomplete for a filtered selection or a scan that was running at the first start', async () => {
    await store.scans.updateOne({ _id: SCAN }, { $set: { state: 'running' } })
    await insertAnalyses(analysisWithFiles(0), analysisWithFiles(1, 0, { status: 'failed' }))
    await run()
    expect(current().parquet).toMatchObject({ scanStateAtStart: 'running', complete: false })
    expect(JSON.parse(body('manifest.json')).export.completeness).toMatchObject({ selection: 'all', scanTerminal: false })

    store.exports.docs.length = 0
    await store.exports.insertOne(parquetExport({ filter: { status: 'failed' } }))
    await store.scans.updateOne({ _id: SCAN }, { $set: { state: 'completed' } })
    await run()
    expect(current()).toMatchObject({ rows: 1, parquet: { complete: false } })
    expect(JSON.parse(body('manifest.json')).export.completeness).toMatchObject({ selection: 'filtered', rows: 1 })
  })
})

describe('classifyWriterRun', () => {
  const ok = {
    ok: true,
    rows: 2,
    files: 1,
    nonconforming: { config: 0, result: 0 },
    columns: { config: { mode: 'typed' as const, jsonPaths: [] }, result: { mode: 'json' as const, jsonPaths: [] } },
    tree: { structFieldOrder: 'schema' as const, analyses: [], files: [] },
    warnings: [],
    errors: [],
    durationsMs: {},
  }
  const outcome = { exitCode: 0, result: ok, timedOut: false, aborted: false, stderrTail: '', outputError: null }
  const stored = { analyses: { bytes: 10, sha256: 'a'.repeat(64) }, files: { bytes: 5, sha256: 'b'.repeat(64) } }
  const sent = { rows: 2, files: 1 }

  it('accepts a successful run whose counts match and whose parts were stored', () => {
    expect(classifyWriterRun(outcome, stored, sent)).toEqual({ state: 'ok', result: ok, ...stored })
  })

  it('fails input errors and retries everything else', () => {
    const error = { phase: 'platform' as const, message: 'line 4: not JSON\nat offset 3' }
    expect(classifyWriterRun({ ...outcome, exitCode: 2, result: { ...ok, ok: false, errors: [error] } }, stored, sent)).toEqual({
      state: 'failed',
      message: 'line 4: not JSON',
    })
    expect(classifyWriterRun({ ...outcome, exitCode: 2, result: { ...ok, ok: false, errors: [] }, stderrTail: 'bad header\n' }, stored, sent)).toEqual({
      state: 'failed',
      message: 'bad header',
    })
    // exit 2 without a result is a crash of the Go runtime, not rejected input
    expect(classifyWriterRun({ ...outcome, exitCode: 2, result: null, stderrTail: 'fatal error: runtime: out of memory\n' }, stored, sent)).toEqual({
      state: 'retry',
      message: 'the Parquet writer crashed (exit 2 without a result): fatal error: runtime: out of memory',
      killed: false,
    })
    expect(classifyWriterRun({ ...outcome, exitCode: 2, result: null }, stored, sent)).toEqual({
      state: 'retry',
      message: 'the Parquet writer crashed (exit 2 without a result)',
      killed: false,
    })
    expect(classifyWriterRun({ ...outcome, timedOut: true, exitCode: null }, stored, sent)).toMatchObject({ state: 'retry', killed: false })
    expect(classifyWriterRun({ ...outcome, outputError: new Error('S3 refused') }, stored, sent)).toMatchObject({
      state: 'retry',
      message: expect.stringMatching(/S3 refused/),
    })
    expect(classifyWriterRun(outcome, { ...stored, files: null }, sent)).toMatchObject({
      state: 'retry',
      message: expect.stringMatching(/not stored completely/),
    })
    expect(classifyWriterRun(outcome, stored, { rows: 2, files: 2 })).toMatchObject({ state: 'retry' })
    expect(classifyWriterRun({ ...outcome, result: null }, stored, sent)).toMatchObject({ state: 'retry', message: expect.stringMatching(/without a result/) })
    expect(classifyWriterRun({ ...outcome, exitCode: null, result: null }, stored, sent)).toMatchObject({ state: 'retry', killed: true })
    expect(
      classifyWriterRun({ ...outcome, exitCode: 3, result: { ...ok, ok: false, errors: [{ phase: 'platform', message: 'disk full' }] } }, stored, sent),
    ).toEqual({
      state: 'retry',
      message: 'disk full',
      killed: false,
    })
  })
})

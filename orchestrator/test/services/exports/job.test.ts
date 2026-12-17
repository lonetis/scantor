import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExportDoc, JobDoc, ScanDoc } from '../../../server/types/documents'
import type { JobContext } from '../../../server/utils/jobs'
import { FakeCollection } from '../../helpers/fake-collection'
import { scanDoc } from '../scans/fixtures'

// The export job (docs/data-model.md §6.9) never offers a download in a space the scan left: before it marks the export
// ready, the export and its job take the scan's current space (followScanSpace), whatever space they were created in.
// A parquet export goes to runParquetExport before the JSONL/CSV path touches its state or cursor; a stopped attempt
// aborts the JSONL/CSV upload through the job's signal. The kind runs a job per export writer slot plus a fixed number
// for JSONL and CSV, and a parquet export that fails loses its objects.

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

const store = {
  exports: new FakeCollection<ExportDoc>('exports'),
  scans: new FakeCollection<ScanDoc>('scans'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  workers: new FakeCollection('workers'),
}
const uploads = vi.hoisted(() => [] as { key: string; signal: AbortSignal | undefined }[])
const s3 = vi.hoisted(() => ({ prefixes: [] as string[], objects: [] as string[], failPrefix: false }))
const parquetRuns = vi.hoisted(() => [] as { state: string; cursorSaves: number; error?: unknown }[])

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/s3', () => ({
  uploadStream: vi.fn(async (key: string, _body: unknown, _type: string, _metadata: unknown, signal?: AbortSignal) => void uploads.push({ key, signal })),
  deleteObject: vi.fn(async (key: string) => void s3.objects.push(key)),
  deletePrefix: vi.fn(async (prefix: string) => {
    if (s3.failPrefix) throw new Error('S3 is unreachable')
    s3.prefixes.push(prefix)
    return 0
  }),
  isS3NotFound: vi.fn(() => false),
  presignDownload: vi.fn(),
}))
vi.mock('../../../server/services/query/execute', () => ({ queryAnalysesCollection: vi.fn(async () => ({})) }))
vi.mock('../../../server/services/exports/rows', () => ({
  EXPORT_CONTENT_TYPES: { jsonl: 'application/x-ndjson', csv: 'text/csv' },
  createRowFormatter: () => ({}),
  // eslint-disable-next-line require-yield
  exportDocuments: async function* () {
    return
  },
  // eslint-disable-next-line require-yield
  exportLines: async function* () {
    return
  },
}))

vi.mock('../../../server/services/exports/parquet-job', () => ({
  runParquetExport: vi.fn(async (_job: JobDoc, ctx: JobContext, doc: ExportDoc) => {
    const run = parquetRuns.at(-1)!
    run.state = (await store.exports.findOne({ _id: doc._id }))!.state
    run.cursorSaves = vi.mocked(ctx.saveCursor).mock.calls.length
    if (run.error) throw run.error
  }),
}))

const { EXPORT_INLINE_JOB_SLOTS, exportJobConcurrency, exportJobKind } = await import('../../../server/services/exports/job')
const { apiError } = await import('../../../server/utils/errors')
const { FatalJobError } = await import('../../../server/utils/jobs')

const personal = { spaceId: ALICE, groupId: null }
const team = { spaceId: TEAM_A, groupId: TEAM_A }

function context(job: JobDoc): JobContext {
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
  return {
    job,
    log,
    config: { queryMaxTimeMs: 1000, queryMaxDocs: 1000 },
    signal: new AbortController().signal,
    saveCursor: vi.fn(async () => undefined),
    setProgress: vi.fn(async () => undefined),
  } as unknown as JobContext
}

beforeEach(async () => {
  for (const collection of Object.values(store)) await collection.deleteMany({})
  uploads.length = 0
  parquetRuns.length = 0
  s3.prefixes.length = 0
  s3.objects.length = 0
  s3.failPrefix = false
})

function exportDoc(scanId: string, format: ExportDoc['format']): ExportDoc {
  const now = new Date()
  return {
    _id: 'x-1',
    userId: ALICE,
    ...personal,
    scanId,
    format,
    filter: {},
    fields: null,
    afterSeq: null,
    state: 'queued',
    key: format === 'parquet' ? `exports/${scanId}/x-1/` : `exports/${scanId}/x-1.${format}`,
    bytes: 0,
    rows: 0,
    error: null,
    jobId: 'job-1',
    createdAt: now,
    finishedAt: null,
    updatedAt: now,
    expiresAt: now,
  }
}

function exportJob(): JobDoc {
  return {
    _id: 'job-1',
    kind: 'export',
    userId: ALICE,
    ...personal,
    subject: { kind: 'export', id: 'x-1' },
    params: { exportId: 'x-1' },
  } as unknown as JobDoc
}

describe('export job', () => {
  it('moves an export left in the scan’s old space into the scan’s current space before it is ready', async () => {
    const scan = scanDoc({ userId: ALICE, ...team, state: 'completed' })
    await store.scans.insertOne(scan)
    const now = new Date()
    await store.exports.insertOne({
      _id: 'x-1',
      userId: ALICE,
      ...personal,
      scanId: scan._id,
      format: 'jsonl',
      filter: {},
      fields: null,
      afterSeq: null,
      state: 'queued',
      key: `exports/${scan._id}/x-1.jsonl`,
      bytes: 0,
      rows: 0,
      error: null,
      jobId: 'job-1',
      createdAt: now,
      finishedAt: null,
      updatedAt: now,
      expiresAt: now,
    })
    const job = {
      _id: 'job-1',
      kind: 'export',
      userId: ALICE,
      ...personal,
      subject: { kind: 'export', id: 'x-1' },
      params: { exportId: 'x-1' },
    } as unknown as JobDoc
    await store.jobs.insertOne(job)

    await exportJobKind.handler(job, context(job))

    expect(uploads.map((upload) => upload.key)).toEqual([`exports/${scan._id}/x-1.jsonl`])
    expect(await store.exports.findOne({ _id: 'x-1' })).toMatchObject({ ...team, state: 'ready' })
    expect(await store.jobs.findOne({ _id: 'job-1' })).toMatchObject(team)
  })
})

describe('export job dispatch', () => {
  it('passes the job’s signal to the upload of a JSONL export', async () => {
    const scan = scanDoc({ userId: ALICE, ...personal, state: 'completed' })
    await store.scans.insertOne(scan)
    await store.exports.insertOne(exportDoc(scan._id, 'jsonl'))
    const job = exportJob()
    const ctx = context(job)

    await exportJobKind.handler(job, ctx)

    expect(uploads).toHaveLength(1)
    expect(uploads[0]!.signal).toBe(ctx.signal)
    expect(ctx.saveCursor).toHaveBeenCalledWith({ afterSeq: -1, part: 0 }, { done: 0, total: null })
    expect(parquetRuns).toEqual([])
  })

  it('runs a parquet export before the JSONL/CSV path resets its state or cursor', async () => {
    const scan = scanDoc({ userId: ALICE, ...personal, state: 'completed' })
    await store.scans.insertOne(scan)
    await store.exports.insertOne(exportDoc(scan._id, 'parquet'))
    parquetRuns.push({ state: '', cursorSaves: -1 })

    await exportJobKind.handler(exportJob(), context(exportJob()))

    expect(parquetRuns).toEqual([{ state: 'queued', cursorSaves: 0 }])
    expect(uploads).toEqual([])
  })

  it('fails a parquet export at once on a query timeout or rejection, and retries other errors', async () => {
    const scan = scanDoc({ userId: ALICE, ...personal, state: 'completed' })
    await store.scans.insertOne(scan)
    await store.exports.insertOne(exportDoc(scan._id, 'parquet'))

    parquetRuns.push({ state: '', cursorSaves: 0, error: apiError('queryTimeout', 'the query exceeded SCANTOR_QUERY_MAX_TIME') })
    await expect(exportJobKind.handler(exportJob(), context(exportJob()))).rejects.toMatchObject({ name: 'FatalJobError', code: 'queryTimeout' })
    parquetRuns.push({ state: '', cursorSaves: 0, error: new Error('S3 is unreachable') })
    const error = await exportJobKind.handler(exportJob(), context(exportJob())).catch((caught: unknown) => caught)
    expect(error).not.toBeInstanceOf(FatalJobError)
    expect(error).toMatchObject({ message: 'S3 is unreachable' })
  })

  it('refunds attempts when the runner stops', () => {
    expect(exportJobKind.refundAttemptOnStop).toBe(true)
  })
})

describe('export job kind', () => {
  it('runs a job per export writer slot plus the slots JSONL and CSV exports always have', () => {
    expect(exportJobKind.concurrency).toBe(exportJobConcurrency)
    expect(EXPORT_INLINE_JOB_SLOTS).toBe(4)
    for (const writers of [1, 4, 16]) expect(exportJobConcurrency({ exportParquetWriters: writers })).toBe(writers + EXPORT_INLINE_JOB_SLOTS)
  })
})

describe('a failed export', () => {
  const SCAN = '5e1f0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1d'
  const PARQUET = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
  const JSONL = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
  const failure = { code: 'exportWriterFailed', message: 'the Parquet writer was killed' }
  const failedJob = (exportId: string) => ({ ...exportJob(), params: { exportId } }) as unknown as JobDoc

  beforeEach(async () => {
    log.warn.mockClear()
    await store.exports.insertOne({ ...exportDoc(SCAN, 'parquet'), _id: PARQUET, key: `exports/${SCAN}/${PARQUET}/`, state: 'running' })
    await store.exports.insertOne({ ...exportDoc(SCAN, 'jsonl'), _id: JSONL, key: `exports/${SCAN}/${JSONL}.jsonl`, state: 'running' })
  })

  it('fails the export and deletes the committed parts of a parquet one, never the object of a JSONL one', async () => {
    await exportJobKind.onFailed!(failedJob(PARQUET), failure, { log: log as never, config: {} as never })
    await exportJobKind.onFailed!(failedJob(JSONL), failure, { log: log as never, config: {} as never })
    expect(await store.exports.findOne({ _id: PARQUET })).toMatchObject({ state: 'failed', error: failure })
    expect(await store.exports.findOne({ _id: JSONL })).toMatchObject({ state: 'failed', error: failure })
    expect(s3.prefixes).toEqual([`exports/${SCAN}/${PARQUET}/`])
    expect(s3.objects).toEqual([])
  })

  it('leaves an export that is ready or already failed alone, and only warns when the delete fails', async () => {
    await store.exports.updateOne({ _id: PARQUET }, { $set: { state: 'ready' } })
    await exportJobKind.onFailed!(failedJob(PARQUET), failure, { log: log as never, config: {} as never })
    expect(await store.exports.findOne({ _id: PARQUET })).toMatchObject({ state: 'ready', error: null })
    expect(s3.prefixes).toEqual([])

    await store.exports.updateOne({ _id: PARQUET }, { $set: { state: 'running' } })
    s3.failPrefix = true
    await exportJobKind.onFailed!(failedJob(PARQUET), failure, { log: log as never, config: {} as never })
    expect(await store.exports.findOne({ _id: PARQUET })).toMatchObject({ state: 'failed' })
    expect(log.warn).toHaveBeenCalledWith('deleting the objects of a failed parquet export failed', expect.objectContaining({ exportId: PARQUET }))
  })
})

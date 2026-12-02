import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExportDoc, JobDoc, ScanDoc } from '../../../server/types/documents'
import type { JobContext } from '../../../server/utils/jobs'
import { FakeCollection } from '../../helpers/fake-collection'
import { scanDoc } from '../scans/fixtures'

// The export job (docs/data-model.md §6.9) never offers a download in a space the scan left: before it marks the export
// ready, the export and its job take the scan's current space (followScanSpace), whatever space they were created in.

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

const store = {
  exports: new FakeCollection<ExportDoc>('exports'),
  scans: new FakeCollection<ScanDoc>('scans'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  workers: new FakeCollection('workers'),
}
const uploads = vi.hoisted(() => [] as string[])

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/s3', () => ({
  uploadStream: vi.fn(async (key: string) => void uploads.push(key)),
  deleteObject: vi.fn(),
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

const { exportJobKind } = await import('../../../server/services/exports/job')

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
})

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

    expect(uploads).toEqual([`exports/${scan._id}/x-1.jsonl`])
    expect(await store.exports.findOne({ _id: 'x-1' })).toMatchObject({ ...team, state: 'ready' })
    expect(await store.jobs.findOne({ _id: 'job-1' })).toMatchObject(team)
  })
})

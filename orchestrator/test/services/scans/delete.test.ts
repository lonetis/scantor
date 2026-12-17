import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DELETE_PHASES,
  DELETE_SLICE_MS,
  deleteScanAnalyses,
  deleteScanExports,
  scanDeleteJobKind,
  yieldToWaitingDeletes,
} from '../../../server/services/scans/delete'
import type { AnalysisDoc, ExportDoc, JobDoc, ScanDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import { type JobContext, JobDeferredError } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import { FakeCollection } from '../../helpers/fake-collection'
import { analysisDoc, scanDoc, T0 } from './fixtures'

// The scanDelete job (docs/data-model.md §4.12, docs/architecture.md §11.3): two slots, and a job that deleted
// analyses for DELETE_SLICE_MS gives its slot to waiting deletions between batches, so a large scan does not hold
// a slot for minutes ahead of them. The scan's exports stop writing before its analyses go, and again before their
// objects go. The whole job against MongoDB, RabbitMQ and S3 is covered by
// test/services/scans/broker.integration.test.ts.

const SCAN_ID = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'

/** The analyses subset deleteScanAnalyses uses: the boundary lookup (sort, skip, limit, next) and deleteMany. */
class BatchedAnalyses extends FakeCollection<AnalysisDoc> {
  override find(filter: Record<string, unknown> = {}) {
    const base = super.find(filter)
    let skip = 0
    const chain = {
      sort: (spec: Record<string, 1 | -1>) => (base.sort(spec), chain),
      skip: (count: number) => ((skip = count), chain),
      limit: (count: number) => (base.limit(skip + count), chain),
      next: async () => (await base.toArray())[skip] ?? null,
    }
    return chain as unknown as ReturnType<FakeCollection<AnalysisDoc>['find']>
  }
}

const store = {
  jobs: new FakeCollection<JobDoc>('jobs'),
  analyses: new BatchedAnalyses('analyses'),
  scans: new FakeCollection<ScanDoc>('scans'),
  exports: new FakeCollection<ExportDoc>('exports'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({
    jobs: store.jobs.asCollection(),
    analyses: store.analyses.asCollection(),
    scans: store.scans.asCollection(),
    exports: store.exports.asCollection(),
  }),
}))
/** Every S3 delete, in order, with the states of the exports at that moment. */
const s3 = vi.hoisted(() => ({ deletes: [] as { key: string; states: Record<string, string> }[] }))
vi.mock('../../../server/utils/s3', () => {
  const record = (key: string) => {
    s3.deletes.push({ key, states: Object.fromEntries(store.exports.docs.map((doc) => [doc._id as string, doc.state as string])) })
  }
  return {
    deletePrefix: async (prefix: string) => (record(prefix), 0),
    deleteObject: async (key: string) => record(key),
    isS3NotFound: () => false,
  }
})
vi.mock('../../../server/utils/rabbitmq-management', () => ({
  RABBITMQ_VHOST: 'scantor',
  useRabbitmqManagement: () => ({
    deleteUser: async () => {
      throw new Error('the broker phase follows')
    },
  }),
}))
/** Each call: the upload ids and the scan's state at that moment. */
const orphanCalls = vi.hoisted(() => [] as { uploadIds: string[]; state: string | undefined }[])
vi.mock('../../../server/services/uploads/orphans', () => ({
  deleteOrphanedUploads: async (uploadIds: readonly string[]) => {
    orphanCalls.push({ uploadIds: [...uploadIds], state: store.scans.docs[0]?.state as string | undefined })
    return 0
  },
}))

function job(id: string, overrides: Partial<JobDoc> = {}): JobDoc {
  return {
    _id: id,
    kind: 'scanDelete',
    userId: 'user-a',
    subject: { kind: 'scan', id: SCAN_ID },
    params: {},
    state: 'running',
    active: true,
    cursor: {},
    progress: { done: 0, total: null },
    attempts: 1,
    maxAttempts: 10,
    lease: null,
    error: null,
    notBefore: T0,
    createdAt: T0,
    startedAt: T0,
    finishedAt: null,
    updatedAt: T0,
    ...overrides,
  } as JobDoc
}

describe('yieldToWaitingDeletes', () => {
  beforeEach(async () => {
    await store.jobs.deleteMany({})
  })

  it('keeps the slot within the slice and while no other deletion is due', async () => {
    const self = job('self')
    await store.jobs.insertOne(self)
    await store.jobs.insertOne(job('later', { state: 'queued', notBefore: new Date(T0.getTime() + 60 * DELETE_SLICE_MS) }))
    await store.jobs.insertOne(job('build', { kind: 'revisionBuild', state: 'queued' }))
    const now = T0.getTime() + 2 * DELETE_SLICE_MS

    await expect(yieldToWaitingDeletes(self, T0.getTime(), T0.getTime() + DELETE_SLICE_MS - 1)).resolves.toBeUndefined()
    await expect(yieldToWaitingDeletes(self, T0.getTime(), now)).resolves.toBeUndefined()
  })

  it('defers the job at once after the slice while another deletion is due', async () => {
    const self = job('self')
    await store.jobs.insertOne(self)
    await store.jobs.insertOne(job('waiting', { state: 'queued' }))
    const now = T0.getTime() + DELETE_SLICE_MS

    const deferral = await yieldToWaitingDeletes(self, T0.getTime(), now).then(
      () => null,
      (error: unknown) => error,
    )
    expect(deferral).toBeInstanceOf(JobDeferredError)
    expect((deferral as JobDeferredError).until.getTime()).toBe(now)
  })
})

describe('deleteScanAnalyses', () => {
  beforeEach(async () => {
    await store.analyses.deleteMany({})
    for (let seq = 0; seq < 7; seq++) await store.analyses.insertOne(analysisDoc(SCAN_ID, seq, 'succeeded'))
    await store.analyses.insertOne(analysisDoc('other-scan', 0, 'succeeded'))
  })

  it('deletes in batches by seq and tells whether another batch follows', async () => {
    const batches: [number, number, boolean][] = []
    await deleteScanAnalyses(SCAN_ID, -1, async (afterSeq, deleted, more) => void batches.push([afterSeq, deleted, more]), undefined, 3)
    expect(batches).toEqual([
      [2, 3, true],
      [5, 3, true],
      [5, 1, false],
    ])
    expect(store.analyses.docs.map((doc) => doc.scanId)).toEqual(['other-scan'])
  })

  it('resumes after the saved seq', async () => {
    const batches: [number, number, boolean][] = []
    await deleteScanAnalyses(SCAN_ID, 4, async (afterSeq, deleted, more) => void batches.push([afterSeq, deleted, more]), undefined, 3)
    expect(batches).toEqual([[4, 2, false]])
    expect(store.analyses.docs).toHaveLength(6)
  })
})

describe('scanDelete finish phase', () => {
  beforeEach(async () => {
    await store.scans.deleteMany({})
    await store.jobs.deleteMany({})
    orphanCalls.length = 0
  })

  it('hands the scan’s uploads to the orphan cleanup before the tombstone drops them', async () => {
    await store.scans.insertOne(scanDoc({ _id: SCAN_ID, state: 'deleting', uploadIds: ['u-1', 'u-2'] }))
    const deletion = job('delete', { cursor: { phase: 'finish' } })
    const ctx = {
      job: deletion,
      log: useLogger('test'),
      config: { tombstoneDays: 7 } as Config,
      signal: new AbortController().signal,
      saveCursor: async () => {},
      setProgress: async () => {},
    } satisfies JobContext
    await scanDeleteJobKind.handler(deletion, ctx)
    expect(orphanCalls).toEqual([{ uploadIds: ['u-1', 'u-2'], state: 'deleting' }])
    expect(store.scans.docs[0]).toMatchObject({ state: 'deleted', uploadIds: [] })
  })
})

describe('the exports of a deleted scan', () => {
  const PARQUET = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
  const JSONL = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
  const OTHER = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'

  function exportOf(id: string, scanId: string, state: ExportDoc['state'], format: ExportDoc['format']): ExportDoc {
    const key = format === 'parquet' ? `exports/${scanId}/${id}/` : `exports/${scanId}/${id}.${format}`
    return { _id: id, scanId, state, format, key, error: null } as unknown as ExportDoc
  }

  beforeEach(async () => {
    for (const collection of Object.values(store)) await collection.deleteMany({})
    s3.deletes.length = 0
    await store.exports.insertOne(exportOf(PARQUET, SCAN_ID, 'running', 'parquet'))
    await store.exports.insertOne(exportOf(JSONL, SCAN_ID, 'ready', 'jsonl'))
    await store.exports.insertOne(exportOf(OTHER, 'other-scan', 'running', 'parquet'))
    for (const id of [PARQUET, OTHER]) await store.jobs.insertOne(job(`job-${id}`, { kind: 'export', subject: { kind: 'export', id } }))
  })

  it('stop writing before the analyses go: queued and running ones fail and their jobs are cancelled', async () => {
    expect(DELETE_PHASES.indexOf('exportJobs')).toBeLessThan(DELETE_PHASES.indexOf('analyses'))
    expect(DELETE_PHASES.indexOf('scriptRuns')).toBeLessThan(DELETE_PHASES.indexOf('exportJobs'))
    await store.scans.insertOne(scanDoc({ _id: SCAN_ID, state: 'deleting' }))
    const deletion = job('delete', { cursor: { phase: 'exportJobs' } })
    const ctx = {
      job: deletion,
      log: useLogger('test'),
      config: {} as Config,
      signal: new AbortController().signal,
      saveCursor: async () => {},
      setProgress: async () => {},
    } satisfies JobContext
    // The broker phase that follows is not part of this test.
    await expect(scanDeleteJobKind.handler(deletion, ctx)).rejects.toThrow('the broker phase follows')
    expect(await store.exports.findOne({ _id: PARQUET })).toMatchObject({
      state: 'failed',
      error: { code: 'scanUnavailable', message: 'the scan of this export was deleted' },
    })
    expect((await store.exports.findOne({ _id: JSONL }))?.state).toBe('ready')
    expect((await store.exports.findOne({ _id: OTHER }))?.state).toBe('running')
    expect(await store.jobs.findOne({ _id: `job-${PARQUET}` })).toMatchObject({ state: 'cancelled', active: false })
    expect(await store.jobs.findOne({ _id: `job-${OTHER}` })).toMatchObject({ state: 'running', active: true })
  })

  it('stop writing again before their objects go, then lose their objects and documents', async () => {
    await deleteScanExports(SCAN_ID, useLogger('test'))
    expect(s3.deletes.map((entry) => entry.key)).toEqual([`exports/${SCAN_ID}/${PARQUET}/`, `exports/${SCAN_ID}/${JSONL}.jsonl`])
    expect(s3.deletes[0]!.states).toMatchObject({ [PARQUET]: 'failed', [JSONL]: 'ready', [OTHER]: 'running' })
    expect(store.exports.docs.map((doc) => doc._id)).toEqual([OTHER])
    expect(await store.jobs.findOne({ _id: `job-${PARQUET}` })).toMatchObject({ state: 'cancelled' })
  })
})

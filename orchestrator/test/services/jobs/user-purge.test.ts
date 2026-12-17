import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialDoc, EventDoc, ExportDoc, JobDoc, ScanDoc, UploadDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import type { JobContext } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import { registerUserPurgeStep, resetUserPurgeSteps, type UserPurgeContext, userPurgeSteps } from '../../../server/utils/user-purge'
import { FakeCollection } from '../../helpers/fake-collection'

// The userPurge job (docs/data-model.md §5): registered steps run in order and a restarted job resumes at the step
// recorded in its cursor. The foundation steps delete the user's personal space only, S3 objects per document by key,
// never documents of a group space the user created. A parquet export's stored key is its own prefix, the only prefix
// a purge deletes, and only when it is exactly `exports/<scanId>/<exportId>/`.

const store = {
  exports: new FakeCollection<ExportDoc>('exports'),
  uploads: new FakeCollection<UploadDoc>('uploads', [{ keys: ['spaceId', 'sha256'] }]),
  credentials: new FakeCollection<CredentialDoc>('credentials'),
  events: new FakeCollection<EventDoc>('events'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  scans: new FakeCollection<ScanDoc>('scans'),
}
const s3 = { deleted: [] as string[], missing: new Set<string>() }

vi.mock('../../../server/utils/users', () => ({ deleteAuthUser: vi.fn() }))
vi.mock('../../../server/utils/s3', () => ({
  deleteObject: async (key: string) => {
    if (s3.missing.has(key)) throw Object.assign(new Error('gone'), { name: 'NoSuchKey' })
    s3.deleted.push(key)
  },
  deletePrefix: vi.fn(async () => 0),
  isS3NotFound: (error: unknown) => (error as { name?: string } | null)?.name === 'NoSuchKey',
}))
vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const { purgeUserExports, purgeUserUploads, registerFoundationPurgeSteps, userPurgeJobKind } = await import('../../../server/services/jobs/user-purge')
const { deletePrefix } = await import('../../../server/utils/s3')

function purgeJob(cursor: Record<string, unknown> = {}, subjectKind: JobDoc['subject']['kind'] = 'user'): JobDoc {
  return { _id: 'job-1', kind: 'userPurge', subject: { kind: subjectKind, id: 'user-1' }, cursor } as JobDoc
}

function context(job: JobDoc) {
  const cursors: Record<string, unknown>[] = []
  const ctx: JobContext = {
    job,
    log: useLogger('test'),
    config: {} as Config,
    signal: new AbortController().signal,
    saveCursor: async (cursor) => {
      cursors.push(cursor)
    },
    setProgress: async () => {},
  }
  return { ctx, cursors }
}

let ran: string[]

beforeEach(() => {
  resetUserPurgeSteps()
  ran = []
  for (const [name, order] of [
    ['jobs', 120],
    ['scans', 40],
    ['tasks', 70],
    ['user', 1000],
  ] as const) {
    registerUserPurgeStep({
      name,
      order,
      async run({ userId }) {
        ran.push(`${name}:${userId}`)
      },
    })
  }
})

describe('user purge steps', () => {
  it('orders registered steps and refuses duplicates', () => {
    expect(userPurgeSteps().map((step) => step.name)).toEqual(['scans', 'tasks', 'jobs', 'user'])
    expect(() => registerUserPurgeStep({ name: 'tasks', order: 1, run: async () => {} })).toThrow()
  })

  it('runs every step in order and records each in the cursor', async () => {
    const job = purgeJob()
    const { ctx, cursors } = context(job)
    await userPurgeJobKind.handler(job, ctx)
    expect(ran).toEqual(['scans:user-1', 'tasks:user-1', 'jobs:user-1', 'user:user-1'])
    expect(cursors).toEqual([{ step: 'scans' }, { step: 'tasks' }, { step: 'jobs' }, { step: 'user' }])
  })

  it('resumes at the recorded step', async () => {
    const job = purgeJob({ step: 'jobs' })
    await userPurgeJobKind.handler(job, context(job).ctx)
    expect(ran).toEqual(['jobs:user-1', 'user:user-1'])
  })

  it('rejects a job without a user subject', async () => {
    const job = purgeJob({}, 'scan')
    await expect(userPurgeJobKind.handler(job, context(job).ctx)).rejects.toMatchObject({ name: 'FatalJobError' })
  })

  it('runs in the reconciler component, one at a time', () => {
    expect(userPurgeJobKind.component).toBe('reconciler')
    expect(userPurgeJobKind.concurrency).toBe(1)
  })
})

describe('foundation purge steps', () => {
  const USER = 'user-1'
  const TEAM = 'team-1'
  const purge = purgeJob()
  const personal = { userId: USER, spaceId: USER, groupId: null }
  const inGroup = { userId: USER, spaceId: TEAM, groupId: TEAM }

  function stepContext(): UserPurgeContext {
    return { userId: USER, job: purge, log: useLogger('test'), config: {} as Config, signal: new AbortController().signal }
  }

  async function runStep(name: string): Promise<void> {
    const step = userPurgeSteps().find((candidate) => candidate.name === name)
    if (!step) throw new Error(`no step ${name}`)
    await step.run(stepContext())
  }

  function ids(collection: { docs: Record<string, unknown>[] }): string[] {
    return collection.docs.map((doc) => doc._id as string).sort()
  }

  beforeEach(() => {
    resetUserPurgeSteps()
    registerFoundationPurgeSteps()
    for (const collection of Object.values(store)) collection.docs.length = 0
    s3.deleted.length = 0
    s3.missing.clear()
    vi.mocked(deletePrefix).mockClear()
  })

  it('registers its steps in the documented order', () => {
    expect(userPurgeSteps().map((step) => [step.name, step.order])).toEqual([
      ['exports', 30],
      ['uploads', 90],
      ['credentials', 100],
      ['events', 110],
      ['jobs', 120],
      ['user', 1000],
    ])
  })

  it('deletes the personal exports by key and keeps the group ones, never by prefix', async () => {
    store.exports.docs.push({ _id: 'x1', ...personal, key: 'exports/user-1/x1.jsonl' }, { _id: 'x2', ...inGroup, key: 'exports/user-1/x2.jsonl' })
    store.jobs.docs.push({ _id: 'j-x1', kind: 'export', subject: { kind: 'export', id: 'x1' }, active: true, state: 'running', ...personal })
    await purgeUserExports(stepContext())
    expect(ids(store.exports)).toEqual(['x2'])
    expect(s3.deleted).toEqual(['exports/user-1/x1.jsonl'])
    expect(store.jobs.docs[0]).toMatchObject({ state: 'cancelled', active: false })
    expect(deletePrefix).not.toHaveBeenCalled()
  })

  it('deletes a personal parquet export by its own prefix and legacy exports by key, quietly when already gone', async () => {
    const scanId = '5e1f0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1d'
    const parquetId = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
    const teamParquetId = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
    store.exports.docs.push(
      { _id: parquetId, ...personal, format: 'parquet', key: `exports/${scanId}/${parquetId}/` },
      { _id: 'x-legacy', ...personal, format: 'csv', key: 'exports/user-1/x-legacy.csv' },
      { _id: 'x-gone', ...personal, format: 'jsonl', key: `exports/${scanId}/x-gone.jsonl` },
      { _id: teamParquetId, ...inGroup, format: 'parquet', key: `exports/${scanId}/${teamParquetId}/` },
    )
    s3.missing.add(`exports/${scanId}/x-gone.jsonl`)
    await purgeUserExports(stepContext())
    expect(ids(store.exports)).toEqual([teamParquetId])
    expect(deletePrefix).toHaveBeenCalledTimes(1)
    expect(deletePrefix).toHaveBeenCalledWith(`exports/${scanId}/${parquetId}/`)
    expect(s3.deleted).toEqual(['exports/user-1/x-legacy.csv'])
  })

  it('stops the writes of every personal export before the first objects go', async () => {
    const scanId = '5e1f0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1d'
    const parquetId = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
    const teamParquetId = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
    store.exports.docs.push(
      { _id: parquetId, ...personal, format: 'parquet', state: 'running', key: `exports/${scanId}/${parquetId}/` },
      { _id: 'x-queued', ...personal, format: 'jsonl', state: 'queued', key: `exports/${scanId}/x-queued.jsonl` },
      { _id: teamParquetId, ...inGroup, format: 'parquet', state: 'running', key: `exports/${scanId}/${teamParquetId}/` },
    )
    store.jobs.docs.push({ _id: 'j-team', kind: 'export', subject: { kind: 'export', id: teamParquetId }, active: true, state: 'running', ...inGroup })
    const seen: unknown[] = []
    vi.mocked(deletePrefix).mockImplementationOnce(async () => {
      seen.push(store.exports.docs.map((doc) => [doc._id, doc.state, (doc.error as { code?: string } | undefined)?.code]))
      return 0
    })
    await purgeUserExports(stepContext())
    // when the parquet prefix was listed, both personal exports had stopped; the group's export never did
    expect(seen).toEqual([
      [
        [parquetId, 'failed', 'exportDeleted'],
        ['x-queued', 'failed', 'exportDeleted'],
        [teamParquetId, 'running', undefined],
      ],
    ])
    expect(ids(store.exports)).toEqual([teamParquetId])
    expect(store.jobs.docs.find((doc) => doc._id === 'j-team')).toMatchObject({ state: 'running', active: true })
  })

  it('refuses a parquet export whose stored prefix is not exactly its own and keeps its document', async () => {
    const scanId = '5e1f0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1d'
    const parquetId = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
    store.exports.docs.push({ _id: parquetId, ...personal, format: 'parquet', key: `exports/${scanId}/` })
    await expect(purgeUserExports(stepContext())).rejects.toThrow(/refusing to delete prefix/)
    expect(deletePrefix).not.toHaveBeenCalled()
    expect(ids(store.exports)).toEqual([parquetId])
  })

  it('deletes the personal uploads by key, keeps group ones and keeps one a live scan of another space references in place', async () => {
    store.uploads.docs.push(
      { _id: 'u-free', ...personal, sha256: 'a', key: 'uploads/user-1/a' },
      { _id: 'u-used', ...personal, sha256: 'b', key: 'uploads/u-used' },
      { _id: 'u-mine', ...personal, sha256: 'c', key: 'uploads/u-mine' },
      { _id: 'u-leaving', ...personal, sha256: 'd', key: 'uploads/u-leaving' },
      { _id: 'u-team', ...inGroup, sha256: 'a', key: 'uploads/u-team' },
    )
    store.scans.docs.push(
      { _id: 's-team', spaceId: TEAM, groupId: TEAM, state: 'running', uploadIds: ['u-used'] },
      // Another user's personal space: the scan was moved through a group into it.
      { _id: 's-other', spaceId: 'user-2', groupId: null, state: 'cancelled', uploadIds: ['u-mine'] },
      { _id: 's-gone', spaceId: TEAM, groupId: TEAM, state: 'deleted', uploadIds: ['u-free'] },
      // A scan being deleted no longer needs its uploads (its workers are being removed).
      { _id: 's-deleting', spaceId: TEAM, groupId: TEAM, state: 'deleting', uploadIds: ['u-leaving'] },
    )
    await purgeUserUploads(stepContext())
    expect(ids(store.uploads)).toEqual(['u-mine', 'u-team', 'u-used'])
    expect(s3.deleted.sort()).toEqual(['uploads/u-leaving', 'uploads/user-1/a'])
    // Never handed to the referencing scan's space, whose members could then read the deleted user's file: the
    // uploads stay in the deleted user's personal space (admins only), where the scans' workers still load them by id.
    for (const id of ['u-used', 'u-mine']) {
      expect(store.uploads.docs.find((doc) => doc._id === id)).toMatchObject({ spaceId: USER, groupId: null, userId: USER })
    }
  })

  it('deletes personal credentials, events (except scan events) and jobs (except the purge job), never group ones', async () => {
    store.credentials.docs.push({ _id: 'c1', ...personal }, { _id: 'c2', ...inGroup })
    store.events.docs.push(
      { _id: 'e1', ...personal, type: 'revision.ready' },
      { _id: 'e2', ...inGroup, type: 'revision.ready' },
      { _id: 'e3', ...personal, scanId: 's-moved', type: 'scan.stateChanged' },
      { _id: 'e4', userId: null, spaceId: null, groupId: null, nodeId: 'n1', type: 'node.offline' },
    )
    store.jobs.docs.push(
      { _id: purge._id, kind: 'userPurge', userId: 'admin-1', spaceId: USER, groupId: null },
      { _id: 'j1', kind: 'revisionBuild', ...personal },
      { _id: 'j2', kind: 'revisionBuild', ...inGroup, active: true },
      { _id: 'j3', kind: 'notification', userId: USER, spaceId: USER, groupId: null },
    )
    await runStep('credentials')
    await runStep('events')
    await runStep('jobs')
    expect(ids(store.credentials)).toEqual(['c2'])
    expect(ids(store.events)).toEqual(['e2', 'e3', 'e4'])
    expect(ids(store.jobs)).toEqual([purge._id, 'j2'].sort())
  })
})

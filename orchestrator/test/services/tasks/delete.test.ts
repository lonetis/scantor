import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BundleDoc, JobDoc, RevisionDoc, ScanDoc, TaskDoc, TestRunDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import type { JobContext } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import { FakeCollection } from '../../helpers/fake-collection'

// The taskDelete job (docs/data-model.md §4.12, docs/api.md §4.6): resumable phases that stop builds, bundles and test
// runs, delete test runs, images, snapshots, bundle archives and build logs, revisions and bundles, the workspace
// folder of the task's space and the task; the request (requestTaskDeletion), which marks the task before it checks for
// scans; and the userPurge steps, which remove only the personal space (derived documents by task id).

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  bundles: new FakeCollection<BundleDoc>('bundles'),
  testRuns: new FakeCollection<TestRunDoc>('testRuns'),
  testRunAnalyses: new FakeCollection('testRunAnalyses'),
  jobs: new FakeCollection<JobDoc>('jobs', [{ keys: ['kind', 'subject.id'], partialFilter: { active: true } }]),
  events: new FakeCollection('events'),
  scans: new FakeCollection<ScanDoc>('scans'),
}
const effects: string[] = []

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/s3', () => ({
  deletePrefix: async (prefix: string) => {
    effects.push(`s3:${prefix}`)
    return 0
  },
  deleteObject: async (key: string) => {
    effects.push(`s3:${key}`)
  },
}))
vi.mock('../../../server/services/helpers/ops', () => ({
  deleteTaskFolder: async (target: { space: { kind: string; id: string }; actorId?: string }, task: string) => {
    effects.push(`workspace:${target.space.kind}:${target.space.id}/${task}${target.actorId ? ` as ${target.actorId}` : ''}`)
  },
  purgeUserDirs: async (userId: string) => {
    effects.push(`purge:${userId}`)
  },
  scaffold: async () => undefined,
  snapshotHash: async () => null,
}))
vi.mock('../../../server/services/revisions/images', () => ({
  deleteTaskManifests: async (taskId: string, digests: string[]) => {
    effects.push(`manifests:${taskId}:${digests.join(',')}`)
    return digests.length
  },
  removeLocalTaskImages: async (taskId: string) => {
    effects.push(`images:${taskId}`)
    return 0
  },
}))

const { taskDeleteJobKind, TASK_DELETE_PHASES } = await import('../../../server/services/tasks/delete')
const { purgeUserRevisions, purgeUserTasks, purgeUserTestRuns } = await import('../../../server/services/tasks/purge')
const { requestTaskDeletion } = await import('../../../server/services/tasks')
const { JobDeferredError } = await import('../../../server/utils/jobs')
const { newTaskDoc } = await import('../../../server/services/tasks/store')

function context(job: JobDoc) {
  const cursors: string[] = []
  const progress: { done: number; total?: number }[] = []
  const ctx: JobContext = {
    job,
    log: useLogger('test'),
    config: {} as Config,
    signal: new AbortController().signal,
    saveCursor: async (cursor, step) => {
      cursors.push(String(cursor.phase))
      if (step) progress.push(step)
    },
    setProgress: async (done, total) => {
      progress.push({ done, total })
    },
  }
  return { ctx, cursors, progress }
}

let task: TaskDoc

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  effects.length = 0
  task = {
    ...newTaskDoc({ userId: 'u1', spaceId: 'u1', groupId: null, name: 'echo', language: 'python', source: { kind: 'scaffold', template: 'single' } }),
    deletingAt: new Date(),
  }
  await store.tasks.insertOne(task)
  const revision = (number: number, state: RevisionDoc['state'], digest?: string) =>
    ({ _id: `rev-${number}`, taskId: task._id, userId: 'u1', taskName: 'echo', number, state, buildLogKey: `build-logs/rev-${number}.ndjson`, errors: [], ...(digest ? { image: { digest } } : {}), createdAt: new Date(), updatedAt: new Date() }) as unknown as RevisionDoc
  await store.revisions.insertOne(revision(1, 'ready', 'sha256:one'))
  await store.revisions.insertOne(revision(2, 'queued'))
  await store.testRuns.insertOne({ _id: 'tr-1', taskId: task._id, userId: 'u1', state: 'queued' } as unknown as TestRunDoc)
  await store.testRunAnalyses.insertOne({ _id: 'tr-1-0', testRunId: 'tr-1' })
  await store.jobs.insertOne({ _id: 'job-build-2', kind: 'revisionBuild', subject: { kind: 'revision', id: 'rev-2' }, state: 'queued', active: true } as unknown as JobDoc)
})

describe('taskDelete job', () => {
  it('runs every phase in order and removes all data of the task', async () => {
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    const { ctx, cursors, progress } = context(job)
    await taskDeleteJobKind.handler(job, ctx)
    expect(cursors).toEqual([...TASK_DELETE_PHASES])
    expect(progress.at(-1)).toEqual({ done: TASK_DELETE_PHASES.length, total: TASK_DELETE_PHASES.length })
    expect(effects).toEqual([
      's3:test-runs/tr-1/',
      `manifests:${task._id}:sha256:one`,
      `images:${task._id}`,
      `s3:snapshots/${task._id}/`,
      `s3:bundles/${task._id}/`,
      's3:build-logs/rev-1.ndjson',
      's3:build-logs/rev-2.ndjson',
      'workspace:user:u1/echo',
    ])
    expect(store.revisions.docs).toHaveLength(0)
    expect(store.testRuns.docs).toHaveLength(0)
    expect(store.testRunAnalyses.docs).toHaveLength(0)
    expect(store.tasks.docs).toHaveLength(0)
    expect(store.jobs.docs.find((doc) => doc._id === 'job-build-2')).toMatchObject({ state: 'cancelled', active: false })
  })

  it('fails unfinished revisions and cancels active test runs in the stop phase', async () => {
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    const { ctx } = context(job)
    const failed: string[] = []
    const updateOne = store.revisions.updateOne.bind(store.revisions)
    vi.spyOn(store.revisions, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
      failed.push(String((filter as { _id: string })._id))
      await updateOne(filter, update as never)
      return null
    })
    await taskDeleteJobKind.handler(job, ctx)
    expect(failed).toEqual(['rev-2'])
  })

  it('fails the active bundles, cancels their jobs and deletes every bundle of the task', async () => {
    const bundle = (id: string, state: BundleDoc['state']) =>
      ({
        _id: id,
        taskId: task._id,
        userId: 'u1',
        revisionId: `rev-${id}`,
        state,
        key: `bundles/${task._id}/${id}.tar.gz`,
        error: null,
      }) as unknown as BundleDoc
    await store.bundles.insertOne(bundle('b-running', 'running'))
    await store.bundles.insertOne(bundle('b-ready', 'ready'))
    await store.bundles.insertOne({ ...bundle('b-other', 'queued'), taskId: 'other-task' })
    // A queued job: a running one would make the stop phase wait for it to notice its cancellation.
    await store.jobs.insertOne({
      _id: 'job-bundle',
      kind: 'bundle',
      subject: { kind: 'bundle', id: 'b-running' },
      state: 'queued',
      active: true,
    } as unknown as JobDoc)

    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    const first = context(job)
    // Stop after the stop phase to look at the failed bundle before the revisions phase deletes it.
    const saveCursor = first.ctx.saveCursor
    first.ctx.saveCursor = async (cursor, step) => {
      if (cursor.phase === 'testRuns') throw new Error('lease expired')
      await saveCursor(cursor, step)
    }
    await expect(taskDeleteJobKind.handler(job, first.ctx)).rejects.toThrow('lease expired')
    expect(store.bundles.docs.find((doc) => doc._id === 'b-running')).toMatchObject({
      state: 'failed',
      error: { code: 'revisionUnavailable', message: 'the task was deleted' },
    })
    expect(store.bundles.docs.find((doc) => doc._id === 'b-ready')).toMatchObject({ state: 'ready' })
    expect(store.jobs.docs.find((doc) => doc._id === 'job-bundle')).toMatchObject({ state: 'cancelled', active: false })

    const resumed = { ...job, cursor: { phase: 'testRuns' } } as unknown as JobDoc
    await taskDeleteJobKind.handler(resumed, context(resumed).ctx)
    expect(store.bundles.docs.map((doc) => doc._id)).toEqual(['b-other'])
    expect(effects).toContain(`s3:bundles/${task._id}/`)
  })

  it('does not contact the registry when the task never pushed an image', async () => {
    store.revisions.docs.splice(0, 1)
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    const { ctx } = context(job)
    await taskDeleteJobKind.handler(job, ctx)
    expect(effects.some((effect) => effect.startsWith('manifests:'))).toBe(false)
    expect(effects).toContain(`images:${task._id}`)
  })

  it('sweeps the registry for a build it stopped, also when it resumes after the stop phase', async () => {
    // Revision 2 started building (it may still push a manifest no revision records), and no revision has a digest.
    store.revisions.docs.splice(0, 1)
    await store.revisions.updateOne({ _id: 'rev-2' }, { $set: { state: 'building', startedAt: new Date() } })
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    const first = context(job)
    // The attempt stops after the stop phase (a lease expiry), and the next one resumes at testRuns.
    const saveCursor = first.ctx.saveCursor
    first.ctx.saveCursor = async (cursor, step) => {
      if (cursor.phase === 'testRuns') throw new Error('lease expired')
      await saveCursor(cursor, step)
    }
    await expect(taskDeleteJobKind.handler(job, first.ctx)).rejects.toThrow('lease expired')
    expect(store.revisions.docs.find((doc) => doc._id === 'rev-2')).toMatchObject({ state: 'failed', image: null })
    expect(effects).toEqual([])

    const resumed = { ...job, cursor: { phase: 'testRuns' } } as unknown as JobDoc
    await taskDeleteJobKind.handler(resumed, context(resumed).ctx)
    expect(effects).toContain(`manifests:${task._id}:`)
  })

  it('leaves the registry alone for a stopped build that never started', async () => {
    store.revisions.docs.splice(0, 1)
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    await taskDeleteJobKind.handler(job, context(job).ctx)
    expect(effects.some((effect) => effect.startsWith('manifests:'))).toBe(false)
  })

  it('resumes at the phase of its cursor', async () => {
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: { phase: 'workspace' } } as unknown as JobDoc
    const { ctx, cursors } = context(job)
    await taskDeleteJobKind.handler(job, ctx)
    expect(cursors).toEqual(['workspace', 'task'])
    expect(effects).toEqual(['workspace:user:u1/echo'])
  })

  it('removes the folder of a group task from the group workspace, for the requesting member', async () => {
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'g1', groupId: 'g1' } })
    const job = { _id: 'j', kind: 'taskDelete', userId: 'u2', subject: { kind: 'task', id: task._id }, cursor: { phase: 'workspace' } } as unknown as JobDoc
    await taskDeleteJobKind.handler(job, context(job).ctx)
    expect(effects).toEqual(['workspace:group:g1/echo as u2'])
  })

  it('waits for a scan that still uses the task before removing its images and revisions', async () => {
    // A start that resolved its revision just before the deletion mark and inserted the scan after the request's check.
    await store.scans.insertOne({ _id: 'scan-1', task: { id: task._id, name: 'echo' }, state: 'running' } as unknown as ScanDoc)
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    const first = context(job)
    await expect(taskDeleteJobKind.handler(job, first.ctx)).rejects.toBeInstanceOf(JobDeferredError)
    expect(first.cursors).toEqual(['stop', 'testRuns', 'images'])
    expect(effects).toEqual(['s3:test-runs/tr-1/'])
    expect(store.revisions.docs).toHaveLength(2)

    await store.scans.updateOne({ _id: 'scan-1' }, { $set: { state: 'completed' } })
    const resumed = { ...job, cursor: { phase: 'images' } } as unknown as JobDoc
    const second = context(resumed)
    await taskDeleteJobKind.handler(resumed, second.ctx)
    expect(second.cursors).toEqual(['images', 'storage', 'revisions', 'workspace', 'task'])
    expect(store.revisions.docs).toHaveLength(0)
    expect(store.tasks.docs).toHaveLength(0)
  })

  it('finishes quietly when the task is already gone', async () => {
    store.tasks.docs.length = 0
    const job = { _id: 'j', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, cursor: {} } as unknown as JobDoc
    const { ctx, cursors } = context(job)
    await taskDeleteJobKind.handler(job, ctx)
    expect(cursors).toEqual([])
  })
})

describe('requestTaskDeletion', () => {
  type UserPrincipal = import('../../../server/utils/principal').UserPrincipal
  const member = { kind: 'user', user: { id: 'u2' }, isAdmin: false, groupIds: ['g1'] } as unknown as UserPrincipal
  const owner = { kind: 'user', user: { id: 'u1' }, isAdmin: false, groupIds: [] } as unknown as UserPrincipal

  beforeEach(async () => {
    await store.tasks.updateOne({ _id: task._id }, { $set: { deletingAt: null } })
    store.jobs.docs.length = 0
  })

  it('marks the task and creates its taskDelete job', async () => {
    const job = await requestTaskDeletion(owner, (await store.tasks.findOne({ _id: task._id }))!)
    expect(job).toMatchObject({ kind: 'taskDelete', state: 'queued' })
    expect((await store.tasks.findOne({ _id: task._id }))!.deletingAt).toBeInstanceOf(Date)
    expect(store.jobs.docs[0]).toMatchObject({ userId: 'u1', spaceId: 'u1', groupId: null })
  })

  it('creates the job of a group task in the group space, for the requesting member', async () => {
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'g1', groupId: 'g1' } })
    await requestTaskDeletion(member, (await store.tasks.findOne({ _id: task._id }))!)
    expect(store.jobs.docs[0]).toMatchObject({ kind: 'taskDelete', userId: 'u2', spaceId: 'g1', groupId: 'g1' })
  })

  it('refuses a task that is being moved (409 invalidState)', async () => {
    await store.tasks.updateOne(
      { _id: task._id },
      { $set: { moving: { from: { spaceId: 'u1', groupId: null }, to: { spaceId: 'g1', groupId: 'g1' }, at: new Date() } } },
    )
    await expect(requestTaskDeletion(owner, (await store.tasks.findOne({ _id: task._id }))!)).rejects.toMatchObject({ code: 'invalidState' })
    expect((await store.tasks.findOne({ _id: task._id }))!.deletingAt).toBeNull()
    expect(store.jobs.docs).toHaveLength(0)
  })

  it('names a blocking scan of another space without its id', async () => {
    await store.scans.insertOne({ _id: 'scan-g', spaceId: 'g9', task: { id: task._id, name: 'echo' }, state: 'running' } as unknown as ScanDoc)
    const error = await requestTaskDeletion(owner, (await store.tasks.findOne({ _id: task._id }))!).catch(
      (caught: unknown) => caught as { code: string; message: string; details?: unknown },
    )
    expect(error).toMatchObject({ code: 'taskInUse' })
    expect(error.details).toBeUndefined()
    expect(error.message).not.toContain('scan-g')
    expect((await store.tasks.findOne({ _id: task._id }))!.deletingAt).toBeNull()
  })

  it('rolls the mark back and answers 409 taskInUse while a scan uses the task', async () => {
    await store.scans.insertOne({ _id: 'scan-1', spaceId: 'u1', task: { id: task._id, name: 'echo' }, state: 'paused' } as unknown as ScanDoc)
    const marks: unknown[] = []
    const findOneAndUpdate = store.tasks.findOneAndUpdate.bind(store.tasks)
    vi.spyOn(store.tasks, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      const updated = await findOneAndUpdate(filter, update as never, options as never)
      marks.push(updated?.deletingAt)
      return updated
    })
    await expect(requestTaskDeletion(owner, (await store.tasks.findOne({ _id: task._id }))!)).rejects.toMatchObject({
      code: 'taskInUse',
      details: { scanId: 'scan-1' },
    })
    // The mark was written before the scans were checked, so a concurrent start could not resolve a revision.
    expect(marks[0]).toBeInstanceOf(Date)
    expect((await store.tasks.findOne({ _id: task._id }))!.deletingAt).toBeNull()
    expect(store.jobs.docs).toHaveLength(0)
  })
})

describe('userPurge task steps', () => {
  const purgeContext = () => ({ userId: 'u1', log: useLogger('test'), signal: new AbortController().signal }) as never

  it('deletes the bundles and their archives of a purged user', async () => {
    await store.bundles.insertOne({ _id: 'b-1', taskId: task._id, userId: 'u1', revisionId: 'rev-1', state: 'queued' } as unknown as BundleDoc)
    await store.bundles.insertOne({ _id: 'b-2', taskId: 'task-2', userId: 'u2', revisionId: 'rev-9', state: 'ready' } as unknown as BundleDoc)
    // A bundle another user (an admin) requested for the purged user's personal task goes too: selected by task.
    await store.bundles.insertOne({ _id: 'b-3', taskId: task._id, userId: 'admin', revisionId: 'rev-1', state: 'ready' } as unknown as BundleDoc)
    await purgeUserTestRuns(purgeContext())
    expect(store.bundles.docs.find((doc) => doc._id === 'b-1')).toMatchObject({ state: 'failed' })
    await purgeUserRevisions(purgeContext())
    expect(store.bundles.docs.map((doc) => doc._id)).toEqual(['b-2'])
    expect(effects).toContain(`s3:bundles/${task._id}/`)
  })

  it('sweeps the registry for a build that the test-run step already stopped', async () => {
    // Step 50 stops the builds first, so step 60 finds nothing running itself.
    store.revisions.docs.splice(0, 1)
    await store.revisions.updateOne({ _id: 'rev-2' }, { $set: { state: 'building', startedAt: new Date() } })
    await purgeUserTestRuns(purgeContext())
    expect(store.revisions.docs.find((doc) => doc._id === 'rev-2')).toMatchObject({ state: 'failed' })
    await purgeUserRevisions(purgeContext())
    expect(effects).toContain(`manifests:${task._id}:`)
    expect(store.revisions.docs).toHaveLength(0)
  })

  it('defers while a scan of another space still runs on a personal revision, and resumes once it finished', async () => {
    // Started into a group from the personal revision (or moved there): step 40 deleted only the personal scans.
    await store.scans.insertOne({ _id: 'scan-g', spaceId: 'g1', groupId: 'g1', task: { id: task._id, name: 'echo' }, state: 'running' } as unknown as ScanDoc)
    await expect(purgeUserRevisions(purgeContext())).rejects.toBeInstanceOf(JobDeferredError)
    expect(effects).toEqual([])
    expect(store.revisions.docs.map((doc) => doc._id)).toEqual(['rev-1', 'rev-2'])
    expect(store.revisions.docs[1]).toMatchObject({ state: 'queued' })

    await store.scans.updateOne({ _id: 'scan-g' }, { $set: { state: 'cancelled' } })
    await purgeUserRevisions(purgeContext())
    expect(effects).toContain(`manifests:${task._id}:sha256:one`)
    expect(effects).toContain(`images:${task._id}`)
    expect(store.revisions.docs).toHaveLength(0)
  })

  it('keeps the group tasks the user created and the revisions, test runs and bundles the user made for them', async () => {
    const groupTask = newTaskDoc({ userId: 'u1', spaceId: 'g1', groupId: 'g1', name: 'shared', language: 'python', source: { kind: 'upload' } })
    await store.tasks.insertOne(groupTask)
    await store.revisions.insertOne({
      _id: 'rev-g',
      taskId: groupTask._id,
      userId: 'u1',
      spaceId: 'g1',
      groupId: 'g1',
      state: 'building',
      startedAt: new Date(),
      buildLogKey: 'build-logs/rev-g.ndjson',
      errors: [],
    } as unknown as RevisionDoc)
    await store.testRuns.insertOne({
      _id: 'tr-g',
      taskId: groupTask._id,
      userId: 'u1',
      spaceId: 'g1',
      groupId: 'g1',
      state: 'running',
    } as unknown as TestRunDoc)
    await store.bundles.insertOne({
      _id: 'b-g',
      taskId: groupTask._id,
      userId: 'u1',
      spaceId: 'g1',
      groupId: 'g1',
      revisionId: 'rev-g',
      state: 'queued',
    } as unknown as BundleDoc)
    await purgeUserTestRuns(purgeContext())
    await purgeUserRevisions(purgeContext())
    await purgeUserTasks(purgeContext())
    expect(store.tasks.docs.map((doc) => doc._id)).toEqual([groupTask._id])
    expect(store.revisions.docs.map((doc) => doc._id)).toEqual(['rev-g'])
    expect(store.revisions.docs[0]).toMatchObject({ state: 'building' })
    expect(store.testRuns.docs.map((doc) => doc._id)).toEqual(['tr-g'])
    expect(store.testRuns.docs[0]).toMatchObject({ state: 'running' })
    expect(store.bundles.docs.map((doc) => doc._id)).toEqual(['b-g'])
    expect(effects.some((effect) => effect.includes(groupTask._id))).toBe(false)
  })
})

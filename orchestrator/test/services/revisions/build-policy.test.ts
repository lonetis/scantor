import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDoc, RevisionDoc, TaskDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import type { JobContext } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import { FakeCollection } from '../../helpers/fake-collection'

// The revisionBuild job decides on privileged manifests (M10, `--allow-privileged`) with the policy of the task's
// space (docs/tasks.md §8.3): the user's flag for a personal task, the group's for a group task, never the publisher's
// own flag; a space that no longer exists fails the revision. Its events land in the task's space.

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  locks: new FakeCollection('locks'),
}
const policies = new Map<string, { canRunPrivileged: boolean; maxWorkers: number; exists: boolean }>()
const builds: { allowPrivileged: boolean; expectName: string }[] = []
const events: Record<string, unknown>[] = []

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/spaces', () => ({
  spacePolicy: async (space: { spaceId: string }) => policies.get(space.spaceId) ?? { canRunPrivileged: false, maxWorkers: 0, exists: false },
}))
vi.mock('../../../server/utils/s3', () => ({ getObjectStream: async () => Readable.from([]) }))
vi.mock('../../../server/utils/keys', () => ({ useKeys: () => ({ registryPushPassword: () => 'push' }) }))
vi.mock('../../../server/services/pipeline/slots', () => ({ useBuildSlots: () => ({ acquire: async () => () => undefined }) }))
vi.mock('../../../server/services/revisions/build-log', () => ({ startBuildLog: () => ({ append: () => undefined }), finishBuildLog: async () => undefined }))
vi.mock('../../../server/services/scans/events', () => ({
  writeEvent: async (input: Record<string, unknown>) => {
    events.push(input)
  },
}))
vi.mock('../../../server/services/pipeline/task-build', () => ({
  runTaskBuild: async (options: { allowPrivileged: boolean; expectName: string }) => {
    builds.push({ allowPrivileged: options.allowPrivileged, expectName: options.expectName })
    return {
      exitCode: 2,
      timedOut: false,
      stderrTail: '',
      result: { ok: false, errors: [{ phase: 'static', message: 'privileged tasks require the canRunPrivileged permission' }] },
    }
  },
}))

const { revisionBuildJobKind } = await import('../../../server/services/revisions/build')
const { newTaskDoc } = await import('../../../server/services/tasks/store')

const config = { buildTimeoutMs: 60_000, describeTimeoutMs: 60_000, registryPort: 5000, maxImageBytes: 1e9 } as Config

async function build(spaceId: string, groupId: string | null): Promise<RevisionDoc> {
  const task = newTaskDoc({ userId: 'creator', spaceId, groupId, name: 'dind', language: 'python', source: { kind: 'upload' } })
  await store.tasks.insertOne(task)
  const revisionId = `rev-${spaceId}`
  await store.revisions.insertOne({
    _id: revisionId,
    userId: 'publisher',
    spaceId,
    groupId,
    taskId: task._id,
    taskName: 'dind',
    number: 1,
    state: 'queued',
    snapshotKey: 'snapshots/x.tar.gz',
    buildLogKey: 'build-logs/x.ndjson',
    errors: [],
  } as unknown as RevisionDoc)
  const job = {
    _id: `job-${spaceId}`,
    kind: 'revisionBuild',
    params: { revisionId },
    subject: { kind: 'revision', id: revisionId },
    attempts: 1,
    maxAttempts: 3,
  } as unknown as JobDoc
  const ctx = {
    job,
    log: useLogger('test'),
    config,
    signal: new AbortController().signal,
    saveCursor: async () => undefined,
    setProgress: async () => undefined,
  } as unknown as JobContext
  await revisionBuildJobKind.handler(job, ctx)
  return (await store.revisions.findOne({ _id: revisionId }))!
}

beforeEach(() => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  policies.clear()
  builds.length = 0
  events.length = 0
})

describe('revisionBuild privileged policy', () => {
  it('allows privileged manifests when the task’s space may run privileged', async () => {
    policies.set('g1', { canRunPrivileged: true, maxWorkers: 0, exists: true })
    policies.set('u1', { canRunPrivileged: false, maxWorkers: 0, exists: true })
    await build('g1', 'g1')
    await build('u1', null)
    expect(builds).toEqual([
      { allowPrivileged: true, expectName: 'dind' },
      { allowPrivileged: false, expectName: 'dind' },
    ])
  })

  it('fails the revision without building when the task’s space no longer exists', async () => {
    const revision = await build('gone', 'gone')
    expect(builds).toEqual([])
    expect(revision).toMatchObject({ state: 'failed', errors: [{ phase: 'platform', message: "the task's space no longer exists" }] })
  })

  it('writes the revision events into the task’s space, with the publisher as userId', async () => {
    policies.set('g1', { canRunPrivileged: false, maxWorkers: 0, exists: true })
    await build('g1', 'g1')
    expect(events).toEqual([expect.objectContaining({ type: 'revision.failed', userId: 'publisher', spaceId: 'g1', groupId: 'g1' })])
  })
})

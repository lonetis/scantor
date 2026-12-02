import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDoc, RevisionDoc, TaskDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// Work that resolved a task just before it moved follows the task (docs/tasks.md "Moving a task"): a snapshot counts
// only while the task, read again after it, is still in the snapshotted space and not being moved (otherwise it is
// discarded and the task's new workspace read once, or 409 while a move runs), and a derived document inserted after
// the move's cascade takes the task's current space with its job, also when a rollback races its write.

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  testRuns: new FakeCollection('testRuns'),
  bundles: new FakeCollection('bundles'),
  jobs: new FakeCollection<JobDoc>('jobs'),
}
const snapshots: { space: { kind: string; id: string }; actorId?: string }[] = []
const discarded: string[] = []
const missing = new Set<string>()
/** runs once while the next snapshot reads the folder (a move acting meanwhile) */
const during = { hook: null as null | (() => Promise<void>) }

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/pipeline/snapshot', async () => {
  const { HelperError } = await import('../../../server/services/helpers/protocol')
  return {
    snapshotToTmp: async (target: { space: { kind: string; id: string }; actorId?: string }) => {
      snapshots.push(target)
      const hook = during.hook
      during.hook = null
      if (hook) await hook()
      if (missing.has(target.space.id)) throw new HelperError('snapshot', { code: 'notFound', message: 'no such folder' }, 'notFound', '')
      return { tmpKey: `tmp/snapshots/${target.space.id}.tar.gz`, packSha256: 'aaa', packBytes: 1, fileCount: 1, bytes: 1 }
    },
    discardTmpSnapshot: async (snapshot: { tmpKey: string }) => {
      discarded.push(snapshot.tmpKey)
    },
  }
})

const { followTaskSpace, snapshotTaskToTmp } = await import('../../../server/services/tasks/follow')
const { newTaskDoc } = await import('../../../server/services/tasks/store')

let task: TaskDoc

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  snapshots.length = 0
  discarded.length = 0
  missing.clear()
  during.hook = null
  task = newTaskDoc({ userId: 'u1', spaceId: 'u1', groupId: null, name: 'echo', language: 'python', source: { kind: 'upload' } })
  await store.tasks.insertOne(task)
})

describe('snapshotTaskToTmp', () => {
  it('snapshots the folder of the task’s space for the acting user', async () => {
    const { task: read } = await snapshotTaskToTmp(task, 'u2')
    expect(read).toBe(task)
    expect(snapshots).toEqual([{ space: { kind: 'user', id: 'u1' }, actorId: 'u2' }])
  })

  it('reads the new workspace once when the task moved and its old folder is gone', async () => {
    missing.add('u1')
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'g1', groupId: 'g1' } })
    const { task: read } = await snapshotTaskToTmp(task, 'u1')
    expect(read).toMatchObject({ spaceId: 'g1', groupId: 'g1' })
    expect(snapshots.map((target) => target.space)).toEqual([
      { kind: 'user', id: 'u1' },
      { kind: 'group', id: 'g1' },
    ])
  })

  it('rethrows a missing folder of a task that did not move', async () => {
    missing.add('u1')
    await expect(snapshotTaskToTmp(task, 'u1')).rejects.toMatchObject({ code: 'notFound' })
    expect(snapshots).toHaveLength(1)
  })

  it('discards a snapshot of the old space when the task moved meanwhile (a folder recreated there) and reads the new one', async () => {
    // The move renames the folder after the snapshot was requested; an editor recreates it in the old space.
    during.hook = async () => {
      await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'g1', groupId: 'g1' } })
    }
    const { task: read, snapshot } = await snapshotTaskToTmp(task, 'u2')
    expect(read).toMatchObject({ _id: task._id, spaceId: 'g1', groupId: 'g1' })
    expect(snapshot.tmpKey).toBe('tmp/snapshots/g1.tar.gz')
    expect(discarded).toEqual(['tmp/snapshots/u1.tar.gz'])
    expect(snapshots.map((target) => target.space)).toEqual([
      { kind: 'user', id: 'u1' },
      { kind: 'group', id: 'g1' },
    ])
  })

  it('answers 409 invalidState for a task being moved, before or after the snapshot, and keeps no snapshot', async () => {
    const marker = { from: { spaceId: 'u1', groupId: null }, to: { spaceId: 'g1', groupId: 'g1' }, at: new Date() }
    // a move marked while the snapshot ran (the folder read may already be another one)
    during.hook = async () => {
      await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'g1', groupId: 'g1', moving: marker } })
    }
    await expect(snapshotTaskToTmp(task, 'u1')).rejects.toMatchObject({ code: 'invalidState', statusCode: 409 })
    expect(discarded).toEqual(['tmp/snapshots/u1.tar.gz'])
    // a task resolved with its marker is not snapshotted at all
    snapshots.length = 0
    await expect(snapshotTaskToTmp((await store.tasks.findOne({ _id: task._id }))!, 'u1')).rejects.toMatchObject({ code: 'invalidState' })
    expect(snapshots).toEqual([])
  })

  it('answers 404 when the task is gone after the snapshot', async () => {
    during.hook = async () => {
      await store.tasks.deleteOne({ _id: task._id })
    }
    await expect(snapshotTaskToTmp(task, 'u1')).rejects.toMatchObject({ code: 'notFound' })
    expect(discarded).toEqual(['tmp/snapshots/u1.tar.gz'])
  })
})

describe('followTaskSpace', () => {
  it('moves a derived document and its job into the task’s current space', async () => {
    await store.revisions.insertOne({ _id: 'r1', taskId: task._id, spaceId: 'u1', groupId: null } as unknown as RevisionDoc)
    await store.jobs.insertOne({ _id: 'j1', spaceId: 'u1', groupId: null } as unknown as JobDoc)
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'g1', groupId: 'g1' } })
    expect(await followTaskSpace(task._id, { spaceId: 'u1', groupId: null }, { collection: 'revisions', id: 'r1', jobId: 'j1' })).toEqual({
      spaceId: 'g1',
      groupId: 'g1',
    })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: 'g1', groupId: 'g1' })
    expect(store.jobs.docs[0]).toMatchObject({ spaceId: 'g1', groupId: 'g1' })
  })

  it('ends in the task’s space when a rollback of the move races the write', async () => {
    await store.revisions.insertOne({ _id: 'r1', taskId: task._id, spaceId: 'u1', groupId: null } as unknown as RevisionDoc)
    await store.jobs.insertOne({ _id: 'j1', spaceId: 'u1', groupId: null } as unknown as JobDoc)
    // the follower reads the task while the move is marked (g1) ...
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'g1', groupId: 'g1' } })
    const updateOne = store.revisions.updateOne.bind(store.revisions)
    vi.spyOn(store.revisions, 'updateOne').mockImplementationOnce(async (filter, update) => {
      // ... and the move fails and rolls back (task and cascade) before the follower's write lands
      await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: 'u1', groupId: null } })
      await store.revisions.updateMany({ taskId: task._id }, { $set: { spaceId: 'u1', groupId: null } })
      await store.jobs.updateMany({}, { $set: { spaceId: 'u1', groupId: null } })
      return updateOne(filter, update)
    })
    expect(await followTaskSpace(task._id, { spaceId: 'u1', groupId: null }, { collection: 'revisions', id: 'r1', jobId: 'j1' })).toEqual({
      spaceId: 'u1',
      groupId: null,
    })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: 'u1', groupId: null })
    expect(store.jobs.docs[0]).toMatchObject({ spaceId: 'u1', groupId: null })
  })

  it('changes nothing while the task is still in the inserted space', async () => {
    await store.revisions.insertOne({ _id: 'r1', taskId: task._id, spaceId: 'u1', groupId: null } as unknown as RevisionDoc)
    const updateOne = vi.spyOn(store.revisions, 'updateOne')
    expect(await followTaskSpace(task._id, { spaceId: 'u1', groupId: null }, { collection: 'revisions', id: 'r1' })).toEqual({ spaceId: 'u1', groupId: null })
    expect(updateOne).not.toHaveBeenCalled()
  })
})

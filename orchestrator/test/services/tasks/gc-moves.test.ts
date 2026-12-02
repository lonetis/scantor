import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import { useLogger } from '../../../server/utils/logger'
import { FakeCollection } from '../../helpers/fake-collection'

// The tasks GC finishes or rolls back moves whose marker outlived any request (docs/tasks.md "Moving a task"); fresh
// markers belong to a move in progress and are left alone.

const store = { tasks: new FakeCollection<TaskDoc>('tasks'), locks: new FakeCollection('locks') }
const recovered: string[] = []

vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => ({ tasks: store.tasks.asCollection(), locks: store.locks.asCollection() }) }))
vi.mock('../../../server/services/tasks/move', () => ({
  staleMoveMs: () => 10 * 60_000,
  recoverTaskMove: async (task: TaskDoc) => {
    recovered.push(task.name)
    if (task.name === 'broken') throw new Error('helper failed')
    return 'completed'
  },
}))

const { TasksGc } = await import('../../../server/services/tasks/gc')

const NOW = Date.parse('2026-12-01T12:00:00Z')
const marker = (minutesAgo: number) => ({
  from: { spaceId: 'u1', groupId: null },
  to: { spaceId: 'g1', groupId: 'g1' },
  at: new Date(NOW - minutesAgo * 60_000),
})

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  recovered.length = 0
  await store.tasks.insertMany([
    { _id: 't1', name: 'stale', moving: marker(30) },
    { _id: 't2', name: 'fresh', moving: marker(2) },
    { _id: 't3', name: 'settled', moving: null },
    { _id: 't4', name: 'broken', moving: marker(60) },
  ] as unknown as TaskDoc[])
})

describe('TasksGc.recoverStaleMoves', () => {
  it('recovers only stale markers and keeps going after a failure', async () => {
    const gc = new TasksGc({} as Config, useLogger('test'), {} as never)
    await gc.recoverStaleMoves(NOW)
    expect(recovered.sort()).toEqual(['broken', 'stale'])
  })
})

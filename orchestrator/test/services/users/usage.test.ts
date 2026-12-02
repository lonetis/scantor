import { describe, expect, it, vi } from 'vitest'

// The usage counters of the users list (docs/api.md §4.4): they count the user's personal space only (what the
// user's maxWorkers caps); what a user created in a group counts for the group.

const pipelines: Record<string, unknown[][]> = { workers: [], tasks: [], scans: [] }
const rows: Record<string, { _id: string; n: number }[]> = {
  workers: [{ _id: 'alice', n: 3 }],
  tasks: [
    { _id: 'alice', n: 2 },
    { _id: 'bob', n: 1 },
  ],
  scans: [],
}

function collection(name: string) {
  return {
    aggregate: (pipeline: unknown[]) => {
      pipelines[name]!.push(pipeline)
      return { toArray: async () => rows[name] }
    },
  }
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ workers: collection('workers'), tasks: collection('tasks'), scans: collection('scans') }),
}))

const { usageOf } = await import('../../../server/services/users')

describe('usageOf', () => {
  it('counts the documents of each user’s personal space, grouped by space', async () => {
    const usage = await usageOf(['alice', 'bob', 'carol'])
    expect(Object.fromEntries(usage)).toEqual({
      alice: { activeWorkers: 3, tasks: 2, scans: 0 },
      bob: { activeWorkers: 0, tasks: 1, scans: 0 },
      carol: { activeWorkers: 0, tasks: 0, scans: 0 },
    })
    for (const name of ['workers', 'tasks', 'scans']) {
      const [match, group] = pipelines[name]![0] as [{ $match: Record<string, unknown> }, { $group: { _id: string } }]
      expect(match.$match).toMatchObject({ spaceId: { $in: ['alice', 'bob', 'carol'] }, groupId: null })
      expect(match.$match).not.toHaveProperty('userId')
      expect(group.$group._id).toBe('$spaceId')
    }
  })

  it('asks nothing for no users', async () => {
    expect((await usageOf([])).size).toBe(0)
  })
})

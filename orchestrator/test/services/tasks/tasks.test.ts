import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc, TaskDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// listTasks and createTask in spaces (docs/api.md §4.6, docs/data-model.md §2.2): lists cover every accessible space
// or the one a selector picks; a create lands in the caller's personal space or a group the caller is a member of
// (admins: any group), names are unique per space, the scaffold renders into the workspace of that space, and a
// create into a group that is being deleted meanwhile is rolled back.

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
const ADMIN = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a'
const TEAM_A = '3e4f5a6b-7c8d-4e9f-8a0b-2c3d4e5f6a7b'

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks', [{ keys: ['spaceId', 'name'] }]),
  groups: new FakeCollection<GroupDoc>('groups'),
}
const scaffolds: unknown[] = []

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ tasks: store.tasks.asCollection(), groups: store.groups.asCollection() }),
}))
vi.mock('../../../server/services/catalog/templates', () => ({ templateNames: async () => ['single'] }))
vi.mock('../../../server/services/helpers/ops', () => ({
  scaffold: async (target: unknown) => {
    scaffolds.push(target)
    return { workspace: { packSha256: 'p', fileCount: 3, bytes: 30 } }
  },
  snapshotHash: async () => null,
}))

const { createTask, listTasks } = await import('../../../server/services/tasks')
const { newTaskDoc } = await import('../../../server/services/tasks/store')
type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

function principal(id: string, groupIds: string[] = [], isAdmin = false): UserPrincipal {
  return { kind: 'user', user: { id }, isAdmin, groupIds } as unknown as UserPrincipal
}

const alice = principal(ALICE, [TEAM_A])
const bob = principal(BOB)
const admin = principal(ADMIN, [], true)
const body = (fields: Record<string, unknown> = {}) => ({ name: 'echo', language: 'python', template: 'single', ...fields }) as never

async function code(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? String(error)
  }
}

async function seed(name: string, spaceId: string, groupId: string | null, createdAt: string): Promise<void> {
  await store.tasks.insertOne(
    newTaskDoc({ userId: spaceId === BOB ? BOB : ALICE, spaceId, groupId, name, language: 'python', source: { kind: 'upload' } }, new Date(createdAt)),
  )
}

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  scaffolds.length = 0
  await store.groups.insertOne({ _id: TEAM_A, name: 'team-a', memberIds: [ALICE], deletingAt: null } as unknown as GroupDoc)
})

describe('listTasks', () => {
  beforeEach(async () => {
    await seed('mine', ALICE, null, '2026-11-01T00:00:00Z')
    await seed('shared', TEAM_A, TEAM_A, '2026-11-02T00:00:00Z')
    await seed('bobs', BOB, null, '2026-11-03T00:00:00Z')
  })
  const names = async (p: UserPrincipal, query: Record<string, unknown> = {}) =>
    (await listTasks(p, { limit: 50, ...query } as never)).items.map((task) => task.name)

  it('lists the personal tasks and the tasks of the caller’s groups, with their group', async () => {
    expect(await names(alice)).toEqual(['shared', 'mine'])
    const page = await listTasks(alice, { limit: 50 } as never)
    expect(page.items[0]).toMatchObject({ name: 'shared', groupId: TEAM_A, group: { id: TEAM_A, name: 'team-a' }, ownerId: null })
    expect(page.items[1]).toMatchObject({ name: 'mine', groupId: null, group: null, ownerId: ALICE })
    expect(await names(bob)).toEqual(['bobs'])
  })

  it('narrows to one space with group, userId or mine', async () => {
    expect(await names(alice, { group: 'team-a' })).toEqual(['shared'])
    expect(await names(alice, { group: TEAM_A })).toEqual(['shared'])
    expect(await names(alice, { userId: ALICE })).toEqual(['mine'])
    expect(await code(listTasks(bob, { limit: 50, group: 'team-a' } as never))).toBe('notFound')
    expect(await code(listTasks(bob, { limit: 50, userId: ALICE } as never))).toBe('adminRequired')
    expect(await names(admin)).toEqual(['bobs', 'shared', 'mine'])
    expect(await names(admin, { userId: BOB })).toEqual(['bobs'])
    expect(await names(admin, { mine: true })).toEqual([])
  })

  it('hides tasks being deleted', async () => {
    await store.tasks.updateOne({ name: 'shared' }, { $set: { deletingAt: new Date() } })
    expect(await names(alice)).toEqual(['mine'])
  })
})

describe('createTask', () => {
  it('creates a personal task and scaffolds it in the personal workspace', async () => {
    const task = await createTask(alice, body())
    expect(task).toMatchObject({ name: 'echo', userId: ALICE, groupId: null, ownerId: ALICE, workspace: { packSha256: 'p' } })
    expect(scaffolds).toEqual([{ space: { kind: 'user', id: ALICE }, actorId: ALICE }])
  })

  it('creates a group task in the group workspace; names are unique per space', async () => {
    await createTask(alice, body())
    const task = await createTask(alice, body({ group: 'team-a' }))
    expect(task).toMatchObject({ name: 'echo', userId: ALICE, groupId: TEAM_A, group: { id: TEAM_A, name: 'team-a' }, ownerId: null })
    expect(scaffolds.at(-1)).toEqual({ space: { kind: 'group', id: TEAM_A }, actorId: ALICE })
    const error = await createTask(alice, body({ group: TEAM_A })).catch((caught: unknown) => caught as { code: string; message: string })
    expect(error).toMatchObject({ code: 'alreadyExists', message: 'a task named echo already exists in group team-a' })
  })

  it('answers 404 for a group the caller is not a member of; admins create in any group', async () => {
    expect(await code(createTask(bob, body({ group: 'team-a' })))).toBe('notFound')
    expect(store.tasks.docs).toHaveLength(0)
    expect(await createTask(admin, body({ group: 'team-a' }))).toMatchObject({ groupId: TEAM_A, userId: ADMIN })
  })

  it('rolls back a task created in a group that is being deleted meanwhile', async () => {
    const findOne = store.groups.findOne.bind(store.groups)
    let reads = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      reads += 1
      if (reads > 1) await store.groups.updateOne({ _id: TEAM_A }, { $set: { deletingAt: new Date() } })
      return findOne(filter, options)
    })
    expect(await code(createTask(alice, body({ group: 'team-a' })))).toBe('notFound')
    expect(store.tasks.docs).toHaveLength(0)
    expect(scaffolds).toEqual([])
  })
})

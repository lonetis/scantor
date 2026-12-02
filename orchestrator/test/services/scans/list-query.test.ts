import { beforeEach, describe, expect, it, vi } from 'vitest'
import { listScansQuery, SCAN_NAME_QUERY_MAX_LENGTH } from '#shared/schemas/scans'
import { listScansFilter } from '../../../server/services/scans/queries'
import type { GroupDoc, TaskDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// listScans (docs/api.md §4.13): the spaces of the caller (personal space and member groups; admins everything), the
// space selectors `group`, `userId` and `mine` (at most one), `?task` as an id, a qualified group task name (resolved
// to the task's id) or a bare name, and `?q` as a case-insensitive substring of the scan name for the scan picker of
// the script run form. The `q` value is regex-escaped, so it never acts as a pattern, and is at most 64 characters.

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const USER_ID = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const OTHER_ID = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const GROUP_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const FOREIGN_GROUP_ID = 'c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
const TASK_ID = 'e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a'

const store = {
  groups: new FakeCollection<GroupDoc>('groups'),
  tasks: new FakeCollection<TaskDoc>('tasks'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ groups: store.groups.asCollection(), tasks: store.tasks.asCollection() }),
}))

const alice = { kind: 'user', via: 'session', user: { id: USER_ID }, groupIds: [GROUP_ID], isAdmin: false } as unknown as UserPrincipal
const admin = { kind: 'user', via: 'session', user: { id: OTHER_ID }, groupIds: [], isAdmin: true } as unknown as UserPrincipal

function group(id: string, name: string): GroupDoc {
  return {
    _id: id,
    name,
    description: null,
    memberIds: [],
    canRunPrivileged: false,
    maxWorkers: 0,
    deletingAt: null,
    createdBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

beforeEach(async () => {
  await store.groups.deleteMany({})
  await store.tasks.deleteMany({})
  await store.groups.insertMany([group(GROUP_ID, 'team-a'), group(FOREIGN_GROUP_ID, 'team-b')])
  await store.tasks.insertOne({ _id: TASK_ID, userId: OTHER_ID, spaceId: GROUP_ID, groupId: GROUP_ID, name: 'echo', deletingAt: null } as TaskDoc)
})

async function clauses(principal: UserPrincipal, query: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  return ((await listScansFilter(principal, listScansQuery.parse(query))) as { $and: Record<string, unknown>[] }).$and
}

async function nameClause(q: string): Promise<{ $regex: string; $options: string }> {
  const clause = (await clauses(alice, { q })).find((entry) => 'name' in entry) as { name: { $regex: string; $options: string } }
  return clause.name
}

describe('listScans q', () => {
  it('matches a case-insensitive substring of the name with every regex character escaped', async () => {
    const clause = await nameClause('top-1k (v2.*)')
    expect(clause).toEqual({ $regex: 'top-1k \\(v2\\.\\*\\)', $options: 'i' })
    const pattern = new RegExp(clause.$regex, clause.$options)
    expect(pattern.test('Tranco TOP-1K (V2.*) rerun')).toBe(true)
    expect(pattern.test('top-1k (v22222)')).toBe(false)
  })

  it('escapes anchors, alternations and backslashes', async () => {
    expect(await nameClause('^a|b$\\')).toEqual({ $regex: '\\^a\\|b\\$\\\\', $options: 'i' })
  })

  it('keeps the other filters and adds no name clause without q', async () => {
    expect(await clauses(alice, { state: 'running' })).toEqual([{ spaceId: { $in: [USER_ID, GROUP_ID] } }, { state: { $in: ['running'] } }])
  })

  it('trims q and refuses empty or longer than 64 characters', () => {
    expect(listScansQuery.parse({ q: '  csp  ' }).q).toBe('csp')
    expect(listScansQuery.safeParse({ q: '   ' }).success).toBe(false)
    expect(listScansQuery.safeParse({ q: 'x'.repeat(SCAN_NAME_QUERY_MAX_LENGTH) }).success).toBe(true)
    expect(listScansQuery.safeParse({ q: 'x'.repeat(SCAN_NAME_QUERY_MAX_LENGTH + 1) }).success).toBe(false)
  })
})

describe('listScans spaces', () => {
  it('lists every space of a member, one group by id or name, or the personal space', async () => {
    expect((await clauses(alice, {}))[0]).toEqual({ spaceId: { $in: [USER_ID, GROUP_ID] } })
    expect((await clauses(alice, { group: 'team-a' }))[0]).toEqual({ spaceId: GROUP_ID })
    expect((await clauses(alice, { group: GROUP_ID }))[0]).toEqual({ spaceId: GROUP_ID })
    expect((await clauses(alice, { userId: USER_ID }))[0]).toEqual({ spaceId: USER_ID, groupId: null })
  })

  it('answers 404 for a group the caller is not a member of and 403 for another user', async () => {
    await expect(clauses(alice, { group: 'team-b' })).rejects.toMatchObject({ code: 'notFound' })
    await expect(clauses(alice, { userId: OTHER_ID })).rejects.toMatchObject({ code: 'adminRequired' })
  })

  it('gives admins everything, any group, any personal space or only their own spaces', async () => {
    expect((await clauses(admin, {}))[0]).toEqual({})
    expect((await clauses(admin, { group: 'team-b' }))[0]).toEqual({ spaceId: FOREIGN_GROUP_ID })
    expect((await clauses(admin, { userId: USER_ID }))[0]).toEqual({ spaceId: USER_ID, groupId: null })
    expect((await clauses(admin, { mine: 'true' }))[0]).toEqual({ spaceId: { $in: [OTHER_ID] } })
  })

  it('accepts at most one space selector', () => {
    expect(listScansQuery.safeParse({ group: 'team-a', userId: USER_ID }).success).toBe(false)
    expect(listScansQuery.safeParse({ group: 'team-a', mine: 'true' }).success).toBe(false)
    expect(listScansQuery.safeParse({ group: 'team-a', mine: 'false' }).success).toBe(true)
  })
})

describe('listScans task', () => {
  it('filters by task id, by a qualified group task name (resolved to its id) or by a bare name', async () => {
    expect((await clauses(alice, { task: TASK_ID.toUpperCase() }))[2]).toEqual({ 'task.id': TASK_ID })
    expect((await clauses(alice, { task: 'team-a/echo' }))[2]).toEqual({ 'task.id': TASK_ID })
    expect((await clauses(alice, { task: 'echo' }))[2]).toEqual({ 'task.name': 'echo' })
  })

  it('answers 404 for a qualified name of a group the caller cannot see or an unknown task', async () => {
    await expect(clauses(alice, { task: 'team-b/echo' })).rejects.toMatchObject({ code: 'notFound' })
    await expect(clauses(alice, { task: 'team-a/other' })).rejects.toMatchObject({ code: 'notFound' })
  })

  it('validates the task filter before any lookup', () => {
    expect(listScansQuery.safeParse({ task: 'team-a/echo' }).success).toBe(true)
    expect(listScansQuery.safeParse({ task: 'Team-A/echo' }).success).toBe(false)
    expect(listScansQuery.safeParse({ task: 'team-a/echo/x' }).success).toBe(false)
    expect(listScansQuery.safeParse({ task: '{"$ne":1}' }).success).toBe(false)
    expect(listScansQuery.safeParse({ task: `${'a'.repeat(64)}/${'b'.repeat(64)}` }).success).toBe(true)
  })
})

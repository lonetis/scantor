import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc } from '../../server/types/documents'
import type { CachedUser } from '../../server/utils/user-cache'
import { FakeCollection } from '../helpers/fake-collection'

// Policies per space (docs/data-model.md §2.2, docs/auth.md §6.2): a personal space has its user's privileged flag and
// worker cap (a banned user's space is never privileged), a group space its group's; a missing user or a missing or
// deleting group is not a usable space.

const groups = new FakeCollection<GroupDoc>('groups')
const users = new Map<string, CachedUser>()

vi.mock('../../server/utils/mongo', () => ({ useCollections: () => ({ groups: groups.asCollection() }) }))
vi.mock('../../server/utils/user-cache', () => ({
  getCachedUser: async (id: string) => users.get(id) ?? null,
  isUserBanned: (user: CachedUser) => user.banned && (user.banExpires === null || user.banExpires > new Date()),
}))

const { spacePolicy } = await import('../../server/utils/spaces')

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const TEAM = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

beforeEach(() => {
  groups.docs.splice(0)
  users.clear()
  users.set(ALICE, { id: ALICE, email: 'a@x', name: 'a', role: 'user', banned: false, banExpires: null, canRunPrivileged: true, maxWorkers: 4 })
  groups.docs.push({ _id: TEAM, name: 'team', memberIds: [ALICE], canRunPrivileged: false, maxWorkers: 9, deletingAt: null } as GroupDoc)
})

describe('spacePolicy', () => {
  it('takes a personal space’s policy from its user', async () => {
    expect(await spacePolicy({ spaceId: ALICE, groupId: null })).toEqual({ canRunPrivileged: true, maxWorkers: 4, exists: true })
  })

  it('never lets a banned user’s personal space run privileged, and keeps its worker cap', async () => {
    users.set(ALICE, { ...users.get(ALICE)!, banned: true })
    expect(await spacePolicy({ spaceId: ALICE, groupId: null })).toEqual({ canRunPrivileged: false, maxWorkers: 4, exists: true })
    // an expired ban is no ban
    users.set(ALICE, { ...users.get(ALICE)!, banExpires: new Date(Date.now() - 1000) })
    expect(await spacePolicy({ spaceId: ALICE, groupId: null })).toEqual({ canRunPrivileged: true, maxWorkers: 4, exists: true })
  })

  it('takes a group space’s policy from its group, never from a member', async () => {
    expect(await spacePolicy({ spaceId: TEAM, groupId: TEAM })).toEqual({ canRunPrivileged: false, maxWorkers: 9, exists: true })
  })

  it('reports missing users and missing or deleting groups as not existing and not privileged', async () => {
    const missing = { canRunPrivileged: false, maxWorkers: 0, exists: false }
    expect(await spacePolicy({ spaceId: '1c7a7a1f-4d1f-4b7f-8a1f-6e2a9c1b8d22', groupId: null })).toEqual(missing)
    expect(await spacePolicy({ spaceId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', groupId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e' })).toEqual(missing)
    await groups.updateOne({ _id: TEAM }, { $set: { deletingAt: new Date(), canRunPrivileged: true } })
    expect(await spacePolicy({ spaceId: TEAM, groupId: TEAM })).toEqual(missing)
  })
})

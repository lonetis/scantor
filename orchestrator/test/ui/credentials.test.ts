import { effectScope, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The git credentials of one space (docs/ui.md §5.7, §5.19): listCredentials lists exactly the space a git task of
// that space may use. An admin pulling another user's personal task picks from that user's credentials (`userId`),
// never from the admin's own, which the pull would refuse; a credential the admin creates lands in the admin's own
// space and never joins that list.

const ME = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const TEAM_A = '0b9d4c3e-1a2f-4e5d-8c7b-6a5f4e3d2c1b'

let queries: Record<string, unknown>[]

beforeEach(() => {
  vi.resetModules()
  queries = []
  vi.stubGlobal('apiQuery', (query: Record<string, unknown>) => Object.fromEntries(Object.entries(query).filter(([, value]) => value != null)))
  vi.stubGlobal('toApiError', (cause: unknown) => cause)
  vi.stubGlobal('useApi', () => async (path: string, options: { method?: string; query?: Record<string, unknown>; body?: { name: string } } = {}) => {
    expect(path).toBe('/api/credentials')
    if (options.method === 'POST') return { id: 'new', name: options.body?.name ?? 'x', groupId: null, ownerId: ME }
    queries.push(options.query ?? {})
    return { items: [{ id: 'listed', name: 'github', groupId: null, ownerId: OTHER }] }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function setup(group: string | null, owner: string | null) {
  const { useCredentials } = await import('../../app/composables/useCredentials')
  const groupRef = ref(group)
  const ownerRef = ref(owner)
  const store = effectScope().run(() => useCredentials(groupRef, ownerRef))!
  await vi.waitFor(() => expect(store.loaded.value).toBe(true))
  return { store, groupRef, ownerRef }
}

describe('useCredentials', () => {
  it('lists the caller’s personal space, a group, or another user’s personal space', async () => {
    const { store, groupRef, ownerRef } = await setup(null, null)
    expect(queries.at(-1)).toEqual({})
    ownerRef.value = OTHER
    await store.load()
    expect(queries.at(-1)).toEqual({ userId: OTHER })
    // a group wins: group credentials are listed by the group alone
    groupRef.value = TEAM_A
    await store.load()
    expect(queries.at(-1)).toEqual({ group: TEAM_A })
  })

  it('keeps a credential the caller creates out of another user’s listed space', async () => {
    const { store } = await setup(null, OTHER)
    expect(queries).toEqual([{ userId: OTHER }])
    await store.createCredential({ kind: 'gitToken', name: 'mine', host: 'github.com', username: 'x-access-token', token: 't' })
    expect(store.credentials.value.map((credential) => credential.id)).toEqual(['listed'])
  })

  it('adds a created credential to the caller’s own listed space', async () => {
    const { store } = await setup(null, null)
    await store.createCredential({ kind: 'gitToken', name: 'mine', host: 'github.com', username: 'x-access-token', token: 't' })
    expect(store.credentials.value.map((credential) => credential.id)).toEqual(['listed', 'new'])
  })
})

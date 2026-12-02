import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialDoc, EventDoc, GroupDoc, TaskDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// Git credentials (docs/api.md §4.5, docs/data-model.md §4.9, security.md WS-7): encrypted, write-only, sent only to
// their exact host through GIT_CONFIG_* variables. A credential lives in a space (docs/data-model.md §2.2): names are
// unique per space, lists show one space, a task uses only its own space's credentials, and a move rebinds the
// document without re-encrypting the token.

const store = {
  credentials: new FakeCollection<CredentialDoc>('credentials', [{ keys: ['spaceId', 'name'] }]),
  groups: new FakeCollection<GroupDoc>('groups'),
  tasks: new FakeCollection<TaskDoc>('tasks'),
  events: new FakeCollection<EventDoc>('events'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/event-sinks', () => ({ publishEvents: () => {} }))
vi.mock('../../../server/utils/keys', async (original) => {
  const actual = await original<typeof import('../../../server/utils/keys')>()
  const keyring = actual.createKeyring('test-secret-for-credentials')
  return { ...actual, useKeys: () => keyring }
})

const {
  createCredential,
  credentialAad,
  credentialForGit,
  deleteCredential,
  gitCredentialEnv,
  listCredentials,
  loadCredential,
  moveCredential,
  updateCredential,
} = await import('../../../server/services/credentials')
const { decryptSecret } = await import('../../../server/utils/secrets')
const { ApiError } = await import('../../../server/utils/errors')
type UserPrincipal = import('../../../server/utils/principal').UserPrincipal
type UpdateCredentialBody = import('#shared/schemas/tasks').UpdateCredentialBody

// The routes load the credential (404 for an inaccessible one) before they read the body, then update or move it.
async function update(principal: UserPrincipal, id: string, body: UpdateCredentialBody) {
  return updateCredential(await loadCredential(principal, id), body)
}
async function move(principal: UserPrincipal, id: string, group: string | null) {
  return moveCredential(principal, await loadCredential(principal, id), group)
}

const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const TEAM_B = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'

function principal(id: string, groupIds: string[] = [], isAdmin = false): UserPrincipal {
  return { kind: 'user', user: { id }, isAdmin, groupIds } as unknown as UserPrincipal
}

const alice = principal('0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11', [TEAM_A])
const bob = principal('1b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c12')
const carol = principal('3e9c9c3b-6f3b-4d9b-8c3b-8a4c1e3d0f44', [TEAM_A])
const admin = principal('2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33', [], true)

function group(id: string, name: string): GroupDoc {
  const now = new Date()
  return {
    _id: id,
    name,
    description: null,
    memberIds: [],
    canRunPrivileged: false,
    maxWorkers: 0,
    deletingAt: null,
    createdBy: null,
    createdAt: now,
    updatedAt: now,
  }
}

async function errorCode(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    return error instanceof ApiError ? error.code : 'other'
  }
}

function token(name: string, group?: string | null, host = 'github.com') {
  return { kind: 'gitToken' as const, name, host, username: 'x-access-token', token: `tok-${name}-1234`, ...(group !== undefined ? { group } : {}) }
}

function stored(id: string): CredentialDoc {
  return store.credentials.docs.find((doc) => doc._id === id) as unknown as CredentialDoc
}

beforeEach(() => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  store.groups.docs.push(group(TEAM_A, 'team-a') as never, group(TEAM_B, 'team-b') as never)
})

describe('credentials', () => {
  it('stores the token encrypted and never returns it', async () => {
    const created = await createCredential(alice, { kind: 'gitToken', name: 'github', host: 'github.com', username: 'x-access-token', token: 'ghp_abcdefgh1234' })
    expect(created).toMatchObject({ name: 'github', host: 'github.com', username: 'x-access-token', last4: '1234', lastUsedAt: null })
    expect(JSON.stringify(created)).not.toContain('ghp_')
    const stored = store.credentials.docs[0] as unknown as CredentialDoc
    expect(stored.secretEnc).toMatch(/^enc:v1:/)
    expect(decryptSecret(stored.secretEnc, 'credentials', credentialAad(stored._id))).toBe('ghp_abcdefgh1234')
    expect(created).toMatchObject({ userId: alice.user.id, groupId: null, group: null, ownerId: alice.user.id })
    expect(stored.spaceId).toBe(alice.user.id)
    expect((await listCredentials(alice)).items).toHaveLength(1)
    expect((await listCredentials(bob)).items).toHaveLength(0)
  })

  it('refuses duplicate names and hides other users\' credentials', async () => {
    const created = await createCredential(alice, { kind: 'gitToken', name: 'github', host: 'github.com', username: 'u', token: 'tttt' })
    expect(await errorCode(createCredential(alice, { kind: 'gitToken', name: 'github', host: 'gitlab.com', username: 'u', token: 'tttt' }))).toBe('alreadyExists')
    expect(await errorCode(update(bob, created.id, { name: 'x' }))).toBe('notFound')
    expect(await errorCode(deleteCredential(bob, created.id))).toBe('notFound')
  })

  it('re-encrypts a new token on update and keeps the old one otherwise', async () => {
    const created = await createCredential(alice, { kind: 'gitToken', name: 'github', host: 'github.com', username: 'u', token: 'first-token' })
    await update(alice, created.id, { name: 'gh' })
    const env1 = await credentialForGit(alice.user.id, created.id, 'github.com')
    expect(env1.secrets).toContain('first-token')
    const updated = await update(alice, created.id, { token: 'second-token' })
    expect(updated.last4).toBe('oken')
    const env2 = await credentialForGit(alice.user.id, created.id, 'github.com')
    expect(env2.secrets).toContain('second-token')
    expect((store.credentials.docs[0] as unknown as CredentialDoc).lastUsedAt).toBeInstanceOf(Date)
  })

  it('requires the token again when the host changes', async () => {
    const created = await createCredential(alice, { kind: 'gitToken', name: 'github', host: 'github.com', username: 'u', token: 'first-token' })
    try {
      await update(alice, created.id, { host: 'attacker.example' })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as InstanceType<typeof ApiError>).code).toBe('validationFailed')
      expect((error as InstanceType<typeof ApiError>).details).toEqual({ issues: [{ path: 'token', message: 'is required when the host changes' }] })
    }
    expect(await errorCode(credentialForGit(alice.user.id, created.id, 'attacker.example'))).toBe('badRequest')
    // The same host (as normalised by the schema) needs no token.
    expect(await update(alice, created.id, { host: 'github.com', username: 'robot' })).toMatchObject({ host: 'github.com', username: 'robot', last4: 'oken' })
    const moved = await update(alice, created.id, { host: 'gitlab.com', token: 'gitlab-token-9999' })
    expect(moved).toMatchObject({ host: 'gitlab.com', last4: '9999' })
    expect((await credentialForGit(alice.user.id, created.id, 'gitlab.com')).secrets).toContain('gitlab-token-9999')
  })

  it('sends a token only to its exact host', async () => {
    const created = await createCredential(alice, { kind: 'gitToken', name: 'github', host: 'github.com', username: 'u', token: 'tttt' })
    expect(await errorCode(credentialForGit(alice.user.id, created.id, 'evil.example'))).toBe('badRequest')
    expect(await errorCode(credentialForGit(alice.user.id, created.id, 'github.com:8443'))).toBe('badRequest')
    expect(await errorCode(credentialForGit(bob.user.id, created.id, 'github.com'))).toBe('notFound')
  })

  it('builds the GIT_CONFIG_* environment of docs/editor.md §9.7', () => {
    const env = gitCredentialEnv('git.example.org:8443', 'x-access-token', 'tok')
    expect(env.env).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://git.example.org:8443/.extraheader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from('x-access-token:tok').toString('base64')}`,
    })
    expect(env.secrets).toEqual(['tok', Buffer.from('x-access-token:tok').toString('base64')])
  })
})

describe('credentials in spaces', () => {
  it('creates into a member group, where every member sees and uses it; names are unique per space', async () => {
    const team = await createCredential(alice, token('github', 'team-a'))
    expect(team).toMatchObject({ userId: alice.user.id, groupId: TEAM_A, group: { id: TEAM_A, name: 'team-a' }, ownerId: null })
    expect(stored(team.id)).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A })
    // The same name in a personal space coexists; a second one in the group does not.
    expect(await errorCode(createCredential(alice, token('github')))).toBeNull()
    expect(await errorCode(createCredential(carol, token('github', TEAM_A)))).toBe('alreadyExists')
    // Lists show one space: personal by default, the group with `group`.
    expect((await listCredentials(carol)).items).toHaveLength(0)
    expect((await listCredentials(carol, { group: 'team-a' })).items.map((item) => item.id)).toEqual([team.id])
    expect(await errorCode(listCredentials(bob, { group: 'team-a' }))).toBe('notFound')
    // Admins list their own personal space unless they name a group, or a user's personal space with userId.
    expect((await listCredentials(admin)).items).toHaveLength(0)
    expect((await listCredentials(admin, { group: TEAM_A })).items).toHaveLength(1)
    const aliceItems = (await listCredentials(admin, { userId: alice.user.id })).items
    expect(aliceItems.map((item) => [item.name, item.ownerId])).toEqual([['github', alice.user.id]])
    expect(await errorCode(listCredentials(bob, { userId: alice.user.id }))).toBe('adminRequired')
    // Any member may change or delete a group credential; others get 404.
    expect(await update(carol, team.id, { username: 'robot' })).toMatchObject({ username: 'robot' })
    expect(await errorCode(update(bob, team.id, { username: 'x' }))).toBe('notFound')
    expect(await errorCode(deleteCredential(bob, team.id))).toBe('notFound')
    await deleteCredential(carol, team.id)
    expect(store.credentials.docs).toHaveLength(1)
  })

  it('refuses a group the caller is not a member of (404)', async () => {
    expect(await errorCode(createCredential(bob, token('github', 'team-a')))).toBe('notFound')
    expect(await errorCode(createCredential(alice, token('github', 'team-b')))).toBe('notFound')
    expect(await errorCode(createCredential(admin, token('github', 'team-b')))).toBeNull()
  })

  it('hands a token to git only for a task of the credential’s own space', async () => {
    const personal = await createCredential(alice, token('mine'))
    const team = await createCredential(alice, token('team', TEAM_A))
    expect((await credentialForGit(TEAM_A, team.id, 'github.com')).secrets).toContain('tok-team-1234')
    expect(await errorCode(credentialForGit(TEAM_A, personal.id, 'github.com'))).toBe('notFound')
    expect(await errorCode(credentialForGit(alice.user.id, team.id, 'github.com'))).toBe('notFound')
  })

  it('moves a credential between spaces without re-encrypting it and writes credential.moved into the new space', async () => {
    const created = await createCredential(alice, token('github'))
    const secretEnc = stored(created.id).secretEnc
    const moved = await move(alice, created.id, 'team-a')
    expect(moved).toMatchObject({ id: created.id, userId: alice.user.id, groupId: TEAM_A, group: { name: 'team-a' }, ownerId: null })
    expect(stored(created.id)).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A, secretEnc })
    expect(decryptSecret(stored(created.id).secretEnc, 'credentials', credentialAad(created.id))).toBe('tok-github-1234')
    expect(store.events.docs).toEqual([
      expect.objectContaining({
        type: 'credential.moved',
        spaceId: TEAM_A,
        groupId: TEAM_A,
        data: { credentialId: created.id, from: { groupId: null }, to: { groupId: TEAM_A }, by: alice.user.id },
      }),
    ])
    // A no-op into the space it is in; Carol may take it into her own personal space.
    expect(await move(carol, created.id, TEAM_A)).toMatchObject({ groupId: TEAM_A })
    expect(store.events.docs).toHaveLength(1)
    expect(await move(carol, created.id, null)).toMatchObject({ groupId: null, ownerId: carol.user.id })
    expect(await errorCode(move(alice, created.id, 'team-a'))).toBe('notFound')
  })

  it('refuses a taken name in the target and a credential still used by tasks outside the target', async () => {
    const personal = await createCredential(alice, token('github'))
    await createCredential(carol, token('github', 'team-a'))
    expect(await errorCode(move(alice, personal.id, 'team-a'))).toBe('alreadyExists')
    const other = await createCredential(alice, token('gitlab', null, 'gitlab.com'))
    store.tasks.docs.push({ _id: 't1', spaceId: alice.user.id, groupId: null, source: { kind: 'git', git: { credentialId: other.id } } })
    try {
      await move(alice, other.id, 'team-a')
      expect.unreachable()
    } catch (error) {
      expect(error).toMatchObject({ code: 'invalidState', details: { tasks: 1 } })
    }
    // Once the task is in the group too, the credential may follow it.
    store.tasks.docs[0]!.spaceId = TEAM_A
    expect(await move(alice, other.id, 'team-a')).toMatchObject({ groupId: TEAM_A })
  })

  it('refuses another space’s credential and a group the caller is not in (404)', async () => {
    const created = await createCredential(alice, token('github'))
    expect(await errorCode(move(bob, created.id, null))).toBe('notFound')
    expect(await errorCode(move(alice, created.id, 'team-b'))).toBe('notFound')
  })
})

describe('credential schemas', () => {
  it('take the target space and the listed space as `group`, strictly', async () => {
    const { createCredentialBody, listCredentialsQuery } = await import('#shared/schemas/tasks')
    const body = { kind: 'gitToken', name: 'github', host: 'github.com', token: 'tok' }
    expect(createCredentialBody.parse({ ...body, group: 'team-a' })).toMatchObject({ group: 'team-a', username: 'x-access-token' })
    expect(createCredentialBody.parse({ ...body, group: null }).group).toBeNull()
    expect(createCredentialBody.safeParse({ ...body, extra: 1 }).success).toBe(false)
    expect(listCredentialsQuery.safeParse({ group: TEAM_A }).success).toBe(true)
    expect(listCredentialsQuery.safeParse({ group: 'a/b' }).success).toBe(false)
    expect(listCredentialsQuery.safeParse({ userId: TEAM_B }).success).toBe(true)
    expect(listCredentialsQuery.safeParse({ userId: TEAM_B, group: TEAM_A }).success).toBe(false)
  })
})

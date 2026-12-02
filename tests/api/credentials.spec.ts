import type { Credential } from '#shared/types/credentials'
import { ok } from '../helpers/api-client'
import { tenantFixture } from '../helpers/api-tasks-fixtures'
import { credentialsFixture, errorOf, issuePaths, token, type CredentialsFixture } from '../helpers/api-tasks-support'
import { expect, test as base, unique } from '../fixtures'

// Git credentials (docs/api.md §4.5, docs/security.md WS-7): HTTPS tokens for git import and pull, write-only,
// encrypted at rest, sent only to their exact host. Credentials a test creates are deleted at teardown.

const test = base.extend<{ credentials: CredentialsFixture }>({
  user: [tenantFixture('user'), { scope: 'worker', timeout: 180_000 }],
  otherUser: [tenantFixture('other'), { scope: 'worker', timeout: 180_000 }],
  credentials: credentialsFixture,
})

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const randomToken = () => `tok-${token(12)}`

test.describe('create', () => {
  test(
    'returns the credential with the last 4 characters of the token and stores it encrypted',
    { tag: ['@CRED-001'] },
    async ({ api, credentials, docker, user }) => {
      const secret = `ghp_${token(16)}`
      const name = unique('cred')
      const response = await credentials.create({ kind: 'gitToken', name, host: 'github.com', token: secret })
      expect(response.status).toBe(201)
      const credential = response.body
      expect(credential).toEqual({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        // the creator, in their personal space (api/groups.spec.ts covers group credentials)
        userId: user.id,
        groupId: null,
        group: null,
        ownerId: user.id,
        kind: 'gitToken',
        name,
        host: 'github.com',
        username: 'x-access-token',
        last4: secret.slice(-4),
        lastUsedAt: null,
        createdAt: expect.stringMatching(ISO),
        updatedAt: expect.stringMatching(ISO),
      })
      expect(response.raw.toString('utf8')).not.toContain(secret)

      const listed = ok(await api.call<{ items: Credential[] }>('listCredentials'), 'listCredentials')
      expect(listed.items.find((item) => item.id === credential.id)).toEqual(credential)
      expect(JSON.stringify(listed)).not.toContain(secret)

      // At rest the document holds only a ciphertext: no field carries the token in plain text.
      const stored = await docker.mongosh(`print(EJSON.stringify(db.credentials.findOne({ _id: ${JSON.stringify(credential.id)} })))`, { as: 'root' })
      expect(stored).not.toContain(secret)
      const doc = JSON.parse(stored) as Record<string, unknown>
      expect(doc).toMatchObject({ _id: credential.id, last4: secret.slice(-4) })
      expect(doc.secretEnc).toBeTruthy()
      expect(doc).not.toHaveProperty('token')
    },
  )

  test('keeps an explicit username', { tag: ['@CRED-001'] }, async ({ credentials }) => {
    const credential = await credentials.add({ name: unique('cred'), host: 'gitlab.example.com', username: 'deploy-bot', token: randomToken() })
    expect(credential.username).toBe('deploy-bot')
  })

  test('normalises the host to lowercase host[:port] without the default port', { tag: ['@CRED-002'] }, async ({ credentials }) => {
    const cases: [string, string][] = [
      ['GitHub.COM', 'github.com'],
      ['git.Example.org:443', 'git.example.org'],
      ['git.example.org:8443', 'git.example.org:8443'],
      ['  gitea.example.net  ', 'gitea.example.net'],
    ]
    for (const [input, normalised] of cases) {
      const credential = await credentials.add({ name: unique('cred'), host: input, token: randomToken() })
      expect(credential.host, input).toBe(normalised)
    }
  })

  test('rejects a host with a scheme, path, userinfo or whitespace', { tag: ['@CRED-002'] }, async ({ credentials }) => {
    for (const host of ['https://github.com', 'github.com/org/repo', 'user@github.com', 'user:pass@github.com', 'git hub.com', 'github.com\tx', 'github.com?x=1']) {
      const response = await credentials.create({ name: unique('cred'), host, token: randomToken() })
      expect(response.status, host).toBe(400)
      expect(errorOf(response).code, host).toBe('validationFailed')
      expect(issuePaths(response), host).toContain('host')
    }
  })

  test('rejects a token containing CR or LF', { tag: ['@CRED-002'] }, async ({ credentials }) => {
    for (const secret of ['abc\r\nInjected: 1', 'abc\ndef', 'abc\rdef']) {
      const response = await credentials.create({ name: unique('cred'), host: 'github.com', token: secret })
      expect(response.status, JSON.stringify(secret)).toBe(400)
      expect(errorOf(response).code).toBe('validationFailed')
      expect(issuePaths(response)).toContain('token')
    }
  })

  test(
    'a name is unique per space, also when renaming, while another user’s personal space may reuse it',
    { tag: ['@CRED-003'] },
    async ({ api, credentials, otherApi }) => {
      const name = unique('cred')
      await credentials.add({ name, host: 'github.com', token: randomToken() })

      const duplicate = await credentials.create({ name, host: 'gitlab.com', token: randomToken() })
      expect(duplicate.status).toBe(409)
      expect(errorOf(duplicate).code).toBe('alreadyExists')

      const second = await credentials.add({ name: unique('cred'), host: 'gitlab.com', token: randomToken() })
      const renamed = await api.call('updateCredential', { path: { credentialId: second.id }, body: { name } })
      expect(renamed.status).toBe(409)
      expect(errorOf(renamed).code).toBe('alreadyExists')

      const otherUsers = await credentials.create({ name, host: 'github.com', token: randomToken() }, otherApi)
      expect(otherUsers.status).toBe(201)
      expect(otherUsers.body.name).toBe(name)
    },
  )
})

test.describe('list', () => {
  test(
    'returns the credentials of one space sorted by name, without a cursor: the caller’s personal space or ?userId',
    { tag: ['@CRED-004'] },
    async ({ api, adminApi, credentials, otherApi, user, otherUser }) => {
      const prefix = unique('list')
      const created = []
      for (const suffix of ['c', 'a', 'b']) created.push(await credentials.add({ name: `${prefix}-${suffix}`, host: 'github.com', token: randomToken() }))
      const foreign = await credentials.add({ name: `${prefix}-0`, host: 'github.com', token: randomToken() }, otherApi)

      const response = await api.call<{ items: Credential[] }>('listCredentials')
      expect(response.status).toBe(200)
      expect(Object.keys(response.body)).toEqual(['items'])
      const names = response.body.items.map((item) => item.name)
      expect(names).toEqual([...names].sort())
      expect(names.filter((name) => name.startsWith(prefix))).toEqual([`${prefix}-a`, `${prefix}-b`, `${prefix}-c`])
      expect(response.body.items.map((item) => item.id)).not.toContain(foreign.id)

      // Admins see only their own credentials as well.
      const admins = ok(await adminApi.call<{ items: Credential[] }>('listCredentials'), 'listCredentials')
      const adminIds = admins.items.map((item) => item.id)
      for (const credential of [...created, foreign]) expect(adminIds).not.toContain(credential.id)

      // ?userId names one personal space: the caller's own for a user, any user's for an admin (to pick the credential of
      // that user's task); another user's id is 403, a non-uuid 400, and userId together with group 400.
      const listed = async (client: typeof api, userId: string) =>
        ok(await client.call<{ items: Credential[] }>('listCredentials', { query: { userId } }), 'listCredentials').items.map((item) => item.id)
      expect(await listed(api, user.id)).toEqual(response.body.items.map((item) => item.id))
      const ofUser = await listed(adminApi, user.id)
      for (const credential of created) expect(ofUser).toContain(credential.id)
      expect(ofUser).not.toContain(foreign.id)
      expect(await listed(adminApi, otherUser.id)).toContain(foreign.id)
      const forbidden = await api.call('listCredentials', { query: { userId: otherUser.id } })
      expect(forbidden.status).toBe(403)
      expect(errorOf(forbidden).code).toBe('adminRequired')
      for (const query of [{ userId: 'not-a-uuid' }, { userId: user.id, group: 'no-such-group' }]) {
        const invalid = await api.call('listCredentials', { query })
        expect(invalid.status, JSON.stringify(query)).toBe(400)
        expect(errorOf(invalid).code).toBe('validationFailed')
      }
    },
  )
})

test.describe('update and delete', () => {
  test('updates name, host, username and token; a new token updates last4', { tag: ['@CRED-005'] }, async ({ api, credentials }) => {
    const credential = await credentials.add({ name: unique('cred'), host: 'github.com', token: 'first-1111' })
    const update = (body: Record<string, unknown>) => api.call<Credential>('updateCredential', { path: { credentialId: credential.id }, body })

    const name = unique('renamed')
    const renamed = ok(await update({ name }), 'updateCredential')
    expect(renamed).toMatchObject({ id: credential.id, name, host: 'github.com', username: 'x-access-token', last4: '1111' })
    expect(Date.parse(renamed.updatedAt)).toBeGreaterThanOrEqual(Date.parse(credential.updatedAt))

    expect(ok(await update({ host: 'Git.Example.com:443', token: 'moved-3333' }), 'updateCredential')).toMatchObject({ host: 'git.example.com', last4: '3333' })
    expect(ok(await update({ username: 'robot' }), 'updateCredential')).toMatchObject({ username: 'robot', last4: '3333' })
    const retokened = ok(await update({ token: 'second-2222' }), 'updateCredential')
    expect(retokened).toMatchObject({ name, host: 'git.example.com', username: 'robot', last4: '2222', createdAt: credential.createdAt })

    const listed = ok(await api.call<{ items: Credential[] }>('listCredentials'), 'listCredentials')
    expect(listed.items.find((item) => item.id === credential.id)).toEqual(retokened)
  })

  test('a new host requires the token again', { tag: ['@CRED-005'] }, async ({ api, credentials }) => {
    const credential = await credentials.add({ name: unique('cred'), host: 'github.com', token: 'bound-4444' })
    const update = (body: Record<string, unknown>) => api.call<Credential>('updateCredential', { path: { credentialId: credential.id }, body })

    const moved = await update({ host: 'attacker.example' })
    expect(moved.status).toBe(400)
    expect(errorOf(moved).code).toBe('validationFailed')
    expect(issuePaths(moved)).toEqual(['token'])
    const listed = ok(await api.call<{ items: Credential[] }>('listCredentials'), 'listCredentials')
    expect(listed.items.find((item) => item.id === credential.id)).toMatchObject({ host: 'github.com', last4: '4444' })

    // The stored host, however it is spelled, is no change and needs no token.
    expect(ok(await update({ host: 'GitHub.com:443', username: 'robot' }), 'updateCredential')).toMatchObject({ host: 'github.com', username: 'robot', last4: '4444' })
  })

  test('an empty update and invalid fields return 400', { tag: ['@CRED-005'] }, async ({ api, credentials }) => {
    const credential = await credentials.add({ name: unique('cred'), host: 'github.com', token: randomToken() })
    const empty = await api.call('updateCredential', { path: { credentialId: credential.id }, body: {} })
    expect(empty.status).toBe(400)
    expect(errorOf(empty).code).toBe('validationFailed')

    const badHost = await api.call('updateCredential', { path: { credentialId: credential.id }, body: { host: 'https://github.com' } })
    expect(badHost.status).toBe(400)
    expect(issuePaths(badHost)).toContain('host')
  })

  test('delete returns 204 and removes the credential', { tag: ['@CRED-005'] }, async ({ api, credentials }) => {
    const credential = await credentials.add({ name: unique('cred'), host: 'github.com', token: randomToken() })
    const deleted = await api.call('deleteCredential', { path: { credentialId: credential.id } })
    expect(deleted.status).toBe(204)
    expect(deleted.raw.length).toBe(0)

    const listed = ok(await api.call<{ items: Credential[] }>('listCredentials'), 'listCredentials')
    expect(listed.items.map((item) => item.id)).not.toContain(credential.id)

    const again = await api.call('deleteCredential', { path: { credentialId: credential.id } })
    expect(again.status).toBe(404)
    const update = await api.call('updateCredential', { path: { credentialId: credential.id }, body: { name: unique('gone') } })
    expect(update.status).toBe(404)
  })

  test('another user’s credential is 404 for update and delete', { tag: ['@CRED-005'] }, async ({ api, credentials, otherApi }) => {
    const foreign = await credentials.add({ name: unique('cred'), host: 'github.com', token: 'foreign-9999' }, otherApi)
    const update = await api.call('updateCredential', { path: { credentialId: foreign.id }, body: { token: 'stolen-0000' } })
    expect(update.status).toBe(404)
    expect(errorOf(update).code).toBe('notFound')
    const deleted = await api.call('deleteCredential', { path: { credentialId: foreign.id } })
    expect(deleted.status).toBe(404)
    expect(errorOf(deleted).code).toBe('notFound')

    const owners = ok(await otherApi.call<{ items: Credential[] }>('listCredentials'), 'listCredentials')
    expect(owners.items.find((item) => item.id === foreign.id)).toMatchObject({ last4: '9999' })
  })
})

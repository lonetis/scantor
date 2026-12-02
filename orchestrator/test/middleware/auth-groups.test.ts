import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, defineEventHandler, send, setResponseStatus, toNodeListener } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Config } from '../../server/utils/config'

// Group memberships of user principals (docs/auth.md §5.5, docs/data-model.md §2.4): the auth middleware reads them
// fresh for every request and every credential kind (session, API key, internal capability), never from the user cache
// or the capability's snapshot, so a removal applies to the next request; a failed lookup is 503 unavailable, never 401.

const { USER, KEY, CAPABILITY } = vi.hoisted(() => ({
  USER: { id: '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11', email: 'u@example.com', name: 'U', role: 'user' },
  KEY: `sk_scantor_${'A'.repeat(64)}`,
  CAPABILITY: `sic_${'B'.repeat(43)}`,
}))
const GROUP_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const GROUP_B = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'

const memberships = new Map<string, string[]>()
const lookups: string[] = []
let failLookup = false

vi.mock('../../server/utils/groups', () => ({
  groupIdsOf: async (userId: string) => {
    lookups.push(userId)
    if (failLookup) throw new Error('not primary')
    return [...(memberships.get(userId) ?? [])]
  },
}))
vi.mock('../../server/utils/credential-lookup', () => ({
  lookupSession: async (credential: Headers) => {
    const valid = credential.get('x-api-key') === KEY || credential.get('cookie') === 'scantor.session_token=valid'
    return { result: valid ? { session: { id: 'session-1', createdAt: new Date() }, user: USER } : null }
  },
}))
vi.mock('../../server/utils/user-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/utils/user-cache')>()
  return {
    ...actual,
    getCachedUser: async (id: string) =>
      id === USER.id ? { ...USER, role: 'user' as const, banned: false, banExpires: null, canRunPrivileged: false, maxWorkers: 0 } : null,
  }
})
vi.mock('../../server/utils/internal-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/utils/internal-auth')>()
  return {
    ...actual,
    // a snapshot that (against its type) still carries memberships from mint time: they must be ignored
    consumeInternalCapability: (token: string) =>
      token === CAPABILITY
        ? {
            principal: {
              kind: 'user',
              via: 'mcp',
              user: USER,
              isAdmin: false,
              mcp: { clientId: 'c', level: 'read', operationId: 'listScans' },
              groupIds: ['stale-group'],
            },
            method: 'GET',
            pathname: '/api/scans',
            operationId: 'listScans',
            expiresAt: Date.now() + 60_000,
          }
        : null,
  }
})
vi.mock('../../server/utils/operations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/utils/operations')>()
  const op = (operationId: string) => ({ operationId, tags: ['t'], 'x-scantor-scope': 'owner', 'x-mcp': true })
  const registry = actual.buildOperationRegistry({ paths: { '/api/scans': { get: op('listScans') } } })
  return { ...actual, useOperationRegistry: async () => registry }
})

const { default: authMiddleware } = await import('../../server/middleware/10.auth')
const { resetBootRegistry, runBoot } = await import('../../server/utils/boot')
const { normalizeError } = await import('../../server/utils/errors')
const { useLogger } = await import('../../server/utils/logger')
const { parseConfig, setConfigForTesting } = await import('../../server/utils/config')

let server: Server | null = null
let port = 0

beforeEach(async () => {
  memberships.clear()
  memberships.set(USER.id, [GROUP_A, GROUP_B])
  lookups.length = 0
  failLookup = false
  setConfigForTesting(parseConfig({ SCANTOR_PUBLIC_URL: 'http://localhost:3000' }).config)
  resetBootRegistry()
  await runBoot({ config: () => ({ components: [] }) as unknown as Config, log: useLogger('test') })
  const app = createApp({
    onError: (error, event) => {
      const normalized = normalizeError(error)
      setResponseStatus(event, normalized.status)
      return send(event, JSON.stringify(normalized.body), 'application/json')
    },
  })
  app.use(authMiddleware)
  app.use(
    defineEventHandler((event) => {
      const principal = event.context.principal as { via: string; groupIds: string[] }
      return { via: principal.via, groupIds: principal.groupIds }
    }),
  )
  server = createServer(toNodeListener(app))
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = null
  setConfigForTesting(null)
  resetBootRegistry()
})

function get(headers: Record<string, string>): Promise<{ status: number; body: { via?: string; groupIds?: string[]; error?: { code: string } } }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/scans', method: 'GET', headers: { host: 'localhost:3000', ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end()
  })
}

const SESSION = { cookie: 'scantor.session_token=valid' }

describe('memberships of user principals', () => {
  it.each([
    ['session', SESSION],
    ['apiKey', { 'x-api-key': KEY }],
  ])('loads them fresh for a %s', async (via, headers) => {
    expect(await get(headers)).toEqual({ status: 200, body: { via, groupIds: [GROUP_A, GROUP_B] } })
    expect(lookups).toEqual([USER.id])
  })

  it('re-reads them for an internal capability and ignores anything in its snapshot', async () => {
    expect(await get({ 'x-scantor-internal-auth': CAPABILITY })).toEqual({ status: 200, body: { via: 'mcp', groupIds: [GROUP_A, GROUP_B] } })
    expect(lookups).toEqual([USER.id])
  })

  it('applies a removal to the very next request', async () => {
    expect((await get(SESSION)).body.groupIds).toEqual([GROUP_A, GROUP_B])
    memberships.set(USER.id, [GROUP_B])
    expect((await get(SESSION)).body.groupIds).toEqual([GROUP_B])
    expect((await get({ 'x-api-key': KEY })).body.groupIds).toEqual([GROUP_B])
  })

  it('answers 503 unavailable, never 401, when the lookup fails', async () => {
    failLookup = true
    for (const headers of [SESSION, { 'x-api-key': KEY }, { 'x-scantor-internal-auth': CAPABILITY }]) {
      const response = await get(headers)
      expect(response.status).toBe(503)
      expect(response.body.error?.code).toBe('unavailable')
    }
  })

  it('does not look memberships up for a rejected credential', async () => {
    expect((await get({ cookie: 'scantor.session_token=nope' })).status).toBe(401)
    expect((await get({ 'x-api-key': `sk_scantor_${'C'.repeat(64)}` })).status).toBe(401)
    expect(lookups).toEqual([])
  })
})

import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { createApp, defineEventHandler, toNodeListener } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import requestMiddleware from '../../../server/middleware/00.request'
import pathMiddleware from '../../../server/middleware/01.path'
import tunnelMiddleware from '../../../server/middleware/01.tunnel'
import exportLinksPlugin from '../../../server/plugins/52.export-links'
import {
  EXPORT_LINK_CACHE_MAX_ENTRIES,
  EXPORT_LINK_CACHE_TTL_MS,
  exportLinkAccessCacheSize,
  forgetExportLinkAccess,
  linkAccess,
} from '../../../server/services/exports/link-access'
import { EXPORT_LINK_GONE_MESSAGE, EXPORT_LINK_NOT_FOUND_MESSAGE, handleExportLinkRequest, linkFailures } from '../../../server/services/exports/link-route'
import { exportLinkCommands, issueExportLinks, revokeExportLinks, toExportLinks } from '../../../server/services/exports/links'
import type { ExportDoc, GroupDoc, ScanDoc } from '../../../server/types/documents'
import { parseConfig, setConfigForTesting, useConfig } from '../../../server/utils/config'
import errorHandler, { usesErrorEnvelope } from '../../../server/utils/error-handler'
import { exportLinkBase, fileSeal, mintExportLinkToken, parseExportLinkToken } from '../../../server/utils/export-links'
import { resetGroupMembershipHooks, runGroupMembershipHooks } from '../../../server/utils/groups'
import { configureLogger, useLogger } from '../../../server/utils/logger'
import { presignFast } from '../../../server/utils/s3'
import type { CachedUser } from '../../../server/utils/user-cache'
import { resetUserLockoutHooks, runLockoutHooks } from '../../../server/utils/users'
import { FakeCollection } from '../../helpers/fake-collection'
import { routeOpenApiDocument } from '../../helpers/route-openapi'

// Export links and `/dl` (docs/api.md §9, security.md DL-8..DL-13): every MAC of a link (token, file seal) is checked
// before any database read, so malformed and forged links answer 404 without one; a verified link whose export is gone,
// expired or revoked, whose scan is being deleted or whose user can no longer read it answers 410 exportGone; a
// readable one an empty-body 302 to a fresh presigned GET (attachment, octet-stream) or HEAD on SCANTOR_S3_PUBLIC_URL.
// 404 and 410 count against the client network's failure limit (429), 405 does not; 503 before boot. Decisions are
// cached 5 s per export, user and epoch, flushed early by revocation and the membership and lockout hooks. The access
// log line carries the export and the link's user, never the token. getExportLinks and revokeExportLinks
// (services/exports/links.ts) mint links on the public URL with the copyable commands, and bump the link epoch.

const state = vi.hoisted(() => ({
  booted: true,
  users: new Map<string, CachedUser>(),
  /** socket peers the mocked resolver takes for cloudflared */
  tunnelPeers: new Set<string>(),
  userReads: 0,
}))

vi.mock('nitropack/runtime', () => ({ defineNitroPlugin: (plugin: unknown) => plugin }))
vi.mock('../../../server/utils/auth', () => ({ useAuth: () => ({}), useAuthContext: async () => ({}) }))
vi.mock('../../../server/utils/boot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/utils/boot')>()),
  isBootComplete: () => state.booted,
}))
vi.mock('../../../server/utils/user-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/utils/user-cache')>()),
  getCachedUser: async (userId: string) => {
    state.userReads++
    return state.users.get(userId) ?? null
  },
}))
vi.mock('../../../server/utils/trusted-proxy', () => ({
  // every peer is a trusted proxy: tests choose their client network with X-Forwarded-For
  proxyTrust: () => () => true,
  useTrustedProxies: () => ({
    isHostPeer: (host: string, peer: string) => host === 'cloudflared' && state.tunnelPeers.has(peer.replace(/^::ffff:/, '')),
    isTunnelNetworkPeer: (peer: string) => state.tunnelPeers.has(peer.replace(/^::ffff:/, '')),
  }),
}))

const store = {
  exports: new FakeCollection<ExportDoc>('exports'),
  scans: new FakeCollection<ScanDoc>('scans'),
  groups: new FakeCollection<GroupDoc>('groups'),
}
vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const PUBLIC_URL = 'https://scantor.example.com'
const S3_PUBLIC_URL = 'https://s3.example.com'
const TUNNEL_HOST = 'tunnel.example.org'
const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const CAROL = '3a4b5c6d-7e8f-4a9b-8c0d-1e2f3a4b5c6d'
const ADMIN = '9f8e7d6c-5b4a-4c3d-9e2f-1a0b9c8d7e6f'
const TEAM = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const SCAN = '5e1f0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1d'
const GROUP_SCAN = '6f2a1d5c-3b2a-4f9e-9e8d-7c6b5a4f3e2e'
const EXPORT = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const GROUP_EXPORT = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'
const OTHER_EXPORT = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const EXECUTION = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const FILE = 'e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a'
const OTHER_FILE = 'f1d5c3b2-0a9f-4e8d-9c7b-6a5f4e3d2c1b'
const SHA = 'a'.repeat(64)
const HOUR_MS = 3_600_000

function user(id: string, overrides: Partial<CachedUser> = {}): CachedUser {
  return { id, email: `${id}@example.org`, name: id, role: 'user', banned: false, banExpires: null, canRunPrivileged: false, maxWorkers: 0, ...overrides }
}

/** When the fixture exports were made: they expire a day later. */
const MADE = new Date()

function exportDoc(overrides: Partial<ExportDoc> = {}): ExportDoc {
  const id = overrides._id ?? EXPORT
  const scanId = overrides.scanId ?? SCAN
  const now = MADE
  return {
    _id: id,
    userId: ALICE,
    spaceId: ALICE,
    groupId: null,
    scanId,
    format: 'parquet',
    filter: {},
    fields: null,
    afterSeq: null,
    state: 'ready',
    key: `exports/${scanId}/${id}/`,
    bytes: 100,
    rows: 3,
    error: null,
    jobId: 'job-1',
    linkEpoch: 0,
    parquet: {
      source: null,
      snapshotAt: now,
      scanStateAtStart: 'completed',
      untilSeq: 9,
      schemaSource: 'revision',
      columns: null,
      columnTree: null,
      partCount: 2,
      lastSeq: 9,
      parts: [],
      totals: {
        analysesBytes: 10,
        filesTableBytes: 5,
        listsBytes: 3,
        filesRows: 4,
        fileCount: 4,
        fileBytes: 4096,
        listed: 3,
        listedBytes: 3072,
        unlisted: 1,
        unverifiable: 0,
        nonconformingConfig: 0,
        nonconformingResult: 0,
        statuses: { succeeded: 3 },
      },
      manifestInputs: null,
      final: {
        manifest: { path: 'manifest.json', bytes: 812, sha256: SHA },
        sums: { path: 'SHA256SUMS', bytes: 230, sha256: 'b'.repeat(64) },
        index: { path: 'index.txt', bytes: 120, sha256: 'c'.repeat(64) },
        indexAria2: { path: 'index.aria2', bytes: 300, sha256: 'd'.repeat(64) },
      },
      complete: true,
    },
    createdAt: now,
    finishedAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + 24 * HOUR_MS),
    ...overrides,
  }
}

function scanOf(id: string, scanState: ScanDoc['state'] = 'completed'): ScanDoc {
  return { _id: id, state: scanState } as ScanDoc
}

function group(overrides: Partial<GroupDoc> = {}): GroupDoc {
  return {
    _id: TEAM,
    name: 'team-a',
    description: null,
    memberIds: [ALICE, BOB],
    canRunPrivileged: false,
    maxWorkers: 0,
    deletingAt: null,
    createdBy: ADMIN,
    createdAt: new Date(),
    ...overrides,
  } as GroupDoc
}

/** A link token as getExportLinks mints it; `adminPower`: the caller had admin power (not an admin's editor key). */
function token(exportId = EXPORT, userId = ALICE, epoch = 0, adminPower = false): string {
  return mintExportLinkToken(exportId, userId, epoch, undefined, { adminPower })
}

function objectPath(path: string, options: { exportId?: string; userId?: string; epoch?: number; adminPower?: boolean } = {}): string {
  const exportId = options.exportId ?? EXPORT
  return `/dl/${exportId}/${token(exportId, options.userId, options.epoch, options.adminPower)}/o/${path}`
}

/** The verified link linkAccess decides on. */
function link(exportId: string, userId: string, epoch = 0, adminPower = false) {
  return { exportId, userId, epoch, adminPower }
}

function filePath(options: { seq?: number; fileId?: string; safeName?: string; seal?: string } = {}): string {
  const seq = options.seq ?? 7
  const fileId = options.fileId ?? FILE
  const safeName = options.safeName ?? 'report.json'
  const seal = options.seal ?? fileSeal(EXPORT, 7, EXECUTION, FILE, 'report.json')
  return `/dl/${EXPORT}/${token()}/${seal}/files/${seq}/${fileId}/${safeName}`
}

/** Every read of the collections and the user cache so far (the MAC checks must come first). */
function reads(): number {
  return store.exports.filters.length + store.scans.filters.length + store.groups.filters.length + state.userReads
}

function resetStore(): void {
  for (const collection of Object.values(store)) {
    collection.docs.length = 0
    collection.filters.length = 0
  }
  state.userReads = 0
}

async function seed(): Promise<void> {
  await store.exports.insertOne(exportDoc())
  await store.exports.insertOne(exportDoc({ _id: GROUP_EXPORT, scanId: GROUP_SCAN, spaceId: TEAM, groupId: TEAM, userId: BOB }))
  await store.scans.insertOne(scanOf(SCAN))
  await store.scans.insertOne(scanOf(GROUP_SCAN))
  await store.groups.insertOne(group())
  for (const id of [ALICE, BOB, CAROL]) state.users.set(id, user(id))
  state.users.set(ADMIN, user(ADMIN, { role: 'admin' }))
  store.exports.filters.length = 0
  store.scans.filters.length = 0
  store.groups.filters.length = 0
}

function configure(tunnelUrl: string | null = null): void {
  setConfigForTesting(
    parseConfig({
      SCANTOR_PUBLIC_URL: PUBLIC_URL,
      SCANTOR_S3_PUBLIC_URL: S3_PUBLIC_URL,
      SCANTOR_EDITOR_URL: 'https://editor.example.com',
      SCANTOR_TUNNEL_URL: tunnelUrl ?? '',
    }).config,
  )
}

let server: Server | null = null
let port = 0
let lines: Record<string, unknown>[] = []
let clientNumber = 0
let clientIp = ''

beforeEach(async () => {
  configure()
  resetStore()
  state.users.clear()
  state.booted = true
  state.tunnelPeers.clear()
  forgetExportLinkAccess({})
  // forget every failure: each test gets its own client network as well
  linkFailures.sweep(Number.MAX_SAFE_INTEGER)
  clientIp = `203.0.113.${++clientNumber}`
  lines = []
  configureLogger({ level: 'debug', format: 'json', write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) })
  await seed()
  const app = createApp({
    onError: (error, event) => errorHandler(error, event, { defaultHandler: () => Promise.reject(new Error('unexpected')) } as never),
  })
  app.use(requestMiddleware)
  app.use(pathMiddleware)
  app.use(tunnelMiddleware)
  app.use(defineEventHandler(handleExportLinkRequest))
  server = createServer(toNodeListener(app))
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = null
  setConfigForTesting(null)
  configureLogger({ level: 'error', write: () => {} })
})

interface Answer {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  body: { error?: { code: string; message: string; details?: Record<string, unknown> } } | null
}

function send(method: string, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: 'scantor.example.com', 'x-forwarded-for': clientIp, ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const json = String(res.headers['content-type'] ?? '').includes('json')
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body: json ? JSON.parse(text) : null })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

const get = (path: string, headers?: Record<string, string>) => send('GET', path, headers)

/** The signing time of a presigned URL (X-Amz-Date), to recompute it. */
function signedAt(url: string): Date {
  const date = new URL(url).searchParams.get('X-Amz-Date')!
  return new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`)
}

/** The access log lines written so far (each is written once its response finished). */
async function accessLog(count = 1): Promise<Record<string, unknown>[]> {
  await vi.waitFor(() => expect(lines.filter((line) => line.msg === 'request').length).toBeGreaterThanOrEqual(count))
  return lines.filter((line) => line.msg === 'request')
}

function expectNoSecret(answer: Answer): void {
  expect(answer.text).not.toContain('sdl_')
  expect(String(answer.headers['content-type'] ?? '')).not.toContain('html')
}

describe('/dl redirects', () => {
  it('redirects an object link to a presigned public GET with an empty body and the link headers', async () => {
    const answer = await get(objectPath('manifest.json'))
    expect(answer.status).toBe(302)
    expect(answer.text).toBe('')
    expect(answer.headers['content-length']).toBe('0')
    expect(answer.headers['content-type']).toBeUndefined()
    expect(answer.headers['cache-control']).toBe('no-store')
    expect(answer.headers['referrer-policy']).toBe('no-referrer')
    expect(answer.headers['x-robots-tag']).toBe('noindex')
    expect(answer.headers['access-control-allow-origin']).toBeUndefined()
    const location = String(answer.headers.location)
    const expected = presignFast({
      key: `exports/${SCAN}/${EXPORT}/manifest.json`,
      method: 'GET',
      profile: 'public',
      ttlSeconds: 600,
      responseContentType: 'application/octet-stream',
      responseContentDisposition: `attachment; filename="manifest.json"; filename*=UTF-8''manifest.json`,
      now: signedAt(location),
    })
    expect(location).toBe(expected.url)
    expect(location.startsWith(`${S3_PUBLIC_URL}/${useConfig().s3Bucket}/exports/${SCAN}/${EXPORT}/manifest.json?`)).toBe(true)
    const query = new URL(location).searchParams
    expect(query.get('X-Amz-Expires')).toBe('600')
    expect(query.get('response-content-type')).toBe('application/octet-stream')
    expect(query.get('x-id')).toBe('GetObject')
  })

  it.each([
    'SHA256SUMS',
    'index.txt',
    'index.aria2',
    'tables/analyses/part-00001-3f2a9c1e.parquet',
    'tables/files/part-00000-3f2a9c1e.parquet',
    'lists/files-00000-3f2a9c1e.sha256',
  ])('serves the object %s below the export prefix', async (path) => {
    const answer = await get(objectPath(path))
    expect(answer.status).toBe(302)
    const location = new URL(String(answer.headers.location))
    expect(location.pathname).toBe(`/${useConfig().s3Bucket}/exports/${SCAN}/${EXPORT}/${path}`)
    expect(location.searchParams.get('response-content-disposition')).toContain(`filename="${path.slice(path.lastIndexOf('/') + 1)}"`)
  })

  it('answers HEAD with a presigned HEAD without response overrides', async () => {
    const answer = await send('HEAD', objectPath('SHA256SUMS'))
    expect(answer.status).toBe(302)
    const location = String(answer.headers.location)
    const expected = presignFast({ key: `exports/${SCAN}/${EXPORT}/SHA256SUMS`, method: 'HEAD', profile: 'public', ttlSeconds: 600, now: signedAt(location) })
    expect(location).toBe(expected.url)
    const query = new URL(location).searchParams
    expect(query.has('response-content-type')).toBe(false)
    expect(query.has('response-content-disposition')).toBe(false)
    expect(query.has('x-id')).toBe(false)
  })

  it('redirects a file link to the scan file built from the sealed execution id', async () => {
    const answer = await get(filePath())
    expect(answer.status).toBe(302)
    const location = String(answer.headers.location)
    const expected = presignFast({
      key: `files/${SCAN}/7/${EXECUTION}/${FILE}/report.json`,
      method: 'GET',
      profile: 'public',
      ttlSeconds: 600,
      responseContentType: 'application/octet-stream',
      responseContentDisposition: `attachment; filename="report.json"; filename*=UTF-8''report.json`,
      now: signedAt(location),
    })
    expect(location).toBe(expected.url)
  })

  it('ignores the query and serves links of a group export to its members', async () => {
    expect((await get(`${objectPath('manifest.json')}?x=1`)).status).toBe(302)
    const answer = await get(objectPath('index.txt', { exportId: GROUP_EXPORT, userId: ALICE }))
    expect(answer.status).toBe(302)
    expect(new URL(String(answer.headers.location)).pathname).toBe(`/${useConfig().s3Bucket}/exports/${GROUP_SCAN}/${GROUP_EXPORT}/index.txt`)
  })
})

describe('/dl refusals before any database read', () => {
  const tamper = (value: string, index: number) => `${value.slice(0, index)}${value[index] === 'A' ? 'B' : 'A'}${value.slice(index + 1)}`

  /** The token of ALICE with BOB's user id in its payload (the MAC kept). */
  function swappedUser(): string {
    const payload = Buffer.from(token().slice(4), 'base64url')
    Buffer.from(BOB.replaceAll('-', ''), 'hex').copy(payload, 0)
    return `sdl_${payload.toString('base64url')}`
  }

  const cases: [string, () => string][] = [
    ['/dl', () => '/dl'],
    ['/dl/', () => '/dl/'],
    ['an export id alone', () => `/dl/${EXPORT}`],
    ['a link without a path', () => `/dl/${EXPORT}/${token()}/o/`],
    ['a link base without a seal', () => `/dl/${EXPORT}/${token()}/`],
    ['an uppercase export id', () => `/dl/${EXPORT.toUpperCase()}/${token()}/o/manifest.json`],
    ['a short token', () => `/dl/${EXPORT}/${token().slice(0, -1)}/o/manifest.json`],
    ['a tampered token MAC', () => `/dl/${EXPORT}/${tamper(token(), 40)}/o/manifest.json`],
    ['a tampered token epoch', () => `/dl/${EXPORT}/${tamper(token(), 26)}/o/manifest.json`],
    ['another user in the token', () => `/dl/${EXPORT}/${swappedUser()}/o/manifest.json`],
    ['the token of another export', () => `/dl/${EXPORT}/${token(OTHER_EXPORT)}/o/manifest.json`],
    ['the schema snapshot', () => objectPath('source-0a1b2c3d.json')],
    ['an unknown object', () => objectPath('tables/analyses/part-0-3f2a9c1e.parquet')],
    ['a trailing slash', () => objectPath('manifest.json/')],
    ['an encoded object path', () => objectPath('%6Danifest.json')],
    ['a file path below o', () => objectPath(`files/7/${FILE}/report.json`)],
    ['an object path below a seal', () => filePath().replace(/files\/.*$/, 'manifest.json')],
    ['a tampered seal MAC', () => filePath({ seal: tamper(fileSeal(EXPORT, 7, EXECUTION, FILE, 'report.json'), 30) })],
    ['a tampered seal execution', () => filePath({ seal: tamper(fileSeal(EXPORT, 7, EXECUTION, FILE, 'report.json'), 3) })],
    ['the seal of another seq', () => filePath({ seq: 8 })],
    ['the seal of another file', () => filePath({ fileId: OTHER_FILE })],
    ['the seal of another name', () => filePath({ safeName: 'report.txt' })],
    ['the seal of another export', () => filePath({ seal: fileSeal(OTHER_EXPORT, 7, EXECUTION, FILE, 'report.json') })],
    ['a leading zero seq', () => filePath({ seq: '07' as unknown as number })],
    ['a non-v4 file id', () => filePath({ fileId: FILE.replace('-4d7c-', '-1d7c-') })],
  ]

  it.each(cases)('answers 404 for %s', async (_name, path) => {
    const answer = await get(path())
    expect(answer.status).toBe(404)
    expect(answer.body).toEqual({ error: { code: 'notFound', message: EXPORT_LINK_NOT_FOUND_MESSAGE } })
    expect(answer.headers['cache-control']).toBe('no-store')
    expect(answer.headers['referrer-policy']).toBe('no-referrer')
    expect(answer.headers['x-robots-tag']).toBe('noindex')
    expectNoSecret(answer)
    expect(reads()).toBe(0)
  })

  it.each([
    ['an object path', () => objectPath('../SHA256SUMS')],
    ['an encoded object path', () => objectPath('%2e%2e/SHA256SUMS')],
    ['a dot leaf', () => filePath({ safeName: '.' })],
    ['a dot-dot leaf', () => filePath({ safeName: '..' })],
  ])('leaves dot segments in %s to the canonical path check (400, no failure recorded)', async (_name, path) => {
    const answer = await get(path())
    expect(answer.status).toBe(400)
    expect(answer.body?.error?.code).toBe('badRequest')
    expectNoSecret(answer)
    expect(reads()).toBe(0)
    expect(linkFailures.size).toBe(0)
  })

  it.each(['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'])('answers %s with 405 and Allow, without recording a failure', async (method) => {
    const answer = await send(method, objectPath('manifest.json'))
    expect(answer.status).toBe(405)
    expect(answer.headers.allow).toBe('GET, HEAD')
    expect(answer.body?.error?.code).toBe('methodNotAllowed')
    expectNoSecret(answer)
    expect(reads()).toBe(0)
    expect(linkFailures.size).toBe(0)
  })

  it('answers 503 with Retry-After before boot', async () => {
    state.booted = false
    const answer = await get(objectPath('manifest.json'))
    expect(answer.status).toBe(503)
    expect(answer.headers['retry-after']).toBe('5')
    expect(answer.body?.error?.code).toBe('unavailable')
    expect(reads()).toBe(0)
  })

  it('refuses every /dl path through the tunnel with the fixed message', async () => {
    configure(`https://${TUNNEL_HOST}`)
    state.tunnelPeers.add('127.0.0.1')
    const answer = await get(objectPath('manifest.json'), { host: TUNNEL_HOST })
    expect(answer.status).toBe(404)
    expect(answer.body).toEqual({ error: { code: 'notFound', message: EXPORT_LINK_NOT_FOUND_MESSAGE } })
    expect(reads()).toBe(0)
    // the public origin still serves it
    state.tunnelPeers.clear()
    expect((await get(objectPath('manifest.json'))).status).toBe(302)
  })

  it('renders /dl errors as the error envelope', () => {
    expect(usesErrorEnvelope('/dl')).toBe(true)
    expect(usesErrorEnvelope(`/dl/${EXPORT}/x/o/manifest.json`)).toBe(true)
    expect(usesErrorEnvelope('/dlx')).toBe(false)
  })
})

describe('/dl access decisions', () => {
  async function expectGone(path: string): Promise<void> {
    const answer = await get(path)
    expect(answer.status).toBe(410)
    expect(answer.body).toEqual({ error: { code: 'exportGone', message: EXPORT_LINK_GONE_MESSAGE } })
    expect(answer.headers['cache-control']).toBe('no-store')
    expectNoSecret(answer)
  }

  const personal: [string, () => Promise<unknown>][] = [
    ['the export was deleted', () => store.exports.deleteOne({ _id: EXPORT })],
    ['the export is not parquet', () => store.exports.updateOne({ _id: EXPORT }, { $set: { format: 'jsonl' } })],
    ['the export is not ready', () => store.exports.updateOne({ _id: EXPORT }, { $set: { state: 'running' } })],
    ['the links were revoked', () => store.exports.updateOne({ _id: EXPORT }, { $set: { linkEpoch: 1 } })],
    [
      'the export expired before the TTL monitor deleted it',
      () => store.exports.updateOne({ _id: EXPORT }, { $set: { expiresAt: new Date(Date.now() - 1000) } }),
    ],
    ['the stored key is not the export prefix', () => store.exports.updateOne({ _id: EXPORT }, { $set: { key: 'exports/x.jsonl' } })],
    ["the stored key is another export's prefix", () => store.exports.updateOne({ _id: EXPORT }, { $set: { key: `exports/${SCAN}/${OTHER_EXPORT}/` } })],
    ['the stored key names another scan', () => store.exports.updateOne({ _id: EXPORT }, { $set: { key: `exports/${GROUP_SCAN}/${EXPORT}/` } })],
    ['the scan is being deleted', () => store.scans.updateOne({ _id: SCAN }, { $set: { state: 'deleting' } })],
    ['the scan is deleted', () => store.scans.updateOne({ _id: SCAN }, { $set: { state: 'deleted' } })],
    ['the scan is gone', () => store.scans.deleteOne({ _id: SCAN })],
    ['the user is banned', async () => state.users.set(ALICE, user(ALICE, { banned: true }))],
    ['the user is deleted', async () => state.users.delete(ALICE)],
    ['the scan moved to another personal space', () => store.exports.updateOne({ _id: EXPORT }, { $set: { spaceId: BOB } })],
    [
      'the scan moved to a group the user is not in',
      () =>
        store.exports
          .updateOne({ _id: EXPORT }, { $set: { spaceId: TEAM, groupId: TEAM } })
          .then(() => store.groups.updateOne({ _id: TEAM }, { $set: { memberIds: [BOB] } })),
    ],
  ]

  it.each(personal)('answers 410 when %s', async (_name, change) => {
    await change()
    await expectGone(objectPath('manifest.json'))
    await expectGone(filePath())
  })

  const groupCases: [string, () => Promise<unknown>][] = [
    ['the user was removed from the group', () => store.groups.updateOne({ _id: TEAM }, { $set: { memberIds: [BOB] } })],
    ['the group is being deleted', () => store.groups.updateOne({ _id: TEAM }, { $set: { deletingAt: new Date() } })],
    ['the group is gone', () => store.groups.deleteOne({ _id: TEAM })],
  ]

  it.each(groupCases)('answers 410 for a group export when %s', async (_name, change) => {
    await change()
    await expectGone(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ALICE }))
  })

  // The space stays active and the user stays a member: the check of the link's own user decides.
  const holderCases: [string, () => Promise<unknown>][] = [
    ['banned', async () => state.users.set(ALICE, user(ALICE, { banned: true }))],
    ['banned until later', async () => state.users.set(ALICE, user(ALICE, { banned: true, banExpires: new Date(Date.now() + HOUR_MS) }))],
    ['deleted', async () => state.users.delete(ALICE)],
  ]

  it.each(holderCases)('answers 410 for a group export when the link’s member is %s, while another member’s link works', async (_name, change) => {
    await change()
    expect((await store.groups.findOne({ _id: TEAM }))?.memberIds).toContain(ALICE)
    await expectGone(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ALICE }))
    await expectGone(
      `/dl/${GROUP_EXPORT}/${token(GROUP_EXPORT, ALICE)}/${fileSeal(GROUP_EXPORT, 7, EXECUTION, FILE, 'report.json')}/files/7/${FILE}/report.json`,
    )
    expect((await get(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: BOB }))).status).toBe(302)
  })

  it('serves a group member again once the ban expired', async () => {
    state.users.set(ALICE, user(ALICE, { banned: true, banExpires: new Date(Date.now() - 1000) }))
    expect((await get(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ALICE }))).status).toBe(302)
  })

  it.each([
    ['banned', async () => state.users.set(ADMIN, user(ADMIN, { role: 'admin', banned: true }))],
    ['deleted', async () => state.users.delete(ADMIN)],
  ] as [string, () => Promise<unknown>][])(
    'answers 410 for the admin-power link of an admin who is %s, while the owner’s link works',
    async (_name, change) => {
      expect((await get(objectPath('manifest.json', { userId: ADMIN, adminPower: true }))).status).toBe(302)
      forgetExportLinkAccess({})
      await change()
      await expectGone(objectPath('manifest.json', { userId: ADMIN, adminPower: true }))
      await expectGone(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ADMIN, adminPower: true }))
      expect((await get(objectPath('manifest.json'))).status).toBe(302)
    },
  )

  it('keeps the link of a remaining member working after another member was removed', async () => {
    await store.groups.updateOne({ _id: TEAM }, { $set: { memberIds: [BOB] } })
    await expectGone(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ALICE }))
    expect((await get(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: BOB }))).status).toBe(302)
  })

  it('serves an admin who is neither the owner nor a member, and refuses another user', async () => {
    expect((await get(objectPath('manifest.json', { userId: ADMIN, adminPower: true }))).status).toBe(302)
    expect((await get(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ADMIN, adminPower: true }))).status).toBe(302)
    await expectGone(objectPath('manifest.json', { userId: CAROL }))
    await expectGone(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: CAROL }))
    // a token that claims admin power helps no user who is not an admin
    await expectGone(objectPath('manifest.json', { userId: CAROL, adminPower: true }))
  })

  it('treats the link an admin minted without admin power (an editor key) like a plain user’s', async () => {
    // outside the admin's spaces: refused like loadOwned refuses the editor key
    await expectGone(objectPath('manifest.json', { userId: ADMIN }))
    await expectGone(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ADMIN }))
    // in a group the admin is a member of: served, until the removal
    await store.groups.updateOne({ _id: TEAM }, { $set: { memberIds: [ALICE, BOB, ADMIN] } })
    forgetExportLinkAccess({})
    expect((await get(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ADMIN }))).status).toBe(302)
    expect((await get(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ADMIN, adminPower: true }))).status).toBe(302)
    await store.groups.updateOne({ _id: TEAM }, { $set: { memberIds: [ALICE, BOB] } })
    forgetExportLinkAccess({})
    await expectGone(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ADMIN }))
    expect((await get(objectPath('manifest.json', { exportId: GROUP_EXPORT, userId: ADMIN, adminPower: true }))).status).toBe(302)
  })

  it('answers 503 when the decision cannot be read, without caching or recording it', async () => {
    const findOne = vi.spyOn(store.exports, 'findOne').mockRejectedValueOnce(new Error('not primary'))
    const answer = await get(objectPath('manifest.json'))
    expect(answer.status).toBe(503)
    expect(answer.body?.error?.code).toBe('unavailable')
    expect(linkFailures.size).toBe(0)
    expect(exportLinkAccessCacheSize()).toBe(0)
    findOne.mockRestore()
    expect((await get(objectPath('manifest.json'))).status).toBe(302)
  })

  it('stops a link at once in this process when its links are revoked, and serves the new one', async () => {
    const before = objectPath('manifest.json')
    expect((await get(before)).status).toBe(302)
    expect(await revokeExportLinks((await store.exports.findOne({ _id: EXPORT }))!, ALICE)).toBe(1)
    await expectGone(before)
    expect((await get(objectPath('manifest.json', { epoch: 1 }))).status).toBe(302)
  })
})

describe('/dl failure limit', () => {
  it('answers 429 after 60 failures of one client network, for every link of it, and warns once', async () => {
    for (let index = 0; index < 60; index++) expect((await get(objectPath('source.json'))).status).toBe(404)
    const blocked = await get(objectPath('manifest.json'))
    expect(blocked.status).toBe(429)
    expect(blocked.headers['retry-after']).toBe('60')
    expect(blocked.body?.error?.code).toBe('tooManyRequests')
    expect((await get(objectPath('manifest.json'))).status).toBe(429)
    const warnings = lines.filter((line) => line.level === 'warn')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ net: `${clientIp}/32` })
    expect(JSON.stringify(warnings[0])).not.toContain('/dl/')
    // another network is not affected
    clientIp = '198.51.100.7'
    expect((await get(objectPath('manifest.json'))).status).toBe(302)
  })

  it('counts 410 answers as failures, and an IPv6 client by its /64', async () => {
    await store.exports.updateOne({ _id: EXPORT }, { $set: { linkEpoch: 1 } })
    clientIp = '2001:db8:1:2::1'
    for (let index = 0; index < 60; index++) expect((await get(objectPath('manifest.json'))).status).toBe(410)
    clientIp = '2001:db8:1:2::ffff'
    expect((await get(objectPath('manifest.json', { epoch: 1 }))).status).toBe(429)
    clientIp = '2001:db8:1:3::1'
    expect((await get(objectPath('manifest.json', { epoch: 1 }))).status).toBe(302)
  })
})

describe('/dl access log', () => {
  it('logs a successful download at debug with the export and the link user, never the token', async () => {
    await get(objectPath('manifest.json'))
    const [line] = await accessLog()
    expect(line).toMatchObject({
      level: 'debug',
      status: 302,
      method: 'GET',
      exportId: EXPORT,
      linkUserId: ALICE,
      path: `/dl/${EXPORT}/sdl_***/o/manifest.json`,
    })
    expect(JSON.stringify(lines)).not.toContain(token().slice(4))
  })

  it('logs 404 at info without a link user, and 410 at info with it', async () => {
    await get(`/dl/${EXPORT}/sdl_${'A'.repeat(48)}/o/manifest.json`)
    await store.exports.updateOne({ _id: EXPORT }, { $set: { linkEpoch: 1 } })
    await get(objectPath('manifest.json'))
    const [notFound, gone] = await accessLog(2)
    expect(notFound).toMatchObject({ level: 'info', status: 404, code: 'notFound', path: `/dl/${EXPORT}/sdl_***/o/manifest.json` })
    expect(notFound).not.toHaveProperty('exportId')
    expect(gone).toMatchObject({ level: 'info', status: 410, code: 'exportGone', exportId: EXPORT, linkUserId: ALICE })
    expect(JSON.stringify(lines)).not.toContain(token().slice(4))
  })

  it('logs 429 at debug', async () => {
    for (let index = 0; index < 60; index++) linkFailures.recordFailure(`${clientIp}/32`)
    await get(objectPath('manifest.json'))
    const [line] = await accessLog()
    expect(line).toMatchObject({ level: 'debug', status: 429 })
  })
})

describe('linkAccess', () => {
  const T0 = new Date('2026-12-17T10:00:00.000Z')
  const at = (ms: number) => new Date(T0.getTime() + ms)

  it('caches a decision per export, user and epoch for 5 s, then decides anew', async () => {
    expect((await linkAccess.resolve(link(EXPORT, ALICE, 0), T0)).ok).toBe(true)
    expect(await linkAccess.resolve(link(EXPORT, ALICE, 0), at(EXPORT_LINK_CACHE_TTL_MS - 1))).toMatchObject({
      ok: true,
      scanId: SCAN,
      key: `exports/${SCAN}/${EXPORT}/`,
    })
    expect(store.exports.filters).toHaveLength(1)
    await linkAccess.resolve(link(EXPORT, BOB, 0), T0)
    await linkAccess.resolve(link(EXPORT, ALICE, 1), T0)
    expect(store.exports.filters).toHaveLength(3)
    await store.exports.updateOne({ _id: EXPORT }, { $set: { state: 'running' } })
    expect((await linkAccess.resolve(link(EXPORT, ALICE, 0), at(EXPORT_LINK_CACHE_TTL_MS - 1))).ok).toBe(true)
    expect((await linkAccess.resolve(link(EXPORT, ALICE, 0), at(EXPORT_LINK_CACHE_TTL_MS))).ok).toBe(false)
  })

  it('caches negative decisions and shares one computation between concurrent requests', async () => {
    const decisions = await Promise.all([1, 2, 3].map(() => linkAccess.resolve(link(EXPORT, CAROL, 0), T0)))
    expect(decisions.map((decision) => decision.ok)).toEqual([false, false, false])
    expect((await linkAccess.resolve(link(EXPORT, CAROL, 0), at(1000))).ok).toBe(false)
    expect(store.exports.filters).toHaveLength(1)
  })

  it('notices an admin demotion at the next decision', async () => {
    expect((await linkAccess.resolve(link(EXPORT, ADMIN, 0, true), T0)).ok).toBe(true)
    state.users.set(ADMIN, user(ADMIN, { role: 'user' }))
    expect((await linkAccess.resolve(link(EXPORT, ADMIN, 0, true), at(EXPORT_LINK_CACHE_TTL_MS))).ok).toBe(false)
  })

  it('caches the decisions of a user’s plain and admin-power links apart', async () => {
    expect((await linkAccess.resolve(link(EXPORT, ADMIN, 0, false), T0)).ok).toBe(false)
    expect((await linkAccess.resolve(link(EXPORT, ADMIN, 0, true), T0)).ok).toBe(true)
    expect(store.exports.filters).toHaveLength(2)
  })

  it('forgets decisions by export, by user or all of them', async () => {
    await linkAccess.resolve(link(EXPORT, ALICE, 0), T0)
    await linkAccess.resolve(link(EXPORT, BOB, 0), T0)
    await linkAccess.resolve(link(GROUP_EXPORT, ALICE, 0), T0)
    forgetExportLinkAccess({ exportId: EXPORT, userId: BOB })
    expect(exportLinkAccessCacheSize()).toBe(2)
    forgetExportLinkAccess({ userId: ALICE })
    expect(exportLinkAccessCacheSize()).toBe(0)
    await linkAccess.resolve(link(EXPORT, ALICE, 0), T0)
    forgetExportLinkAccess({})
    expect(exportLinkAccessCacheSize()).toBe(0)
  })

  it('keeps at most 4096 decisions, evicting the oldest', async () => {
    for (let epoch = 0; epoch < EXPORT_LINK_CACHE_MAX_ENTRIES + 10; epoch++) await linkAccess.resolve(link(EXPORT, ALICE, epoch), T0)
    expect(exportLinkAccessCacheSize()).toBe(EXPORT_LINK_CACHE_MAX_ENTRIES)
    const reads = store.exports.filters.length
    await linkAccess.resolve(link(EXPORT, ALICE, EXPORT_LINK_CACHE_MAX_ENTRIES + 9), T0)
    expect(store.exports.filters).toHaveLength(reads)
    await linkAccess.resolve(link(EXPORT, ALICE, 0), T0)
    expect(store.exports.filters).toHaveLength(reads + 1)
  })

  it('is flushed for a user by the membership and lockout hooks of plugins/52.export-links.ts', async () => {
    resetGroupMembershipHooks()
    resetUserLockoutHooks()
    try {
      ;(exportLinksPlugin as unknown as () => void)()
      expect((await linkAccess.resolve(link(GROUP_EXPORT, ALICE, 0), T0)).ok).toBe(true)
      await linkAccess.resolve(link(EXPORT, BOB, 0), T0)
      // removed from the group: the next decision in this process reads again, well before the TTL
      await store.groups.updateOne({ _id: TEAM }, { $set: { memberIds: [BOB] } })
      await runGroupMembershipHooks(ALICE, TEAM, 'removed')
      expect(exportLinkAccessCacheSize()).toBe(1)
      expect((await linkAccess.resolve(link(GROUP_EXPORT, ALICE, 0), at(1))).ok).toBe(false)
      // banned
      await runLockoutHooks(BOB, { cancelScans: false, reason: 'ban' }, useLogger('test'))
      expect(exportLinkAccessCacheSize()).toBe(1)
    } finally {
      resetGroupMembershipHooks()
      resetUserLockoutHooks()
    }
  })
})

describe('getExportLinks and revokeExportLinks', () => {
  const links = () => toExportLinks(exportDoc() as Parameters<typeof toExportLinks>[0], ALICE)

  it('mints the caller’s link on the public URL with the export’s objects and counts', () => {
    const value = links()
    const base = exportLinkBase(PUBLIC_URL, EXPORT, token())
    expect(value).toMatchObject({
      exportId: EXPORT,
      base,
      index: `${base}o/index.txt`,
      indexAria2: `${base}o/index.aria2`,
      manifest: { path: 'manifest.json', bytes: 812, sha256: SHA },
      sums: { path: 'SHA256SUMS', bytes: 230, sha256: 'b'.repeat(64) },
      cutDirs: 4,
      directory: 'scantor-export-0f6c1a2b',
      filesOrigin: S3_PUBLIC_URL,
      parts: 2,
      files: { listed: 3, bytes: 3072 },
    })
    expect(parseExportLinkToken(EXPORT, base.split('/').at(-2)!)).toEqual({ userId: ALICE, epoch: 0, adminPower: false })
    // deterministic per export, user and epoch
    expect(links()).toEqual(value)
    expect(toExportLinks(exportDoc({ linkEpoch: 3 }) as Parameters<typeof toExportLinks>[0], ALICE).base).toBe(
      exportLinkBase(PUBLIC_URL, EXPORT, token(EXPORT, ALICE, 3)),
    )
  })

  it('renders the commands of docs/api.md exactly', () => {
    const value = links()
    const fill = (template: string) => template.replaceAll('<B>', value.base).replaceAll('<D>', value.directory)
    expect(value.commands).toEqual({
      wgetTables: fill(`(mkdir -p '<D>' && cd '<D>' && wget -nv -c -x -nH --cut-dirs=4 -B '<B>' -i '<B>o/index.txt')`),
      wget: fill(
        `(mkdir -p '<D>' && cd '<D>' && wget -nv -c -x -nH --cut-dirs=4 -B '<B>' -i '<B>o/index.txt' || exit 1; rc=0; for l in lists/files-*.txt; do [ -e "$l" ] || continue; wget -nv -c -x -nH --cut-dirs=4 -B '<B>' -i "$l" || rc=1; done; exit $rc)`,
      ),
      aria2c: fill(
        `(mkdir -p '<D>' && cd '<D>' && curl -fsSL '<B>o/index.aria2' | sed 's|^[^[:space:]]|<B>&|' | aria2c -i - -d . -c -j 8 --auto-file-renaming=false --allow-overwrite=true --check-integrity=true || exit 1; rc=0; for l in lists/files-*.aria2; do [ -e "$l" ] || continue; sed 's|^[^[:space:]]|<B>&|' "$l" | aria2c -i - -d . -c -j 16 --auto-file-renaming=false --allow-overwrite=true --check-integrity=true --max-tries=5 || rc=1; done; exit $rc)`,
      ),
      verify: fill(`(cd '<D>' && sha256sum -c --quiet SHA256SUMS && cat lists/files-*.sha256 | sha256sum -c --quiet -)`),
      verifyTables: fill(`(cd '<D>' && sha256sum -c --quiet SHA256SUMS)`),
      duckdb: fill(`duckdb -c "SELECT status, count(*) AS analyses FROM '<D>/tables/analyses/*.parquet' GROUP BY ALL ORDER BY ALL"`),
      cli: `scantor exports download ${EXPORT} --files`,
    })
    expect(exportLinkCommands({ ...value, files: { listed: 0, bytes: 0 } }).verify).toBe(fill(`(cd '<D>' && sha256sum -c --quiet SHA256SUMS)`))
    // listed files without a checksum leave their .sha256 lists empty, which sha256sum refuses
    expect(exportLinkCommands(value, 0).verify).toBe(fill(`(cd '<D>' && sha256sum -c --quiet SHA256SUMS)`))
    expect(exportLinkCommands(value, 1).verify).toBe(value.commands.verify)
    // the tables alone are checked by SHA256SUMS whatever the files
    expect(exportLinkCommands(value, 0).verifyTables).toBe(value.commands.verifyTables)
    const unverifiable = exportDoc()
    unverifiable.parquet!.totals.unverifiable = 3
    expect(toExportLinks(unverifiable as Parameters<typeof toExportLinks>[0], ALICE).commands.verify).toBe(
      fill(`(cd '<D>' && sha256sum -c --quiet SHA256SUMS)`),
    )
  })

  it('refuses a base a shell could not quote', () => {
    expect(() => exportLinkCommands({ ...links(), base: "https://a'b/dl/x/" })).toThrow(/quote/)
  })

  it('uses the public URL also when a tunnel URL is configured', () => {
    configure(`https://${TUNNEL_HOST}`)
    expect(links().base.startsWith(`${PUBLIC_URL}/dl/${EXPORT}/sdl_`)).toBe(true)
  })

  it('matches the ExportLinks schema of links.get.ts', () => {
    const document = routeOpenApiDocument()
    const validate = new Ajv2020({ strict: false, allErrors: true, validateFormats: false }).compile({
      $ref: '#/components/schemas/ExportLinks',
      components: document.components,
    })
    expect(validate(JSON.parse(JSON.stringify(links()))), JSON.stringify(validate.errors)).toBe(true)
    const operation = document.paths['/api/exports/{exportId}/links']!
    expect(operation.get).toMatchObject({ operationId: 'getExportLinks', tags: ['exports'], 'x-mcp': false, 'x-scantor-scope': 'owner' })
    expect(operation.delete).toMatchObject({ operationId: 'revokeExportLinks', tags: ['exports'], 'x-mcp': false, 'x-scantor-scope': 'owner' })
  })

  it('issues links of a ready parquet export only, and logs the issuance without the link', () => {
    for (const doc of [exportDoc({ format: 'jsonl' }), exportDoc({ state: 'running' }), exportDoc({ expiresAt: new Date(Date.now() - 1) })]) {
      let error: unknown = null
      try {
        issueExportLinks(doc, ALICE)
      } catch (thrown) {
        error = thrown
      }
      expect(error).toMatchObject({ code: 'invalidState', details: { format: doc.format, state: doc.state } })
    }
    const issued = issueExportLinks(exportDoc(), BOB, { requestId: 'req-1' })
    expect(parseExportLinkToken(EXPORT, issued.base.split('/').at(-2)!)).toEqual({ userId: BOB, epoch: 0, adminPower: false })
    const line = lines.find((entry) => entry.msg === 'export links issued')
    expect(line).toMatchObject({ level: 'info', exportId: EXPORT, scanId: SCAN, userId: BOB, epoch: 0, adminPower: false, requestId: 'req-1' })
    expect(JSON.stringify(lines)).not.toContain('sdl_')
  })

  it('records the caller’s admin power in the link, and only then', () => {
    const admin = issueExportLinks(exportDoc(), ADMIN, { adminPower: true })
    const plain = issueExportLinks(exportDoc(), ADMIN, { adminPower: false })
    expect(parseExportLinkToken(EXPORT, admin.base.split('/').at(-2)!)).toEqual({ userId: ADMIN, epoch: 0, adminPower: true })
    expect(parseExportLinkToken(EXPORT, plain.base.split('/').at(-2)!)).toEqual({ userId: ADMIN, epoch: 0, adminPower: false })
    expect(admin.base).not.toBe(plain.base)
    expect(issueExportLinks(exportDoc(), ADMIN).base).toBe(plain.base)
  })

  it('revokes the links of a queued, running or ready parquet export, and refuses the others', async () => {
    for (const exportState of ['queued', 'running', 'ready'] as const) {
      await store.exports.updateOne({ _id: EXPORT }, { $set: { state: exportState } })
      await revokeExportLinks((await store.exports.findOne({ _id: EXPORT }))!, ALICE, { requestId: 'req-2' })
    }
    expect((await store.exports.findOne({ _id: EXPORT }))?.linkEpoch).toBe(3)
    expect(lines.filter((entry) => entry.msg === 'export links revoked').map((entry) => entry.epoch)).toEqual([1, 2, 3])
    await expect(revokeExportLinks(exportDoc({ format: 'csv' }), ALICE)).rejects.toMatchObject({
      code: 'invalidState',
      details: { format: 'csv', state: 'ready' },
    })
    await expect(revokeExportLinks(exportDoc({ state: 'failed' }), ALICE)).rejects.toMatchObject({ code: 'invalidState' })
    await store.exports.deleteOne({ _id: EXPORT })
    await expect(revokeExportLinks(exportDoc(), ALICE)).rejects.toMatchObject({ code: 'notFound' })
  })

  it('starts the epoch of an export without one at 1', async () => {
    await store.exports.updateOne({ _id: EXPORT }, { $unset: { linkEpoch: '' } })
    expect(await revokeExportLinks((await store.exports.findOne({ _id: EXPORT }))!, ALICE)).toBe(1)
  })
})

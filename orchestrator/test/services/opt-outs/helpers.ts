import { expect } from 'vitest'
import type {
  EventDoc,
  JobDoc,
  LockDoc,
  NodeDoc,
  OptOutBlocklistDoc,
  OptOutDoc,
  OptOutRequestDoc,
  OptOutResolutionDoc,
  OptOutTargetPreviewDoc,
} from '../../../server/types/documents'
import { ApiError } from '../../../server/utils/errors'
import type { UserPrincipal } from '../../../server/utils/principal'
import { FakeCollection } from '../../helpers/fake-collection'

// Shared fixtures of the opt-out service tests: an in-memory store with the collections the area uses (the two `meta`
// views share one fake), documents with defaults, and the configuration the services read.

export const T0 = new Date('2026-10-21T09:00:00.000Z')
export const ADMIN_ID = '2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33'
export const REQUEST_ID = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b'
export const EMPTY_SHA = 'f157046c146e7b8dc389556c5fcff45f260ecffc419e98b180366d1967ccb1bf'

export const admin: UserPrincipal = {
  kind: 'user',
  via: 'session',
  user: { id: ADMIN_ID, email: 'admin@example.org', name: 'Admin', role: 'admin' },
  isAdmin: true,
  groupIds: [],
}

/** The settings of server/utils/config.ts the opt-out services read. */
export const config = {
  optOutRequestRetentionDays: 90,
  optOutEnforcement: 'strict' as 'strict' | 'bestEffort',
  publicUrl: 'https://scantor.example.com',
  editorUrl: 'https://editor.scantor.example.com',
  internalUrl: 'http://orchestrator:3000',
  tunnelUrl: null as string | null,
  disclaimerUrl: 'https://disclaimer.scantor.example.com' as string | null,
  s3PublicUrl: 'https://s3.scantor.example.com',
  amqpPublicUrl: 'amqps://amqp.scantor.example.com:443',
  registryPublicHost: 'registry.scantor.example.com',
  optOutDnsServers: [] as string[],
  optOutAsnUrl: 'https://stat.ripe.example',
  nodeOfflineAfterMs: 60_000,
}

export function createStore() {
  const meta = new FakeCollection<OptOutBlocklistDoc>('meta')
  return {
    optOuts: new FakeCollection<OptOutDoc>('optOuts', [{ keys: ['kind', 'value'] }]),
    optOutRequests: new FakeCollection<OptOutRequestDoc>('optOutRequests'),
    blocklistMeta: meta,
    jobs: new FakeCollection<JobDoc>('jobs', [{ keys: ['kind', 'subject.id'], partialFilter: { active: true } }]),
    events: new FakeCollection<EventDoc>('events'),
    nodes: new FakeCollection<NodeDoc>('nodes'),
    locks: new FakeCollection<LockDoc>('locks'),
  }
}

export type Store = ReturnType<typeof createStore>

/** The store as useCollections() returns it. */
export function collectionsOf(store: Store): Record<string, unknown> {
  return Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()]))
}

export function resetStore(store: Store): void {
  for (const collection of Object.values(store)) {
    collection.docs.splice(0)
    collection.filters.splice(0)
  }
}

let sequence = 0
export function uuid(): string {
  sequence++
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`
}

export function resolution(overrides: Partial<OptOutResolutionDoc> = {}): OptOutResolutionDoc {
  return {
    state: 'resolved',
    at: T0,
    addresses: null,
    prefixes: null,
    prefixCount: null,
    ipv4Addresses: null,
    changedAt: T0,
    cname: null,
    emptySince: { v4: null, v6: null },
    error: null,
    excluded: null,
    ...overrides,
  }
}

export function optOutDoc(overrides: Partial<OptOutDoc> & Pick<OptOutDoc, 'kind' | 'value'>): OptOutDoc {
  return {
    _id: uuid(),
    blockAddresses: true,
    note: null,
    optOutRequestId: null,
    createdAt: T0,
    createdBy: ADMIN_ID,
    updatedAt: T0,
    updatedBy: null,
    resolution: overrides.kind === 'domain' || overrides.kind === 'asn' ? resolution() : null,
    ...overrides,
  }
}

export function preview(overrides: Partial<OptOutTargetPreviewDoc> = {}): OptOutTargetPreviewDoc {
  return { addresses: null, prefixCount: null, ipv4Addresses: null, shortIpv6Prefixes: null, cname: null, masterHost: null, error: null, at: T0, ...overrides }
}

export function requestDoc(overrides: Partial<OptOutRequestDoc> = {}): OptOutRequestDoc {
  return {
    _id: REQUEST_ID,
    state: 'pending',
    targets: [{ kind: 'domain', value: 'example.org' }],
    name: 'Jane Doe',
    email: 'noc@example.org',
    message: 'Please exclude our network.',
    clientIp: '203.0.113.7',
    clientNet: '203.0.113.7/32',
    clientBlock: '203.0.113.0/24',
    userAgent: 'Mozilla/5.0',
    createdAt: T0,
    updatedAt: T0,
    decidedAt: null,
    decidedBy: null,
    note: null,
    optOutIds: [],
    ...overrides,
  }
}

export function blocklistDoc(overrides: Partial<OptOutBlocklistDoc> = {}): OptOutBlocklistDoc {
  return {
    _id: 'optOutBlocklist',
    revision: 0,
    requiredRevision: null,
    sha256: EMPTY_SHA,
    v4: [],
    v6: [],
    domains: [],
    counts: { optOuts: 0, v4: 0, v6: 0, domains: 0, ipv4Addresses: 0, excluded: 0 },
    compiledAt: null,
    refreshedAt: null,
    entriesRev: 0,
    compiledEntriesRev: -1,
    error: null,
    lastRequestEventAt: null,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  }
}

/** Awaits a rejection with an ApiError of `code` and returns it. */
export async function expectApiError(promise: Promise<unknown>, code: string): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(ApiError)
  expect((error as ApiError).code).toBe(code)
  return error as ApiError
}

/** The `path: message` lines of a validationFailed error. */
export function issuesOf(error: ApiError): string[] {
  return ((error.details?.issues as { path: string; message: string }[] | undefined) ?? []).map((issue) => `${issue.path}: ${issue.message}`)
}

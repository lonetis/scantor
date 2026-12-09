import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { approveOptOutRequestBody, createOptOutBody, listOptOutRequestsQuery, listOptOutsQuery, updateOptOutBody } from '../../../shared/schemas/opt-outs'
import type { OptOutDoc, OptOutRequestDoc } from '../../../server/types/documents'
import {
  admin,
  ADMIN_ID,
  blocklistDoc,
  collectionsOf,
  config,
  createStore,
  expectApiError,
  issuesOf,
  optOutDoc,
  preview,
  REQUEST_ID,
  requestDoc,
  resetStore,
  resolution,
  T0,
} from './helpers'

// The opt-out list and the opt-out requests (docs/api.md tag opt-outs): admins create, update and delete opt-outs
// within the bounds (no master host, the aggregate caps, a confirmation for broad targets), and decide requests. An
// approval writes its opt-outs before the request's state; a decision that lost a race keeps them (another approval may
// use them). Every change of an opt-out bumps entriesRev and creates a non-full refresh job; a retried create or update
// bumps again. Representations name the state of an opt-out's request and the opt-outs of a request, one query per
// page or document.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const service = await import('../../../server/services/opt-outs')
const { setMasterHostLookupForTesting } = await import('../../../server/services/opt-outs/validate')

/** The master's hosts resolve to these addresses. */
const MASTER_ADDRESSES: Record<string, string[]> = { 'scantor.example.com': ['198.51.100.10'], 'registry.scantor.example.com': ['2a01:4f8:ffff::1'] }

beforeEach(() => {
  resetStore(store)
  setMasterHostLookupForTesting(async (host) => MASTER_ADDRESSES[host] ?? [])
})

afterEach(() => {
  setMasterHostLookupForTesting(null)
  vi.restoreAllMocks()
})

const entriesRev = () => store.blocklistMeta.docs[0]?.entriesRev ?? 0
const refreshJobs = () => store.jobs.docs.filter((job) => job.kind === 'optOutRefresh')

describe('createOptOut', () => {
  it('stores a canonical domain with address blocking and a pending resolution, and asks for a refresh', async () => {
    const created = await service.createOptOut(admin, createOptOutBody.parse({ target: 'HTTPS://WWW.Example.org./path', note: 'mail' }))
    expect(created).toMatchObject({
      kind: 'domain',
      value: 'www.example.org',
      blockAddresses: true,
      note: 'mail',
      optOutRequestId: null,
      optOutRequestState: null,
      createdBy: ADMIN_ID,
      updatedBy: null,
      resolution: {
        state: 'pending',
        at: null,
        addresses: null,
        prefixCount: null,
        changedAt: null,
        ipv4Addresses: null,
        cname: null,
        error: null,
        excluded: null,
      },
    })
    expect(created.resolution).not.toHaveProperty('prefixes')
    expect(store.optOuts.docs[0]).toMatchObject({ resolution: { emptySince: { v4: null, v6: null } } })
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toMatchObject([{ state: 'queued', params: { full: false }, subject: { kind: 'optOut', id: 'refresh' }, userId: null, spaceId: null }])
  })

  it('ignores blockAddresses for other kinds and stores no resolution for addresses and ranges', async () => {
    const created = await service.createOptOut(admin, createOptOutBody.parse({ target: '192.0.2.7', blockAddresses: false }))
    expect(created).toMatchObject({ kind: 'ip', value: '192.0.2.7', blockAddresses: true, resolution: null })
    const dnsOnly = await service.createOptOut(admin, createOptOutBody.parse({ target: 'dns-only.example', blockAddresses: false }))
    expect(dnsOnly.blockAddresses).toBe(false)
  })

  it('refuses a target that is already opted out with its id, and records the change again', async () => {
    const first = await service.createOptOut(admin, createOptOutBody.parse({ target: 'example.org' }))
    const error = await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: 'EXAMPLE.org.' })), 'alreadyExists')
    expect(error.details).toEqual({ id: first.id })
    expect(entriesRev()).toBe(2)
  })

  it('compiles an opt-out whose bump failed once the admin retries the create', async () => {
    const bump = store.blocklistMeta.updateOne.bind(store.blocklistMeta)
    const failing = vi.spyOn(store.blocklistMeta, 'updateOne').mockImplementationOnce(async () => {
      throw new Error('primary stepped down')
    })
    await expect(service.createOptOut(admin, createOptOutBody.parse({ target: '203.0.113.0/24' }))).rejects.toThrow('primary stepped down')
    // stored, but nothing tells the loop to compile it
    expect(store.optOuts.docs).toHaveLength(1)
    expect(entriesRev()).toBe(0)
    failing.mockImplementation(bump)
    await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: '203.0.113.0/24' })), 'alreadyExists')
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toMatchObject([{ params: { full: false } }])
  })

  it('records the change when a concurrent create of the same target wins the insert', async () => {
    const find = store.optOuts.findOne.bind(store.optOuts)
    vi.spyOn(store.optOuts, 'findOne').mockImplementationOnce(async () => {
      // the other create inserts between this one's check and its insert
      await store.optOuts.insertOne(optOutDoc({ kind: 'ip', value: '192.0.2.9' }))
      return null
    })
    vi.spyOn(store.optOuts, 'findOne').mockImplementation(find)
    await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: '192.0.2.9' })), 'alreadyExists')
    expect(entriesRev()).toBe(1)
  })

  it('refuses a target that covers a host of the master, by name or address', async () => {
    const byName = await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: 'example.com' })), 'validationFailed')
    expect(issuesOf(byName)).toEqual(['target: covers a host of this master (scantor.example.com)'])
    const byAddress = await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: '198.51.100.0/24' })), 'validationFailed')
    expect(issuesOf(byAddress)).toEqual(['target: covers a host of this master (scantor.example.com)'])
    const byIpv6 = await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: '2a01:4f8:ffff::/48' })), 'validationFailed')
    expect(issuesOf(byIpv6)).toEqual(['target: covers a host of this master (registry.scantor.example.com)'])
    expect(store.optOuts.docs).toEqual([])
  })

  it('needs confirm for an AS number, more than 65 536 IPv4 addresses or an IPv6 range shorter than /32', async () => {
    const cases: [string, { ipv4Addresses: number; ipv6Prefixes: number; asns: number }][] = [
      ['AS64496', { ipv4Addresses: 0, ipv6Prefixes: 0, asns: 1 }],
      ['203.0.0.0/15', { ipv4Addresses: 131_072, ipv6Prefixes: 0, asns: 0 }],
      ['2001:db8::/31', { ipv4Addresses: 0, ipv6Prefixes: 1, asns: 0 }],
    ]
    for (const [target, details] of cases) {
      const error = await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target })), 'confirmationRequired')
      expect(error.details).toEqual(details)
      expect(await service.createOptOut(admin, createOptOutBody.parse({ target, confirm: true }))).toMatchObject({ value: target })
    }
    // 65 536 addresses need no confirmation
    expect(await service.createOptOut(admin, createOptOutBody.parse({ target: '93.184.0.0/16' }))).toMatchObject({ kind: 'cidr', value: '93.184.0.0/16' })
  })

  it('keeps the list within the aggregate caps, whatever confirm says', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8', '14.0.0.0/8'] }))
    const ipv4 = await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: '192.0.2.0/24', confirm: true })), 'validationFailed')
    expect(issuesOf(ipv4)).toEqual(['target: the opt-out list would cover 67109120 IPv4 addresses (at most 67108864)'])

    store.blocklistMeta.docs.splice(0)
    const shortV6 = Array.from({ length: 16 }, (_, i) => `${(0x2a00 + i * 2).toString(16)}::/20`)
    await store.blocklistMeta.insertOne(blocklistDoc({ v6: shortV6 }))
    const ipv6 = await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: '2001:db8::/31', confirm: true })), 'validationFailed')
    expect(issuesOf(ipv6)).toEqual(['target: the opt-out list would hold more than 16 IPv6 prefixes shorter than /32'])
    // opt-outs that are not compiled yet count too
    store.blocklistMeta.docs.splice(0)
    for (const first of [11, 12, 13, 14]) await store.optOuts.insertOne(optOutDoc({ kind: 'cidr', value: `${first}.0.0.0/8` }))
    await expectApiError(service.createOptOut(admin, createOptOutBody.parse({ target: '192.0.2.0/24' })), 'validationFailed')
  })
})

describe('updateOptOut', () => {
  it('changes the note and the address blocking of a domain and records who did', async () => {
    const doc = optOutDoc({ kind: 'domain', value: 'example.org', note: 'old', resolution: resolution({ addresses: ['192.0.2.10'], ipv4Addresses: 1 }) })
    await store.optOuts.insertOne(doc)
    const noted = await service.updateOptOut(admin, doc, updateOptOutBody.parse({ note: 'checked' }))
    expect(noted).toMatchObject({ note: 'checked', blockAddresses: true, updatedBy: ADMIN_ID })
    expect(entriesRev()).toBe(0)
    expect(refreshJobs()).toEqual([])
    const loaded = await service.loadOptOut(doc._id)
    const dnsOnly = await service.updateOptOut(admin, loaded, updateOptOutBody.parse({ blockAddresses: false, note: null }))
    expect(dnsOnly).toMatchObject({ note: null, blockAddresses: false })
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toHaveLength(1)
  })

  it('records the change again when an update repeats blockAddresses (the retry of one whose bump failed)', async () => {
    const doc = optOutDoc({
      kind: 'domain',
      value: 'example.org',
      blockAddresses: false,
      resolution: resolution({ addresses: ['192.0.2.10'], ipv4Addresses: 1 }),
    })
    await store.optOuts.insertOne(doc)
    const bump = store.blocklistMeta.updateOne.bind(store.blocklistMeta)
    const failing = vi.spyOn(store.blocklistMeta, 'updateOne').mockImplementationOnce(async () => {
      throw new Error('primary stepped down')
    })
    await expect(service.updateOptOut(admin, doc, updateOptOutBody.parse({ blockAddresses: true }))).rejects.toThrow('primary stepped down')
    expect(entriesRev()).toBe(0)
    failing.mockImplementation(bump)
    const loaded = await service.loadOptOut(doc._id)
    expect(loaded.blockAddresses).toBe(true)
    expect(await service.updateOptOut(admin, loaded, updateOptOutBody.parse({ blockAddresses: true }))).toMatchObject({ blockAddresses: true })
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toHaveLength(1)
  })

  it('refuses blockAddresses on another kind and never asks for a confirmation', async () => {
    const ip = optOutDoc({ kind: 'ip', value: '192.0.2.1' })
    await store.optOuts.insertOne(ip)
    const error = await expectApiError(service.updateOptOut(admin, ip, updateOptOutBody.parse({ blockAddresses: true })), 'validationFailed')
    expect(issuesOf(error)).toEqual(['blockAddresses: only domain opt-outs have blockAddresses'])

    const many = Array.from({ length: 64 }, (_, i) => `192.0.2.${i}`)
    const domain = optOutDoc({ kind: 'domain', value: 'cdn.example', blockAddresses: false, resolution: resolution({ addresses: many, ipv4Addresses: 64 }) })
    await store.optOuts.insertOne(domain)
    expect(await service.updateOptOut(admin, domain, updateOptOutBody.parse({ blockAddresses: true }))).toMatchObject({ blockAddresses: true })
  })

  it('applies the aggregate caps when a domain starts blocking addresses', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8', '14.0.0.0/8'] }))
    const domain = optOutDoc({
      kind: 'domain',
      value: 'cdn.example',
      blockAddresses: false,
      resolution: resolution({ addresses: ['192.0.2.1'], ipv4Addresses: 1 }),
    })
    await store.optOuts.insertOne(domain)
    const error = await expectApiError(service.updateOptOut(admin, domain, updateOptOutBody.parse({ blockAddresses: true })), 'validationFailed')
    expect(issuesOf(error)).toEqual(['blockAddresses: the opt-out list would cover 67108865 IPv4 addresses (at most 67108864)'])
  })
})

describe('deleteOptOut', () => {
  it('deletes the opt-out and asks for a refresh', async () => {
    const doc = optOutDoc({ kind: 'cidr', value: '192.0.2.0/24' })
    await store.optOuts.insertOne(doc)
    await service.deleteOptOut(doc)
    expect(store.optOuts.docs).toEqual([])
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toHaveLength(1)
    await expectApiError(service.deleteOptOut(doc), 'notFound')
    await expectApiError(service.loadOptOut(doc._id), 'notFound')
  })
})

describe('listOptOuts and getOptOut', () => {
  it('lists newest first by kind and a case-insensitive literal substring of the value or note, without ASN prefixes', async () => {
    const asn = optOutDoc({
      kind: 'asn',
      value: 'AS64500',
      createdAt: new Date(T0.getTime() + 3000),
      resolution: resolution({ prefixes: ['203.0.113.0/24'], prefixCount: 1 }),
    })
    const noted = optOutDoc({ kind: 'cidr', value: '192.0.2.0/24', note: 'Abuse mail', createdAt: new Date(T0.getTime() + 2000) })
    const dotted = optOutDoc({ kind: 'domain', value: 'a.b.example', createdAt: new Date(T0.getTime() + 1000) })
    const other = optOutDoc({ kind: 'domain', value: 'axb.example', createdAt: T0 })
    for (const doc of [other, dotted, noted, asn]) await store.optOuts.insertOne(doc)
    const ids = async (query: Record<string, string>) => (await service.listOptOuts(listOptOutsQuery.parse(query))).items.map((item) => item.id)
    expect(await ids({})).toEqual([asn._id, noted._id, dotted._id, other._id])
    expect(await ids({ kind: 'domain' })).toEqual([dotted._id, other._id])
    expect(await ids({ q: 'a.b' })).toEqual([dotted._id])
    expect(await ids({ q: 'ABUSE' })).toEqual([noted._id])
    const page = await service.listOptOuts(listOptOutsQuery.parse({ limit: '2' }))
    expect(page.items).toHaveLength(2)
    expect((await service.listOptOuts(listOptOutsQuery.parse({ cursor: page.nextCursor! }))).items.map((item) => item.id)).toEqual([dotted._id, other._id])
    expect((await service.listOptOuts(listOptOutsQuery.parse({ kind: 'asn' }))).items[0]!.resolution).not.toHaveProperty('prefixes')
    expect((await service.getOptOut(asn)).resolution).toMatchObject({ prefixes: ['203.0.113.0/24'], prefixCount: 1 })
    expect((await service.getOptOut(dotted)).resolution).not.toHaveProperty('prefixes')
  })

  it('name the state of the request each opt-out came from, null when it was deleted, with one query per page', async () => {
    const approved = requestDoc({ _id: 'e0000000-0000-4000-8000-000000000001', state: 'approved', decidedAt: T0 })
    const pending = requestDoc({ _id: 'e0000000-0000-4000-8000-000000000002' })
    await store.optOutRequests.insertMany([approved, pending])
    const fromApproved = optOutDoc({ kind: 'ip', value: '192.0.2.1', optOutRequestId: approved._id, createdAt: new Date(T0.getTime() + 3000) })
    const sameRequest = optOutDoc({ kind: 'ip', value: '192.0.2.2', optOutRequestId: approved._id, createdAt: new Date(T0.getTime() + 2000) })
    const fromPending = optOutDoc({ kind: 'ip', value: '192.0.2.3', optOutRequestId: pending._id, createdAt: new Date(T0.getTime() + 1000) })
    const deleted = optOutDoc({ kind: 'ip', value: '192.0.2.4', optOutRequestId: 'e0000000-0000-4000-8000-00000000dead', createdAt: T0 })
    const byHand = optOutDoc({ kind: 'ip', value: '192.0.2.5', createdAt: new Date(T0.getTime() - 1000) })
    for (const doc of [fromApproved, sameRequest, fromPending, deleted, byHand]) await store.optOuts.insertOne(doc)
    const reads = store.optOutRequests.filters.length
    const page = await service.listOptOuts(listOptOutsQuery.parse({}))
    expect(page.items.map((item) => [item.value, item.optOutRequestId, item.optOutRequestState])).toEqual([
      ['192.0.2.1', approved._id, 'approved'],
      ['192.0.2.2', approved._id, 'approved'],
      ['192.0.2.3', pending._id, 'pending'],
      ['192.0.2.4', 'e0000000-0000-4000-8000-00000000dead', null],
      ['192.0.2.5', null, null],
    ])
    expect(store.optOutRequests.filters.length - reads).toBe(1)
    expect((await service.getOptOut(fromPending)).optOutRequestState).toBe('pending')
    expect((await service.getOptOut(deleted)).optOutRequestState).toBeNull()
    // an opt-out without a request reads no request at all
    const before = store.optOutRequests.filters.length
    expect((await service.getOptOut(byHand)).optOutRequestState).toBeNull()
    expect(store.optOutRequests.filters.length).toBe(before)
  })
})

describe('opt-out requests', () => {
  it('list newest first by state, client block and a substring of a target, the name or the email', async () => {
    const decided = requestDoc({
      _id: 'b0000000-0000-4000-8000-000000000001',
      state: 'rejected',
      decidedAt: T0,
      name: 'Bob',
      email: 'bob@example.net',
      createdAt: T0,
    })
    const pending = requestDoc({ createdAt: new Date(T0.getTime() + 1000), clientBlock: '198.51.100.0/24' })
    await store.optOutRequests.insertMany([decided, pending])
    const ids = async (query: Record<string, string>) => (await service.listOptOutRequests(listOptOutRequestsQuery.parse(query))).items.map((item) => item.id)
    expect(await ids({})).toEqual([pending._id, decided._id])
    expect(await ids({ state: 'rejected' })).toEqual([decided._id])
    expect(await ids({ clientBlock: '198.51.100.0/24' })).toEqual([pending._id])
    expect(await ids({ q: 'JANE' })).toEqual([pending._id])
    expect(await ids({ q: 'example.net' })).toEqual([decided._id])
    // targets are matched by value too (the fake store does not traverse arrays, so the filter shape is checked)
    expect(JSON.stringify(store.optOutRequests.filters.at(-1))).toContain('"targets.value":{"$regex":"example\\\\.net","$options":"i"}')
    const listed = (await service.listOptOutRequests(listOptOutRequestsQuery.parse({ state: 'rejected' }))).items[0]!
    expect(listed.expiresAt).toBe(new Date(T0.getTime() + 90 * 86_400_000).toISOString())
    expect((await service.getOptOutRequest(pending)).expiresAt).toBeNull()
  })

  it('name the opt-outs of optOutIds that still exist, in their order, with one query per page', async () => {
    const domain = optOutDoc({ kind: 'domain', value: 'example.org' })
    const range = optOutDoc({ kind: 'cidr', value: '198.51.100.0/24' })
    await store.optOuts.insertMany([domain, range])
    const gone = 'f0000000-0000-4000-8000-000000000009'
    const approved = requestDoc({ state: 'approved', decidedAt: T0, optOutIds: [range._id, gone, domain._id] })
    const other = requestDoc({
      _id: 'f0000000-0000-4000-8000-000000000001',
      state: 'approved',
      decidedAt: T0,
      createdAt: new Date(T0.getTime() - 1000),
      optOutIds: [domain._id],
    })
    await store.optOutRequests.insertMany([approved, other])
    expect((await service.getOptOutRequest(approved)).optOuts).toEqual([
      { id: range._id, kind: 'cidr', value: '198.51.100.0/24' },
      { id: domain._id, kind: 'domain', value: 'example.org' },
    ])
    const reads = store.optOuts.filters.length
    const page = await service.listOptOutRequests(listOptOutRequestsQuery.parse({}))
    expect(page.items.map((item) => item.optOuts.map((entry) => entry.value))).toEqual([['198.51.100.0/24', 'example.org'], ['example.org']])
    expect(store.optOuts.filters.length - reads).toBe(1)
    // a request without opt-outs reads none
    const pending = requestDoc({ _id: 'f0000000-0000-4000-8000-000000000002' })
    const before = store.optOuts.filters.length
    expect((await service.getOptOutRequest(pending)).optOuts).toEqual([])
    expect(store.optOuts.filters.length).toBe(before)
  })

  it('reject a pending request with a note; a decided one is 409', async () => {
    const doc = requestDoc()
    await store.optOutRequests.insertOne(doc)
    const rejected = await service.rejectOptOutRequest(admin, doc, { note: 'not theirs' })
    expect(rejected).toMatchObject({ state: 'rejected', decidedBy: ADMIN_ID, note: 'not theirs', optOutIds: [], optOuts: [] })
    expect(rejected.decidedAt).not.toBeNull()
    const again = await expectApiError(service.rejectOptOutRequest(admin, store.optOutRequests.docs[0] as unknown as OptOutRequestDoc, {}), 'invalidState')
    expect(again.details).toEqual({ state: 'rejected', allowed: ['pending'] })
    // decided by someone else since it was loaded
    const stale = await expectApiError(service.rejectOptOutRequest(admin, doc, {}), 'invalidState')
    expect(stale.details).toMatchObject({ state: 'rejected' })
  })

  it('delete one request in any state; the opt-outs it created stay', async () => {
    const doc = requestDoc({ state: 'approved', decidedAt: T0 })
    await store.optOutRequests.insertOne(doc)
    await store.optOuts.insertOne(optOutDoc({ kind: 'domain', value: 'example.org', optOutRequestId: REQUEST_ID }))
    await service.deleteOptOutRequest(doc)
    expect(store.optOutRequests.docs).toEqual([])
    expect(store.optOuts.docs).toHaveLength(1)
    await expectApiError(service.loadOptOutRequest(REQUEST_ID), 'notFound')
  })

  it('delete the pending requests of one client block, never decided ones or other blocks', async () => {
    await store.optOutRequests.insertMany([
      requestDoc({ _id: 'a0000000-0000-4000-8000-000000000001' }),
      requestDoc({ _id: 'a0000000-0000-4000-8000-000000000002' }),
      requestDoc({ _id: 'a0000000-0000-4000-8000-000000000003', state: 'rejected', decidedAt: T0 }),
      requestDoc({ _id: 'a0000000-0000-4000-8000-000000000004', clientBlock: '198.51.100.0/24' }),
    ])
    expect(await service.deleteOptOutRequests({ state: 'pending', clientBlock: '203.0.113.0/24' })).toEqual({ deleted: 2 })
    expect(store.optOutRequests.docs.map((doc) => doc._id)).toEqual(['a0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000004'])
    expect(await service.deleteOptOutRequests({ state: 'pending', clientBlock: '203.0.113.0/24' })).toEqual({ deleted: 0 })
  })
})

describe('approveOptOutRequest', () => {
  async function pendingRequest(targets: OptOutRequestDoc['targets']): Promise<OptOutRequestDoc> {
    const doc = requestDoc({ targets })
    await store.optOutRequests.insertOne(doc)
    return doc
  }
  const approve = (doc: OptOutRequestDoc, body: unknown = {}) => service.approveOptOutRequest(admin, doc, approveOptOutRequestBody.parse(body))

  it('approves every target: opt-outs linked to the request with the note, a refresh, the decision', async () => {
    const doc = await pendingRequest([
      { kind: 'domain', value: 'example.org', preview: preview({ addresses: ['192.0.2.10'], ipv4Addresses: 1 }) },
      { kind: 'cidr', value: '198.51.100.128/25' },
    ])
    const approved = await approve(doc, { note: 'mail of the NOC' })
    expect(approved).toMatchObject({ id: REQUEST_ID, state: 'approved', decidedBy: ADMIN_ID, note: 'mail of the NOC' })
    expect(approved.expiresAt).toBe(new Date(Date.parse(approved.decidedAt!) + 90 * 86_400_000).toISOString())
    expect(approved.optOutIds).toHaveLength(2)
    expect(approved.optOuts).toEqual([
      { id: approved.optOutIds[0], kind: 'domain', value: 'example.org' },
      { id: approved.optOutIds[1], kind: 'cidr', value: '198.51.100.128/25' },
    ])
    expect(store.optOuts.docs).toEqual([
      expect.objectContaining({
        kind: 'domain',
        value: 'example.org',
        blockAddresses: true,
        note: 'mail of the NOC',
        optOutRequestId: REQUEST_ID,
        createdBy: ADMIN_ID,
      }),
      expect.objectContaining({ kind: 'cidr', value: '198.51.100.128/25', resolution: null }),
    ])
    expect(store.optOuts.docs.map((entry) => entry._id)).toEqual(approved.optOutIds)
    expect(store.optOuts.docs[0]).toMatchObject({ resolution: { state: 'pending' } })
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toHaveLength(1)
  })

  it('approves a subset, a domain DNS-only on request and DNS-only by default when its CNAME chain leaves it', async () => {
    const doc = await pendingRequest([
      { kind: 'domain', value: 'a.example' },
      { kind: 'domain', value: 'cdn-alias.example', preview: preview({ addresses: ['198.51.100.78'], ipv4Addresses: 1, cname: ['edge.cdn.example.net'] }) },
      { kind: 'ip', value: '192.0.2.1' },
    ])
    const approved = await approve(doc, { targets: [{ value: 'HTTPS://A.EXAMPLE/x', blockAddresses: false }, { value: 'cdn-alias.example' }] })
    expect(approved.optOutIds).toHaveLength(2)
    expect((store.optOuts.docs as unknown as OptOutDoc[]).map((entry) => [entry.value, entry.blockAddresses, entry.resolution?.cname])).toEqual([
      ['a.example', false, null],
      ['cdn-alias.example', false, ['edge.cdn.example.net']],
    ])
  })

  it('reuses an existing opt-out and turns its address blocking on, never off', async () => {
    const existing = optOutDoc({ kind: 'domain', value: 'example.org', blockAddresses: false, note: 'by hand' })
    await store.optOuts.insertOne(existing)
    const doc = await pendingRequest([{ kind: 'domain', value: 'example.org' }])
    const approved = await approve(doc)
    expect(approved.optOutIds).toEqual([existing._id])
    expect(store.optOuts.docs).toEqual([
      expect.objectContaining({ _id: existing._id, blockAddresses: true, note: 'by hand', optOutRequestId: null, updatedBy: ADMIN_ID }),
    ])

    const second = requestDoc({ _id: 'c0000000-0000-4000-8000-000000000001', targets: [{ kind: 'domain', value: 'example.org' }] })
    await store.optOutRequests.insertOne(second)
    expect((await approve(second, { targets: [{ value: 'example.org', blockAddresses: false }] })).optOutIds).toEqual([existing._id])
    expect(store.optOuts.docs[0]).toMatchObject({ blockAddresses: true })
  })

  it('refuses values that are not targets of the request', async () => {
    const doc = await pendingRequest([{ kind: 'domain', value: 'example.org' }])
    const error = await expectApiError(approve(doc, { targets: [{ value: 'example.org' }, { value: 'stranger.example' }] }), 'validationFailed')
    expect(issuesOf(error)).toEqual(['targets.1.value: not a target of this request'])
    expect(store.optOuts.docs).toEqual([])
  })

  it('refuses a request that is not pending', async () => {
    const doc = requestDoc({ state: 'approved', decidedAt: T0 })
    await store.optOutRequests.insertOne(doc)
    const error = await expectApiError(approve(doc), 'invalidState')
    expect(error.details).toEqual({ state: 'approved', allowed: ['pending'] })
  })

  it('refuses targets that cover a master host by name, by range or through their preview', async () => {
    const doc = await pendingRequest([
      { kind: 'domain', value: 'example.com' },
      { kind: 'cidr', value: '198.51.100.0/24' },
      { kind: 'asn', value: 'AS64500', preview: preview({ prefixCount: 1, ipv4Addresses: 512, masterHost: 'scantor.example.com' }) },
      { kind: 'domain', value: 'other.example', preview: preview({ addresses: ['192.0.2.9'], masterHost: 'scantor.example.com' }) },
      { kind: 'domain', value: 'dns-only.example', preview: preview({ addresses: ['198.51.100.10'] }) },
    ])
    const error = await expectApiError(
      approve(doc, {
        targets: [
          { value: 'example.com' },
          { value: '198.51.100.0/24' },
          { value: 'AS64500' },
          { value: 'other.example' },
          { value: 'dns-only.example', blockAddresses: false },
        ],
        confirm: true,
      }),
      'validationFailed',
    )
    expect(issuesOf(error)).toEqual([
      'targets.0.value: covers a host of this master (scantor.example.com)',
      'targets.1.value: covers a host of this master (scantor.example.com)',
      'targets.2.value: covers a host of this master (scantor.example.com)',
      'targets.3.value: covers a host of this master (scantor.example.com)',
    ])
    expect(store.optOuts.docs).toEqual([])
    expect(store.optOutRequests.docs[0]).toMatchObject({ state: 'pending' })
  })

  it('applies the aggregate caps to the selection, AS numbers by the counts of their previews, and names the target that crosses them', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8'] }))
    const doc = await pendingRequest([
      { kind: 'ip', value: '192.0.2.1' },
      { kind: 'asn', value: 'AS64500', preview: preview({ prefixCount: 2, ipv4Addresses: 2 * 2 ** 24, shortIpv6Prefixes: 0 }) },
    ])
    const error = await expectApiError(approve(doc, { confirm: true }), 'validationFailed')
    expect(issuesOf(error)).toEqual([`targets.1.value: the opt-out list would cover ${5 * 2 ** 24 + 1} IPv4 addresses (at most 67108864)`])

    // short IPv6 prefixes of an AS number count by its preview too
    store.blocklistMeta.docs.splice(0)
    const shortV6 = Array.from({ length: 15 }, (_, i) => `${(0x2a00 + i * 2).toString(16)}::/20`)
    await store.blocklistMeta.insertOne(blocklistDoc({ v6: shortV6 }))
    const v6 = requestDoc({
      _id: 'c0000000-0000-4000-8000-000000000002',
      targets: [{ kind: 'asn', value: 'AS64501', preview: preview({ prefixCount: 2, shortIpv6Prefixes: 2 }) }],
    })
    await store.optOutRequests.insertOne(v6)
    expect(issuesOf(await expectApiError(approve(v6, { confirm: true }), 'validationFailed'))).toEqual([
      'targets.0.value: the opt-out list would hold more than 16 IPv6 prefixes shorter than /32',
    ])
  })

  it('counts nothing for an AS number that is already opted out (its prefixes are compiled already)', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8', '14.0.0.0/8'] }))
    await store.optOuts.insertOne(optOutDoc({ kind: 'asn', value: 'AS64500' }))
    const doc = await pendingRequest([{ kind: 'asn', value: 'AS64500', preview: preview({ prefixCount: 2, ipv4Addresses: 2 ** 24 }) }])
    expect((await approve(doc)).state).toBe('approved')
  })

  it('needs confirm for an AS number, more than 65 536 new IPv4 addresses or a short IPv6 range', async () => {
    const doc = await pendingRequest([
      { kind: 'domain', value: 'example.org', preview: preview({ addresses: ['192.0.2.10'], ipv4Addresses: 1 }) },
      { kind: 'asn', value: 'AS64497' },
      { kind: 'cidr', value: '203.0.0.0/15' },
      { kind: 'cidr', value: '2001:db8::/31' },
    ])
    const all = await expectApiError(approve(doc), 'confirmationRequired')
    expect(all.details).toEqual({ ipv4Addresses: 131_073, ipv6Prefixes: 1, asns: 1 })
    expect(store.optOuts.docs).toEqual([])
    // a domain alone needs none; an AS number that is already opted out adds nothing
    await store.optOuts.insertOne(optOutDoc({ kind: 'asn', value: 'AS64497' }))
    const subset = await approve(doc, { targets: [{ value: 'example.org' }, { value: 'AS64497' }] })
    expect(subset.state).toBe('approved')
  })

  it('writes the opt-outs before the decision and keeps them when another decision won', async () => {
    const existing = optOutDoc({ kind: 'domain', value: 'kept.example' })
    await store.optOuts.insertOne(existing)
    const doc = await pendingRequest([
      { kind: 'domain', value: 'kept.example' },
      { kind: 'domain', value: 'new.example' },
    ])
    const decide = store.optOutRequests.findOneAndUpdate.bind(store.optOutRequests)
    let seenAtDecision: string[] = []
    vi.spyOn(store.optOutRequests, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      seenAtDecision = store.optOuts.docs.map((entry) => entry.value as string)
      // another admin rejected it meanwhile
      await store.optOutRequests.updateOne({ _id: REQUEST_ID }, { $set: { state: 'rejected', decidedAt: new Date() } })
      return decide(filter, update, options)
    })
    const error = await expectApiError(approve(doc), 'invalidState')
    expect(error.details).toEqual({ state: 'rejected', allowed: ['pending'] })
    expect(seenAtDecision).toEqual(['kept.example', 'new.example'])
    // errs toward enforcing more: the insert stays, linked to the request, for an admin to delete
    expect((store.optOuts.docs as unknown as OptOutDoc[]).map((entry) => [entry.value, entry.optOutRequestId])).toEqual([
      ['kept.example', null],
      ['new.example', REQUEST_ID],
    ])
    expect(entriesRev()).toBe(1)
  })

  it('never removes an opt-out that a concurrent approval of the same request reused and won with', async () => {
    const doc = await pendingRequest([{ kind: 'domain', value: 'example.org', preview: preview({ addresses: ['192.0.2.10'], ipv4Addresses: 1 }) }])
    const decide = store.optOutRequests.findOneAndUpdate.bind(store.optOutRequests)
    const race: { second?: ReturnType<typeof approve> } = {}
    vi.spyOn(store.optOutRequests, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      // Call A inserted example.org and is about to decide; call B (a double submit) reuses A's insert and decides first.
      if (!race.second) {
        race.second = approve(doc)
        await race.second
      }
      return decide(filter, update, options)
    })
    await expectApiError(approve(doc), 'invalidState')
    const winner = await race.second!
    expect(winner.state).toBe('approved')
    expect(winner.optOutIds).toHaveLength(1)
    // the approved request's opt-out exists and stays in the list
    expect(store.optOuts.docs.map((entry) => entry._id)).toEqual(winner.optOutIds)
    expect(store.optOutRequests.docs[0]).toMatchObject({ state: 'approved', optOutIds: winner.optOutIds })
  })
})

describe('refreshOptOuts', () => {
  it('creates a full refresh by default and answers an active one as it is', async () => {
    const { job } = await service.refreshOptOuts({})
    expect(job).toMatchObject({ kind: 'optOutRefresh', state: 'queued' })
    expect(refreshJobs()[0]).toMatchObject({ params: { full: true } })
    expect((await service.refreshOptOuts({ full: false })).job.id).toBe(job.id)
    expect(refreshJobs()).toHaveLength(1)
  })
})

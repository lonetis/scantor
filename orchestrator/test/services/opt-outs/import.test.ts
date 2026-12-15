import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { importOptOutsBody, OPT_OUT_IMPORT_MAX_ENTRIES } from '../../../shared/schemas/opt-outs'
import type { OptOutDoc } from '../../../server/types/documents'
import { admin, ADMIN_ID, blocklistDoc, collectionsOf, config, createStore, expectApiError, issuesOf, optOutDoc, REQUEST_ID, resetStore, T0 } from './helpers'

// The import of the opt-out list (docs/api.md tag opt-outs): validated as a whole by the checks of every admin channel
// (master hosts and caps are 400 with capped issues, broad new coverage 422 without confirm), entries with the same
// target merged, and merge-only writes: new targets are inserted, existing opt-outs at most start blocking addresses
// or get the note they lack, nothing is weakened or deleted. One change is recorded after the writes, also when
// nothing changed.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const { exportOptOuts, importOptOuts } = await import('../../../server/services/opt-outs/transfer')
const { setMasterHostLookupForTesting } = await import('../../../server/services/opt-outs/validate')

/** The master's hosts resolve to these addresses. */
const MASTER_ADDRESSES: Record<string, string[]> = { 'scantor.example.com': ['198.51.100.10'] }
/** A refused full import names the entry beyond a cap within this time (parse and checks included). */
const CAP_SEARCH_BUDGET_MS = 5000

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
const stored = () => store.optOuts.docs as unknown as OptOutDoc[]
const importList = (body: unknown) => importOptOuts(admin, importOptOutsBody.parse(body))

describe('importOptOuts', () => {
  it('inserts canonical targets with their settings and notes, records one change and lists the outcomes in file order', async () => {
    const result = await importList({
      optOuts: [
        { value: 'HTTPS://WWW.Example.org./path', note: 'mail' },
        { value: '192.0.2.7', blockAddresses: false },
        { value: 'dns-only.example', blockAddresses: false },
        { value: 'as64500' },
        { value: '198.51.100.128/25', kind: 'cidr', note: null },
      ],
      confirm: true,
    })
    expect(result).toMatchObject({ created: 5, updated: 0, unchanged: 0 })
    expect(result.items.map((item) => [item.kind, item.value, item.outcome])).toEqual([
      ['domain', 'www.example.org', 'created'],
      ['ip', '192.0.2.7', 'created'],
      ['domain', 'dns-only.example', 'created'],
      ['asn', 'AS64500', 'created'],
      ['cidr', '198.51.100.128/25', 'created'],
    ])
    expect(result.items.map((item) => item.id)).toEqual(result.items.map((item) => stored().find((doc) => doc.value === item.value)!._id))
    const byValue = Object.fromEntries(stored().map((doc) => [doc.value, doc]))
    expect(byValue['www.example.org']).toMatchObject({
      blockAddresses: true,
      note: 'mail',
      optOutRequestId: null,
      createdBy: ADMIN_ID,
      updatedBy: null,
      resolution: { state: 'pending', cname: null },
    })
    expect(byValue['192.0.2.7']).toMatchObject({ blockAddresses: true, note: null, resolution: null })
    expect(byValue['dns-only.example']).toMatchObject({ blockAddresses: false })
    expect(byValue.AS64500).toMatchObject({ resolution: { state: 'pending' } })
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toMatchObject([{ params: { full: false } }])
  })

  it('takes the entries of an export file as they are and changes nothing on a second import', async () => {
    await store.optOuts.insertMany([
      optOutDoc({ kind: 'domain', value: 'example.org', note: 'mail of the NOC', optOutRequestId: REQUEST_ID }),
      optOutDoc({ kind: 'domain', value: 'cdn.example', blockAddresses: false }),
      optOutDoc({ kind: 'cidr', value: '192.0.2.0/24' }),
    ])
    const file = await exportOptOuts()
    resetStore(store)

    const first = await importList({ optOuts: file.optOuts })
    expect(first).toMatchObject({ created: 3, updated: 0, unchanged: 0 })
    expect((await exportOptOuts()).optOuts.map(({ kind, value, blockAddresses, note }) => ({ kind, value, blockAddresses, note }))).toEqual(
      file.optOuts.map(({ kind, value, blockAddresses, note }) => ({ kind, value, blockAddresses, note })),
    )
    // provenance is this master's: the importing admin, now, no request
    expect(stored().every((doc) => doc.createdBy === ADMIN_ID && doc.optOutRequestId === null && doc.createdAt > T0)).toBe(true)

    const second = await importList({ optOuts: file.optOuts })
    expect(second).toMatchObject({ created: 0, updated: 0, unchanged: 3 })
    expect(second.items.map((item) => item.id)).toEqual(first.items.map((item) => item.id))
    // a repeated import records the change again (the retry of one whose record failed)
    expect(entriesRev()).toBe(2)
  })

  it('merges entries with the same target: address blocking if one asks for it, the first note', async () => {
    const result = await importList({
      optOuts: [
        { value: 'Example.org', blockAddresses: false },
        { value: '192.0.2.1' },
        { value: 'example.org.', note: 'first note' },
        { value: 'https://example.org/', blockAddresses: false, note: 'second note' },
      ],
    })
    expect(result.items.map((item) => [item.value, item.outcome])).toEqual([
      ['example.org', 'created'],
      ['192.0.2.1', 'created'],
    ])
    expect(stored()).toHaveLength(2)
    expect(stored().find((doc) => doc.value === 'example.org')).toMatchObject({ blockAddresses: true, note: 'first note' })
  })

  it('only adds: starts address blocking and fills missing notes, never weakens, overwrites or deletes', async () => {
    const dnsOnly = optOutDoc({ kind: 'domain', value: 'dns-only.example', blockAddresses: false })
    const noted = optOutDoc({ kind: 'domain', value: 'noted.example', blockAddresses: true, note: 'kept' })
    const blocking = optOutDoc({ kind: 'domain', value: 'blocking.example' })
    const bare = optOutDoc({ kind: 'cidr', value: '192.0.2.0/24' })
    const absent = optOutDoc({ kind: 'ip', value: '203.0.113.9' })
    await store.optOuts.insertMany([dnsOnly, noted, blocking, bare, absent])

    const result = await importList({
      optOuts: [
        { value: 'dns-only.example' },
        { value: 'noted.example', note: 'replacement' },
        { value: 'blocking.example', blockAddresses: false },
        { value: '192.0.2.0/24', note: 'from the file' },
      ],
    })
    expect(result.items.map((item) => [item.id, item.outcome])).toEqual([
      [dnsOnly._id, 'updated'],
      [noted._id, 'unchanged'],
      [blocking._id, 'unchanged'],
      [bare._id, 'updated'],
    ])
    expect(result).toMatchObject({ created: 0, updated: 2, unchanged: 2 })
    expect(stored().map((doc) => [doc.value, doc.blockAddresses, doc.note, doc.updatedBy])).toEqual([
      ['dns-only.example', true, null, ADMIN_ID],
      ['noted.example', true, 'kept', null],
      ['blocking.example', true, null, null],
      ['192.0.2.0/24', true, 'from the file', ADMIN_ID],
      ['203.0.113.9', true, null, null],
    ])
    expect(entriesRev()).toBe(1)
  })

  it('refuses the whole import when a target covers a master host, naming the first entry of the target', async () => {
    const error = await expectApiError(
      importList({
        optOuts: [{ value: 'ok.example' }, { value: 'example.com', blockAddresses: false }, { value: 'EXAMPLE.com' }, { value: '198.51.100.0/24' }],
      }),
      'validationFailed',
    )
    expect(issuesOf(error)).toEqual([
      'optOuts.1.value: covers a host of this master (scantor.example.com)',
      'optOuts.3.value: covers a host of this master (scantor.example.com)',
    ])
    expect(error.details).toMatchObject({ issueCount: 2 })
    expect(stored()).toEqual([])
    expect(entriesRev()).toBe(0)
    expect(refreshJobs()).toEqual([])
  })

  it('returns at most 100 issues with the count of all of them', async () => {
    const addresses = Array.from({ length: 150 }, (_, i) => `203.0.113.${i}`)
    setMasterHostLookupForTesting(async (host) => (host === 'scantor.example.com' ? addresses : []))
    const error = await expectApiError(importList({ optOuts: addresses.map((value) => ({ value })) }), 'validationFailed')
    expect(issuesOf(error)).toHaveLength(100)
    expect(issuesOf(error)[99]).toBe('optOuts.99.value: covers a host of this master (scantor.example.com)')
    expect(error.details).toMatchObject({ issueCount: 150 })
    expect(stored()).toEqual([])
  })

  it('keeps the list within the aggregate caps, whatever confirm says', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8', '14.0.0.0/8'] }))
    const error = await expectApiError(importList({ optOuts: [{ value: 'ok.example' }, { value: '192.0.2.0/24' }], confirm: true }), 'validationFailed')
    expect(issuesOf(error)).toEqual(['optOuts.1.value: the opt-out list would cover 67109120 IPv4 addresses (at most 67108864)'])
    expect(stored()).toEqual([])
  })

  it('names the entry that crosses a cap at the end of a full import without a check per entry', async () => {
    // Every check of a cap parses the whole list: a walk entry by entry took tens of seconds of the one Node process.
    const refused = async (body: unknown) => {
      const start = performance.now()
      const error = await expectApiError(importList(body), 'validationFailed')
      return { issues: issuesOf(error), ms: performance.now() - start }
    }
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8'] }))
    const addresses = Array.from({ length: OPT_OUT_IMPORT_MAX_ENTRIES - 1 }, (_, i) => ({ value: `20.0.${i >> 8}.${i & 255}` }))
    const beyondAddresses = await refused({ optOuts: [...addresses, { value: '14.0.0.0/8' }], confirm: true })
    expect(beyondAddresses.issues).toEqual([`optOuts.9999.value: the opt-out list would cover ${4 * 2 ** 24 + 9_999} IPv4 addresses (at most 67108864)`])
    expect(beyondAddresses.ms).toBeLessThan(CAP_SEARCH_BUDGET_MS)

    await store.optOuts.insertOne(optOutDoc({ kind: 'domain', value: 'existing.example' }))
    const domains = Array.from({ length: OPT_OUT_IMPORT_MAX_ENTRIES }, (_, i) => ({ value: `d${i}.example`, blockAddresses: false }))
    const beyondDomains = await refused({ optOuts: domains })
    expect(beyondDomains.issues).toEqual(['optOuts.9999.value: the blocklist would hold 10001 domains (at most 10000)'])
    expect(beyondDomains.ms).toBeLessThan(CAP_SEARCH_BUDGET_MS)
    expect(stored()).toHaveLength(1)
  })

  it('needs confirm for broad new coverage only: AS numbers, more than 65 536 IPv4 addresses, short IPv6 ranges', async () => {
    const optOuts = [{ value: 'AS64496' }, { value: '203.0.0.0/15' }, { value: '2001:db8::/31' }, { value: 'example.org' }]
    const error = await expectApiError(importList({ optOuts }), 'confirmationRequired')
    expect(error.details).toEqual({ ipv4Addresses: 131_072, ipv6Prefixes: 1, asns: 1 })
    expect(stored()).toEqual([])
    expect(await importList({ optOuts, confirm: true })).toMatchObject({ created: 4 })
    // the same targets again add nothing new
    expect(await importList({ optOuts })).toMatchObject({ unchanged: 4 })
  })

  it('lets a DNS-only domain start blocking addresses without a confirmation and counts nothing for an existing AS number', async () => {
    await store.optOuts.insertOne(optOutDoc({ kind: 'domain', value: 'example.org', blockAddresses: false }))
    await store.optOuts.insertOne(optOutDoc({ kind: 'asn', value: 'AS64500' }))
    // no preview: the domain adds no counted addresses, the existing AS number nothing
    expect(await importList({ optOuts: [{ value: 'example.org' }, { value: 'AS64500' }] })).toMatchObject({ updated: 1, unchanged: 1 })
  })

  it('merges a target that another writer inserted after the import read the list', async () => {
    const find = store.optOuts.find.bind(store.optOuts)
    vi.spyOn(store.optOuts, 'find').mockImplementationOnce((filter, options) => {
      const cursor = find(filter, options)
      return {
        toArray: async () => {
          const docs = await cursor.toArray()
          // another admin creates the target as DNS-only between the read and the write
          await store.optOuts.insertOne(optOutDoc({ kind: 'domain', value: 'race.example', blockAddresses: false }))
          return docs
        },
      } as unknown as ReturnType<typeof find>
    })
    const result = await importList({ optOuts: [{ value: 'race.example' }, { value: 'other.example' }] })
    expect(result.items.map((item) => [item.value, item.outcome])).toEqual([
      ['race.example', 'updated'],
      ['other.example', 'created'],
    ])
    expect(stored()).toHaveLength(2)
    expect(stored().find((doc) => doc.value === 'race.example')).toMatchObject({ blockAddresses: true, updatedBy: ADMIN_ID })
  })

  it('records the change only after the writes; a retry of an import whose writes failed records it', async () => {
    const upsert = store.optOuts.updateOne.bind(store.optOuts)
    let calls = 0
    vi.spyOn(store.optOuts, 'updateOne').mockImplementation(async (filter, update, options) => {
      if (++calls === 2) throw new Error('primary stepped down')
      return upsert(filter, update, options)
    })
    const optOuts = [{ value: 'a.example' }, { value: 'b.example' }, { value: 'c.example' }]
    await expect(importList({ optOuts })).rejects.toThrow('primary stepped down')
    expect(entriesRev()).toBe(0)
    expect(stored().length).toBeLessThan(3)

    const retry = await importList({ optOuts })
    expect(retry.created + retry.unchanged).toBe(3)
    expect(stored()).toHaveLength(3)
    expect(entriesRev()).toBe(1)
    expect(refreshJobs()).toHaveLength(1)
  })
})

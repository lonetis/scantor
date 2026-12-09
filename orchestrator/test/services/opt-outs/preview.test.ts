import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OptOutResolutionFailure } from '../../../server/services/opt-outs/sources'
import type { AsnSource, OptOutDns } from '../../../server/services/opt-outs/sources'
import type { OptOutRequestDoc } from '../../../server/types/documents'
import { collectionsOf, config, createStore, optOutDoc, preview, requestDoc, resetStore, resolution, T0 } from './helpers'

// The optOutPreview job (docs/api.md tag opt-outs): previews of the targets of pending opt-out requests within a budget
// per run (domain lookups, AS number lookups, time), with lookups deduplicated, an opt-out's resolution reused, no
// further RIPEstat call after a 429 and the master host a target covers; targets the budget did not reach keep no
// preview for the next run. An AS number's preview stores counts only, never its prefixes, and the job reads back only
// the kinds, values and preview times of the targets.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const { PREVIEW_PROJECTION, runPreviews } = await import('../../../server/services/opt-outs/preview')
const { setMasterHostLookupForTesting } = await import('../../../server/services/opt-outs/validate')
const { toApiOptOutRequest } = await import('../../../server/services/opt-outs/mappers')

const calls = { dns: [] as string[], asn: [] as number[] }
let asnAnswers: Record<number, string[] | OptOutResolutionFailure | 'hang'> = {}
let dnsAnswers: Record<string, string[]> = {}

const dns: OptOutDns = {
  resolve4: async (name) => {
    calls.dns.push(name)
    return (dnsAnswers[name] ?? []).filter((address) => !address.includes(':'))
  },
  resolve6: async (name) => (dnsAnswers[name] ?? []).filter((address) => address.includes(':')),
  resolveCname: async () => null,
}
const asn: AsnSource = {
  announcedPrefixes: async (number, signal) => {
    calls.asn.push(number)
    const answer = asnAnswers[number]
    if (answer === 'hang') {
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    if (answer instanceof OptOutResolutionFailure) throw answer
    return answer ?? []
  },
}

const budget = (domainLookups = 256, asnLookups = 16, timeMs = 60_000) => ({ domainLookups, asnLookups, timeMs })
const run = (options: { budget?: ReturnType<typeof budget>; signal?: AbortSignal } = {}) =>
  runPreviews({ sources: { dns, asn }, signal: options.signal ?? new AbortController().signal, budget: options.budget })

function targetsOf(id: string): OptOutRequestDoc['targets'] {
  return (store.optOutRequests.docs.find((doc) => doc._id === id) as unknown as OptOutRequestDoc).targets
}

beforeEach(() => {
  resetStore(store)
  calls.dns = []
  calls.asn = []
  asnAnswers = {}
  dnsAnswers = {}
  setMasterHostLookupForTesting(async (host) => (host === 'scantor.example.com' ? ['198.51.100.10'] : []))
})

afterEach(() => {
  setMasterHostLookupForTesting(null)
  vi.restoreAllMocks()
})

describe('runPreviews', () => {
  it('previews every kind: domain addresses, AS prefixes, range sizes and the master host a target covers', async () => {
    dnsAnswers = { 'example.org': ['192.0.2.10', '2001:db8::10'], 'cdn.example': ['198.51.100.10'] }
    asnAnswers = { 64500: ['203.0.113.0/24', '203.0.113.0/25', '2001:db8:1::/48', '2a00::/31', '2a06::/32', '2a06:1::/32'] }
    await store.optOutRequests.insertOne(
      requestDoc({
        targets: [
          { kind: 'domain', value: 'example.org' },
          { kind: 'asn', value: 'AS64500' },
          { kind: 'cidr', value: '198.51.100.0/24' },
          { kind: 'cidr', value: '2001:db8::/32' },
          { kind: 'ip', value: '192.0.2.1' },
          { kind: 'domain', value: 'cdn.example' },
          { kind: 'domain', value: 'example.com' },
        ],
      }),
    )
    expect(await run()).toEqual({ previewed: 7 })
    const [domain, asnTarget, range, v6, ip, cdn, master] = targetsOf(requestDoc()._id)
    expect(domain!.preview).toMatchObject({
      addresses: ['192.0.2.10', '2001:db8::10'],
      ipv4Addresses: 1,
      prefixCount: null,
      cname: null,
      masterHost: null,
      error: null,
    })
    expect(domain!.preview!.at).toBeInstanceOf(Date)
    expect(asnTarget!.preview).toMatchObject({
      prefixCount: 6,
      ipv4Addresses: 256,
      // 2a00::/31 itself, and 2a06::/32 + 2a06:1::/32 aggregated into 2a06::/31
      shortIpv6Prefixes: 2,
      masterHost: null,
    })
    // counts only: the prefixes of an AS number are never stored per request
    expect(asnTarget!.preview).not.toHaveProperty('prefixes')
    expect(range!.preview).toMatchObject({ addresses: null, ipv4Addresses: 256, masterHost: 'scantor.example.com' })
    expect(v6!.preview).toMatchObject({ ipv4Addresses: null, masterHost: null })
    expect(ip!.preview).toMatchObject({ ipv4Addresses: 1 })
    expect(cdn!.preview).toMatchObject({ addresses: ['198.51.100.10'], masterHost: 'scantor.example.com' })
    expect(master!.preview).toMatchObject({ masterHost: 'scantor.example.com' })
    expect(store.optOutRequests.docs[0]).toMatchObject({ updatedAt: expect.any(Date) })
    // the API returns neither prefixes nor the internal short-IPv6 count
    const listed = toApiOptOutRequest(store.optOutRequests.docs[0] as unknown as OptOutRequestDoc, 90, new Map()).targets[1]!.preview
    expect(listed).not.toHaveProperty('prefixes')
    expect(listed).not.toHaveProperty('shortIpv6Prefixes')
    // a second run has nothing to do
    expect(await run()).toEqual({ previewed: 0 })
  })

  it('looks every value up once per run and reuses an opt-out’s successful resolution', async () => {
    dnsAnswers = { 'shared.example': ['192.0.2.5'] }
    await store.optOuts.insertOne(
      optOutDoc({ kind: 'domain', value: 'known.example', resolution: resolution({ addresses: ['192.0.2.77'], ipv4Addresses: 1 }) }),
    )
    await store.optOuts.insertOne(
      optOutDoc({ kind: 'asn', value: 'AS64501', resolution: resolution({ prefixes: ['203.0.113.0/24'], prefixCount: 1, ipv4Addresses: 256 }) }),
    )
    await store.optOutRequests.insertMany([
      requestDoc({
        _id: 'a0000000-0000-4000-8000-000000000001',
        createdAt: T0,
        targets: [
          { kind: 'domain', value: 'shared.example' },
          { kind: 'domain', value: 'known.example' },
        ],
      }),
      requestDoc({
        _id: 'a0000000-0000-4000-8000-000000000002',
        createdAt: new Date(T0.getTime() + 1),
        targets: [
          { kind: 'domain', value: 'shared.example' },
          { kind: 'asn', value: 'AS64501' },
        ],
      }),
    ])
    expect(await run()).toEqual({ previewed: 4 })
    expect(calls).toEqual({ dns: ['shared.example'], asn: [] })
    expect(targetsOf('a0000000-0000-4000-8000-000000000001')[1]!.preview).toMatchObject({ addresses: ['192.0.2.77'], ipv4Addresses: 1 })
    expect(targetsOf('a0000000-0000-4000-8000-000000000002')[1]!.preview).toMatchObject({ prefixCount: 1, ipv4Addresses: 256, shortIpv6Prefixes: 0 })
  })

  it('stops at the lookup budget, oldest requests first; the rest waits for the next run', async () => {
    await store.optOutRequests.insertMany([
      requestDoc({
        _id: 'b0000000-0000-4000-8000-000000000002',
        createdAt: new Date(T0.getTime() + 1),
        targets: [
          { kind: 'domain', value: 'c.example' },
          { kind: 'asn', value: 'AS64502' },
        ],
      }),
      requestDoc({
        _id: 'b0000000-0000-4000-8000-000000000001',
        createdAt: T0,
        targets: [
          { kind: 'domain', value: 'a.example' },
          { kind: 'domain', value: 'b.example' },
          { kind: 'asn', value: 'AS64501' },
        ],
      }),
    ])
    expect(await run({ budget: budget(2, 1) })).toEqual({ previewed: 3 })
    expect(calls).toEqual({ dns: ['a.example', 'b.example'], asn: [64501] })
    expect(targetsOf('b0000000-0000-4000-8000-000000000002').map((target) => target.preview ?? null)).toEqual([null, null])
    expect(await run({ budget: budget(2, 1) })).toEqual({ previewed: 2 })
  })

  it('makes no RIPEstat call after the first 429 and keeps those targets without preview', async () => {
    asnAnswers = { 64501: new OptOutResolutionFailure('asnRateLimited'), 64503: new OptOutResolutionFailure('asnHttpError') }
    await store.optOutRequests.insertOne(
      requestDoc({
        targets: [
          { kind: 'asn', value: 'AS64501' },
          { kind: 'asn', value: 'AS64502' },
          { kind: 'domain', value: 'a.example' },
        ],
      }),
    )
    expect(await run()).toEqual({ previewed: 1 })
    expect(calls.asn).toEqual([64501])
    expect(targetsOf(requestDoc()._id).map((target) => target.preview === undefined)).toEqual([true, true, false])

    resetStore(store)
    calls.asn = []
    await store.optOutRequests.insertOne(requestDoc({ targets: [{ kind: 'asn', value: 'AS64503' }] }))
    await run()
    expect(targetsOf(requestDoc()._id)[0]!.preview).toMatchObject({ error: 'asnHttpError', prefixCount: null, shortIpv6Prefixes: null })
  })

  it('stops at its time budget and leaves the rest for the next run', async () => {
    asnAnswers = { 64501: 'hang' }
    await store.optOutRequests.insertOne(
      requestDoc({
        targets: [
          { kind: 'ip', value: '192.0.2.1' },
          { kind: 'asn', value: 'AS64501' },
          { kind: 'ip', value: '192.0.2.2' },
        ],
      }),
    )
    expect(await run({ budget: budget(256, 16, 30) })).toEqual({ previewed: 1 })
    expect(targetsOf(requestDoc()._id).map((target) => target.preview === undefined)).toEqual([false, true, true])
  })

  it('finds the master host an AS number covers from its prefixes, which only the run holds', async () => {
    asnAnswers = { 64500: ['198.51.100.0/24'] }
    await store.optOutRequests.insertOne(requestDoc({ targets: [{ kind: 'asn', value: 'AS64500' }] }))
    await run()
    expect(targetsOf(requestDoc()._id)[0]!.preview).toMatchObject({ prefixCount: 1, masterHost: 'scantor.example.com' })
  })

  it('reads back only the kinds, values and preview times of the targets', async () => {
    const big = Array.from({ length: 64 }, (_, i) => `192.0.2.${i}`)
    await store.optOutRequests.insertOne(
      requestDoc({
        targets: [
          { kind: 'domain', value: 'big.example', preview: { ...preview(), addresses: big, ipv4Addresses: 64, cname: ['edge.cdn.example.net'] } },
          { kind: 'ip', value: '192.0.2.1' },
        ],
      }),
    )
    const find = store.optOutRequests.find.bind(store.optOutRequests)
    const loaded: unknown[] = []
    vi.spyOn(store.optOutRequests, 'find').mockImplementation((filter, options) => {
      const cursor = find(filter, options)
      const toArray = cursor.toArray.bind(cursor)
      cursor.toArray = async () => {
        const docs = await toArray()
        loaded.push(...docs)
        return docs
      }
      return cursor
    })
    expect(await run()).toEqual({ previewed: 1 })
    expect(store.optOutRequests.find).toHaveBeenCalledWith(expect.anything(), { projection: PREVIEW_PROJECTION })
    expect(loaded).toEqual([
      {
        _id: requestDoc()._id,
        createdAt: T0,
        targets: [
          { kind: 'domain', value: 'big.example', preview: { at: T0 } },
          { kind: 'ip', value: '192.0.2.1' },
        ],
      },
    ])
    // the stored preview is untouched, the new one written
    expect(targetsOf(requestDoc()._id).map((target) => target.preview?.addresses?.length ?? target.preview?.ipv4Addresses)).toEqual([64, 1])
  })

  it('previews only pending requests and passes the job’s stop on', async () => {
    await store.optOutRequests.insertOne(requestDoc({ state: 'rejected', decidedAt: T0, targets: [{ kind: 'domain', value: 'a.example' }] }))
    expect(await run()).toEqual({ previewed: 0 })
    expect(calls.dns).toEqual([])

    await store.optOutRequests.insertOne(requestDoc({ _id: 'd0000000-0000-4000-8000-000000000001', targets: [{ kind: 'domain', value: 'a.example' }] }))
    const controller = new AbortController()
    controller.abort(new Error('stopped'))
    await expect(run({ signal: controller.signal })).rejects.toThrow('stopped')
  })
})

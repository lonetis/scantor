import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DomainLookup } from '../../../server/services/opt-outs/sources'
import type { JobDoc, OptOutBlocklistDoc, OptOutDoc, OptOutRequestDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import type { JobContext } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import { blocklistDoc, collectionsOf, config, createStore, optOutDoc, requestDoc, resetStore, resolution, T0 } from './helpers'

// The optOutRefresh job (docs/api.md tag opt-outs): resolves domains per address family and AS numbers, never shrinks
// the list on one observation (a failure keeps a family, an empty answer over data waits 20 h for domains and 1 h for
// AS numbers), records changedAt only when the kept data changed, compiles, records exclusions (resolution.excluded,
// apart from the failure codes of resolution.error) and compile errors, and wakes the nodes only when the blocklist
// changed. It never computes previews.

const store = createStore()
const notified = vi.fn(async () => undefined)
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))
vi.mock('../../../server/services/nodes/assignments', () => ({ notifyAllAssignmentsChanged: () => notified() }))

const { nextAsnResolution, nextDomainResolution, optOutRefreshJobKind, compileAndStore } = await import('../../../server/services/opt-outs/refresh')
const { setOptOutSourcesForTesting } = await import('../../../server/services/opt-outs/sources')
const { setMasterHostLookupForTesting } = await import('../../../server/services/opt-outs/validate')
const { JobDeferredError } = await import('../../../server/utils/jobs')

const HOUR = 3_600_000
const later = (ms: number) => new Date(T0.getTime() + ms)

function lookup(v4: string[] | 'timeout' | 'failed', v6: string[] | 'timeout' | 'failed' = [], cname: string[] | null = null): DomainLookup {
  const family = (answer: string[] | 'timeout' | 'failed') =>
    answer === 'timeout'
      ? ({ ok: false, error: 'dnsTimeout' } as const)
      : answer === 'failed'
        ? ({ ok: false, error: 'dnsFailed' } as const)
        : ({ ok: true, addresses: answer } as const)
  return { v4: family(v4), v6: family(v6), cname }
}

describe('nextDomainResolution', () => {
  it('records the first answer as a change, NXDOMAIN included', () => {
    expect(nextDomainResolution(null, lookup(['192.0.2.1'], ['2001:db8::1']), T0)).toEqual({
      state: 'resolved',
      at: T0,
      addresses: ['192.0.2.1', '2001:db8::1'],
      prefixes: null,
      prefixCount: null,
      ipv4Addresses: 1,
      changedAt: T0,
      cname: null,
      emptySince: { v4: null, v6: null },
      error: null,
      excluded: null,
    })
    expect(nextDomainResolution(null, lookup([]), T0)).toMatchObject({ state: 'resolved', addresses: [], ipv4Addresses: 0, changedAt: T0 })
  })

  it('knows nothing before the first answer of either family', () => {
    expect(nextDomainResolution(null, lookup('failed', 'timeout'), T0)).toMatchObject({
      state: 'failed',
      addresses: null,
      ipv4Addresses: null,
      changedAt: null,
      error: 'dnsTimeout',
    })
  })

  it('keeps the addresses of a family whose query failed', () => {
    const previous = resolution({ addresses: ['192.0.2.1', '2001:db8::1'], ipv4Addresses: 1, changedAt: T0 })
    const next = nextDomainResolution(previous, lookup(['192.0.2.2'], 'failed'), later(HOUR))
    expect(next).toMatchObject({ state: 'failed', error: 'dnsFailed', addresses: ['192.0.2.2', '2001:db8::1'], ipv4Addresses: 1, changedAt: later(HOUR) })
  })

  it('accepts an empty answer over addresses only after it persisted 20 hours', () => {
    const previous = resolution({ addresses: ['192.0.2.1', '2001:db8::1'], ipv4Addresses: 1, changedAt: T0 })
    const first = nextDomainResolution(previous, lookup([], ['2001:db8::1']), later(HOUR))
    expect(first).toMatchObject({ state: 'resolved', addresses: ['192.0.2.1', '2001:db8::1'], changedAt: T0, emptySince: { v4: later(HOUR), v6: null } })
    const still = nextDomainResolution(first, lookup([], ['2001:db8::1']), later(20 * HOUR))
    expect(still).toMatchObject({ addresses: ['192.0.2.1', '2001:db8::1'], emptySince: { v4: later(HOUR), v6: null } })
    const accepted = nextDomainResolution(still, lookup([], ['2001:db8::1']), later(21 * HOUR))
    expect(accepted).toMatchObject({ addresses: ['2001:db8::1'], ipv4Addresses: 0, changedAt: later(21 * HOUR), emptySince: { v4: null, v6: null } })
    // an answer with addresses ends the wait
    const back = nextDomainResolution(first, lookup(['192.0.2.1'], ['2001:db8::1']), later(2 * HOUR))
    expect(back).toMatchObject({ addresses: ['192.0.2.1', '2001:db8::1'], changedAt: T0, emptySince: { v4: null, v6: null } })
  })

  it('changes changedAt only when the kept addresses differ as a set, and records the CNAME chain', () => {
    const previous = resolution({ addresses: ['192.0.2.1', '192.0.2.2'], ipv4Addresses: 2, changedAt: T0 })
    expect(nextDomainResolution(previous, lookup(['192.0.2.2', '192.0.2.1']), later(HOUR)).changedAt).toEqual(T0)
    const moved = nextDomainResolution(previous, lookup(['192.0.2.3'], [], ['edge.cdn.example.net']), later(HOUR))
    expect(moved).toMatchObject({ addresses: ['192.0.2.3'], changedAt: later(HOUR), cname: ['edge.cdn.example.net'] })
  })
})

describe('nextAsnResolution', () => {
  const previous = resolution({ prefixes: ['192.0.2.0/24', '198.51.100.0/24'], prefixCount: 2, ipv4Addresses: 512, changedAt: T0 })

  it('keeps the prefixes on a failure and replaces them with a new answer', () => {
    expect(nextAsnResolution(previous, { ok: false, error: 'asnRateLimited' }, later(HOUR))).toMatchObject({
      state: 'failed',
      error: 'asnRateLimited',
      prefixes: previous.prefixes,
      prefixCount: 2,
      changedAt: T0,
    })
    expect(nextAsnResolution(null, { ok: false, error: 'asnTimeout' }, T0)).toMatchObject({
      state: 'failed',
      prefixes: null,
      prefixCount: null,
      ipv4Addresses: null,
    })
    expect(nextAsnResolution(previous, { ok: true, prefixes: ['203.0.113.0/24', '203.0.113.0/25'] }, later(HOUR))).toMatchObject({
      state: 'resolved',
      error: null,
      prefixes: ['203.0.113.0/24', '203.0.113.0/25'],
      prefixCount: 2,
      // overlapping announcements count once
      ipv4Addresses: 256,
      changedAt: later(HOUR),
    })
  })

  it('keeps the exclusion of the last compile, which decides it again, and never reports it as an error', () => {
    const excluded = { ...previous, excluded: 'tooManyPrefixes' as const }
    expect(nextAsnResolution(excluded, { ok: true, prefixes: ['203.0.113.0/24'] }, later(HOUR))).toMatchObject({ error: null, excluded: 'tooManyPrefixes' })
    expect(nextAsnResolution(excluded, { ok: false, error: 'asnTooManyPrefixes' }, later(HOUR))).toMatchObject({
      state: 'failed',
      error: 'asnTooManyPrefixes',
      excluded: 'tooManyPrefixes',
    })
    expect(nextDomainResolution(resolution({ excluded: 'tooManyAddresses' }), lookup(['192.0.2.1']), later(HOUR)).excluded).toBe('tooManyAddresses')
  })

  it('accepts an empty answer over prefixes only after an hour', () => {
    const first = nextAsnResolution(previous, { ok: true, prefixes: [] }, later(HOUR))
    expect(first).toMatchObject({ prefixes: previous.prefixes, emptySince: { v4: later(HOUR), v6: later(HOUR) }, changedAt: T0 })
    expect(nextAsnResolution(first, { ok: true, prefixes: [] }, later(HOUR + 59 * 60_000)).prefixes).toEqual(previous.prefixes)
    expect(nextAsnResolution(first, { ok: true, prefixes: [] }, later(2 * HOUR))).toMatchObject({
      prefixes: [],
      prefixCount: 0,
      emptySince: { v4: null, v6: null },
    })
  })
})

// ── the job ────────────────────────────────────────────────────────────────

interface FakeSources {
  domains: Record<string, DomainLookup>
  asns: Record<string, string[]>
  dnsCalls: string[]
  asnCalls: number[]
}
const sources: FakeSources = { domains: {}, asns: {}, dnsCalls: [], asnCalls: [] }

function job(full: boolean): JobDoc {
  return { _id: 'j', kind: 'optOutRefresh', params: { full }, cursor: {}, subject: { kind: 'optOut', id: 'refresh' } } as unknown as JobDoc
}

function context(signal = new AbortController().signal): JobContext {
  return { job: job(true), log: useLogger('test'), config: {} as Config, signal, saveCursor: async () => undefined, setProgress: async () => undefined }
}

const run = (full: boolean, signal?: AbortSignal) => optOutRefreshJobKind.handler(job(full), context(signal))
const meta = () => store.blocklistMeta.docs[0] as unknown as OptOutBlocklistDoc
const optOuts = () => store.optOuts.docs as unknown as OptOutDoc[]

beforeEach(() => {
  resetStore(store)
  notified.mockClear()
  sources.domains = {}
  sources.asns = {}
  sources.dnsCalls = []
  sources.asnCalls = []
  setMasterHostLookupForTesting(async (host) => (host === 'scantor.example.com' ? ['192.0.2.200'] : []))
  setOptOutSourcesForTesting({
    dns: {
      resolve4: async (name) => {
        sources.dnsCalls.push(name)
        const answer = sources.domains[name]?.v4
        if (answer && !answer.ok) throw Object.assign(new Error('x'), { code: answer.error === 'dnsTimeout' ? 'ETIMEOUT' : 'ESERVFAIL' })
        return answer?.addresses ?? []
      },
      resolve6: async (name) => {
        const answer = sources.domains[name]?.v6
        if (answer && !answer.ok) throw Object.assign(new Error('x'), { code: 'ESERVFAIL' })
        return answer?.addresses ?? []
      },
      resolveCname: async () => null,
    },
    asn: {
      announcedPrefixes: async (asn) => {
        sources.asnCalls.push(asn)
        return sources.asns[asn] ?? []
      },
    },
  })
})

afterEach(() => {
  setOptOutSourcesForTesting(null)
  setMasterHostLookupForTesting(null)
  vi.restoreAllMocks()
})

describe('optOutRefresh', () => {
  it('resolves every domain and AS number, compiles without the master addresses and wakes the nodes', async () => {
    sources.domains['example.org'] = lookup(['192.0.2.10', '192.0.2.200'], ['2001:db8::10'])
    sources.asns[64500] = ['198.51.100.0/24']
    await store.optOuts.insertMany([
      optOutDoc({ kind: 'domain', value: 'example.org', resolution: resolution({ state: 'pending', at: null, changedAt: null }) }),
      optOutDoc({ kind: 'domain', value: 'dns-only.example', blockAddresses: false, resolution: resolution({ state: 'pending', at: null, changedAt: null }) }),
      optOutDoc({ kind: 'asn', value: 'AS64500', resolution: resolution({ state: 'pending', at: null, changedAt: null }) }),
      optOutDoc({ kind: 'cidr', value: '203.0.113.0/24' }),
    ])
    await run(true)
    expect(store.optOuts.docs[0]).toMatchObject({
      resolution: { state: 'resolved', addresses: ['192.0.2.10', '192.0.2.200', '2001:db8::10'], ipv4Addresses: 2 },
    })
    expect(store.optOuts.docs[2]).toMatchObject({ resolution: { state: 'resolved', prefixes: ['198.51.100.0/24'], prefixCount: 1, ipv4Addresses: 256 } })
    expect(meta()).toMatchObject({
      revision: 1,
      requiredRevision: 1,
      v4: ['192.0.2.10/32', '198.51.100.0/24', '203.0.113.0/24'],
      v6: ['2001:db8::10/128'],
      domains: ['dns-only.example', 'example.org'],
      counts: { optOuts: 4, v4: 3, v6: 1, domains: 2, ipv4Addresses: 513, excluded: 0 },
      error: null,
      entriesRev: 0,
      compiledEntriesRev: 0,
    })
    expect(meta().refreshedAt).toBeInstanceOf(Date)
    expect(meta().compiledAt).toBeInstanceOf(Date)
    expect(notified).toHaveBeenCalledTimes(1)

    // the same answers change nothing: no wake, but the daily refresh is recorded
    const refreshedAt = meta().refreshedAt!
    await new Promise((resolve) => setTimeout(resolve, 2))
    await run(true)
    expect(meta().revision).toBe(1)
    expect(meta().refreshedAt!.getTime()).toBeGreaterThan(refreshedAt.getTime())
    expect(notified).toHaveBeenCalledTimes(1)
  })

  it('without full resolves only pending entries and those that failed more than an hour ago, and never previews', async () => {
    await store.optOuts.insertMany([
      optOutDoc({ kind: 'domain', value: 'pending.example', resolution: resolution({ state: 'pending', at: null }) }),
      optOutDoc({ kind: 'domain', value: 'resolved.example', resolution: resolution({ at: new Date() }) }),
      optOutDoc({
        kind: 'domain',
        value: 'failed-old.example',
        resolution: resolution({ state: 'failed', error: 'dnsFailed', at: new Date(Date.now() - 2 * HOUR) }),
      }),
      optOutDoc({ kind: 'domain', value: 'failed-new.example', resolution: resolution({ state: 'failed', error: 'dnsFailed', at: new Date() }) }),
    ])
    await store.optOutRequests.insertOne(requestDoc())
    await run(false)
    expect(sources.dnsCalls.sort()).toEqual(['failed-old.example', 'pending.example'])
    expect(meta().refreshedAt).toBeNull()
    expect((store.optOutRequests.docs[0] as unknown as OptOutRequestDoc).targets[0]).not.toHaveProperty('preview')
    expect(store.jobs.docs).toEqual([])
  })

  it('records the entries a cap left out and clears the mark once they fit again', async () => {
    sources.asns[64500] = ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8']
    sources.asns[64501] = ['14.0.0.0/8', '15.0.0.0/8']
    const wide = optOutDoc({ kind: 'asn', value: 'AS64500', resolution: resolution({ state: 'pending', at: null }) })
    const narrow = optOutDoc({ kind: 'asn', value: 'AS64501', resolution: resolution({ state: 'pending', at: null }) })
    await store.optOuts.insertMany([wide, narrow])
    await run(true)
    expect(optOuts().map((entry) => [entry.value, entry.resolution?.state, entry.resolution?.error, entry.resolution?.excluded])).toEqual([
      ['AS64500', 'resolved', null, 'tooManyAddresses'],
      ['AS64501', 'resolved', null, null],
    ])
    expect(meta()).toMatchObject({ v4: ['14.0.0.0/7'], counts: { excluded: 1 } })

    await store.optOuts.deleteOne({ _id: narrow._id })
    await compileAndStore({ full: false, log: useLogger('test') })
    expect(store.optOuts.docs[0]).toMatchObject({ resolution: { error: null, excluded: null } })
    expect(meta()).toMatchObject({ v4: ['11.0.0.0/8', '12.0.0.0/7'], counts: { excluded: 0 } })
  })

  it('keeps the failure code of an excluded entry whose refresh failed, and clears its exclusion whatever its state', async () => {
    const failed = optOutDoc({
      kind: 'asn',
      value: 'AS64500',
      resolution: resolution({ state: 'failed', error: 'asnTimeout', prefixes: ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8'], prefixCount: 3 }),
    })
    const narrow = optOutDoc({ kind: 'asn', value: 'AS64501', resolution: resolution({ prefixes: ['14.0.0.0/8', '15.0.0.0/8'], prefixCount: 2 }) })
    await store.optOuts.insertMany([failed, narrow])
    await compileAndStore({ full: false, log: useLogger('test') })
    expect(store.optOuts.docs[0]).toMatchObject({ resolution: { state: 'failed', error: 'asnTimeout', excluded: 'tooManyAddresses' } })

    await store.optOuts.deleteOne({ _id: narrow._id })
    await compileAndStore({ full: false, log: useLogger('test') })
    // compiled again with its kept prefixes, still failed
    expect(store.optOuts.docs[0]).toMatchObject({ resolution: { state: 'failed', error: 'asnTimeout', excluded: null } })
    expect(meta()).toMatchObject({ v4: ['11.0.0.0/8', '12.0.0.0/7'] })
  })

  it('keeps the previous list and records the error when the domain caps fail', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ revision: 3, domains: ['old.example'], entriesRev: 5 }))
    const label = 'l'.repeat(60)
    await store.optOuts.insertMany(
      Array.from({ length: 1500 }, (_, i) => optOutDoc({ kind: 'domain', value: `${label}.${label}.${label}.${i}x.example`, resolution: resolution() })),
    )
    await run(true)
    expect(meta()).toMatchObject({ revision: 3, domains: ['old.example'], compiledEntriesRev: 5, error: { code: 'domainsTooLarge' } })
    expect(meta().refreshedAt).toBeInstanceOf(Date)
    expect(notified).not.toHaveBeenCalled()
  })

  it('defers when another compile changed the blocklist meanwhile', async () => {
    await store.optOuts.insertOne(optOutDoc({ kind: 'cidr', value: '203.0.113.0/24' }))
    const find = store.optOuts.find.bind(store.optOuts)
    vi.spyOn(store.optOuts, 'find').mockImplementation((filter, options) => {
      // the entries are loaded after the compile read the revision
      if (options?.projection && 'blockAddresses' in options.projection) store.blocklistMeta.docs[0]!.revision = 9
      return find(filter, options)
    })
    await expect(compileAndStore({ full: false, log: useLogger('test') })).rejects.toBeInstanceOf(JobDeferredError)
    expect(notified).not.toHaveBeenCalled()
  })

  it('stops when the job is stopped', async () => {
    await store.optOuts.insertOne(optOutDoc({ kind: 'domain', value: 'a.example', resolution: resolution({ state: 'pending', at: null }) }))
    const controller = new AbortController()
    controller.abort(new Error('stopped'))
    await expect(run(true, controller.signal)).rejects.toThrow('stopped')
    expect(store.blocklistMeta.docs[0]).toMatchObject({ compiledAt: null })
  })
})

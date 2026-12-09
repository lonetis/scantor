import { beforeEach, describe, expect, it, vi } from 'vitest'
import { blocklistDoc, collectionsOf, config, createStore, optOutDoc, resetStore, resolution } from './helpers'

// checkOptOut (docs/api.md tag opt-outs): addresses and ranges against the compiled blocklist with the opt-outs whose
// effective ranges overlap them (DNS-only domains and entries the compile excluded have none; a failed resolution keeps
// contributing its kept data, as in the compile), domains against the domain opt-outs, AS numbers by value.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const { checkOptOut } = await import('../../../server/services/opt-outs/check')

const range = optOutDoc({ kind: 'cidr', value: '192.0.2.0/24' })
const address = optOutDoc({ kind: 'ip', value: '198.51.100.7' })
const domain = optOutDoc({ kind: 'domain', value: 'example.org', resolution: resolution({ addresses: ['192.0.2.10', '2001:db8::10'], ipv4Addresses: 1 }) })
const dnsOnly = optOutDoc({
  kind: 'domain',
  value: 'cdn.example',
  blockAddresses: false,
  resolution: resolution({ addresses: ['192.0.2.10'], ipv4Addresses: 1 }),
})
const asn = optOutDoc({ kind: 'asn', value: 'AS64500', resolution: resolution({ prefixes: ['198.51.100.0/25'], prefixCount: 1 }) })
const excluded = optOutDoc({
  kind: 'asn',
  value: 'AS64501',
  resolution: resolution({ prefixes: ['192.0.2.0/23'], prefixCount: 1, excluded: 'tooManyAddresses' }),
})
/** A failed refresh that the compile also excluded: neither contributes, whatever the failure. */
const failedExcluded = optOutDoc({
  kind: 'asn',
  value: 'AS64502',
  resolution: resolution({ state: 'failed', error: 'asnTimeout', prefixes: ['192.0.2.0/24'], prefixCount: 1, excluded: 'tooManyPrefixes' }),
})
/** RIPEstat announced too many prefixes: a failure that keeps the previous prefixes compiled. */
const failedKept = optOutDoc({
  kind: 'asn',
  value: 'AS64503',
  resolution: resolution({ state: 'failed', error: 'asnTooManyPrefixes', prefixes: ['203.0.113.0/24'], prefixCount: 1 }),
})

beforeEach(async () => {
  resetStore(store)
  await store.optOuts.insertMany([range, address, domain, dnsOnly, asn, excluded, failedExcluded, failedKept])
  await store.blocklistMeta.insertOne(
    blocklistDoc({
      revision: 7,
      v4: ['192.0.2.0/24', '198.51.100.0/25', '203.0.113.0/24'],
      v6: ['2001:db8::10/128'],
      domains: ['cdn.example', 'example.org'],
    }),
  )
})

describe('checkOptOut', () => {
  it('matches an address against the compiled list and the effective ranges', async () => {
    expect(await checkOptOut({ kind: 'ip', value: '192.0.2.10' })).toEqual({
      target: { kind: 'ip', value: '192.0.2.10' },
      covered: true,
      matches: [
        { optOutId: range._id, kind: 'cidr', value: '192.0.2.0/24', via: 'prefix' },
        { optOutId: domain._id, kind: 'domain', value: 'example.org', via: 'domainAddress' },
      ],
      blocklistRevision: 7,
    })
    expect(await checkOptOut({ kind: 'ip', value: '198.51.100.7' })).toMatchObject({
      covered: true,
      matches: [
        { optOutId: address._id, via: 'address' },
        { optOutId: asn._id, via: 'asnPrefix' },
      ],
    })
    expect(await checkOptOut({ kind: 'ip', value: '198.51.100.200' })).toMatchObject({ covered: false, matches: [] })
    expect(await checkOptOut({ kind: 'ip', value: '2001:db8::10' })).toMatchObject({ covered: true, matches: [{ optOutId: domain._id }] })
  })

  it('matches like the compile: an excluded entry never, a failed one with its kept data', async () => {
    // 192.0.2.200 lies in the prefixes of both excluded AS numbers (one of them failed): neither is listed
    const inExcluded = await checkOptOut({ kind: 'ip', value: '192.0.2.200' })
    expect(inExcluded.matches.map((match) => match.optOutId)).toEqual([range._id])
    expect(await checkOptOut({ kind: 'ip', value: '203.0.113.1' })).toMatchObject({
      covered: true,
      matches: [{ optOutId: failedKept._id, value: 'AS64503', via: 'asnPrefix' }],
    })
  })

  it('covers a range only when the compiled list holds all of it', async () => {
    expect(await checkOptOut({ kind: 'cidr', value: '192.0.2.0/25' })).toMatchObject({ covered: true })
    const wider = await checkOptOut({ kind: 'cidr', value: '198.51.100.0/24' })
    expect(wider).toMatchObject({ covered: false })
    expect(wider.matches.map((match) => match.via)).toEqual(['address', 'asnPrefix'])
  })

  it('refuses a domain and its subdomains through the domain opt-outs, DNS-only ones included', async () => {
    expect(await checkOptOut({ kind: 'domain', value: 'www.example.org' })).toEqual({
      target: { kind: 'domain', value: 'www.example.org' },
      covered: true,
      matches: [{ optOutId: domain._id, kind: 'domain', value: 'example.org', via: 'domain' }],
      blocklistRevision: 7,
    })
    expect(await checkOptOut({ kind: 'domain', value: 'cdn.example' })).toMatchObject({ covered: true, matches: [{ optOutId: dnsOnly._id }] })
    expect(await checkOptOut({ kind: 'domain', value: 'other.example' })).toMatchObject({ covered: false, matches: [] })
  })

  it('finds an AS number by value', async () => {
    expect(await checkOptOut({ kind: 'asn', value: 'AS64500' })).toMatchObject({ covered: true, matches: [{ optOutId: asn._id, via: 'asn' }] })
    expect(await checkOptOut({ kind: 'asn', value: 'AS64496' })).toMatchObject({ covered: false, matches: [] })
  })

  it('reports revision 0 before the first compile', async () => {
    store.blocklistMeta.docs.splice(0)
    expect(await checkOptOut({ kind: 'ip', value: '192.0.2.10' })).toMatchObject({ covered: false, blocklistRevision: 0 })
  })
})

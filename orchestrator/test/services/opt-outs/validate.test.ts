import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { blocklistDoc, collectionsOf, config, createStore, optOutDoc, resetStore } from './helpers'

// Checks of the admin channels (server/services/opt-outs/validate.ts): the master hosts and their addresses (cached,
// a failed lookup keeps the last ones), conflicts by name and address, and the aggregate and domain caps with the first
// item that crosses them (AS numbers by the counts of their previews). The coverage that needs a confirmation is
// shared with the UI (test/shared/opt-out-targets.test.ts).

const store = createStore()
const settings = { ...config }
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => settings }))

const { capIssues, masterHostAddresses, masterHostConflict, masterHostInRanges, masterHosts, setMasterHostLookupForTesting } =
  await import('../../../server/services/opt-outs/validate')

let addresses: Record<string, string[] | Error> = {}
const lookups: string[] = []

beforeEach(() => {
  resetStore(store)
  Object.assign(settings, config)
  addresses = { 'scantor.example.com': ['198.51.100.10', '::ffff:198.51.100.11'], 'editor.scantor.example.com': ['2001:db8:e::1'] }
  lookups.length = 0
  setMasterHostLookupForTesting(async (host) => {
    lookups.push(host)
    const answer = addresses[host]
    if (answer instanceof Error) throw answer
    return answer ?? []
  })
})

afterEach(() => {
  setMasterHostLookupForTesting(null)
  vi.useRealTimers()
})

describe('masterHosts', () => {
  it('names every endpoint host once, the internal one only when it is a DNS name', () => {
    expect(masterHosts(config)).toEqual([
      'scantor.example.com',
      'editor.scantor.example.com',
      'disclaimer.scantor.example.com',
      's3.scantor.example.com',
      'amqp.scantor.example.com',
      'registry.scantor.example.com',
    ])
    expect(
      masterHosts({ ...config, tunnelUrl: 'https://dash.example.net', internalUrl: 'http://orchestrator.internal.example:3000', disclaimerUrl: null }),
    ).toEqual([
      'scantor.example.com',
      'editor.scantor.example.com',
      'dash.example.net',
      's3.scantor.example.com',
      'amqp.scantor.example.com',
      'registry.scantor.example.com',
      'orchestrator.internal.example',
    ])
    expect(masterHosts({ ...config, publicUrl: 'http://[2001:db8::5]:3000', registryPublicHost: '192.0.2.5:5000' })).toEqual(
      expect.arrayContaining(['2001:db8::5', '192.0.2.5']),
    )
  })

  it('names an absolute host name (trailing dot) like its relative form', () => {
    const hosts = masterHosts({ ...config, publicUrl: 'https://Scantor.Example.com.', disclaimerUrl: 'https://optout.example.org./' })
    expect(hosts).toContain('scantor.example.com')
    expect(hosts).toContain('optout.example.org')
    expect(hosts.some((host) => host.endsWith('.'))).toBe(false)
  })
})

describe('masterHostAddresses', () => {
  it('resolves names (unmapped), keeps IP literals, caches for 5 minutes and keeps the last addresses on a failure', async () => {
    settings.registryPublicHost = '192.0.2.5:5000'
    expect((await masterHostAddresses()).sort()).toEqual(['192.0.2.5/32', '198.51.100.10/32', '198.51.100.11/32', '2001:db8:e::1/128'])
    const first = lookups.length
    await masterHostAddresses()
    expect(lookups.length).toBe(first)

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 6 * 60_000)
    addresses['scantor.example.com'] = new Error('SERVFAIL')
    expect(await masterHostAddresses()).toEqual(expect.arrayContaining(['198.51.100.10/32', '198.51.100.11/32']))
    expect(lookups.length).toBeGreaterThan(first)
  })
})

describe('masterHostConflict and masterHostInRanges', () => {
  it('find a master host by name for domains and by address for ranges, never for AS numbers', async () => {
    expect(await masterHostConflict({ kind: 'domain', value: 'example.com' })).toBe('scantor.example.com')
    expect(await masterHostConflict({ kind: 'domain', value: 'editor.scantor.example.com' })).toBe('editor.scantor.example.com')
    expect(await masterHostConflict({ kind: 'domain', value: 'example.org' })).toBeNull()
    expect(await masterHostConflict({ kind: 'ip', value: '198.51.100.11' })).toBe('scantor.example.com')
    expect(await masterHostConflict({ kind: 'cidr', value: '2001:db8:e::/48' })).toBe('editor.scantor.example.com')
    expect(await masterHostConflict({ kind: 'cidr', value: '198.51.100.128/25' })).toBeNull()
    expect(await masterHostConflict({ kind: 'asn', value: 'AS64500' })).toBeNull()
    expect(await masterHostInRanges(['192.0.2.1', '198.51.100.0/28'])).toBe('scantor.example.com')
    expect(await masterHostInRanges(['2001:db8:e::1'])).toBe('editor.scantor.example.com')
    expect(await masterHostInRanges(['203.0.113.0/24', 'garbage'])).toBeNull()
    expect(await masterHostInRanges([])).toBeNull()
  })
})

describe('capIssues', () => {
  const item = (kind: 'ip' | 'cidr' | 'domain', value: string, ranges: string[] = [], blockAddresses = true) => ({
    target: { kind, value },
    blockAddresses,
    ranges,
    ipv4Addresses: null,
    shortIpv6Prefixes: null,
  })
  /** An AS number as its preview counts it: no prefixes, only aggregates. */
  const asnItem = (value: string, ipv4Addresses: number | null, shortIpv6Prefixes: number | null = 0) => ({
    target: { kind: 'asn' as const, value },
    blockAddresses: true,
    ranges: [],
    ipv4Addresses,
    shortIpv6Prefixes,
  })

  it('passes a selection within the caps', async () => {
    expect(await capIssues([item('cidr', '192.0.2.0/24'), asnItem('AS64500', 2 ** 24)])).toEqual([])
    expect(await capIssues([])).toEqual([])
  })

  it('names the first item that pushes the compiled list and the uncompiled ranges beyond the address caps', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8'] }))
    await store.optOuts.insertOne(optOutDoc({ kind: 'cidr', value: '13.0.0.0/8' }))
    expect(await capIssues([item('ip', '192.0.2.1'), item('domain', 'dns.example', ['14.0.0.1'], false), asnItem('AS64500', 2 * 2 ** 24)])).toEqual([
      { index: 2, message: `the opt-out list would cover ${5 * 2 ** 24 + 1} IPv4 addresses (at most 67108864)` },
    ])
    // the same range twice counts once
    expect(await capIssues([item('cidr', '11.0.0.0/8')])).toEqual([])
  })

  it('adds the aggregates of AS numbers on top, conservatively (overlaps count twice), and an unknown one as nothing', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ v4: ['11.0.0.0/8', '12.0.0.0/8'] }))
    // 2 × 2^24 + 2^24 + 2^24 + 1 > 2^26 although the AS numbers might overlap
    expect(await capIssues([asnItem('AS64500', 2 ** 24), asnItem('AS64501', 2 ** 24), item('ip', '192.0.2.1')])).toEqual([
      { index: 2, message: `the opt-out list would cover ${4 * 2 ** 24 + 1} IPv4 addresses (at most 67108864)` },
    ])
    expect(await capIssues([asnItem('AS64500', null, null), asnItem('AS64501', 2 ** 24)])).toEqual([])
    const shortV6 = Array.from({ length: 15 }, (_, i) => `${(0x2a00 + i * 2).toString(16)}::/20`)
    store.blocklistMeta.docs.splice(0)
    await store.blocklistMeta.insertOne(blocklistDoc({ v6: shortV6 }))
    expect(await capIssues([asnItem('AS64500', 0, 1)])).toEqual([])
    expect(await capIssues([asnItem('AS64500', 0, 1), asnItem('AS64501', 0, 1)])).toEqual([
      { index: 1, message: 'the opt-out list would hold more than 16 IPv6 prefixes shorter than /32' },
    ])
  })

  it('counts IPv6 prefixes shorter than /32 after aggregation', async () => {
    const shortV6 = Array.from({ length: 16 }, (_, i) => `${(0x2a00 + i * 2).toString(16)}::/20`)
    await store.blocklistMeta.insertOne(blocklistDoc({ v6: shortV6 }))
    expect(await capIssues([item('cidr', '2a00:1000::/20')])).toEqual([])
    expect(await capIssues([item('cidr', '2001:db8::/31')])).toEqual([
      { index: 0, message: 'the opt-out list would hold more than 16 IPv6 prefixes shorter than /32' },
    ])
  })

  it('applies the domain caps of the compile to every domain opt-out and the selection', async () => {
    // Pushed directly: the fake's unique-index check is quadratic.
    store.optOuts.docs.push(...Array.from({ length: 10_000 }, (_, i) => ({ ...optOutDoc({ kind: 'domain', value: `d${i}.example`, _id: `domain-${i}` }) })))
    expect(await capIssues([item('domain', 'sub.d1.example')])).toEqual([])
    expect(await capIssues([item('ip', '192.0.2.1'), item('domain', 'new.example')])).toEqual([
      { index: 1, message: 'the blocklist would hold 10001 domains (at most 10000)' },
    ])
  })
})

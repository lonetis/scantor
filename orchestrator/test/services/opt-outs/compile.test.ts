import { describe, expect, it, vi } from 'vitest'
import type { OptOutResolutionDoc } from '../../../server/types/documents'

// The compile of the blocklist (docs/api.md tag opt-outs): aggregated prefixes from ip and cidr opt-outs, the kept
// addresses of domains with address blocking and the kept prefixes of AS numbers, without the master's addresses;
// caps exclude the largest domain or AS number instead of freezing the list (short IPv6 prefixes counted after
// aggregation, also across opt-outs), searching the cut in few rebuilds; domain caps keep the previous list.

const builds = vi.hoisted(() => ({ count: 0 }))
vi.mock('../../../server/services/opt-outs/prefixes', async (original) => {
  const actual = await original<typeof import('../../../server/services/opt-outs/prefixes')>()
  return {
    ...actual,
    // every build of the list subtracts the master addresses once per family
    subtractIntervals: (...args: Parameters<typeof actual.subtractIntervals>) => {
      builds.count++
      return actual.subtractIntervals(...args)
    },
  }
})

const { EMPTY_SHA256 } = await import('../../../server/services/opt-outs/blocklist')
const { blocklistSha256, compileBlocklist, nextRevisions } = await import('../../../server/services/opt-outs/compile')
type CompileEntry = import('../../../server/services/opt-outs/compile').CompileEntry
const { pendingResolution } = await import('../../../server/services/opt-outs/refresh')

let counter = 0
function id(): string {
  counter++
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
}

function resolved(overrides: Partial<OptOutResolutionDoc>): OptOutResolutionDoc {
  return { ...pendingResolution(), state: 'resolved', at: new Date(), ...overrides }
}

const ip = (value: string): CompileEntry => ({ _id: id(), kind: 'ip', value, blockAddresses: true, resolution: null })
const cidr = (value: string): CompileEntry => ({ _id: id(), kind: 'cidr', value, blockAddresses: true, resolution: null })
const domain = (value: string, addresses: string[] | null, blockAddresses = true, overrides: Partial<OptOutResolutionDoc> = {}): CompileEntry => ({
  _id: id(),
  kind: 'domain',
  value,
  blockAddresses,
  resolution: addresses === null ? pendingResolution() : resolved({ addresses, ...overrides }),
})
const asn = (value: string, prefixes: string[] | null, overrides: Partial<OptOutResolutionDoc> = {}): CompileEntry => ({
  _id: id(),
  kind: 'asn',
  value,
  blockAddresses: true,
  resolution: prefixes === null ? pendingResolution() : resolved({ prefixes, prefixCount: prefixes.length, ...overrides }),
})

/** `count` /24 prefixes starting at `first`.0.0.0, every other one (never adjacent, so they never merge). */
function spacedPrefixes(first: number, count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const block = i * 2
    return `${first + Math.floor(block / 65536)}.${Math.floor(block / 256) % 256}.${block % 256}.0/24`
  })
}

describe('compileBlocklist', () => {
  it('compiles the docs/api.md example list to its sha256', () => {
    const result = compileBlocklist({
      entries: [cidr('192.0.2.0/24'), ip('198.51.100.7'), cidr('2001:db8::/32'), domain('example.org', ['192.0.2.10', '2001:db8::10'])],
      masterAddresses: [],
    })
    expect(result).toEqual({
      ok: true,
      v4: ['192.0.2.0/24', '198.51.100.7/32'],
      v6: ['2001:db8::/32'],
      domains: ['example.org'],
      sha256: '952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d',
      counts: { optOuts: 4, v4: 2, v6: 1, domains: 1, ipv4Addresses: 257, excluded: 0 },
      excluded: [],
    })
  })

  it('compiles nothing to the sha256 of the empty list', () => {
    expect(compileBlocklist({ entries: [], masterAddresses: [] })).toMatchObject({ ok: true, v4: [], v6: [], domains: [], sha256: EMPTY_SHA256 })
    expect(blocklistSha256({ v4: [], v6: [], domains: [] })).toBe(EMPTY_SHA256)
  })

  it('takes the kept addresses and prefixes of domains and AS numbers, failed ones included, pending ones not', () => {
    const result = compileBlocklist({
      entries: [
        domain('a.example', ['192.0.2.10', '192.0.2.11']),
        domain('dns-only.example', ['198.51.100.1'], false),
        domain('failed.example', ['198.51.100.9'], true, { state: 'failed', error: 'dnsTimeout' }),
        domain('pending.example', null),
        asn('AS64500', ['203.0.113.0/24', '2001:db8:1::/48']),
        asn('AS64501', null),
      ],
      masterAddresses: [],
    })
    expect(result).toMatchObject({
      ok: true,
      v4: ['192.0.2.10/31', '198.51.100.9/32', '203.0.113.0/24'],
      v6: ['2001:db8:1::/48'],
      domains: ['a.example', 'dns-only.example', 'failed.example', 'pending.example'],
    })
  })

  it('subtracts the master addresses and drops special-purpose ranges of domains and AS numbers', () => {
    const result = compileBlocklist({
      entries: [cidr('192.0.2.0/30'), domain('lan.example', ['10.0.0.1', '192.0.2.200']), asn('AS64500', ['100.64.0.0/10', '198.51.100.0/24'])],
      masterAddresses: ['192.0.2.1/32', '198.51.100.128/32'],
    })
    expect(result).toMatchObject({
      ok: true,
      v4: [
        '192.0.2.0/32',
        '192.0.2.2/31',
        '192.0.2.200/32',
        '198.51.100.0/25',
        '198.51.100.129/32',
        '198.51.100.130/31',
        '198.51.100.132/30',
        '198.51.100.136/29',
        '198.51.100.144/28',
        '198.51.100.160/27',
        '198.51.100.192/26',
      ],
    })
  })

  it('keeps only the outermost of nested domains, sorted', () => {
    const result = compileBlocklist({
      entries: [domain('www.b.example', null), domain('b.example', null), domain('a.example', null), domain('x.a.example', null), domain('ba.example', null)],
      masterAddresses: [],
    })
    expect(result).toMatchObject({ ok: true, domains: ['a.example', 'b.example', 'ba.example'] })
  })

  it('leaves out the largest AS number beyond the prefix cap instead of failing', () => {
    const large = asn('AS64500', spacedPrefixes(11, 60_000))
    const small = asn('AS64501', spacedPrefixes(14, 50_000))
    const result = compileBlocklist({ entries: [cidr('198.51.100.0/24'), large, small], masterAddresses: [] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.excluded).toEqual([{ id: large._id, code: 'tooManyPrefixes' }])
    expect(result.counts).toMatchObject({ v4: 50_001, excluded: 1 })
    expect(result.v4).toContain('198.51.100.0/24')
  })

  it('leaves out the largest contributor to the IPv4 and short-IPv6 caps, never an ip or cidr opt-out', () => {
    const wide = asn('AS64500', ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8'])
    const narrow = asn('AS64501', ['14.0.0.0/8', '15.0.0.0/8'])
    const ipv4 = compileBlocklist({ entries: [wide, narrow, domain('a.example', ['192.0.2.1'])], masterAddresses: [] })
    expect(ipv4).toMatchObject({ ok: true, excluded: [{ id: wide._id, code: 'tooManyAddresses' }], v4: ['14.0.0.0/7', '192.0.2.1/32'] })

    const shortV6 = Array.from({ length: 17 }, (_, i) => `${(0x2a00 + i * 2).toString(16)}::/20`)
    const v6 = asn('AS64502', shortV6)
    expect(compileBlocklist({ entries: [v6, cidr('2001:db8::/31')], masterAddresses: [] })).toMatchObject({
      ok: true,
      excluded: [{ id: v6._id, code: 'tooManyAddresses' }],
      v6: ['2001:db8::/31'],
    })

    const cidrs = ['11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8', '14.0.0.0/8', '16.0.0.0/8'].map(cidr)
    expect(compileBlocklist({ entries: cidrs, masterAddresses: [] })).toMatchObject({ ok: true, excluded: [], counts: { ipv4Addresses: 5 * 2 ** 24 } })
  })

  it('counts short IPv6 prefixes after aggregation, within one AS number and across several', () => {
    // 17 pairs of adjacent /32s: no announced prefix is shorter than /32, the aggregated list holds 17 /31s
    const pairs = Array.from({ length: 17 }, (_, i) => [`2a00:${(i * 4).toString(16)}::/32`, `2a00:${(i * 4 + 1).toString(16)}::/32`])
    const within = asn('AS64500', pairs.flat())
    expect(compileBlocklist({ entries: [within, cidr('2001:db8::/32')], masterAddresses: [] })).toMatchObject({
      ok: true,
      excluded: [{ id: within._id, code: 'tooManyAddresses' }],
      v6: ['2001:db8::/32'],
    })

    // the halves in two AS numbers: neither has a short prefix of its own, the one with more IPv6 space goes
    const left = asn('AS64501', [...pairs.map((pair) => pair[0]!), '2c00::/32'])
    const right = asn(
      'AS64502',
      pairs.map((pair) => pair[1]!),
    )
    const across = compileBlocklist({ entries: [left, right], masterAddresses: [] })
    expect(across).toMatchObject({ ok: true, excluded: [{ id: left._id, code: 'tooManyAddresses' }] })
    expect(across.ok && across.v6).toEqual(pairs.map((pair) => pair[1]))
  })

  it('finds how many to leave out in a few rebuilds of the list, not one per exclusion', () => {
    // 64 AS numbers of 2 600 to 2 663 prefixes (168 416): the 26 largest must go to fit 100 000
    const entries = Array.from({ length: 64 }, (_, i) => asn(`AS${65000 + i}`, spacedPrefixes(20 + i * 2, 2600 + i)))
    builds.count = 0
    const result = compileBlocklist({ entries, masterAddresses: [] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const largestFirst = [...entries].reverse()
    expect(result.excluded).toEqual(largestFirst.slice(0, 26).map((entry) => ({ id: entry._id, code: 'tooManyPrefixes' })))
    // the 38 smallest stay: 38 × 2 600 + 0 + 1 + … + 37 prefixes; one more would not fit
    expect(result.counts.v4).toBe(99_503)
    // two subtractions per build: far fewer builds than the 26 one-by-one exclusions needed
    expect(builds.count / 2).toBeLessThanOrEqual(16)
  })

  it('fails on the domain caps and on ip and cidr opt-outs beyond the prefix cap, keeping the previous list', () => {
    const many = Array.from({ length: 10_001 }, (_, i) => domain(`d${i}.example`, null))
    expect(compileBlocklist({ entries: many, masterAddresses: [] })).toEqual({
      ok: false,
      code: 'tooManyDomains',
      message: 'the blocklist would hold 10001 domains (at most 10000)',
    })
    const label = 'l'.repeat(60)
    const long = Array.from({ length: 1500 }, (_, i) => domain(`${label}.${label}.${label}.${i}x.example`, null))
    const result = compileBlocklist({ entries: long, masterAddresses: [] })
    expect(result).toMatchObject({ ok: false, code: 'domainsTooLarge' })
    expect(!result.ok && result.message).toMatch(/^the domains of the blocklist would take \d+ bytes \(at most 262144\)$/)

    const ips = Array.from({ length: 100_001 }, (_, i) => ip(`11.${Math.floor((i * 2) / 65536)}.${Math.floor((i * 2) / 256) % 256}.${(i * 2) % 256}`))
    expect(compileBlocklist({ entries: ips, masterAddresses: [] })).toEqual({
      ok: false,
      code: 'tooManyPrefixes',
      message: 'the blocklist would hold 100001 prefixes (at most 100000)',
    })
  })
})

describe('nextRevisions', () => {
  const previous = (v4: string[], requiredRevision: number | null, v6: string[] = []) => ({
    revision: 4,
    requiredRevision,
    sha256: blocklistSha256({ v4, v6, domains: [] }),
    v4,
    v6,
  })
  const compiled = (v4: string[], domains: string[] = [], v6: string[] = []) => ({ sha256: blocklistSha256({ v4, v6, domains }), v4, v6 })

  it('starts at revision 1, required only with addresses', () => {
    expect(nextRevisions(null, compiled(['192.0.2.0/24']))).toEqual({ revision: 1, requiredRevision: 1, changed: true })
    expect(nextRevisions(null, compiled([], ['a.example']))).toEqual({ revision: 1, requiredRevision: null, changed: true })
  })

  it('keeps everything when the list did not change', () => {
    expect(nextRevisions(previous(['192.0.2.0/24'], 3), compiled(['192.0.2.0/24']))).toEqual({ revision: 4, requiredRevision: 3, changed: false })
  })

  it('advances the required revision only when the address set grows', () => {
    // a subset (a removal) keeps it
    expect(nextRevisions(previous(['192.0.2.0/24'], 3), compiled(['192.0.2.0/25']))).toEqual({ revision: 5, requiredRevision: 3, changed: true })
    // a superset needs the new revision
    expect(nextRevisions(previous(['192.0.2.0/24'], 3), compiled(['192.0.2.0/23']))).toEqual({ revision: 5, requiredRevision: 5, changed: true })
    // a domain-only change never gates
    expect(nextRevisions(previous(['192.0.2.0/24'], 3), compiled(['192.0.2.0/24'], ['a.example']))).toEqual({ revision: 5, requiredRevision: 3, changed: true })
    // a new IPv6 range gates
    expect(nextRevisions(previous(['192.0.2.0/24'], 3), compiled(['192.0.2.0/24'], [], ['2001:db8::/32']))).toEqual({
      revision: 5,
      requiredRevision: 5,
      changed: true,
    })
  })

  it('returns to null without addresses and gates again when addresses come back', () => {
    expect(nextRevisions(previous(['192.0.2.0/24'], 3), compiled([], ['a.example']))).toEqual({ revision: 5, requiredRevision: null, changed: true })
    expect(
      nextRevisions({ ...previous([], null), sha256: blocklistSha256({ v4: [], v6: [], domains: ['a.example'] }) }, compiled(['192.0.2.0/24'], ['a.example'])),
    ).toEqual({
      revision: 5,
      requiredRevision: 5,
      changed: true,
    })
    // a subset of a list without a required revision (the empty document before the first compile) gates
    expect(nextRevisions(previous(['192.0.2.0/24'], null), compiled(['192.0.2.0/25']))).toEqual({ revision: 5, requiredRevision: 5, changed: true })
  })
})

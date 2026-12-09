import { describe, expect, it } from 'vitest'
import {
  aggregate,
  intervalsOf,
  intervalsToCidrs,
  ipv4AddressTotal,
  isCovered,
  mergeIntervals,
  rangeToInterval,
  shortIpv6Count,
  subtractIntervals,
} from '../../../server/services/opt-outs/prefixes'
import { parseCidr } from '../../../shared/utils/ip'

// Prefix arithmetic of the blocklist (server/services/opt-outs/prefixes.ts): BigInt intervals per family, merged,
// subtracted and turned back into the minimal canonical CIDR cover.

const v4 = (...cidrs: string[]) => intervalsOf(cidrs).v4
const v6 = (...cidrs: string[]) => intervalsOf(cidrs).v6

describe('rangeToInterval', () => {
  it('masks the range and spans its addresses', () => {
    expect(rangeToInterval(parseCidr('192.0.2.77/24')!)).toEqual({ start: 0xc0000200n, end: 0xc00002ffn })
    expect(rangeToInterval(parseCidr('198.51.100.7/32')!)).toEqual({ start: 0xc6336407n, end: 0xc6336407n })
    expect(rangeToInterval(parseCidr('2001:db8::/32')!)).toEqual({ start: 0x20010db8n << 96n, end: (0x20010db8n << 96n) + (1n << 96n) - 1n })
  })
})

describe('aggregate', () => {
  it('merges overlapping and adjacent prefixes into the minimal cover, per family and ascending', () => {
    expect(aggregate(['198.51.100.0/25', '198.51.100.128/25', '192.0.2.0/24', '192.0.2.10/32', '2001:db8::/33', '2001:db8:8000::/33'])).toEqual({
      v4: ['192.0.2.0/24', '198.51.100.0/24'],
      v6: ['2001:db8::/32'],
    })
  })

  it('keeps full-length prefixes with their length and splits odd intervals into aligned blocks', () => {
    expect(aggregate(['198.51.100.7/32'])).toEqual({ v4: ['198.51.100.7/32'], v6: [] })
    expect(aggregate(['2001:db8::1/128'])).toEqual({ v4: [], v6: ['2001:db8::1/128'] })
    // 192.0.2.1 – 192.0.2.6
    expect(intervalsToCidrs([{ start: 0xc0000201n, end: 0xc0000206n }], 4)).toEqual(['192.0.2.1/32', '192.0.2.2/31', '192.0.2.4/31', '192.0.2.6/32'])
    expect(intervalsToCidrs([{ start: 0n, end: 0xffffffffn }], 4)).toEqual(['0.0.0.0/0'])
  })

  it('skips unparsable entries', () => {
    expect(aggregate(['not a prefix', '192.0.2.0/33', '192.0.2.0/24'])).toEqual({ v4: ['192.0.2.0/24'], v6: [] })
  })
})

describe('mergeIntervals', () => {
  it('sorts and merges overlapping and adjacent intervals, never distant ones', () => {
    expect(
      mergeIntervals([
        { start: 10n, end: 20n },
        { start: 0n, end: 4n },
        { start: 5n, end: 6n },
        { start: 15n, end: 30n },
        { start: 32n, end: 40n },
      ]),
    ).toEqual([
      { start: 0n, end: 6n },
      { start: 10n, end: 30n },
      { start: 32n, end: 40n },
    ])
  })
})

describe('subtractIntervals', () => {
  it('cuts holes out of intervals, at their edges and across several of them', () => {
    expect(subtractIntervals([{ start: 0n, end: 100n }], [{ start: 10n, end: 19n }])).toEqual([
      { start: 0n, end: 9n },
      { start: 20n, end: 100n },
    ])
    expect(subtractIntervals([{ start: 0n, end: 10n }], [{ start: 0n, end: 10n }])).toEqual([])
    expect(
      subtractIntervals(
        [
          { start: 0n, end: 10n },
          { start: 20n, end: 30n },
        ],
        [{ start: 5n, end: 25n }],
      ),
    ).toEqual([
      { start: 0n, end: 4n },
      { start: 26n, end: 30n },
    ])
    expect(
      subtractIntervals(
        [{ start: 5n, end: 9n }],
        [
          { start: 0n, end: 3n },
          { start: 20n, end: 30n },
        ],
      ),
    ).toEqual([{ start: 5n, end: 9n }])
  })

  it('removes a master address from a prefix as the minimal cover of the rest', () => {
    const rest = subtractIntervals(v4('192.0.2.0/30'), v4('192.0.2.1/32'))
    expect(intervalsToCidrs(rest, 4)).toEqual(['192.0.2.0/32', '192.0.2.2/31'])
  })
})

describe('isCovered', () => {
  it('tells whether every interval lies inside the union', () => {
    expect(isCovered(v4('192.0.2.0/25'), v4('192.0.2.0/24'))).toBe(true)
    expect(isCovered(v4('192.0.2.0/24'), v4('192.0.2.0/25', '192.0.2.128/25'))).toBe(true)
    expect(isCovered(v4('192.0.2.0/23'), v4('192.0.2.0/24'))).toBe(false)
    expect(isCovered(v4('198.51.100.7/32'), v4('192.0.2.0/24'))).toBe(false)
    expect(isCovered([], v4('192.0.2.0/24'))).toBe(true)
    expect(isCovered(v6('2001:db8::/48'), [])).toBe(false)
  })
})

describe('counts', () => {
  it('counts IPv4 addresses and IPv6 prefixes shorter than /32', () => {
    expect(ipv4AddressTotal(['192.0.2.0/24', '198.51.100.7/32', '2001:db8::/32'])).toBe(257)
    expect(ipv4AddressTotal(['11.0.0.0/8'])).toBe(2 ** 24)
    expect(shortIpv6Count(['2001:db8::/32', '2001:db8::/31', '2a00::/16', '192.0.2.0/24'])).toBe(2)
  })
})

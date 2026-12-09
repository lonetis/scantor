import { describe, expect, it } from 'vitest'
import {
  clientNetworks,
  formatIp,
  formatRange,
  ipv4AddressCount,
  maskRange,
  parseAddressOrCidr,
  parseCidr,
  parseIp,
  parseIpv4,
  parseIpv6,
  rangeContains,
  rangesOverlap,
  unmapIpv4,
} from '#shared/utils/ip'

// IP addresses and ranges shared by the DNS servers of daemon overrides and the opt-out targets: parsing without
// node:net, RFC 5952 formatting, prefix tests and the client networks of the opt-out submission limits.

const range = (cidr: string) => parseCidr(cidr)!

describe('parseIpv4, parseIpv6, parseIp', () => {
  it('parses dotted quads without leading zeros', () => {
    expect(parseIpv4('192.0.2.1')).toEqual([192, 0, 2, 1])
    expect(parseIpv4('0.0.0.0')).toEqual([0, 0, 0, 0])
    for (const text of ['01.2.3.4', '256.1.1.1', '1.2.3', '1.2.3.4.5', ' 1.2.3.4', '1.2.3.4/32', '']) expect(parseIpv4(text), text).toBeNull()
  })

  it('parses IPv6 with one :: and a dotted IPv4 tail', () => {
    expect(parseIpv6('2001:db8::1')).toEqual([0x20, 0x01, 0x0d, 0xb8, ...Array<number>(11).fill(0), 1])
    expect(parseIpv6('::')).toEqual(Array<number>(16).fill(0))
    expect(parseIpv6('::ffff:192.0.2.1')).toEqual([...Array<number>(10).fill(0), 0xff, 0xff, 192, 0, 2, 1])
    expect(parseIpv6('1:2:3:4:5:6:7:8')).toEqual([0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 7, 0, 8])
    for (const text of ['1::2::3', '12345::1', 'fe80::1%eth0', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '::1.2.3', 'abc', '']) {
      expect(parseIpv6(text), text).toBeNull()
    }
  })

  it('dispatches on the colon', () => {
    expect(parseIp('198.51.100.7')).toEqual([198, 51, 100, 7])
    expect(parseIp('2001:DB8::7')).toHaveLength(16)
    expect(parseIp('example.org')).toBeNull()
  })

  it('unmaps IPv4-mapped IPv6 addresses only', () => {
    expect(unmapIpv4(parseIp('::ffff:192.0.2.1')!)).toEqual([192, 0, 2, 1])
    expect(unmapIpv4(parseIp('::192.0.2.1')!)).toHaveLength(16)
    expect(unmapIpv4(parseIp('192.0.2.1')!)).toEqual([192, 0, 2, 1])
  })
})

describe('formatIp', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['2001:0db8:00ab::', '2001:db8:ab::'],
    // the first of two equally long zero runs
    ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
    // the longest zero run
    ['2001:0:0:1:0:0:0:1', '2001:0:0:1::1'],
    // a single zero word stays
    ['2001:db8:0:1:1:1:1:1', '2001:db8:0:1:1:1:1:1'],
    ['0:0:0:0:0:0:0:0', '::'],
    ['0:0:0:0:0:0:0:1', '::1'],
    ['1:0:0:0:0:0:0:0', '1::'],
    ['::ffff:192.0.2.1', '::ffff:c000:201'],
  ])('formats %s as %s (RFC 5952)', (input, expected) => {
    expect(formatIp(parseIp(input)!)).toBe(expected)
  })
})

describe('parseCidr, maskRange, formatRange', () => {
  it('parses addr/bits with an unmasked address', () => {
    expect(parseCidr('198.51.100.7/24')).toEqual({ bytes: [198, 51, 100, 7], bits: 24 })
    expect(parseCidr('::/0')).toEqual({ bytes: Array<number>(16).fill(0), bits: 0 })
    expect(parseCidr('2001:db8::/128')?.bits).toBe(128)
    for (const text of ['1.2.3.4/33', '1.2.3.4/024', '::/129', '1.2.3.4', '1.2.3.4/', 'x/8', '1.2.3.4/-1', '1.2.3.4/8/8']) {
      expect(parseCidr(text), text).toBeNull()
    }
  })

  it('masks the host bits, also within a byte', () => {
    expect(formatRange(range('198.51.100.7/24'))).toBe('198.51.100.0/24')
    expect(formatRange(range('10.15.255.255/13'))).toBe('10.8.0.0/13')
    expect(formatRange(range('10.1.2.3/0'))).toBe('0.0.0.0/0')
    expect(formatRange(range('2001:DB8::1/32'))).toBe('2001:db8::/32')
    expect(formatRange(range('192.0.2.1/32'))).toBe('192.0.2.1/32')
    expect(maskRange(range('255.255.255.255/9'))).toEqual({ bytes: [255, 128, 0, 0], bits: 9 })
  })
})

describe('parseAddressOrCidr', () => {
  it('reads an address as its full-length range and a prefix as it is', () => {
    expect(parseAddressOrCidr('192.0.2.1')).toEqual({ bytes: [192, 0, 2, 1], bits: 32 })
    expect(parseAddressOrCidr('2001:db8::1')?.bits).toBe(128)
    expect(parseAddressOrCidr('192.0.2.7/24')).toEqual({ bytes: [192, 0, 2, 7], bits: 24 })
    for (const text of ['garbage', '192.0.2.0/33', '192.0.2', '']) expect(parseAddressOrCidr(text), text).toBeNull()
  })
})

describe('rangeContains, rangesOverlap, ipv4AddressCount', () => {
  it('tests containment within one family', () => {
    expect(rangeContains(range('192.0.2.0/24'), parseIp('192.0.2.200')!)).toBe(true)
    expect(rangeContains(range('192.0.2.0/24'), parseIp('192.0.3.1')!)).toBe(false)
    expect(rangeContains(range('10.8.0.0/13'), parseIp('10.15.0.1')!)).toBe(true)
    expect(rangeContains(range('10.8.0.0/13'), parseIp('10.16.0.1')!)).toBe(false)
    expect(rangeContains(range('::/0'), parseIp('192.0.2.1')!)).toBe(false)
    expect(rangeContains(range('0.0.0.0/0'), parseIp('2001:db8::1')!)).toBe(false)
  })

  it('tests overlap in both directions', () => {
    expect(rangesOverlap(range('10.0.0.0/8'), range('10.1.0.0/16'))).toBe(true)
    expect(rangesOverlap(range('10.1.0.0/16'), range('10.0.0.0/8'))).toBe(true)
    expect(rangesOverlap(range('10.0.0.0/8'), range('11.0.0.0/8'))).toBe(false)
    expect(rangesOverlap(range('11.0.0.0/7'), range('10.0.0.0/8'))).toBe(true)
    expect(rangesOverlap(range('::/0'), range('0.0.0.0/0'))).toBe(false)
  })

  it('counts the addresses of IPv4 prefix lengths', () => {
    expect(ipv4AddressCount(32)).toBe(1)
    expect(ipv4AddressCount(24)).toBe(256)
    expect(ipv4AddressCount(8)).toBe(16_777_216)
    expect(ipv4AddressCount(0)).toBe(2 ** 32)
  })
})

describe('clientNetworks', () => {
  it('keys IPv4 clients on /32 and /24', () => {
    expect(clientNetworks('203.0.113.7')).toEqual({ net: '203.0.113.7/32', block: '203.0.113.0/24' })
  })

  it('keys IPv6 clients on /64 and /48', () => {
    expect(clientNetworks('2001:db8:1:2:3:4:5:6')).toEqual({ net: '2001:db8:1:2::/64', block: '2001:db8:1::/48' })
    expect(clientNetworks('2001:DB8:1:2::9')).toEqual({ net: '2001:db8:1:2::/64', block: '2001:db8:1::/48' })
  })

  it('unmaps IPv4-mapped addresses of dual-stack sockets', () => {
    expect(clientNetworks('::ffff:203.0.113.7')).toEqual({ net: '203.0.113.7/32', block: '203.0.113.0/24' })
  })

  it('keeps an unparsable value apart', () => {
    expect(clientNetworks('unknown')).toEqual({ net: 'unknown/0', block: 'unknown/0' })
  })
})

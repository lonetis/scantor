import { describe, expect, it } from 'vitest'
import { ALWAYS_REFUSED_RANGES } from '#shared/utils/dns-servers'
import {
  domainCovers,
  needsOptOutConfirmation,
  OPT_OUT_CONFIRM_IPV4_ADDRESSES,
  OPT_OUT_REFUSED_RANGES,
  OPT_OUT_REQUEST_MAX_TARGETS,
  OPT_OUT_SHORT_IPV6_PREFIX,
  optOutCoverageOf,
  optOutTargetProblemMessage,
  type OptOutTarget,
  type OptOutTargetProblem,
  parseOptOutTarget,
  parseOptOutTargetLines,
  overlapsRefusedRange,
  targetRange,
} from '#shared/utils/opt-out-targets'
import { parseCidr } from '#shared/utils/ip'

// The opt-out target parser every channel uses (the opt-out form, the admin API, the CLI, MCP and the UI): canonical
// forms, and the refusal of private ranges, broad ranges, special-use names, public suffixes and reserved AS numbers.
// Documentation ranges, AS numbers and names (.test, .example) stay allowed: the test suites use them.

const ip = (value: string): OptOutTarget => ({ kind: 'ip', value })
const cidr = (value: string): OptOutTarget => ({ kind: 'cidr', value })
const domain = (value: string): OptOutTarget => ({ kind: 'domain', value })
const asn = (value: string): OptOutTarget => ({ kind: 'asn', value })

const ACCEPTED: [string, OptOutTarget][] = [
  ['198.51.100.7', ip('198.51.100.7')],
  ['  192.0.2.10 ', ip('192.0.2.10')],
  ['2001:DB8::1', ip('2001:db8::1')],
  ['2001:db8:0:0:0:0:0:7', ip('2001:db8::7')],
  ['::ffff:192.0.2.1', ip('192.0.2.1')],
  ['198.51.100.7/24', cidr('198.51.100.0/24')],
  ['203.0.113.0/25', cidr('203.0.113.0/25')],
  ['2001:db8::1/32', cidr('2001:db8::/32')],
  ['2001:db8:4000::/36', cidr('2001:db8:4000::/36')],
  ['11.0.0.0/8', cidr('11.0.0.0/8')],
  ['192.0.2.1/32', ip('192.0.2.1')],
  ['2001:db8::7/128', ip('2001:db8::7')],
  ['::ffff:192.0.2.0/120', cidr('192.0.2.0/24')],
  ['::ffff:198.51.100.7/128', ip('198.51.100.7')],
  ['AS64500', asn('AS64500')],
  ['as64500', asn('AS64500')],
  ['AS064500', asn('AS64500')],
  ['AS64496', asn('AS64496')],
  ['AS65536', asn('AS65536')],
  ['AS13335', asn('AS13335')],
  ['example.org', domain('example.org')],
  ['Example.ORG.', domain('example.org')],
  ['Bücher.example', domain('xn--bcher-kva.example')],
  ['optout.scantor.test', domain('optout.scantor.test')],
  ['foo.example', domain('foo.example')],
  ['www.example.co.uk', domain('www.example.co.uk')],
  ['example.github.io', domain('example.github.io')],
  ['https://example.org/path', domain('example.org')],
  ['HTTP://WWW.Example.org:8080/x?y=1', domain('www.example.org')],
  ['http://[2001:db8::7]:8080/', ip('2001:db8::7')],
  ['https://198.51.100.7/', ip('198.51.100.7')],
]

const REFUSED: [string, OptOutTargetProblem][] = [
  ['', 'empty'],
  ['   ', 'empty'],
  [`${'a'.repeat(297)}.org`, 'tooLong'],
  ['fe80::1%eth0', 'zone'],
  ['2001:db8::1%eth0/64', 'zone'],
  ['*.example.org', 'wildcard'],
  ['10.0.0.0/8', 'special'],
  ['10.0.0.1', 'special'],
  ['192.168.1.1', 'special'],
  ['172.16.0.0/16', 'special'],
  ['127.0.0.1', 'special'],
  ['169.254.169.254', 'special'],
  ['100.64.0.0/10', 'special'],
  ['224.0.0.1', 'special'],
  ['::1', 'special'],
  ['fd00::1', 'special'],
  ['::ffff:10.0.0.1', 'special'],
  // an IPv4-mapped range is the IPv4 range it maps: ::ffff:0:0/96 is 0.0.0.0/0
  ['::ffff:0:0/96', 'tooBroad'],
  ['::ffff:0:0/95', 'special'],
  ['64:ff9b::/96', 'special'],
  ['http://10.0.0.1/', 'special'],
  ['8.0.0.0/7', 'tooBroad'],
  ['11.0.0.0/7', 'tooBroad'],
  ['0.0.0.0/0', 'tooBroad'],
  ['2001::/15', 'tooBroad'],
  ['::/0', 'tooBroad'],
  ['localhost', 'reservedName'],
  ['printer.local', 'reservedName'],
  ['app.localhost', 'reservedName'],
  ['host.invalid', 'reservedName'],
  ['hidden.onion', 'reservedName'],
  ['7.2.0.192.in-addr.arpa', 'reservedName'],
  ['db.internal', 'reservedName'],
  ['example', 'singleLabel'],
  ['xn--p1ai', 'singleLabel'],
  ['co.uk', 'publicSuffix'],
  ['com.au', 'publicSuffix'],
  ['github.io', 'publicSuffix'],
  ['cloudfront.net', 'publicSuffix'],
  ['AS0', 'reservedAsn'],
  ['as23456', 'reservedAsn'],
  ['AS64512', 'reservedAsn'],
  ['AS65000', 'reservedAsn'],
  ['AS65534', 'reservedAsn'],
  ['AS65535', 'reservedAsn'],
  ['AS4200000000', 'reservedAsn'],
  ['AS4294967295', 'reservedAsn'],
  ['13335', 'asnPrefix'],
  ['AS4294967296', 'syntax'],
  // more than ten digits is no AS number, so the name rules apply
  ['AS12345678901', 'singleLabel'],
  ['999.1.1.1', 'syntax'],
  ['01.2.3.4', 'syntax'],
  ['1.2.3', 'syntax'],
  ['0x7f.1', 'syntax'],
  ['1.2.3.4:80', 'syntax'],
  ['1.2.3.4/33', 'syntax'],
  ['1.2.3.4/024', 'syntax'],
  ['example.org/path', 'syntax'],
  ['a_b.example', 'syntax'],
  ['exa mple.org', 'syntax'],
  ['foo.123', 'syntax'],
  ['a..example', 'syntax'],
  ['-a.example', 'syntax'],
  [`${'a'.repeat(64)}.example`, 'syntax'],
  ['http://', 'syntax'],
  ['https://[fe80::1%25eth0]/', 'syntax'],
]

describe('parseOptOutTarget', () => {
  it.each(ACCEPTED)('accepts %j', (input, target) => {
    expect(parseOptOutTarget(input)).toEqual({ ok: true, target })
  })

  it.each(REFUSED)('refuses %j (%s)', (input, problem) => {
    expect(parseOptOutTarget(input)).toEqual({ ok: false, problem, message: optOutTargetProblemMessage(problem) })
  })

  it('accepts its own canonical output unchanged', () => {
    for (const [, target] of ACCEPTED) expect(parseOptOutTarget(target.value), target.value).toEqual({ ok: true, target })
  })

  it('states each problem in the words of the form and the API', () => {
    expect(optOutTargetProblemMessage('syntax')).toBe('must be an IP address, a CIDR range, a domain or an AS number (AS64500)')
    expect(optOutTargetProblemMessage('special')).toBe('private, local and other special-purpose addresses cannot be opted out')
    expect(optOutTargetProblemMessage('tooBroad')).toBe('the range is too broad (at most /8 for IPv4 and /16 for IPv6)')
    expect(optOutTargetProblemMessage('wildcard')).toBe('write the domain without "*." (a domain covers its subdomains)')
    expect(optOutTargetProblemMessage('publicSuffix')).toBe('public suffixes (co.uk, github.io) cannot be opted out; enter a registered domain')
    expect(optOutTargetProblemMessage('asnPrefix')).toBe('write AS numbers with the AS prefix (AS64500)')
  })

  it('refuses the node resolver’s ranges and IPv4-mapped IPv6', () => {
    expect(OPT_OUT_REFUSED_RANGES).toEqual([...ALWAYS_REFUSED_RANGES, '::ffff:0:0/96'])
  })
})

describe('parseOptOutTargetLines', () => {
  it('parses one target per line with its line, skips blank lines and drops duplicates', () => {
    const text = 'example.org\n\n  198.51.100.7 \r\nnot a target!\nEXAMPLE.org.\nAS64500\n'
    expect(parseOptOutTargetLines(text)).toEqual({
      targets: [
        { line: 1, target: domain('example.org') },
        { line: 3, target: ip('198.51.100.7') },
        { line: 6, target: asn('AS64500') },
      ],
      issues: [{ line: 4, input: 'not a target!', message: optOutTargetProblemMessage('syntax') }],
    })
  })

  it('shortens the input of an issue to 80 characters', () => {
    const { issues } = parseOptOutTargetLines(`${'x'.repeat(400)}`)
    expect(issues).toEqual([{ line: 1, input: 'x'.repeat(80), message: optOutTargetProblemMessage('tooLong') }])
  })

  it('keeps the first max distinct targets and adds one issue for the whole list', () => {
    expect(parseOptOutTargetLines('198.51.100.1\n198.51.100.1\n198.51.100.2\n198.51.100.3', 2)).toEqual({
      targets: [
        { line: 1, target: ip('198.51.100.1') },
        { line: 3, target: ip('198.51.100.2') },
      ],
      issues: [{ line: 0, input: '', message: 'at most 2 targets' }],
    })
    const many = Array.from({ length: OPT_OUT_REQUEST_MAX_TARGETS + 1 }, (_, i) => `198.51.100.${i + 1}`).join('\n')
    const parsed = parseOptOutTargetLines(many)
    expect(parsed.targets).toHaveLength(32)
    expect(parsed.issues).toEqual([{ line: 0, input: '', message: 'at most 32 targets' }])
  })
})

describe('domainCovers and targetRange', () => {
  it('covers the domain and its subdomains at a label boundary', () => {
    expect(domainCovers('example.org', 'example.org')).toBe(true)
    expect(domainCovers('example.org', 'www.example.org')).toBe(true)
    expect(domainCovers('example.org', 'badexample.org')).toBe(false)
    expect(domainCovers('www.example.org', 'example.org')).toBe(false)
  })

  it('gives the range of ip and cidr targets only', () => {
    expect(targetRange(ip('192.0.2.1'))).toEqual({ bytes: [192, 0, 2, 1], bits: 32 })
    expect(targetRange(ip('2001:db8::1'))?.bits).toBe(128)
    expect(targetRange(cidr('198.51.100.0/24'))).toEqual({ bytes: [198, 51, 100, 0], bits: 24 })
    expect(targetRange(domain('example.org'))).toBeNull()
    expect(targetRange(asn('AS64500'))).toBeNull()
  })
})

describe('overlapsRefusedRange', () => {
  it('finds private and special-purpose ranges, also around them', () => {
    expect(overlapsRefusedRange(parseCidr('10.1.0.0/16')!)).toBe(true)
    expect(overlapsRefusedRange(parseCidr('8.0.0.0/7')!)).toBe(false)
    expect(overlapsRefusedRange(parseCidr('0.0.0.0/4')!)).toBe(true)
    expect(overlapsRefusedRange(parseCidr('::ffff:192.0.2.1/128')!)).toBe(true)
    expect(overlapsRefusedRange(parseCidr('2a00::/16')!)).toBe(false)
  })
})

describe('optOutCoverageOf and needsOptOutConfirmation', () => {
  it('counts IPv4 addresses of ranges and of domains with address blocking, short IPv6 ranges and AS numbers', () => {
    const coverage = optOutCoverageOf([
      { ...cidr('203.0.112.0/23'), blockAddresses: true },
      { ...ip('192.0.2.1'), blockAddresses: true },
      { ...domain('a.example'), blockAddresses: true, ipv4Addresses: 3 },
      { ...domain('b.example'), blockAddresses: false, ipv4Addresses: 50 },
      { ...domain('c.example'), blockAddresses: true, ipv4Addresses: null },
      { ...cidr('2001:db8::/31'), blockAddresses: true },
      { ...cidr('2001:db8::/32'), blockAddresses: true },
      { ...ip('2001:db8::1'), blockAddresses: true },
      { ...asn('AS64500'), blockAddresses: true, ipv4Addresses: 2 ** 20 },
    ])
    expect(coverage).toEqual({ ipv4Addresses: 512 + 1 + 3, ipv6Prefixes: 1, asns: 1 })
  })

  it('asks for a confirmation beyond 65 536 IPv4 addresses, for an IPv6 range shorter than /32 and for an AS number', () => {
    expect([OPT_OUT_CONFIRM_IPV4_ADDRESSES, OPT_OUT_SHORT_IPV6_PREFIX]).toEqual([65_536, 32])
    expect(needsOptOutConfirmation({ ipv4Addresses: 65_536, ipv6Prefixes: 0, asns: 0 })).toBe(false)
    expect(needsOptOutConfirmation({ ipv4Addresses: 65_537, ipv6Prefixes: 0, asns: 0 })).toBe(true)
    expect(needsOptOutConfirmation({ ipv4Addresses: 0, ipv6Prefixes: 1, asns: 0 })).toBe(true)
    expect(needsOptOutConfirmation({ ipv4Addresses: 0, ipv6Prefixes: 0, asns: 1 })).toBe(true)
  })
})

// DNS servers of daemon overrides (docs/nodes.md §6.12, docs/api.md §4.17), shared by the API schema, the UI form and
// the tests. The syntax is the one of the Go daemon (internal/node ParseDNSServer) and the CLI: an IPv4 or IPv6
// literal, `ip:port` or `[v6]:port` (port 1–65535 without leading zeros), never a zone, the unspecified address, a
// multicast address or an IPv6 link-local address. A daemon override never names a server in the ranges the node
// resolver refuses unless the node environment configures the server (internal/resolver AlwaysRefused): those can be
// configured only in SCANTOR_NODE_DNS_*. Bundled into the UI, so it parses addresses with ip.ts (no node:net).

import { type IpRange, parseCidr, parseIp, parseIpv4, parseIpv6, rangeContains, unmapIpv4 } from './ip'

/**
 * The ranges of internal/resolver AlwaysRefused: private, loopback, link-local, shared, benchmark, multicast and
 * reserved space and the NAT64 prefixes (test/shared/dns-servers.test.ts compares them with the Go list).
 */
export const ALWAYS_REFUSED_RANGES = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
  '64:ff9b::/96',
  '64:ff9b:1::/48',
] as const

/** Why a value is not a DNS server a daemon override may name. */
export type DnsServerProblem = 'syntax' | 'zone' | 'notUnicast' | 'linkLocal' | 'alwaysRefused'

const PORT = /^([1-9]\d{0,3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])$/
const IPV4_WITH_PORT = /^([\d.]+):(\d+)$/
const BRACKETED = /^\[([^\]]+)\]:(\d+)$/

/** A range of the fixed lists below, which are valid by construction. */
function parseRange(cidr: string): IpRange {
  return parseCidr(cidr)!
}

const REFUSED = ALWAYS_REFUSED_RANGES.map(parseRange)
const MULTICAST = ['224.0.0.0/4', 'ff00::/8'].map(parseRange)
const IPV6_LINK_LOCAL = parseRange('fe80::/10')

/** Splits a server into its address and port text (53 without a port), or null when its shape is wrong. */
function splitServer(value: string): { address: string; port: string } | null {
  if (parseIpv4(value)) return { address: value, port: '53' }
  const bracketed = BRACKETED.exec(value)
  if (bracketed) return bracketed[1]!.includes(':') ? { address: bracketed[1]!, port: bracketed[2]! } : null
  const withPort = IPV4_WITH_PORT.exec(value)
  if (withPort) return { address: withPort[1]!, port: withPort[2]! }
  // An IPv6 address without brackets has no port.
  return value.includes(':') && !value.includes('[') && !value.includes(']') ? { address: value, port: '53' } : null
}

/**
 * Why `value` is not a DNS server, or null when it is one: the syntax (`syntax`, `zone`) and the unicast rules
 * (`notUnicast`, `linkLocal`) of every DNS server setting; with `override`, also the ranges only the node environment
 * may name (`alwaysRefused`, internal/resolver AlwaysRefused after unmapping an IPv4-mapped address).
 */
export function dnsServerProblem(value: string, options: { override: boolean }): DnsServerProblem | null {
  const parts = splitServer(value)
  if (!parts || !PORT.test(parts.port)) return 'syntax'
  const zone = parts.address.indexOf('%')
  if (zone >= 0) return parseIpv6(parts.address.slice(0, zone)) ? 'zone' : 'syntax'
  const parsed = parseIp(parts.address)
  if (!parsed) return 'syntax'
  const address = unmapIpv4(parsed)
  if (address.every((byte) => byte === 0) || MULTICAST.some((range) => rangeContains(range, address))) return 'notUnicast'
  if (rangeContains(IPV6_LINK_LOCAL, address)) return 'linkLocal'
  if (options.override && REFUSED.some((range) => rangeContains(range, address))) return 'alwaysRefused'
  return null
}

/** A DNS server of any setting (the syntax and unicast rules of dnsServerProblem, without the override ranges). */
export function isDnsServer(value: string): boolean {
  return dnsServerProblem(value, { override: false }) === null
}

/** The validation message of a DNS server problem; `allowHost` for lists that also take the keyword `host`. */
export function dnsServerProblemMessage(problem: DnsServerProblem, allowHost: boolean): string {
  switch (problem) {
    case 'syntax':
      return allowHost ? 'must be an IP address, ip:port, [v6]:port or host' : 'must be an IP address, ip:port or [v6]:port'
    case 'zone':
      return 'zoned addresses are not supported'
    case 'notUnicast':
      return 'must be a unicast address (not unspecified or multicast)'
    case 'linkLocal':
      return 'IPv6 link-local addresses are not supported'
    case 'alwaysRefused':
      return 'private and special-purpose servers can only be configured in the node environment (SCANTOR_NODE_DNS_*)'
  }
}

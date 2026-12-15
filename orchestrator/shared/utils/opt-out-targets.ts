import { getPublicSuffix } from 'tldts'
import { ALWAYS_REFUSED_RANGES } from './dns-servers'
import type { OptOutTargetKind } from './enums'
import {
  formatIp,
  formatRange,
  ipv4AddressCount,
  type IpRange,
  maskRange,
  parseAddressOrCidr,
  parseCidr,
  parseIp,
  parseIpv4,
  rangeContains,
  rangesOverlap,
  unmapIpv4,
} from './ip'

// Opt-out targets (docs/api.md, tag opt-outs): the one parser every channel uses (the opt-out form, the admin API, the CLI
// through the API, MCP and the UI), so a target is refused or canonicalized the same way everywhere. A target is an IP
// address, a CIDR range, a domain (which covers its subdomains) or an AS number. Private and special-purpose ranges,
// very broad ranges, local and special-use names, public suffixes and reserved AS numbers are refused. Also the bounds of
// the opt-out list and the coverage of a selection that needs a confirmation (R26), counted alike by the server and the
// UI. Bundled into the UI; the only module that imports tldts (the Public Suffix List).

/** The shortest IPv4 prefix a target may have. */
export const OPT_OUT_MIN_IPV4_PREFIX = 8
/** The shortest IPv6 prefix a target may have. */
export const OPT_OUT_MIN_IPV6_PREFIX = 16
/** ALWAYS_REFUSED_RANGES (dns-servers.ts) plus the IPv4-mapped IPv6 range ::ffff:0:0/96. */
export const OPT_OUT_REFUSED_RANGES: readonly string[] = [...ALWAYS_REFUSED_RANGES, '::ffff:0:0/96']
/** Names refused as themselves or as a suffix (label boundary). */
export const OPT_OUT_REFUSED_NAMES = ['localhost', 'local', 'invalid', 'onion', 'arpa', 'internal'] as const
/** Refused AS number ranges, inclusive: AS 0, AS_TRANS, the private ranges, the last ones of both number spaces. */
export const OPT_OUT_REFUSED_ASNS: readonly (readonly [number, number])[] = [
  [0, 0],
  [23456, 23456],
  [64512, 65534],
  [65535, 65535],
  [4200000000, 4294967294],
  [4294967295, 4294967295],
]
export const OPT_OUT_TARGET_INPUT_MAX_LENGTH = 300
/** Targets per request (defined here, re-exported by shared/schemas/opt-outs.ts: no import cycle). */
export const OPT_OUT_REQUEST_MAX_TARGETS = 32
/** `asn` targets per request: every one of them costs an announced-prefixes lookup of the preview job. */
export const OPT_OUT_REQUEST_MAX_ASNS = 4
/** IPv6 prefixes shorter than this length are "short": broad enough for a confirmation and for their own cap. */
export const OPT_OUT_SHORT_IPV6_PREFIX = 32
/** Aggregate caps of the compiled list: 1/64 of the IPv4 space, and few IPv6 prefixes shorter than /32. */
export const OPT_OUT_MAX_IPV4_ADDRESSES = 2 ** 26
export const OPT_OUT_MAX_SHORT_IPV6_PREFIXES = 16
/**
 * A create, an approval or an import that adds more IPv4 addresses than this needs `confirm: true` (422
 * confirmationRequired).
 */
export const OPT_OUT_CONFIRM_IPV4_ADDRESSES = 65_536
/** Entries per import of the opt-out list (re-exported by shared/schemas/opt-outs.ts). */
export const OPT_OUT_IMPORT_MAX_ENTRIES = 10_000
/** The issues a refused import returns; `details.issueCount` counts all of them. */
export const OPT_OUT_IMPORT_MAX_ISSUES = 100
/**
 * The body of an import (server/utils/body-limits.ts, unless SCANTOR_MAX_REQUEST_BYTES is larger) and the file the
 * dashboard reads for one: room for its 10 000 entries with notes.
 */
export const OPT_OUT_IMPORT_MAX_BYTES = 16 * 1024 ** 2

const MAX_ASN = 4_294_967_295
const MAX_DOMAIN_LENGTH = 253
const LINE_INPUT_MAX_LENGTH = 80

export interface OptOutTarget {
  kind: OptOutTargetKind
  value: string
}

export type OptOutTargetProblem =
  'empty' | 'tooLong' | 'syntax' | 'zone' | 'wildcard' | 'special' | 'tooBroad' | 'reservedName' | 'singleLabel' | 'publicSuffix' | 'reservedAsn' | 'asnPrefix'

export type ParsedOptOutTarget = { ok: true; target: OptOutTarget } | { ok: false; problem: OptOutTargetProblem; message: string }

export interface OptOutTargetLineIssue {
  /** 1-based; 0 for the whole list */
  line: number
  input: string
  message: string
}

const PROBLEM_MESSAGES: Record<OptOutTargetProblem, string> = {
  empty: 'is empty',
  tooLong: 'is too long',
  syntax: 'must be an IP address, a CIDR range, a domain or an AS number (AS64500)',
  zone: 'zoned IPv6 addresses are not supported',
  wildcard: 'write the domain without "*." (a domain covers its subdomains)',
  special: 'private, local and other special-purpose addresses cannot be opted out',
  tooBroad: 'the range is too broad (at most /8 for IPv4 and /16 for IPv6)',
  reservedName: 'local and special-use names cannot be opted out',
  singleLabel: 'must be a fully qualified domain (example.org)',
  publicSuffix: 'public suffixes (co.uk, github.io) cannot be opted out; enter a registered domain',
  reservedAsn: 'reserved and private AS numbers cannot be opted out',
  asnPrefix: 'write AS numbers with the AS prefix (AS64500)',
}

export function optOutTargetProblemMessage(problem: OptOutTargetProblem): string {
  return PROBLEM_MESSAGES[problem]
}

const REFUSED_RANGES: readonly IpRange[] = OPT_OUT_REFUSED_RANGES.map((cidr) => parseCidr(cidr)!)

/** Whether a range shares an address with OPT_OUT_REFUSED_RANGES (private and special-purpose ranges). */
export function overlapsRefusedRange(range: IpRange): boolean {
  return REFUSED_RANGES.some((refused) => rangesOverlap(refused, range))
}
/** IPv4-mapped IPv6 addresses: a CIDR inside it is the IPv4 range it maps. */
const IPV4_MAPPED = parseCidr('::ffff:0:0/96')!

const URL_INPUT = /^https?:\/\//i
const ASN_INPUT = /^as(\d{1,10})$/i
const DIGITS = /^\d+$/
const DOTTED_QUAD = /^\d+\.\d+\.\d+\.\d+$/
const PREFIX_BITS = /^(0|[1-9]\d{0,2})$/
/** The characters a domain may be written with before IDNA: Unicode letters, marks and digits, `-` and `.`. */
const DOMAIN_INPUT = /^[\p{L}\p{M}\p{N}.-]+$/u
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

const fail = (problem: OptOutTargetProblem): ParsedOptOutTarget => ({ ok: false, problem, message: PROBLEM_MESSAGES[problem] })
const ok = (kind: OptOutTargetKind, value: string): ParsedOptOutTarget => ({ ok: true, target: { kind, value } })

function isRefusedAsn(asn: number): boolean {
  return OPT_OUT_REFUSED_ASNS.some(([first, last]) => asn >= first && asn <= last)
}

/** `addr/bits`: an ip target for a full-length prefix, else a cidr target of the masked range. */
function parseRangeTarget(s: string): ParsedOptOutTarget {
  const slash = s.lastIndexOf('/')
  const address = s.slice(0, slash)
  const bitsText = s.slice(slash + 1)
  if (address.includes('%')) return fail('zone')
  const bytes = parseIp(address)
  if (!bytes || !PREFIX_BITS.test(bitsText)) return fail('syntax')
  let range: IpRange = { bytes, bits: Number(bitsText) }
  if (range.bits > bytes.length * 8) return fail('syntax')
  if (bytes.length === 16 && range.bits >= 96 && rangeContains(IPV4_MAPPED, bytes)) range = { bytes: bytes.slice(12), bits: range.bits - 96 }
  range = maskRange(range)
  const v4 = range.bytes.length === 4
  if (range.bits < (v4 ? OPT_OUT_MIN_IPV4_PREFIX : OPT_OUT_MIN_IPV6_PREFIX)) return fail('tooBroad')
  if (overlapsRefusedRange(range)) return fail('special')
  if (range.bits === range.bytes.length * 8) return ok('ip', formatIp(range.bytes))
  return ok('cidr', formatRange(range))
}

function parseAddressTarget(s: string): ParsedOptOutTarget {
  if (s.includes('%')) return fail('zone')
  const parsed = parseIp(s)
  if (!parsed) return fail('syntax')
  const bytes = unmapIpv4(parsed)
  if (REFUSED_RANGES.some((refused) => rangeContains(refused, bytes))) return fail('special')
  return ok('ip', formatIp(bytes))
}

function parseDomainTarget(input: string): ParsedOptOutTarget {
  if (input.startsWith('*.')) return fail('wildcard')
  const s = input.endsWith('.') ? input.slice(0, -1) : input
  if (!DOMAIN_INPUT.test(s)) return fail('syntax')
  let host: string
  try {
    // The URL parser does IDNA: Unicode labels become lowercase A-labels, in browsers and in Node alike.
    host = new URL(`http://${s}/`).hostname
  } catch {
    return fail('syntax')
  }
  // The URL parser reads numeric hosts (1.2.3, 0x7f.1) as IPv4 addresses.
  if (parseIpv4(host)) return fail('syntax')
  if (OPT_OUT_REFUSED_NAMES.some((name) => host === name || host.endsWith(`.${name}`))) return fail('reservedName')
  const labels = host.split('.')
  if (labels.length < 2) return fail('singleLabel')
  if (host.length > MAX_DOMAIN_LENGTH || labels.some((label) => !LABEL.test(label)) || DIGITS.test(labels.at(-1)!)) return fail('syntax')
  // Unknown top-level domains (.test, .example) have their last label as suffix, so their names stay allowed.
  if (getPublicSuffix(host, { allowPrivateDomains: true }) === host) return fail('publicSuffix')
  return ok('domain', host)
}

/**
 * Parses and canonicalizes one target: an `ip` (an IPv4-mapped address as IPv4, IPv6 in RFC 5952 form), a `cidr` (the
 * masked range; a full-length prefix is an `ip`), a `domain` (lowercase A-labels, no trailing dot) or an `asn`
 * (`AS<n>`). A URL is reduced to its host first, since people paste URLs into the form.
 */
export function parseOptOutTarget(input: string): ParsedOptOutTarget {
  let s = input.trim()
  if (s === '') return fail('empty')
  if (s.length > OPT_OUT_TARGET_INPUT_MAX_LENGTH) return fail('tooLong')
  if (URL_INPUT.test(s)) {
    try {
      s = new URL(s).hostname.replace(/^\[(.*)\]$/, '$1')
    } catch {
      return fail('syntax')
    }
  }
  const asn = ASN_INPUT.exec(s)
  if (asn) {
    const number = Number(asn[1])
    if (number > MAX_ASN) return fail('syntax')
    if (isRefusedAsn(number)) return fail('reservedAsn')
    return ok('asn', `AS${number}`)
  }
  if (DIGITS.test(s)) return fail('asnPrefix')
  if (s.includes('/')) return parseRangeTarget(s)
  if (s.includes(':') || DOTTED_QUAD.test(s)) return parseAddressTarget(s)
  return parseDomainTarget(s)
}

/**
 * Parses a list of targets, one per line: blank lines are skipped, duplicates (same kind and value) dropped, and every
 * target comes with its 1-based line. An invalid line is an issue with its (shortened) text; more than `max` distinct
 * targets add one issue with line 0 (`at most <max> targets`) and keep the first `max`.
 */
export function parseOptOutTargetLines(
  text: string,
  max: number = OPT_OUT_REQUEST_MAX_TARGETS,
): { targets: { line: number; target: OptOutTarget }[]; issues: OptOutTargetLineIssue[] } {
  const targets: { line: number; target: OptOutTarget }[] = []
  const issues: OptOutTargetLineIssue[] = []
  const seen = new Set<string>()
  let distinct = 0
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (line === '') continue
    const parsed = parseOptOutTarget(line)
    if (!parsed.ok) {
      issues.push({ line: index + 1, input: line.slice(0, LINE_INPUT_MAX_LENGTH), message: parsed.message })
      continue
    }
    const key = `${parsed.target.kind} ${parsed.target.value}`
    if (seen.has(key)) continue
    seen.add(key)
    distinct++
    if (targets.length < max) targets.push({ line: index + 1, target: parsed.target })
  }
  if (distinct > max) issues.push({ line: 0, input: '', message: `at most ${max} targets` })
  return { targets, issues }
}

/** Whether the domain opt-out `entry` covers `name`: the name itself or a subdomain (both canonical). */
export function domainCovers(entry: string, name: string): boolean {
  return name === entry || name.endsWith(`.${entry}`)
}

/** The address range of an ip (/32 or /128) or cidr target; null for domain and asn targets. */
export function targetRange(target: OptOutTarget): IpRange | null {
  return target.kind === 'ip' || target.kind === 'cidr' ? parseAddressOrCidr(target.value) : null
}

// ── coverage of a selection (R26) ───────────────────────────────────────────

/** One target a create, an approval or an import would add. */
export interface OptOutCoverageItem extends OptOutTarget {
  /** domains: whether their addresses are blocked too (ignored for other kinds) */
  blockAddresses: boolean
  /** domains: the IPv4 addresses of their preview or resolution; null or absent while unknown */
  ipv4Addresses?: number | null
}

/** What a selection adds, for the confirmation of broad selections (the details of a 422 confirmationRequired). */
export interface OptOutCoverage {
  ipv4Addresses: number
  ipv6Prefixes: number
  asns: number
}

/**
 * The coverage a selection adds: the IPv4 addresses of its IPv4 ranges and of its domains with address blocking, its
 * IPv6 ranges shorter than /32 and its AS numbers.
 */
export function optOutCoverageOf(items: readonly OptOutCoverageItem[]): OptOutCoverage {
  const coverage: OptOutCoverage = { ipv4Addresses: 0, ipv6Prefixes: 0, asns: 0 }
  for (const item of items) {
    if (item.kind === 'asn') coverage.asns++
    else if (item.kind === 'domain') coverage.ipv4Addresses += item.blockAddresses ? (item.ipv4Addresses ?? 0) : 0
    else {
      const range = targetRange(item)
      if (!range) continue
      if (range.bytes.length === 4) coverage.ipv4Addresses += ipv4AddressCount(range.bits)
      else if (range.bits < OPT_OUT_SHORT_IPV6_PREFIX) coverage.ipv6Prefixes++
    }
  }
  return coverage
}

/** Whether a selection with this coverage needs `confirm: true`: an AS number, a short IPv6 range or many IPv4 addresses. */
export function needsOptOutConfirmation(coverage: OptOutCoverage): boolean {
  return coverage.ipv4Addresses > OPT_OUT_CONFIRM_IPV4_ADDRESSES || coverage.ipv6Prefixes > 0 || coverage.asns > 0
}

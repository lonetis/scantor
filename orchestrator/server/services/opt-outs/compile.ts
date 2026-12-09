import { createHash } from 'node:crypto'
import type { OptOutBlocklistError, OptOutExclusionCode } from '#shared/utils/enums'
import { type IpRange, parseAddressOrCidr } from '#shared/utils/ip'
import { OPT_OUT_MAX_IPV4_ADDRESSES, OPT_OUT_MAX_SHORT_IPV6_PREFIXES, overlapsRefusedRange, targetRange } from '#shared/utils/opt-out-targets'
import type { OptOutBlocklistDoc, OptOutDoc } from '../../types/documents'
import { type Interval, intervalsOf, intervalsToCidrs, isCovered, mergeIntervals, rangeToInterval, shortIpv6Count, subtractIntervals } from './prefixes'

// The compile of the blocklist (docs/api.md tag opt-outs, docs/nodes.md §9.4): the aggregated IPv4 and IPv6 prefixes
// and the domain names every node enforces, from the opt-outs and the addresses and prefixes their latest successful
// resolutions kept. Pure: the refresh job loads the inputs and writes the result.
//
// - ip and cidr opt-outs contribute their range; a domain with address blocking its kept addresses; an AS number its
//   kept announced prefixes (no admin acceptance step: a domain owner can only make scantor scan less).
// - The master hosts' addresses are subtracted, so no compile ever blocks a host of the master.
// - Caps by exclusion: domain and asn contributions that push the list beyond the prefix cap or the aggregate address
//   caps are left out, the largest first, instead of freezing the list; ip and cidr opt-outs are never left out (create
//   and approve refuse them beyond the address caps; beyond the prefix cap, which create and approve do not check, the
//   compile fails with tooManyPrefixes and keeps the previous lists). The ranking of a cap is fixed, so the number of
//   contributions to leave out is searched (O(log n) rebuilds of the list) instead of rebuilding after each one.
// - Domain caps stay errors that keep the previous list (the domains are admin-made, one by one).

export const BLOCKLIST_MAX_PREFIXES = 100_000
export const BLOCKLIST_MAX_DOMAINS = 10_000
export const BLOCKLIST_MAX_DOMAIN_BYTES = 262_144

export type CompileEntry = Pick<OptOutDoc, '_id' | 'kind' | 'value' | 'blockAddresses' | 'resolution'>

export interface CompileInput {
  entries: CompileEntry[]
  /** the master hosts' current addresses (validate.ts masterHostAddresses), as /32 or /128 */
  masterAddresses: readonly string[]
}

export type CompileResult =
  | {
      ok: true
      v4: string[]
      v6: string[]
      domains: string[]
      sha256: string
      counts: OptOutBlocklistDoc['counts']
      /** domain and asn entries left out by a cap, with the code the refresh job writes into their resolution.excluded */
      excluded: { id: string; code: OptOutExclusionCode }[]
    }
  | { ok: false; code: OptOutBlocklistError; message: string }

export interface BlocklistLists {
  v4: readonly string[]
  v6: readonly string[]
  domains: readonly string[]
}

/** Lowercase hex SHA-256 of `JSON.stringify({v4, v6, domains})` (key order exactly v4, v6, domains). */
export function blocklistSha256(lists: BlocklistLists): string {
  return createHash('sha256')
    .update(JSON.stringify({ v4: lists.v4, v6: lists.v6, domains: lists.domains }))
    .digest('hex')
}

/** One opt-out's share of the address lists. */
interface Contribution {
  id: string
  value: string
  variable: boolean
  v4: Interval[]
  v6: Interval[]
  /** prefixes it adds (addresses of a domain, announced prefixes of an AS number) */
  prefixCount: number
  ipv4Addresses: number
  /** its IPv6 prefixes shorter than /32 after aggregation (two adjacent /32s are one /31) */
  shortIpv6: number
  /** the size of its IPv6 space (the fallback ranking of the short-IPv6 cap) */
  ipv6Space: number
}

function intervalSize(list: readonly Interval[]): number {
  return list.reduce((sum, interval) => sum + Number(interval.end - interval.start + 1n), 0)
}

/**
 * The ranges an opt-out contributes to the blocklist before the caps: an ip or cidr its range, a domain with address
 * blocking its kept addresses, an AS number its kept announced prefixes, whatever the state of their resolution (a
 * failed one keeps its last data); special-purpose ranges dropped (defense in depth: the refresh drops them already).
 * checkOptOut matches against the same ranges.
 */
export function contributedRanges(entry: Pick<OptOutDoc, 'kind' | 'value' | 'blockAddresses' | 'resolution'>): IpRange[] {
  if (entry.kind === 'ip' || entry.kind === 'cidr') {
    const range = targetRange({ kind: entry.kind, value: entry.value })
    return range ? [range] : []
  }
  const kept = entry.kind === 'asn' ? entry.resolution?.prefixes : entry.blockAddresses ? entry.resolution?.addresses : null
  return (kept ?? []).flatMap((text) => parseAddressOrCidr(text) ?? []).filter((range) => !overlapsRefusedRange(range))
}

function contributionOf(entry: CompileEntry): Contribution | null {
  const ranges = contributedRanges(entry)
  if (ranges.length === 0) return null
  const v4 = mergeIntervals(ranges.filter((range) => range.bytes.length === 4).map(rangeToInterval))
  const v6 = mergeIntervals(ranges.filter((range) => range.bytes.length === 16).map(rangeToInterval))
  return {
    id: entry._id,
    value: entry.value,
    variable: entry.kind === 'domain' || entry.kind === 'asn',
    v4,
    v6,
    prefixCount: ranges.length,
    ipv4Addresses: intervalSize(v4),
    shortIpv6: v6.length === 0 ? 0 : shortIpv6Count(intervalsToCidrs(v6, 6)),
    ipv6Space: intervalSize(v6),
  }
}

interface Built {
  v4: string[]
  v6: string[]
  ipv4Addresses: number
}

function build(contributions: readonly Contribution[], master: { v4: Interval[]; v6: Interval[] }): Built {
  const v4 = subtractIntervals(
    contributions.flatMap((contribution) => contribution.v4),
    master.v4,
  )
  const v6 = subtractIntervals(
    contributions.flatMap((contribution) => contribution.v6),
    master.v6,
  )
  return { v4: intervalsToCidrs(v4, 4), v6: intervalsToCidrs(v6, 6), ipv4Addresses: intervalSize(v4) }
}

/**
 * The variable contributions whose first key is positive, largest first by `key` (descending, then the value
 * ascending): the order a cap leaves them out in. Keys are fixed per contribution, so one ranking serves a whole cap.
 */
function ranked(contributions: readonly Contribution[], key: (contribution: Contribution) => number[]): Contribution[] {
  const candidates = contributions.filter((contribution) => contribution.variable && key(contribution)[0]! > 0)
  return candidates.sort((a, b) => {
    const [ka, kb] = [key(a), key(b)]
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return kb[i]! - ka[i]!
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0
  })
}

/**
 * The fewest leading contributions of `order` to leave out of `included` so that `fits` holds, with the list built
 * without them; null when the list does not fit even without all of them. Galloping, then binary search: O(log n)
 * builds instead of one per exclusion. The cut found fits and one fewer does not, which is the cut of excluding one at a
 * time whenever fitting is monotone in the cut (the address caps are; aggregation makes the prefix cap almost so).
 */
function cutPoint(
  included: readonly Contribution[],
  order: readonly Contribution[],
  master: { v4: Interval[]; v6: Interval[] },
  fits: (built: Built) => boolean,
): { count: number; built: Built } | null {
  const without = (count: number) => {
    const left = new Set(order.slice(0, count))
    return build(
      included.filter((contribution) => !left.has(contribution)),
      master,
    )
  }
  // Galloping: the first power of two that fits (or all of them).
  let low = 0
  let high = Math.min(1, order.length)
  let builtHigh = without(high)
  while (!fits(builtHigh)) {
    if (high === order.length) return null
    low = high
    high = Math.min(high * 2, order.length)
    builtHigh = without(high)
  }
  // Binary search in (low, high]: `low` does not fit, `high` does.
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    const built = without(middle)
    if (fits(built)) {
      high = middle
      builtHigh = built
    } else {
      low = middle
    }
  }
  return { count: high, built: builtHigh }
}

/** The domains of the list: sorted unique domain values without the domains another one covers. */
export function compileDomains(values: Iterable<string>): string[] {
  const unique = new Set(values)
  const kept: string[] = []
  for (const value of unique) {
    const labels = value.split('.')
    let covered = false
    for (let i = 1; i < labels.length && !covered; i++) covered = unique.has(labels.slice(i).join('.'))
    if (!covered) kept.push(value)
  }
  return kept.sort()
}

/** The domain cap a compiled domain list exceeds, with its message, or null. */
export function domainCapProblem(domains: readonly string[]): { code: 'tooManyDomains' | 'domainsTooLarge'; message: string } | null {
  if (domains.length > BLOCKLIST_MAX_DOMAINS) {
    return { code: 'tooManyDomains', message: `the blocklist would hold ${domains.length} domains (at most ${BLOCKLIST_MAX_DOMAINS})` }
  }
  const bytes = domains.reduce((sum, domain) => sum + domain.length + 1, 0)
  if (bytes > BLOCKLIST_MAX_DOMAIN_BYTES) {
    return { code: 'domainsTooLarge', message: `the domains of the blocklist would take ${bytes} bytes (at most ${BLOCKLIST_MAX_DOMAIN_BYTES})` }
  }
  return null
}

export function compileBlocklist(input: CompileInput): CompileResult {
  const domains = compileDomains(input.entries.filter((entry) => entry.kind === 'domain').map((entry) => entry.value))
  const domainProblem = domainCapProblem(domains)
  if (domainProblem) return { ok: false, ...domainProblem }

  const master = intervalsOf(input.masterAddresses)
  let included = input.entries.flatMap((entry) => contributionOf(entry) ?? [])
  const excluded: { id: string; code: OptOutExclusionCode }[] = []
  let built = build(included, master)
  /** Leaves out the leading contributions of `order` that `fits` needs; false when even all of them do not suffice. */
  const excludeFor = (order: Contribution[], code: OptOutExclusionCode, fits: (built: Built) => boolean): boolean => {
    if (fits(built)) return true
    const cut = cutPoint(included, order, master, fits)
    if (!cut) return false
    const left = new Set(order.slice(0, cut.count))
    for (const contribution of left) excluded.push({ id: contribution.id, code })
    included = included.filter((contribution) => !left.has(contribution))
    built = cut.built
    return true
  }

  const prefixesFit = (list: Built) => list.v4.length + list.v6.length <= BLOCKLIST_MAX_PREFIXES
  if (
    !excludeFor(
      ranked(included, (contribution) => [contribution.prefixCount, contribution.ipv4Addresses]),
      'tooManyPrefixes',
      prefixesFit,
    )
  ) {
    const total = built.v4.length + built.v6.length
    return { ok: false, code: 'tooManyPrefixes', message: `the blocklist would hold ${total} prefixes (at most ${BLOCKLIST_MAX_PREFIXES})` }
  }
  // Leaving contributions out only lowers the IPv4 total, so the short-IPv6 cap is handled after it. When only ip and
  // cidr opt-outs are left over a cap, the list is compiled as is: they were accepted against these caps (create and
  // approve), and an over-covering list fails safe.
  const ipv4Fits = (list: Built) => list.ipv4Addresses <= OPT_OUT_MAX_IPV4_ADDRESSES
  excludeFor(
    ranked(included, (contribution) => [contribution.ipv4Addresses, contribution.prefixCount]),
    'tooManyAddresses',
    ipv4Fits,
  )
  // Short IPv6 prefixes also arise from merging across contributions (adjacent /32s of two AS numbers form a /31): after
  // the contributions with short prefixes of their own, the ones with the most IPv6 space go.
  const ipv6Fits = (list: Built) => shortIpv6Count(list.v6) <= OPT_OUT_MAX_SHORT_IPV6_PREFIXES
  const byShortIpv6 = ranked(included, (contribution) => [contribution.shortIpv6, contribution.prefixCount])
  const bySpace = ranked(
    included.filter((contribution) => contribution.shortIpv6 === 0),
    (contribution) => [contribution.ipv6Space, contribution.prefixCount],
  )
  excludeFor([...byShortIpv6, ...bySpace], 'tooManyAddresses', ipv6Fits)

  const sha256 = blocklistSha256({ v4: built.v4, v6: built.v6, domains })
  return {
    ok: true,
    v4: built.v4,
    v6: built.v6,
    domains,
    sha256,
    counts: {
      optOuts: input.entries.length,
      v4: built.v4.length,
      v6: built.v6.length,
      domains: domains.length,
      ipv4Addresses: built.ipv4Addresses,
      excluded: excluded.length,
    },
    excluded,
  }
}

/**
 * The revisions after a compile: `revision` + 1 whenever the sha256 changes; `requiredRevision` advances only when
 * the compiled address set is not a subset of the previous one (domain-only changes never gate placement), and is null
 * while no address is compiled.
 */
export function nextRevisions(
  previous: Pick<OptOutBlocklistDoc, 'revision' | 'requiredRevision' | 'sha256' | 'v4' | 'v6'> | null,
  compiled: { sha256: string; v4: readonly string[]; v6: readonly string[] },
): { revision: number; requiredRevision: number | null; changed: boolean } {
  const hasAddresses = compiled.v4.length + compiled.v6.length > 0
  if (!previous) return { revision: 1, requiredRevision: hasAddresses ? 1 : null, changed: true }
  if (previous.sha256 === compiled.sha256) return { revision: previous.revision, requiredRevision: previous.requiredRevision, changed: false }
  const revision = previous.revision + 1
  if (!hasAddresses) return { revision, requiredRevision: null, changed: true }
  const next = intervalsOf([...compiled.v4, ...compiled.v6])
  const before = intervalsOf([...previous.v4, ...previous.v6])
  const subset = isCovered(next.v4, before.v4) && isCovered(next.v6, before.v6)
  return { revision, requiredRevision: subset && previous.requiredRevision !== null ? previous.requiredRevision : revision, changed: true }
}

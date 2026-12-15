import { lookup } from 'node:dns/promises'
import { formatIp, type IpBytes, parseAddressOrCidr, parseIp, rangeContains, unmapIpv4 } from '#shared/utils/ip'
import {
  domainCovers,
  OPT_OUT_MAX_IPV4_ADDRESSES,
  OPT_OUT_MAX_SHORT_IPV6_PREFIXES,
  OPT_OUT_SHORT_IPV6_PREFIX,
  type OptOutTarget,
  targetRange,
} from '#shared/utils/opt-out-targets'
import { type Config, useConfig } from '../../utils/config'
import { comparableHostname } from '../../utils/hostname'
import { useCollections } from '../../utils/mongo'
import { BLOCKLIST_ID } from './blocklist'
import { compileDomains, domainCapProblem } from './compile'
import { intervalsOf, intervalsToCidrs, mergeIntervals, shortIpv6Count } from './prefixes'

// Checks of the admin channels (create, approve, import, update; docs/api.md tag opt-outs): no opt-out may cover a host
// of the master (its public, editor, tunnel, disclaimer, S3, AMQP and registry hosts), the list stays within the
// aggregate caps, and broad selections need an explicit confirmation (optOutCoverageOf,
// shared/utils/opt-out-targets.ts, counted alike by the UI). The public form never runs these checks: it would confirm
// guessed master hosts to anonymous visitors (the preview job records them for admins instead), and whatever slips
// through is subtracted by the compile (masterHostAddresses).

const MASTER_ADDRESS_TTL_MS = 5 * 60_000
const LOOKUP_TIMEOUT_MS = 5000

export type HostLookup = (host: string) => Promise<string[]>

const systemLookup: HostLookup = async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address)

let hostLookup: HostLookup = systemLookup
/** The last successful lookup of each master host name (kept when a later lookup fails). */
const addressCache = new Map<string, { addresses: IpBytes[]; at: number }>()

/** Replaces the address lookup of master host names and empties its cache (null restores the system resolver). */
export function setMasterHostLookupForTesting(lookupFn: HostLookup | null): void {
  hostLookup = lookupFn ?? systemLookup
  addressCache.clear()
}

type MasterHostConfig = Pick<
  Config,
  'publicUrl' | 'editorUrl' | 'tunnelUrl' | 'disclaimerUrl' | 's3PublicUrl' | 'amqpPublicUrl' | 'registryPublicHost' | 'internalUrl'
>

function hostnameOf(url: string): string | null {
  try {
    const hostname = comparableHostname(new URL(url).hostname)
    return hostname === '' ? null : hostname
  } catch {
    return null
  }
}

/** The host names (comparableHostname: lowercase, without brackets or a trailing dot) of every endpoint of the master. */
export function masterHosts(config: MasterHostConfig): string[] {
  const urls = [
    config.publicUrl,
    config.editorUrl,
    config.tunnelUrl,
    config.disclaimerUrl,
    config.s3PublicUrl,
    config.amqpPublicUrl,
    `http://${config.registryPublicHost}`,
  ]
  const hosts = urls.flatMap((url) => (url === null ? [] : (hostnameOf(url) ?? [])))
  // The internal URL is a compose service name, unless an operator pointed it at a DNS name.
  const internal = hostnameOf(config.internalUrl)
  if (internal?.includes('.')) hosts.push(internal)
  return [...new Set(hosts)]
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

async function addressesOf(host: string, now: number): Promise<IpBytes[]> {
  const literal = parseIp(host)
  if (literal) return [unmapIpv4(literal)]
  const cached = addressCache.get(host)
  if (cached && now - cached.at < MASTER_ADDRESS_TTL_MS) return cached.addresses
  try {
    const addresses = (await withTimeout(hostLookup(host), LOOKUP_TIMEOUT_MS)).flatMap((address) => {
      const bytes = parseIp(address)
      return bytes ? [unmapIpv4(bytes)] : []
    })
    addressCache.set(host, { addresses, at: now })
    return addresses
  } catch {
    // A failed lookup keeps the host's last known addresses.
    return cached?.addresses ?? []
  }
}

async function masterHostEntries(): Promise<{ host: string; addresses: IpBytes[] }[]> {
  const now = Date.now()
  return Promise.all(masterHosts(useConfig()).map(async (host) => ({ host, addresses: await addressesOf(host, now) })))
}

/**
 * The current addresses of the master hosts as /32 or /128: IP literals as they are, names through the system resolver
 * (cached 5 min per host; a failed lookup keeps the last known addresses).
 */
export async function masterHostAddresses(): Promise<string[]> {
  const addresses = new Set<string>()
  for (const entry of await masterHostEntries()) {
    for (const bytes of entry.addresses) addresses.add(`${formatIp(bytes)}/${bytes.length * 8}`)
  }
  return [...addresses]
}

/** The master host a target covers by name (domain) or address (ip, cidr), or null. AS numbers are checked by preview. */
export async function masterHostConflict(target: OptOutTarget): Promise<string | null> {
  if (target.kind === 'asn') return null
  if (target.kind === 'domain') {
    return masterHosts(useConfig()).find((host) => parseIp(host) === null && domainCovers(target.value, host)) ?? null
  }
  const range = targetRange(target)
  if (!range) return null
  return (await masterHostEntries()).find((entry) => entry.addresses.some((bytes) => rangeContains(range, bytes)))?.host ?? null
}

/** The master host one of whose addresses lies in one of `ranges` (a preview's addresses or prefixes), or null. */
export async function masterHostInRanges(ranges: readonly string[]): Promise<string | null> {
  const parsed = ranges.flatMap((text) => parseAddressOrCidr(text) ?? [])
  if (parsed.length === 0) return null
  return (await masterHostEntries()).find((entry) => entry.addresses.some((bytes) => parsed.some((range) => rangeContains(range, bytes))))?.host ?? null
}

// ── caps ────────────────────────────────────────────────────────────────────

/** One target an approval or a create would add to the list. */
export interface SelectionItem {
  target: OptOutTarget
  /** domains: whether their addresses are blocked too (always true for other kinds) */
  blockAddresses: boolean
  /** domains: the addresses the target would add, from its preview or resolution (at most 64) */
  ranges: readonly string[]
  /**
   * The IPv4 addresses the target would add, from its preview or resolution: a domain's (also in `ranges`), an AS
   * number's aggregate (its prefixes are never stored per request); null while unknown
   */
  ipv4Addresses: number | null
  /** an AS number: the IPv6 prefixes shorter than /32 of its preview's aggregate; null while unknown or for other kinds */
  shortIpv6Prefixes: number | null
}

/** The prefixes an item adds to the address lists (an AS number adds its aggregates instead, addressCapMessage). */
function itemPrefixes(item: SelectionItem): string[] {
  if (item.target.kind === 'ip' || item.target.kind === 'cidr') {
    const range = targetRange(item.target)
    return range ? [`${formatIp(range.bytes)}/${range.bits}`] : []
  }
  if (item.target.kind !== 'domain' || !item.blockAddresses) return []
  return item.ranges.map((text) => (text.includes('/') ? text : `${text}/${text.includes(':') ? 128 : 32}`))
}

/** The counts AS numbers add on top of their prefixes: summed, so overlaps count twice (an upper bound). */
interface AsnAggregates {
  ipv4Addresses: number
  shortIpv6: number
}

function asnAggregatesOf(items: readonly SelectionItem[]): AsnAggregates {
  const sum: AsnAggregates = { ipv4Addresses: 0, shortIpv6: 0 }
  for (const item of items) {
    if (item.target.kind !== 'asn') continue
    sum.ipv4Addresses += item.ipv4Addresses ?? 0
    sum.shortIpv6 += item.shortIpv6Prefixes ?? 0
  }
  return sum
}

/** The issue of the aggregate address caps for a list of prefixes plus the aggregates of AS numbers, or null. */
function addressCapMessage(prefixes: readonly string[], asns: AsnAggregates): string | null {
  const { v4, v6 } = intervalsOf(prefixes)
  const ipv4 = mergeIntervals(v4).reduce((sum, interval) => sum + Number(interval.end - interval.start + 1n), 0) + asns.ipv4Addresses
  if (ipv4 > OPT_OUT_MAX_IPV4_ADDRESSES) return `the opt-out list would cover ${ipv4} IPv4 addresses (at most ${OPT_OUT_MAX_IPV4_ADDRESSES})`
  if (shortIpv6Count(intervalsToCidrs(mergeIntervals(v6), 6)) + asns.shortIpv6 > OPT_OUT_MAX_SHORT_IPV6_PREFIXES) {
    return `the opt-out list would hold more than ${OPT_OUT_MAX_SHORT_IPV6_PREFIXES} IPv6 prefixes shorter than /${OPT_OUT_SHORT_IPV6_PREFIX}`
  }
  return null
}

/**
 * The caps a selection would exceed, each with the index of the first item that crosses it: the aggregate address caps
 * (2^26 IPv4 addresses, 16 IPv6 prefixes shorter than /32) over the compiled list, every ip and cidr opt-out (also
 * those not compiled yet) and the selection, and the domain caps of the compile over every domain opt-out and the
 * selection. `confirm` does not lift them. An AS number counts with the aggregates of its preview, added on top of the
 * merged prefixes (its IPv4 addresses as if they overlapped nothing): a conservative estimate, since the prefixes of a
 * request are never stored; short IPv6 prefixes that only arise from merging across opt-outs are left to the compile,
 * which excludes AS numbers beyond the caps instead of failing.
 */
export async function capIssues(items: readonly SelectionItem[]): Promise<{ index: number; message: string }[]> {
  if (items.length === 0) return []
  const { blocklistMeta, optOuts } = useCollections()
  const [meta, entries] = await Promise.all([
    blocklistMeta.findOne({ _id: BLOCKLIST_ID }, { projection: { v4: 1, v6: 1 } }),
    optOuts.find({ kind: { $in: ['ip', 'cidr', 'domain'] } }, { projection: { kind: 1, value: 1 } }).toArray(),
  ])
  const basePrefixes = [
    ...(meta?.v4 ?? []),
    ...(meta?.v6 ?? []),
    ...entries
      .filter((entry) => entry.kind !== 'domain')
      .flatMap((entry) => itemPrefixes({ target: entry, blockAddresses: true, ranges: [], ipv4Addresses: null, shortIpv6Prefixes: null })),
  ]
  const baseDomains = entries.filter((entry) => entry.kind === 'domain').map((entry) => entry.value)
  const issues: { index: number; message: string }[] = []

  // One check of the whole selection; only a selection beyond a cap is searched for the first item that crosses it,
  // among the items that add something to the cap (an AS number its aggregates).
  const added = items.map(itemPrefixes)
  const addressMessageThrough = (last: number) =>
    addressCapMessage([...basePrefixes, ...added.slice(0, last + 1).flat()], asnAggregatesOf(items.slice(0, last + 1)))
  if (addressMessageThrough(items.length - 1) !== null) {
    const adding = items.flatMap((item, index) => (added[index]!.length > 0 || item.target.kind === 'asn' ? [index] : []))
    const first = firstProblem(adding.length, (position) => addressMessageThrough(adding[position]!))
    if (first) issues.push({ index: adding[first.position]!, message: first.problem })
  }
  const newDomains = items.flatMap((item, index) => (item.target.kind === 'domain' ? [{ index, value: item.target.value }] : []))
  const domainProblemThrough = (last: number) =>
    domainCapProblem(compileDomains([...baseDomains, ...newDomains.slice(0, last + 1).map((domain) => domain.value)]))
  if (domainProblemThrough(newDomains.length - 1) !== null) {
    const first = firstProblem(newDomains.length, domainProblemThrough)
    if (first) issues.push({ index: newDomains[first.position]!.index, message: first.problem.message })
  }
  return issues
}

/**
 * The first of the growing selections 0 … count - 1 (each one item more than the one before) that `problemOf` finds
 * beyond a cap, with its problem, or null. A bisection: O(log count) checks of a whole selection, where a walk item by
 * item needs up to count of them (an import checks up to 10 000 targets, each check parses the whole list). A cap is
 * only crossed as a selection grows, except where merged prefixes or a parent domain shrink a count again; then the
 * result is still a selection beyond the cap whose predecessor is within it.
 */
function firstProblem<T>(count: number, problemOf: (position: number) => T | null): { position: number; problem: T } | null {
  let within = -1
  let beyond = count
  let first: { position: number; problem: T } | null = null
  while (beyond - within > 1) {
    const middle = Math.floor((within + beyond) / 2)
    const problem = problemOf(middle)
    if (problem === null) {
      within = middle
    } else {
      beyond = middle
      first = { position: middle, problem }
    }
  }
  return first
}

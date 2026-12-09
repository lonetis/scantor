import { Resolver } from 'node:dns/promises'
import type { OptOutResolutionError } from '#shared/utils/enums'
import { formatIp, type IpBytes, type IpRange, maskRange, parseCidr, parseIp, unmapIpv4 } from '#shared/utils/ip'
import { domainCovers, OPT_OUT_MIN_IPV4_PREFIX, OPT_OUT_MIN_IPV6_PREFIX, overlapsRefusedRange } from '#shared/utils/opt-out-targets'
import { useConfig } from '../../utils/config'
import { scantorVersion } from '../../utils/version'
import { rangeToInterval } from './prefixes'

// The sources of the opt-out refresh and previews (docs/api.md tag opt-outs): DNS for domains (A and AAAA, CNAME
// chains) and the RIPEstat Data API for the prefixes an AS announces. Both are injection seams, so tests never touch
// the network. Failures are a fixed vocabulary (OptOutResolutionError), never upstream text.

/** Addresses kept per domain. */
export const DOMAIN_MAX_ADDRESSES = 64
/** Announced prefixes kept per AS number. */
export const ASN_MAX_PREFIXES = 50_000
/** CNAME hops followed per domain. */
export const CNAME_MAX_HOPS = 8
const DNS_TIMEOUT_MS = 5000
const RIPESTAT_TIMEOUT_MS = 60_000
const RIPESTAT_MAX_BYTES = 32 * 1024 * 1024

/** A failed resolution with its fixed code. */
export class OptOutResolutionFailure extends Error {
  constructor(readonly code: OptOutResolutionError) {
    super(`opt-out resolution failed: ${code}`)
    this.name = 'OptOutResolutionFailure'
  }
}

export interface OptOutDns {
  /** A records (CNAMEs followed); [] for NXDOMAIN and NODATA (ENOTFOUND, ENODATA); throws with code otherwise */
  resolve4(name: string): Promise<string[]>
  resolve6(name: string): Promise<string[]>
  /** the CNAME target of `name`, or null (ENOTFOUND, ENODATA); throws with code otherwise */
  resolveCname(name: string): Promise<string | null>
}

export interface AsnSource {
  announcedPrefixes(asn: number, signal: AbortSignal): Promise<string[]>
}

const EMPTY_ANSWER_CODES = new Set(['ENOTFOUND', 'ENODATA'])

function isEmptyAnswer(error: unknown): boolean {
  return EMPTY_ANSWER_CODES.has(String((error as { code?: unknown } | null)?.code))
}

/** A DNS seam over node:dns/promises (`servers` empty: the orchestrator's system resolver). */
export function createOptOutDns(servers: readonly string[], timeoutMs = DNS_TIMEOUT_MS): OptOutDns {
  const resolver = new Resolver({ timeout: timeoutMs, tries: 2 })
  if (servers.length > 0) resolver.setServers([...servers])
  const records = async (query: () => Promise<string[]>) => {
    try {
      return await query()
    } catch (error) {
      if (isEmptyAnswer(error)) return []
      throw error
    }
  }
  return {
    resolve4: (name) => records(() => resolver.resolve4(name)),
    resolve6: (name) => records(() => resolver.resolve6(name)),
    async resolveCname(name) {
      try {
        return (await resolver.resolveCname(name))[0] ?? null
      } catch (error) {
        if (isEmptyAnswer(error)) return null
        throw error
      }
    },
  }
}

function compareRanges(a: IpRange, b: IpRange): number {
  if (a.bytes.length !== b.bytes.length) return a.bytes.length - b.bytes.length
  const [x, y] = [rangeToInterval(a), rangeToInterval(b)]
  if (x.start !== y.start) return x.start < y.start ? -1 : 1
  return a.bits - b.bits
}

/**
 * The prefixes of a RIPEstat announced-prefixes answer: canonical (masked), deduplicated, IPv4 before IPv6 and by
 * address; unparsable ones, special-purpose ranges and ranges shorter than /8 or /16 dropped; more than
 * ASN_MAX_PREFIXES left is the failure asnTooManyPrefixes.
 */
export function parseAnnouncedPrefixes(body: unknown): string[] {
  const data = (body as { status?: unknown; data?: { prefixes?: unknown } } | null) ?? null
  if (data?.status !== 'ok' || !Array.isArray(data.data?.prefixes)) throw new OptOutResolutionFailure('asnInvalidResponse')
  const ranges = new Map<string, IpRange>()
  for (const entry of data.data.prefixes as unknown[]) {
    const text = (entry as { prefix?: unknown } | null)?.prefix
    if (typeof text !== 'string') throw new OptOutResolutionFailure('asnInvalidResponse')
    const parsed = parseCidr(text)
    if (!parsed) continue
    const range = maskRange(parsed)
    if (range.bits < (range.bytes.length === 4 ? OPT_OUT_MIN_IPV4_PREFIX : OPT_OUT_MIN_IPV6_PREFIX) || overlapsRefusedRange(range)) continue
    ranges.set(`${formatIp(range.bytes)}/${range.bits}`, range)
  }
  if (ranges.size > ASN_MAX_PREFIXES) throw new OptOutResolutionFailure('asnTooManyPrefixes')
  return [...ranges.entries()].sort(([, a], [, b]) => compareRanges(a, b)).map(([text]) => text)
}

/** The body of an answer, at most `max` bytes (a larger body is an invalid answer). */
async function readCapped(response: Response, max: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) throw new OptOutResolutionFailure('asnInvalidResponse')
      chunks.push(value)
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The RIPEstat announced-prefixes source (`GET <baseUrl>/data/announced-prefixes/data.json?resource=AS<n>`). Redirects
 * are not followed; a timeout, an unreachable server, HTTP 429, another status and an invalid or oversized answer are
 * failures with their codes. An abort of `signal` (the job stops) is passed on as it is.
 */
export function createRipeStatSource(baseUrl: string, fetchImpl: typeof fetch = fetch, options: { timeoutMs?: number } = {}): AsnSource {
  return {
    async announcedPrefixes(asn, signal) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? RIPESTAT_TIMEOUT_MS)
      const url = `${baseUrl}/data/announced-prefixes/data.json?resource=AS${asn}&sourceapp=scantor`
      let response: Response
      let text: string
      try {
        response = await fetchImpl(url, {
          headers: { accept: 'application/json', 'user-agent': `scantor/${scantorVersion}` },
          redirect: 'manual',
          signal: AbortSignal.any([timeout, signal]),
        })
        if (response.status !== 200) {
          void response.body?.cancel().catch(() => undefined)
          throw new OptOutResolutionFailure(response.status === 429 ? 'asnRateLimited' : 'asnHttpError')
        }
        text = await readCapped(response, RIPESTAT_MAX_BYTES)
      } catch (error) {
        if (error instanceof OptOutResolutionFailure) throw error
        if (signal.aborted) throw signal.reason
        throw new OptOutResolutionFailure(timeout.aborted ? 'asnTimeout' : 'asnUnreachable')
      }
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        throw new OptOutResolutionFailure('asnInvalidResponse')
      }
      return parseAnnouncedPrefixes(body)
    },
  }
}

let sources: { dns: OptOutDns; asn: AsnSource } | null = null

/** The DNS and RIPEstat sources of the configuration, built once. */
export function useOptOutSources(): { dns: OptOutDns; asn: AsnSource } {
  if (!sources) {
    const config = useConfig()
    sources = { dns: createOptOutDns(config.optOutDnsServers), asn: createRipeStatSource(config.optOutAsnUrl) }
  }
  return sources
}

export function setOptOutSourcesForTesting(replacement: { dns: OptOutDns; asn: AsnSource } | null): void {
  sources = replacement
}

// ── domains ─────────────────────────────────────────────────────────────────

/** The answer of one address family: its addresses, or why it failed. */
export type FamilyLookup = { ok: true; addresses: string[] } | { ok: false; error: 'dnsTimeout' | 'dnsFailed' }

export interface DomainLookup {
  v4: FamilyLookup
  v6: FamilyLookup
  /** the CNAME chain (each hop's target) when one of its targets is not covered by the opted-out domain; else null */
  cname: string[] | null
}

function canonicalName(name: string): string {
  return name.toLowerCase().replace(/\.$/, '')
}

function failureCode(error: unknown): 'dnsTimeout' | 'dnsFailed' {
  return (error as { code?: unknown } | null)?.code === 'ETIMEOUT' ? 'dnsTimeout' : 'dnsFailed'
}

/**
 * The addresses of one answer: IPv4-mapped IPv6 addresses unmapped; special-purpose addresses and those of the other
 * family dropped (an unmapped AAAA answer is an IPv4 address, which the A query answers itself); sorted, deduplicated.
 */
function familyAddresses(answer: readonly string[], length: 4 | 16): IpBytes[] {
  const unique = new Map<string, IpBytes>()
  for (const text of answer) {
    const parsed = parseIp(text)
    if (!parsed) continue
    const bytes = unmapIpv4(parsed)
    if (bytes.length !== length || overlapsRefusedRange({ bytes, bits: bytes.length * 8 })) continue
    unique.set(formatIp(bytes), bytes)
  }
  return [...unique.values()].sort((a, b) => compareRanges({ bytes: a, bits: length * 8 }, { bytes: b, bits: length * 8 }))
}

async function lookupFamily(query: () => Promise<string[]>, length: 4 | 16): Promise<FamilyLookup> {
  try {
    return { ok: true, addresses: familyAddresses(await query(), length).map(formatIp) }
  } catch (error) {
    return { ok: false, error: failureCode(error) }
  }
}

/**
 * Resolves an opted-out domain: its CNAME chain (at most 8 hops; recorded when it leaves the domain), then A and AAAA
 * in parallel, per family (NXDOMAIN and NODATA are empty answers, a timeout is dnsTimeout, any other error dnsFailed).
 */
export async function resolveDomain(dns: OptOutDns, value: string): Promise<DomainLookup> {
  const chain: string[] = []
  let name = value
  for (let hop = 0; hop < CNAME_MAX_HOPS; hop++) {
    let target: string | null
    try {
      target = await dns.resolveCname(name)
    } catch {
      // The address queries below report the failure; the chain ends here.
      break
    }
    if (target === null) break
    name = canonicalName(target)
    chain.push(name)
  }
  const [v4, v6] = await Promise.all([lookupFamily(() => dns.resolve4(value), 4), lookupFamily(() => dns.resolve6(value), 16)])
  return { v4, v6, cname: chain.some((target) => !domainCovers(value, target)) ? chain : null }
}

/** The addresses of both families, IPv4 first, at most DOMAIN_MAX_ADDRESSES. */
export function combineAddresses(v4: readonly string[], v6: readonly string[]): string[] {
  return [...v4, ...v6].slice(0, DOMAIN_MAX_ADDRESSES)
}

/** The first failure code of a lookup (dnsTimeout before dnsFailed), or null. */
export function lookupError(lookup: Pick<DomainLookup, 'v4' | 'v6'>): 'dnsTimeout' | 'dnsFailed' | null {
  const errors = [lookup.v4, lookup.v6].flatMap((family) => (family.ok ? [] : [family.error]))
  if (errors.length === 0) return null
  return errors.includes('dnsTimeout') ? 'dnsTimeout' : 'dnsFailed'
}

// ── concurrency ─────────────────────────────────────────────────────────────

/** Runs `fn` over `items` with at most `limit` calls at once; stops taking new items once `signal` aborted. */
export async function forEachLimit<T>(items: readonly T[], limit: number, signal: AbortSignal, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length && !signal.aborted) {
      const item = items[next++]!
      await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

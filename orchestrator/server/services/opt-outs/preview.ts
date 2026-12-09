import type { Filter } from 'mongodb'
import { ipv4AddressCount } from '#shared/utils/ip'
import { type OptOutTarget, targetRange } from '#shared/utils/opt-out-targets'
import type { JobDoc, OptOutRequestDoc, OptOutResolutionDoc, OptOutTargetPreviewDoc } from '../../types/documents'
import type { JobContext, JobKindDefinition } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { aggregate, shortIpv6Count } from './prefixes'
import { asnIpv4Addresses, lookupAsn } from './refresh'
import { type AsnSource, combineAddresses, lookupError, type OptOutDns, resolveDomain, useOptOutSources } from './sources'
import { masterHostConflict, masterHostInRanges } from './validate'

// The `optOutPreview` job (docs/api.md tag opt-outs): what each target of a pending opt-out request would block (the
// addresses of a domain and whether its CNAME chain leaves it, the announced prefixes of an AS number, the IPv4
// addresses of a range) and which master host it covers, for the admin who reviews it. Anonymous input, so every run
// has a budget (256 domain lookups, 16 AS number lookups, 60 s) and stops asking RIPEstat after its first 429; a target
// the budget did not reach keeps no preview and the next run (the loop creates it again) continues. A value that is
// already an opt-out with a successful resolution reuses it. A preview stores aggregates only, never the prefix list of
// an AS number (up to 50 000 prefixes, per request, from anonymous input): its counts and the master host it covers,
// computed once per value and run; the job reads back only the targets' kinds, values and whether they have a preview.

export const PREVIEW_DOMAIN_LOOKUPS = 256
export const PREVIEW_ASN_LOOKUPS = 16
export const PREVIEW_TIME_BUDGET_MS = 60_000

/** Pending requests with a target that has no preview yet. */
export const PREVIEW_NEEDED: Filter<OptOutRequestDoc> = { state: 'pending', targets: { $elemMatch: { preview: { $exists: false } } } }
/** What the job reads of a request: a previewed target loads as `{kind, value, preview: {at}}`. */
export const PREVIEW_PROJECTION = { _id: 1, createdAt: 1, 'targets.kind': 1, 'targets.value': 1, 'targets.preview.at': 1 } as const

export interface PreviewBudget {
  domainLookups: number
  asnLookups: number
  timeMs: number
}

const DEFAULT_BUDGET: PreviewBudget = { domainLookups: PREVIEW_DOMAIN_LOOKUPS, asnLookups: PREVIEW_ASN_LOOKUPS, timeMs: PREVIEW_TIME_BUDGET_MS }

type PreviewBody = Omit<OptOutTargetPreviewDoc, 'masterHost' | 'at'>

/** A stored preview body and, for the master-host check of this run only, the ranges it covers. */
interface Looked {
  body: PreviewBody
  ranges: readonly string[]
}

function rangePreview(target: OptOutTarget): Looked {
  const range = targetRange(target)
  const ipv4Addresses = range && range.bytes.length === 4 ? ipv4AddressCount(range.bits) : null
  return { body: { addresses: null, prefixCount: null, ipv4Addresses, shortIpv6Prefixes: null, cname: null, error: null }, ranges: [] }
}

function domainPreviewOf(resolution: Pick<OptOutResolutionDoc, 'addresses' | 'ipv4Addresses' | 'cname' | 'error'>): Looked {
  return {
    body: {
      addresses: resolution.addresses,
      prefixCount: null,
      ipv4Addresses: resolution.ipv4Addresses,
      shortIpv6Prefixes: null,
      cname: resolution.cname,
      error: resolution.error,
    },
    ranges: resolution.addresses ?? [],
  }
}

function asnPreviewOf(prefixes: string[] | null, error: PreviewBody['error']): Looked {
  return {
    body: {
      addresses: null,
      prefixCount: prefixes === null ? null : prefixes.length,
      ipv4Addresses: prefixes === null ? null : asnIpv4Addresses(prefixes),
      shortIpv6Prefixes: prefixes === null ? null : shortIpv6Count(aggregate(prefixes).v6),
      cname: null,
      error,
    },
    ranges: prefixes ?? [],
  }
}

/** Runs one preview pass; returns how many targets got a preview. */
export async function runPreviews(options: {
  sources: { dns: OptOutDns; asn: AsnSource }
  signal: AbortSignal
  budget?: PreviewBudget
}): Promise<{ previewed: number }> {
  const { optOutRequests, optOuts } = useCollections()
  const budget = options.budget ?? DEFAULT_BUDGET
  const requests = await optOutRequests.find(PREVIEW_NEEDED, { projection: PREVIEW_PROJECTION }).sort({ createdAt: 1, _id: 1 }).toArray()
  if (requests.length === 0) return { previewed: 0 }

  const lookedUp = [
    ...new Set(
      requests.flatMap((request) =>
        request.targets.filter((target) => !target.preview && (target.kind === 'domain' || target.kind === 'asn')).map((target) => target.value),
      ),
    ),
  ]
  const known = new Map<string, OptOutResolutionDoc>()
  if (lookedUp.length > 0) {
    const resolved = await optOuts
      .find(
        { kind: { $in: ['domain', 'asn'] }, value: { $in: lookedUp }, 'resolution.state': 'resolved' },
        { projection: { kind: 1, value: 1, resolution: 1 } },
      )
      .toArray()
    for (const entry of resolved) if (entry.resolution) known.set(`${entry.kind} ${entry.value}`, entry.resolution)
  }

  const deadline = AbortSignal.timeout(budget.timeMs)
  const signal = AbortSignal.any([options.signal, deadline])
  let domainLookups = 0
  let asnLookups = 0
  let rateLimited = false
  /** Previews of this run by `<kind> <value>` with their master host; null = not reached (no preview). */
  const cache = new Map<string, Promise<(PreviewBody & { masterHost: string | null }) | null>>()

  const lookUp = async (target: OptOutTarget): Promise<Looked | null> => {
    if (target.kind === 'ip' || target.kind === 'cidr') return rangePreview(target)
    const reused = known.get(`${target.kind} ${target.value}`)
    if (target.kind === 'domain') {
      if (reused) return domainPreviewOf(reused)
      if (domainLookups >= budget.domainLookups) return null
      domainLookups++
      const lookup = await resolveDomain(options.sources.dns, target.value)
      const addresses = [lookup.v4, lookup.v6].some((family) => family.ok)
        ? combineAddresses(lookup.v4.ok ? lookup.v4.addresses : [], lookup.v6.ok ? lookup.v6.addresses : [])
        : null
      return domainPreviewOf({
        addresses,
        ipv4Addresses: addresses === null ? null : addresses.filter((address) => !address.includes(':')).length,
        cname: lookup.cname,
        error: lookupError(lookup),
      })
    }
    if (reused) return asnPreviewOf(reused.prefixes, null)
    if (rateLimited || asnLookups >= budget.asnLookups) return null
    asnLookups++
    try {
      const outcome = await lookupAsn(options.sources.asn, target.value, signal)
      if (outcome.ok) return asnPreviewOf(outcome.prefixes, null)
      // The first 429 ends the RIPEstat calls of this run; the target is retried by the next one.
      if (outcome.error === 'asnRateLimited') {
        rateLimited = true
        return null
      }
      return asnPreviewOf(null, outcome.error)
    } catch (error) {
      // The run's time budget ran out during the lookup: the target is retried by the next run.
      if (deadline.aborted && !options.signal.aborted) return null
      throw error
    }
  }

  const previewOf = async (target: OptOutTarget): Promise<(PreviewBody & { masterHost: string | null }) | null> => {
    const looked = await lookUp(target)
    if (!looked) return null
    // The prefixes of an AS number live only in this run: checked here, stored as counts.
    const masterHost = (await masterHostConflict(target)) ?? (await masterHostInRanges(looked.ranges))
    return { ...looked.body, masterHost }
  }

  let previewed = 0
  for (const request of requests) {
    for (const target of request.targets) {
      if (target.preview) continue
      if (options.signal.aborted) throw options.signal.reason ?? new Error('aborted')
      if (deadline.aborted) return { previewed }
      const key = `${target.kind} ${target.value}`
      let pending = cache.get(key)
      if (!pending) {
        pending = previewOf(target)
        cache.set(key, pending)
      }
      const preview = await pending
      if (!preview) continue
      const now = new Date()
      await optOutRequests.updateOne(
        { _id: request._id, state: 'pending' },
        { $set: { 'targets.$[t].preview': { ...preview, at: now }, updatedAt: now } },
        { arrayFilters: [{ 't.kind': target.kind, 't.value': target.value, 't.preview': { $exists: false } }] },
      )
      previewed++
    }
  }
  return { previewed }
}

async function runPreview(_job: JobDoc, ctx: JobContext): Promise<void> {
  const { previewed } = await runPreviews({ sources: useOptOutSources(), signal: ctx.signal })
  if (previewed > 0) ctx.log.info('opt-out request previews written', { previewed })
}

export const optOutPreviewJobKind: JobKindDefinition = {
  component: 'reconciler',
  concurrency: 1,
  maxAttempts: 3,
  backoff: { initialMs: 30_000, maxMs: 300_000 },
  handler: runPreview,
}

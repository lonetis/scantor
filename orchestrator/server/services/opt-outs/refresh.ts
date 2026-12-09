import type { Filter } from 'mongodb'
import type { OptOutResolutionError } from '#shared/utils/enums'
import type { JobDoc, OptOutDoc, OptOutResolutionDoc } from '../../types/documents'
import { type JobContext, JobDeferredError, type JobKindDefinition } from '../../utils/jobs'
import type { Logger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { notifyAllAssignmentsChanged } from '../nodes/assignments'
import { BLOCKLIST_ID, ensureBlocklist } from './blocklist'
import { compileBlocklist, nextRevisions } from './compile'
import { aggregate, ipv4AddressTotal } from './prefixes'
import {
  type AsnSource,
  combineAddresses,
  type DomainLookup,
  type FamilyLookup,
  forEachLimit,
  lookupError,
  type OptOutDns,
  OptOutResolutionFailure,
  resolveDomain,
  useOptOutSources,
} from './sources'
import { masterHostAddresses } from './validate'

// The `optOutRefresh` job (docs/api.md tag opt-outs, docs/architecture.md §4.1): resolves the domains (A and AAAA) and
// expands the AS numbers (RIPEstat) of the opt-out list, then compiles the blocklist and wakes every node when it
// changed. `full` (daily, or on an admin's request) resolves every domain and AS number; otherwise only pending ones and
// those that failed more than an hour ago. Previews of opt-out requests are another job (preview.ts): anonymous input
// never delays the compile of approved opt-outs.
//
// A refresh never shrinks the list on one observation: per address family a failure keeps the previous addresses; an
// empty answer over addresses is accepted only after it persisted 20 hours (domains) or an hour (AS numbers).

/** How long an empty answer (NXDOMAIN, NODATA) of a domain must persist before it replaces addresses of its family. */
export const DOMAIN_EMPTY_GRACE_MS = 20 * 3_600_000
/** How long an empty announced-prefixes answer must persist before it replaces the prefixes of an AS number. */
export const ASN_EMPTY_GRACE_MS = 3_600_000
/** How long a failed resolution waits for its retry outside the daily refresh. */
export const FAILED_RETRY_MS = 3_600_000
const DOMAIN_CONCURRENCY = 16
const ASN_CONCURRENCY = 2

/** The resolution of a new domain or asn opt-out (null for ip and cidr). */
export function pendingResolution(cname: string[] | null = null): OptOutResolutionDoc {
  return {
    state: 'pending',
    at: null,
    addresses: null,
    prefixes: null,
    prefixCount: null,
    ipv4Addresses: null,
    changedAt: null,
    cname,
    emptySince: { v4: null, v6: null },
    error: null,
    excluded: null,
  }
}

/** The domain and asn opt-outs a refresh resolves: all of them (`full`), or the pending and long-failed ones. */
export function refreshSelection(full: boolean, now: Date): Filter<OptOutDoc> {
  const kinds: Filter<OptOutDoc> = { kind: { $in: ['domain', 'asn'] } }
  if (full) return kinds
  return {
    $and: [
      kinds,
      { $or: [{ 'resolution.state': 'pending' }, { 'resolution.state': 'failed', 'resolution.at': { $lt: new Date(now.getTime() - FAILED_RETRY_MS) } }] },
    ],
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((value) => set.has(value))
}

/** One family after an answer: a failure keeps it, an answer replaces it, an empty answer over data only after `graceMs`. */
function keepFamily(
  previous: readonly string[],
  answer: FamilyLookup,
  emptySince: Date | null,
  now: Date,
  graceMs: number,
): { kept: string[]; emptySince: Date | null } {
  if (!answer.ok) return { kept: [...previous], emptySince }
  if (answer.addresses.length > 0 || previous.length === 0) return { kept: [...answer.addresses], emptySince: null }
  if (emptySince && now.getTime() - emptySince.getTime() >= graceMs) return { kept: [], emptySince: null }
  return { kept: [...previous], emptySince: emptySince ?? now }
}

/** The resolution of a domain after a lookup (the shrink rules above). */
export function nextDomainResolution(previous: OptOutResolutionDoc | null, lookup: DomainLookup, now: Date): OptOutResolutionDoc {
  const before = previous?.addresses ?? null
  const v4 = keepFamily(before?.filter((address) => !address.includes(':')) ?? [], lookup.v4, previous?.emptySince?.v4 ?? null, now, DOMAIN_EMPTY_GRACE_MS)
  const v6 = keepFamily(before?.filter((address) => address.includes(':')) ?? [], lookup.v6, previous?.emptySince?.v6 ?? null, now, DOMAIN_EMPTY_GRACE_MS)
  const error = lookupError(lookup)
  // Nothing is known before the first answer of either family.
  const addresses = before === null && !lookup.v4.ok && !lookup.v6.ok ? null : combineAddresses(v4.kept, v6.kept)
  const changed = addresses !== null && (before === null || !sameSet(before, addresses))
  return {
    state: error ? 'failed' : 'resolved',
    at: now,
    addresses,
    prefixes: null,
    prefixCount: null,
    ipv4Addresses: addresses === null ? null : addresses.filter((address) => !address.includes(':')).length,
    changedAt: changed ? now : (previous?.changedAt ?? null),
    cname: lookup.cname,
    emptySince: { v4: v4.emptySince, v6: v6.emptySince },
    error,
    // the compile decides it again
    excluded: previous?.excluded ?? null,
  }
}

export type AsnOutcome = { ok: true; prefixes: string[] } | { ok: false; error: OptOutResolutionError }

/** The IPv4 addresses announced prefixes cover (overlapping announcements counted once). */
export function asnIpv4Addresses(prefixes: readonly string[]): number {
  return ipv4AddressTotal(aggregate(prefixes).v4)
}

/** The resolution of an AS number after a RIPEstat answer (both `emptySince` keys move together). */
export function nextAsnResolution(previous: OptOutResolutionDoc | null, outcome: AsnOutcome, now: Date): OptOutResolutionDoc {
  const before = previous?.prefixes ?? null
  let prefixes = before
  let emptySince = previous?.emptySince ?? { v4: null, v6: null }
  if (outcome.ok) {
    const family = keepFamily(before ?? [], { ok: true, addresses: outcome.prefixes }, emptySince.v4, now, ASN_EMPTY_GRACE_MS)
    prefixes = family.kept
    emptySince = { v4: family.emptySince, v6: family.emptySince }
  }
  const changed = prefixes !== null && (before === null || !sameSet(before, prefixes))
  return {
    state: outcome.ok ? 'resolved' : 'failed',
    at: now,
    addresses: null,
    prefixes,
    prefixCount: prefixes === null ? null : prefixes.length,
    ipv4Addresses: prefixes === null ? null : asnIpv4Addresses(prefixes),
    changedAt: changed ? now : (previous?.changedAt ?? null),
    cname: null,
    emptySince,
    error: outcome.ok ? null : outcome.error,
    // the compile decides it again
    excluded: previous?.excluded ?? null,
  }
}

/** The announced prefixes of an AS number, or its failure code; an abort of `signal` is passed on. */
export async function lookupAsn(asn: AsnSource, value: string, signal: AbortSignal): Promise<AsnOutcome> {
  try {
    return { ok: true, prefixes: await asn.announcedPrefixes(Number(value.slice(2)), signal) }
  } catch (error) {
    if (error instanceof OptOutResolutionFailure) return { ok: false, error: error.code }
    throw error
  }
}

/** Resolves the entries and writes their resolutions (an entry deleted meanwhile is left alone). */
export async function resolveEntries(
  entries: readonly OptOutDoc[],
  sources: { dns: OptOutDns; asn: AsnSource },
  signal: AbortSignal,
  now: Date,
): Promise<{ resolved: number; failed: number }> {
  const { optOuts } = useCollections()
  const tally = { resolved: 0, failed: 0 }
  const write = async (entry: OptOutDoc, resolution: OptOutResolutionDoc) => {
    await optOuts.updateOne({ _id: entry._id, kind: entry.kind, value: entry.value }, { $set: { resolution } })
    tally[resolution.state === 'failed' ? 'failed' : 'resolved']++
  }
  await Promise.all([
    forEachLimit(
      entries.filter((entry) => entry.kind === 'domain'),
      DOMAIN_CONCURRENCY,
      signal,
      async (entry) => write(entry, nextDomainResolution(entry.resolution, await resolveDomain(sources.dns, entry.value), now)),
    ),
    forEachLimit(
      entries.filter((entry) => entry.kind === 'asn'),
      ASN_CONCURRENCY,
      signal,
      async (entry) => write(entry, nextAsnResolution(entry.resolution, await lookupAsn(sources.asn, entry.value, signal), now)),
    ),
  ])
  if (signal.aborted) throw signal.reason ?? new Error('aborted')
  return tally
}

/**
 * Compiles the blocklist from every opt-out and stores it (docs/data-model.md §4.16): a failure keeps the previous
 * lists and records the error; a success records in `resolution.excluded` of every domain and AS number whether a cap
 * left it out (whatever the state of its resolution, whose `error` stays the failure of the last lookup), advances the
 * revisions (conditional on the revision it compiled against) and wakes every node when the list changed.
 */
export async function compileAndStore(options: { full: boolean; log: Logger; now?: Date }): Promise<{ changed: boolean; revision: number }> {
  const { blocklistMeta, optOuts } = useCollections()
  const now = options.now ?? new Date()
  await ensureBlocklist(now)
  const meta = await blocklistMeta.findOne({ _id: BLOCKLIST_ID })
  if (!meta) throw new Error('the blocklist document vanished')
  const entriesRev = meta.entriesRev
  const entries = await optOuts.find({}, { projection: { _id: 1, kind: 1, value: 1, blockAddresses: 1, resolution: 1 } }).toArray()
  const result = compileBlocklist({ entries, masterAddresses: await masterHostAddresses() })
  const refreshed = options.full ? { refreshedAt: now } : {}
  if (!result.ok) {
    // A daily refresh counts as done even when its compile failed, so the loop does not resolve everything again at once.
    await blocklistMeta.updateOne(
      { _id: BLOCKLIST_ID },
      { $set: { error: { code: result.code, message: result.message, at: now }, compiledEntriesRev: entriesRev, updatedAt: now, ...refreshed } },
    )
    options.log.warn('opt-out blocklist compile failed; the previous list stays', { code: result.code, message: result.message, revision: meta.revision })
    return { changed: false, revision: meta.revision }
  }

  const excluded = new Map(result.excluded.map((entry) => [entry.id, entry.code]))
  for (const entry of entries) {
    if (!entry.resolution) continue
    const wanted = excluded.get(entry._id) ?? null
    if ((entry.resolution.excluded ?? null) !== wanted) {
      await optOuts.updateOne({ _id: entry._id, resolution: { $ne: null } }, { $set: { 'resolution.excluded': wanted } })
    }
  }

  const next = nextRevisions(meta, result)
  const stored = await blocklistMeta.updateOne(
    { _id: BLOCKLIST_ID, revision: meta.revision },
    {
      $set: {
        revision: next.revision,
        requiredRevision: next.requiredRevision,
        sha256: result.sha256,
        v4: result.v4,
        v6: result.v6,
        domains: result.domains,
        counts: result.counts,
        compiledAt: now,
        compiledEntriesRev: entriesRev,
        error: null,
        updatedAt: now,
        ...refreshed,
      },
    },
  )
  if (stored.matchedCount === 0) throw new JobDeferredError(new Date(Date.now() + 1000), 'another compile changed the blocklist meanwhile')
  if (next.changed) await notifyAllAssignmentsChanged()
  options.log.info('opt-out blocklist compiled', {
    revision: next.revision,
    requiredRevision: next.requiredRevision,
    changed: next.changed,
    counts: result.counts,
  })
  return { changed: next.changed, revision: next.revision }
}

async function runRefresh(job: JobDoc, ctx: JobContext): Promise<void> {
  const full = job.params.full === true
  const now = new Date()
  await ensureBlocklist(now)
  const entries = await useCollections().optOuts.find(refreshSelection(full, now)).toArray()
  const tally = await resolveEntries(entries, useOptOutSources(), ctx.signal, now)
  if (entries.length > 0) ctx.log.info('opt-outs resolved', { full, ...tally })
  await compileAndStore({ full, log: ctx.log })
}

export const optOutRefreshJobKind: JobKindDefinition = {
  component: 'reconciler',
  concurrency: 1,
  maxAttempts: 3,
  backoff: { initialMs: 30_000, maxMs: 300_000 },
  handler: runRefresh,
}

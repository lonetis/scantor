import type { OptOutCheck, OptOutCheckMatch, OptOutMatchVia } from '#shared/types/opt-outs'
import type { OptOutTargetKind } from '#shared/utils/enums'
import { type IpRange, rangesOverlap } from '#shared/utils/ip'
import { domainCovers, type OptOutTarget, targetRange } from '#shared/utils/opt-out-targets'
import type { OptOutDoc } from '../../types/documents'
import { useCollections } from '../../utils/mongo'
import { BLOCKLIST_ID } from './blocklist'
import { contributedRanges } from './compile'
import { intervalsOf, isCovered, rangeToInterval } from './prefixes'

// `checkOptOut` (docs/api.md tag opt-outs): whether a target is covered by the compiled blocklist and which opt-outs
// cover it. Addresses and ranges are judged against the compiled prefixes (what the nodes enforce) and matched against
// the opt-outs' effective ranges, the contributions of the compile (compile.ts): a failed resolution keeps contributing
// its kept data, a domain or AS number the compile excluded (resolution.excluded) contributes nothing; domains against
// the domain opt-outs (the node resolvers refuse their subdomains too); AS numbers by value.

const VIA_ORDER: readonly OptOutMatchVia[] = ['address', 'prefix', 'domainAddress', 'asnPrefix', 'domain', 'asn']
const VIA_OF_KIND: Record<OptOutTargetKind, OptOutMatchVia> = { ip: 'address', cidr: 'prefix', domain: 'domainAddress', asn: 'asnPrefix' }
/** The ranges an opt-out contributes to the compiled list (none for a DNS-only domain or an excluded entry). */
function effectiveRanges(entry: Pick<OptOutDoc, 'kind' | 'value' | 'blockAddresses' | 'resolution'>): IpRange[] {
  return (entry.resolution?.excluded ?? null) !== null ? [] : contributedRanges(entry)
}

function match(entry: Pick<OptOutDoc, '_id' | 'kind' | 'value'>, via: OptOutMatchVia): OptOutCheckMatch {
  return { optOutId: entry._id, kind: entry.kind, value: entry.value, via }
}

export async function checkOptOut(target: OptOutTarget): Promise<OptOutCheck> {
  const { blocklistMeta, optOuts } = useCollections()
  const meta = await blocklistMeta.findOne({ _id: BLOCKLIST_ID }, { projection: { revision: 1, v4: 1, v6: 1 } })
  const blocklistRevision = meta?.revision ?? 0
  let covered: boolean
  const matches: OptOutCheckMatch[] = []

  if (target.kind === 'domain') {
    const entries = await optOuts.find({ kind: 'domain' }, { projection: { _id: 1, kind: 1, value: 1 } }).toArray()
    for (const entry of entries) if (domainCovers(entry.value, target.value)) matches.push(match(entry, 'domain'))
    covered = matches.length > 0
  } else if (target.kind === 'asn') {
    const entry = await optOuts.findOne({ kind: 'asn', value: target.value }, { projection: { _id: 1, kind: 1, value: 1 } })
    if (entry) matches.push(match(entry, 'asn'))
    covered = entry !== null
  } else {
    const range = targetRange(target)!
    const compiled = intervalsOf([...(meta?.v4 ?? []), ...(meta?.v6 ?? [])])
    covered = isCovered([rangeToInterval(range)], range.bytes.length === 4 ? compiled.v4 : compiled.v6)
    const entries = await optOuts.find({}, { projection: { _id: 1, kind: 1, value: 1, blockAddresses: 1, resolution: 1 } }).toArray()
    for (const entry of entries) {
      if (effectiveRanges(entry).some((candidate) => rangesOverlap(candidate, range))) matches.push(match(entry, VIA_OF_KIND[entry.kind]))
    }
  }
  matches.sort((a, b) => VIA_ORDER.indexOf(a.via) - VIA_ORDER.indexOf(b.via) || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0))
  return { target: { kind: target.kind, value: target.value }, covered, matches, blocklistRevision }
}

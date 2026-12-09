import type { OptOutBlocklist, OptOutBlocklistNode } from '#shared/types/opt-outs'
import type { OptOutEnforcementMode } from '#shared/utils/enums'
import type { NodeDoc, OptOutBlocklistDoc } from '../../types/documents'
import type { Config } from '../../utils/config'
import { useCollections } from '../../utils/mongo'
import { isoDate, isoDateOrNull } from '../../utils/serialize'
import { toJobRef } from '../jobs/mappers'
import { toApiNodeOptOut } from '../nodes/mappers'
import { nodeEnforcesOptOut, requiredRevisionFor } from './gate'

// The compiled blocklist (`meta` document `optOutBlocklist`, docs/data-model.md §4.16) as the nodes and the admins
// see it: the descriptor every assignments response carries, the complete list of GET /api/node/opt-out and the
// status of getOptOutBlocklist with the enforcement of every node. Always read fresh: a new revision must reach
// placement and the daemons without a cache in between.

export const BLOCKLIST_ID = 'optOutBlocklist'
/** SHA-256 of the empty list `{"v4":[],"v6":[],"domains":[]}`. */
export const EMPTY_SHA256 = 'f157046c146e7b8dc389556c5fcff45f260ecffc419e98b180366d1967ccb1bf'
export const EMPTY_COUNTS: OptOutBlocklistDoc['counts'] = { optOuts: 0, v4: 0, v6: 0, domains: 0, ipv4Addresses: 0, excluded: 0 }

/** Every field of a new blocklist document (an `$setOnInsert`; callers drop the keys their update sets otherwise). */
export function blocklistInsertFields(now: Date): Omit<OptOutBlocklistDoc, '_id'> {
  return {
    revision: 0,
    requiredRevision: null,
    sha256: EMPTY_SHA256,
    v4: [],
    v6: [],
    domains: [],
    counts: { ...EMPTY_COUNTS },
    compiledAt: null,
    refreshedAt: null,
    entriesRev: 0,
    compiledEntriesRev: -1,
    error: null,
    lastRequestEventAt: null,
    createdAt: now,
    updatedAt: now,
  }
}

/** Creates the blocklist document when it is missing (nothing else changes). */
export async function ensureBlocklist(now = new Date()): Promise<void> {
  await useCollections().blocklistMeta.updateOne({ _id: BLOCKLIST_ID }, { $setOnInsert: blocklistInsertFields(now) }, { upsert: true })
}

/** The blocklist descriptor of an assignments response (docs/api.md §7.2). */
export interface OptOutDescriptor {
  revision: number
  /** the revision placement waits for; null while no address is opted out */
  requiredRevision: number | null
  sha256: string
  enforcement: OptOutEnforcementMode
}

/**
 * The descriptor of the current blocklist, read fresh; null while the blocklist is empty (no prefixes and no domains:
 * the daemons remove their table) or was never compiled.
 */
export async function optOutDescriptor(config: Pick<Config, 'optOutEnforcement'>): Promise<OptOutDescriptor | null> {
  const meta = await useCollections().blocklistMeta.findOne({ _id: BLOCKLIST_ID }, { projection: { revision: 1, requiredRevision: 1, sha256: 1, counts: 1 } })
  if (!meta || meta.counts.v4 + meta.counts.v6 + meta.counts.domains === 0) return null
  return { revision: meta.revision, requiredRevision: meta.requiredRevision, sha256: meta.sha256, enforcement: config.optOutEnforcement }
}

/** The complete blocklist of GET /api/node/opt-out; revision 0 and empty lists before the first compile. */
export async function nodeOptOutList(): Promise<{ revision: number; sha256: string; v4: string[]; v6: string[]; domains: string[] }> {
  const meta = await useCollections().blocklistMeta.findOne({ _id: BLOCKLIST_ID }, { projection: { revision: 1, sha256: 1, v4: 1, v6: 1, domains: 1 } })
  if (!meta) return { revision: 0, sha256: EMPTY_SHA256, v4: [], v6: [], domains: [] }
  return { revision: meta.revision, sha256: meta.sha256, v4: meta.v4, v6: meta.v6, domains: meta.domains }
}

type BlocklistNodeDoc = Pick<NodeDoc, '_id' | 'name' | 'builtIn' | 'state' | 'info'>

function toBlocklistNode(node: BlocklistNodeDoc, revision: number, requiredRevision: number | null): OptOutBlocklistNode {
  const report = node.info?.optOut ?? null
  return {
    id: node._id,
    name: node.name,
    builtIn: node.builtIn,
    state: node.state,
    enforcing: nodeEnforcesOptOut(report, requiredRevision),
    current: report?.revision === revision,
    optOut: report ? toApiNodeOptOut(report) : null,
    dnsDomains: node.info?.resolver?.stats?.optOutDomains ?? null,
  }
}

/**
 * `getOptOutBlocklist`: the compiled list (its prefixes and domains only with `prefixes`), the enforcement mode,
 * whether placement is gated, the pending requests, the active refresh job and every node that is not revoked, by
 * name. `enforcing` is the verdict whatever the mode, so a bestEffort deployment still sees which nodes do not enforce.
 */
export async function getBlocklistStatus(config: Pick<Config, 'optOutEnforcement'>, options: { prefixes?: boolean } = {}): Promise<OptOutBlocklist> {
  const { blocklistMeta, optOutRequests, jobs, nodes } = useCollections()
  const [meta, pendingRequests, refresh, nodeDocs, descriptor] = await Promise.all([
    blocklistMeta.findOne({ _id: BLOCKLIST_ID }, options.prefixes ? {} : { projection: { v4: 0, v6: 0, domains: 0 } }),
    optOutRequests.countDocuments({ state: 'pending' }),
    jobs.findOne({ kind: 'optOutRefresh', 'subject.id': 'refresh', active: true }, { projection: { _id: 1, kind: 1, state: 1 } }),
    nodes
      .find<BlocklistNodeDoc>(
        { state: { $ne: 'revoked' } },
        { projection: { _id: 1, name: 1, builtIn: 1, state: 1, 'info.optOut': 1, 'info.resolver.stats.optOutDomains': 1 } },
      )
      .toArray(),
    optOutDescriptor(config),
  ])
  const revision = meta?.revision ?? 0
  const counts = meta?.counts ?? EMPTY_COUNTS
  const requiredRevision = descriptor?.requiredRevision ?? null
  const status: OptOutBlocklist = {
    revision,
    requiredRevision: meta?.requiredRevision ?? null,
    sha256: meta?.sha256 ?? EMPTY_SHA256,
    enforcement: config.optOutEnforcement,
    gating: requiredRevisionFor(config, descriptor) !== null,
    empty: counts.v4 + counts.v6 + counts.domains === 0,
    counts: { ...EMPTY_COUNTS, ...counts },
    pendingRequests,
    compiledAt: isoDateOrNull(meta?.compiledAt),
    refreshedAt: isoDateOrNull(meta?.refreshedAt),
    error: meta?.error ? { code: meta.error.code, message: meta.error.message, at: isoDate(meta.error.at) } : null,
    refresh: refresh ? toJobRef(refresh) : null,
    nodes: [...nodeDocs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((node) => toBlocklistNode(node, revision, requiredRevision)),
  }
  if (options.prefixes) status.prefixes = { v4: meta?.v4 ?? [], v6: meta?.v6 ?? [], domains: meta?.domains ?? [] }
  return status
}

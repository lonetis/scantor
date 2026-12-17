import type { ExportLinkHolder } from '../../utils/export-links'
import { useCollections } from '../../utils/mongo'
import { isSpaceActive } from '../../utils/spaces'
import { getCachedUser, isUserBanned } from '../../utils/user-cache'
import { isExportPrefix } from './objects'

// The access decision of an export link (docs/api.md §9, security.md DL-9), made at request time by /dl after every
// MAC of the link verified (link-route.ts): the export is a ready parquet export of the token's link epoch whose stored
// key is its own prefix (`exports/<its scanId>/<its id>/`), its scan is not being deleted, its space is active, and the
// token's user exists, is not banned and is the personal owner of the space or a live member of its group, or is an
// admin and the token was minted with admin power. That is loadOwned's rule (server/utils/authz.ts) for a principal
// that no longer exists at request time: the token stands in for the principal's effective admin power (docs/auth.md
// §5.6), so a link an admin's editor key minted follows the spaces like a plain user's. Nothing is stored at issuance,
// so a removal from a group, a group deletion, a scan move out of the user's spaces, an export deletion, a revocation, a
// ban and an admin demotion stop a link at its next decision.
//
// Decisions are cached per (export, user, epoch, admin power) for EXPORT_LINK_CACHE_TTL_MS, negative ones too: aria2c
// sends many requests per link, and a revoked link's flood stays cheap. The membership and lockout hooks
// (plugins/52.export-links.ts) flush a user's decisions early in the process that applied the change; correctness never
// depends on them, the TTL is the backstop (other processes: within the TTL, plus the 30 s user cache for bans and role
// changes).

export const EXPORT_LINK_CACHE_TTL_MS = 5_000
/** The most decisions kept; a new one evicts the oldest. */
export const EXPORT_LINK_CACHE_MAX_ENTRIES = 4_096

export interface LinkDecision {
  ok: boolean
  /** the export's scan (file keys are `files/<scanId>/…`); empty when not ok */
  scanId: string
  /** the export's prefix `exports/<scanId>/<exportId>/`; empty when not ok */
  key: string
  /** the export's expiresAt: /dl compares it per request, because the TTL monitor deletes late */
  expiresAt: Date
}

const DENIED: LinkDecision = Object.freeze({ ok: false, scanId: '', key: '', expiresAt: new Date(0) }) as LinkDecision

interface Entry {
  exportId: string
  userId: string
  /** when the decision was started (ms) */
  at: number
  decision: Promise<LinkDecision>
}

// Map order is insertion order: a refreshed entry is deleted and re-inserted, so the first key is always the oldest.
const decisions = new Map<string, Entry>()

/** Whether the user is a member of the live group (read fresh, as the auth middleware reads memberships). */
async function isLiveMember(groupId: string, userId: string): Promise<boolean> {
  const group = await useCollections().groups.findOne({ _id: groupId, memberIds: userId, deletingAt: null }, { projection: { _id: 1 } })
  return group !== null
}

/** A verified link: the export of its path and the holder its token names (parseExportLinkToken). */
export interface ExportLink extends ExportLinkHolder {
  exportId: string
}

async function decide(link: ExportLink, now: Date): Promise<LinkDecision> {
  const { exportId, userId } = link
  const collections = useCollections()
  const doc = await collections.exports.findOne(
    { _id: exportId },
    { projection: { scanId: 1, spaceId: 1, groupId: 1, format: 1, state: 1, expiresAt: 1, linkEpoch: 1, key: 1 } },
  )
  if (!doc || doc.format !== 'parquet' || doc.state !== 'ready' || (doc.linkEpoch ?? 0) !== link.epoch) return DENIED
  // Objects are served only below the export's own prefix (docs/data-model.md §9), never another export's.
  if (!isExportPrefix(doc.key, exportId, doc.scanId)) return DENIED
  const scan = await collections.scans.findOne({ _id: doc.scanId }, { projection: { state: 1 } })
  if (!scan || scan.state === 'deleting' || scan.state === 'deleted') return DENIED
  if (!(await isSpaceActive(doc))) return DENIED
  const user = await getCachedUser(userId)
  if (!user || isUserBanned(user, now)) return DENIED
  const admin = link.adminPower && user.role === 'admin'
  const allowed = admin || (doc.groupId === null ? doc.spaceId === userId : await isLiveMember(doc.groupId, userId))
  return allowed ? { ok: true, scanId: doc.scanId, key: doc.key, expiresAt: doc.expiresAt } : DENIED
}

export const linkAccess = {
  /**
   * The decision for a verified link, from the cache while fresh. Concurrent requests share one computation. A failed
   * read rejects and is not cached (/dl answers 503).
   */
  resolve(link: ExportLink, now: Date = new Date()): Promise<LinkDecision> {
    const { exportId, userId } = link
    const cacheKey = `${exportId}:${userId}:${link.epoch}:${link.adminPower ? 'admin' : 'user'}`
    const at = now.getTime()
    const cached = decisions.get(cacheKey)
    if (cached && cached.at <= at && at < cached.at + EXPORT_LINK_CACHE_TTL_MS) return cached.decision
    decisions.delete(cacheKey)
    while (decisions.size >= EXPORT_LINK_CACHE_MAX_ENTRIES) {
      const oldest = decisions.keys().next()
      if (oldest.done) break
      decisions.delete(oldest.value)
    }
    const entry: Entry = { exportId, userId, at, decision: decide(link, now) }
    decisions.set(cacheKey, entry)
    entry.decision.catch(() => {
      if (decisions.get(cacheKey) === entry) decisions.delete(cacheKey)
    })
    return entry.decision
  },
}

/**
 * Forgets the cached decisions of an export, of a user, or of both together; an empty filter forgets every decision.
 * A computation still running keeps serving the requests that already wait for it; later requests decide anew.
 */
export function forgetExportLinkAccess(filter: { exportId?: string; userId?: string }): void {
  for (const [cacheKey, entry] of decisions) {
    if ((filter.exportId === undefined || entry.exportId === filter.exportId) && (filter.userId === undefined || entry.userId === filter.userId)) {
      decisions.delete(cacheKey)
    }
  }
}

/** The number of cached decisions (tests). */
export function exportLinkAccessCacheSize(): number {
  return decisions.size
}

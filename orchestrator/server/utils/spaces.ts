import { isLiveGroup } from './groups'
import { useCollections } from './mongo'
import { getCachedUser, isUserBanned } from './user-cache'

// Policies per space (docs/data-model.md §2.2, docs/auth.md §6.2): a personal space takes its privileged flag and
// worker cap from its user, a group space from its group. The user's flags come through the 30 s user cache (like
// every other read of them); a group is read fresh. A banned user's personal space exists but never runs privileged
// revisions (the ban hooks stop its scans; this keeps a restart within the cache window from running privileged); its
// worker cap is unchanged. A group space never depends on a member: a banned creator does not change it.

export interface SpacePolicy {
  /** may run privileged (DinD) revisions */
  canRunPrivileged: boolean
  /** the cap on the space's active workers; 0 = unlimited (meaningful only while `exists`) */
  maxWorkers: number
  /**
   * false for a purged user or a missing or deleting group: such a space must not run anything (placement treats it
   * as not placeable, never as unlimited)
   */
  exists: boolean
}

const MISSING: SpacePolicy = { canRunPrivileged: false, maxWorkers: 0, exists: false }

/** The policy of the space `{spaceId, groupId}`. */
export async function spacePolicy(space: { spaceId: string; groupId: string | null }): Promise<SpacePolicy> {
  if (space.groupId === null) {
    const user = await getCachedUser(space.spaceId)
    if (!user) return { ...MISSING }
    return { canRunPrivileged: user.canRunPrivileged && !isUserBanned(user), maxWorkers: user.maxWorkers, exists: true }
  }
  const group = await useCollections().groups.findOne({ _id: space.groupId }, { projection: { _id: 1, canRunPrivileged: 1, maxWorkers: 1, deletingAt: 1 } })
  if (!group || group.deletingAt) return { ...MISSING }
  return { canRunPrivileged: group.canRunPrivileged === true, maxWorkers: group.maxWorkers ?? 0, exists: true }
}

/**
 * True while a space may still be used: a personal space while its owner exists and is not banned, a group space while
 * the group exists and is not being deleted. A document without a space (`spaceId` missing) or with an inconsistent
 * `groupId` never is. Script-run tokens (utils/script-run-tokens.ts) and export links (services/exports/link-access.ts)
 * check it on every request; the owner comes through the 30 s user cache, a group is read fresh.
 */
export async function isSpaceActive(space: { spaceId?: string | null; groupId?: string | null }): Promise<boolean> {
  if (!space.spaceId) return false
  const groupId = space.groupId ?? null
  if (groupId !== null) return groupId === space.spaceId && (await isLiveGroup(groupId))
  const owner = await getCachedUser(space.spaceId)
  return owner !== null && !isUserBanned(owner)
}

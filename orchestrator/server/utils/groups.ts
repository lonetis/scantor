import { GROUP_MAX_MEMBERS, USER_MAX_GROUPS } from '#shared/schemas/groups'
import { type Logger, useLogger } from './logger'
import { useCollections } from './mongo'

/*
 * Group memberships (docs/auth.md §5.5, docs/data-model.md §4.22). Memberships are never cached: the auth middleware
 * reads them fresh for every user request (`groupIdsOf`), so a removal applies to the next request.
 *
 * Membership hooks (extension seam): domain areas register what must happen when a user loses a group, because the
 * user was removed from it or the group is being deleted:
 *
 *   registerGroupMembershipHook({ name: 'editor', order: 50, run: async (userId, groupId, change) => … })
 *
 * The editor area stops the user's editor when it mounts the group's workspace. Hooks run after the membership is gone
 * (removal) or while the group is invisible (deletion), every one of them even when an earlier one failed.
 */

export { GROUP_MAX_MEMBERS, USER_MAX_GROUPS }

/** The ids of the live groups (not being deleted) the user is a member of, read fresh (index `{memberIds: 1}`). */
export async function groupIdsOf(userId: string): Promise<string[]> {
  const groups = await useCollections()
    .groups.find({ memberIds: userId, deletingAt: null }, { projection: { _id: 1 } })
    .toArray()
  return groups.map((group) => group._id)
}

/**
 * True while the group exists and is not being deleted. A create or a move into a group space checks it after its
 * insert or update and rolls back when it is false: deleteGroup marks the group before it counts the space's documents,
 * so either the count sees the new document or the new document sees the mark.
 */
export async function isLiveGroup(groupId: string): Promise<boolean> {
  return (await useCollections().groups.findOne({ _id: groupId, deletingAt: null }, { projection: { _id: 1 } })) !== null
}

export type GroupMembershipChange = 'removed' | 'deleted'

export interface GroupMembershipHook {
  name: string
  order: number
  run(userId: string, groupId: string, change: GroupMembershipChange): Promise<void>
}

const globalKey = '__scantorGroupMembershipHooks'
type GlobalWithHooks = typeof globalThis & { [globalKey]?: GroupMembershipHook[] }

function membershipHooks(): GroupMembershipHook[] {
  const global = globalThis as GlobalWithHooks
  global[globalKey] ??= []
  return global[globalKey]
}

export function registerGroupMembershipHook(hook: GroupMembershipHook): void {
  if (membershipHooks().some((existing) => existing.name === hook.name)) throw new Error(`group membership hook ${hook.name} is registered twice`)
  membershipHooks().push(hook)
  membershipHooks().sort((a, b) => a.order - b.order)
}

export function resetGroupMembershipHooks(): void {
  membershipHooks().length = 0
}

/** Thrown after every membership hook ran when at least one of them failed. */
export class GroupMembershipHooksError extends AggregateError {
  constructor(
    readonly hooks: string[],
    errors: unknown[],
  ) {
    super(errors, `group membership hooks failed: ${hooks.join(', ')}`)
    this.name = 'GroupMembershipHooksError'
  }
}

/**
 * Runs every membership hook in order, also after one failed. Throws GroupMembershipHooksError at the end when any of
 * them failed (each failure is logged); repeating the removal or the deletion job runs them again.
 */
export async function runGroupMembershipHooks(
  userId: string,
  groupId: string,
  change: GroupMembershipChange,
  log: Logger = useLogger('groups'),
): Promise<void> {
  const failed: string[] = []
  const errors: unknown[] = []
  for (const hook of membershipHooks()) {
    try {
      await hook.run(userId, groupId, change)
    } catch (error) {
      log.error('group membership hook failed', { hook: hook.name, userId, groupId, change, err: error })
      failed.push(hook.name)
      errors.push(error)
    }
  }
  if (errors.length > 0) throw new GroupMembershipHooksError(failed, errors)
}

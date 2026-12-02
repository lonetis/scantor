import type { GroupRef, SpaceFields } from '#shared/types/groups'
import { useCollections } from '../../utils/mongo'

// The space fields of every representation of a resource in a space (docs/data-model.md §2.2): mappers of every area
// resolve the group names of one response with a single batched lookup (`loadGroupRefs`), then map each document with
// `spaceFieldsOf`. Group names are immutable, and deleting groups still resolve.

/** The `{id, name}` of each group id (nulls and duplicates ignored) in one query. */
export async function loadGroupRefs(ids: Iterable<string | null | undefined>): Promise<Map<string, GroupRef>> {
  const unique = [...new Set([...ids].filter((id): id is string => typeof id === 'string'))]
  const refs = new Map<string, GroupRef>()
  if (unique.length === 0) return refs
  const groups = await useCollections()
    .groups.find({ _id: { $in: unique } }, { projection: { _id: 1, name: 1 } })
    .toArray()
  for (const group of groups) refs.set(group._id, { id: group._id, name: group.name })
  return refs
}

/** The space fields as a document may hold them: written explicitly by every writer, but tolerated when missing. */
export interface SpacedDoc {
  spaceId?: string | null
  groupId?: string | null
  /** the creator, the owner of a document without `spaceId` */
  userId?: string | null
}

/**
 * `groupId`, `group` and `ownerId` of a document: a group space names its group (null only when the group vanished),
 * a personal space its user (`ownerId`). A document without space fields (an older writer; migration 2 backfills
 * `spaceId = userId`) is in its creator's personal space, so a missing field never yields `undefined`.
 */
export function spaceFieldsOf(doc: SpacedDoc, refs: ReadonlyMap<string, GroupRef>): SpaceFields {
  const groupId = doc.groupId ?? null
  if (groupId !== null) return { groupId, group: refs.get(groupId) ?? null, ownerId: null }
  return { groupId: null, group: null, ownerId: doc.spaceId ?? doc.userId ?? null }
}

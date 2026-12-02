import type { Group, GroupMember, GroupRef, GroupSummary, GroupUsage } from '#shared/types/groups'
import type { GroupDoc } from '../../types/documents'
import { isoDate } from '../../utils/serialize'

// Group representations (docs/api.md §2 `GroupSummary`, `Group`, `GroupRef`).

export function toGroupRef(doc: Pick<GroupDoc, '_id' | 'name'>): GroupRef {
  return { id: doc._id, name: doc.name }
}

/** `listGroups` item: the member count, never member identities. */
export function toGroupSummary(doc: GroupDoc): GroupSummary {
  return {
    id: doc._id,
    name: doc.name,
    description: doc.description ?? null,
    memberCount: doc.memberIds.length,
    deleting: doc.deletingAt !== null && doc.deletingAt !== undefined,
    createdAt: isoDate(doc.createdAt),
  }
}

/** `getGroup`: the summary with members (emails only for admins, chosen by the caller) and the space's policy. */
export function toApiGroup(doc: GroupDoc, members: GroupMember[], usage?: GroupUsage): Group {
  return {
    ...toGroupSummary(doc),
    members,
    canRunPrivileged: doc.canRunPrivileged,
    maxWorkers: doc.maxWorkers,
    ...(usage ? { usage } : {}),
  }
}

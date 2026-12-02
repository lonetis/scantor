import type { IsoDate } from './common'

// Group representations and the space fields of every resource in a space (docs/api.md §2, docs/data-model.md §2.2).

/** A group addressed by id and its immutable name. */
export interface GroupRef {
  id: string
  name: string
}

/** `listGroups` item: no member identities (security.md MCP-7). */
export interface GroupSummary {
  id: string
  name: string
  description: string | null
  memberCount: number
  /** only admins see deleting groups (`listGroups`, `getGroup`, and `deleteGroup` to resume one); a deleting group is 404 for everyone else */
  deleting: boolean
  createdAt: IsoDate
}

export interface GroupMember {
  id: string
  name: string
  /** admins only */
  email?: string
}

/** Documents of the group space; admins only. */
export interface GroupUsage {
  tasks: number
  scripts: number
  scans: number
  uploads: number
  credentials: number
}

/** `getGroup`: the summary plus members and the space's policy (admins also get `usage`). */
export interface Group extends GroupSummary {
  members: GroupMember[]
  canRunPrivileged: boolean
  /** 0 = unlimited */
  maxWorkers: number
  usage?: GroupUsage
}

/**
 * The space fields of every resource that lives in a space: `groupId` and `group` for a group space, `ownerId` (the
 * user whose personal space holds it) otherwise. `userId` stays on the representations and means the creator.
 */
export interface SpaceFields {
  groupId: string | null
  group: GroupRef | null
  ownerId: string | null
}

// Workspace spaces (docs/editor.md §9, docs/data-model.md §2.2): the workspace of a personal space is the subpath
// `<userId>` of the volume `scantor-workspaces`, the workspace of a group space `groups/<groupId>`. This module is the
// only TS mapping from a document's space to its workspace; helper locks and the init cache are keyed by space
// (`spaceKey`), helper slots by the acting user.

/** The space of a workspace: a user's personal space or a group space. */
export interface WorkspaceSpace {
  kind: 'user' | 'group'
  /** the user id or the group id */
  id: string
}

/** What a helper call acts on: the space's workspace, on behalf of an acting user (helper slots are per actor). */
export interface HelperTarget {
  space: WorkspaceSpace
  /** the acting user; absent for system work (GC, purges) */
  actorId?: string
}

/** The workspace space of a document with space fields (`groupId` set → the group's, else the personal space). */
export function spaceOfDoc(doc: { spaceId: string; groupId: string | null }): WorkspaceSpace {
  return doc.groupId !== null ? { kind: 'group', id: doc.groupId } : { kind: 'user', id: doc.spaceId }
}

export function personalSpace(userId: string): WorkspaceSpace {
  return { kind: 'user', id: userId }
}

export function groupSpace(groupId: string): WorkspaceSpace {
  return { kind: 'group', id: groupId }
}

/** The key of a space for locks, caches and the helper's `--from`/`--to` flags: `user:<id>` or `group:<id>`. */
export function spaceKey(space: WorkspaceSpace): string {
  return `${space.kind}:${space.id}`
}

/** The flags of `scantor workspace init` and `purge` that select a space: `--user <id>` or `--group <id>`. */
export function spaceFlags(space: WorkspaceSpace): string[] {
  return space.kind === 'group' ? ['--group', space.id] : ['--user', space.id]
}

/** The subpath of the space's workspace in `scantor-workspaces`: `<userId>` or `groups/<groupId>`. */
export function spaceSubpath(space: WorkspaceSpace): string {
  return space.kind === 'group' ? `groups/${space.id}` : space.id
}

/** The helper target of a document's workspace, acting as `actorId`. */
export function helperTarget(doc: { spaceId: string; groupId: string | null }, actorId?: string): HelperTarget {
  return actorId === undefined ? { space: spaceOfDoc(doc) } : { space: spaceOfDoc(doc), actorId }
}

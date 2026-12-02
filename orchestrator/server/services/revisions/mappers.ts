import type { GroupRef } from '#shared/types/groups'
import type { Revision, RevisionSummary } from '#shared/types/revisions'
import { formatQualifiedName } from '#shared/utils/slug'
import type { RevisionDoc } from '../../types/documents'
import { isoDate, isoDateOrNull } from '../../utils/serialize'
import { loadGroupRefs, spaceFieldsOf } from '../groups/refs'

// Revision representations (docs/api.md §2): `Revision` omits snapshotKey, buildLogKey, jobId and spaceId and adds the
// space fields and `ref` (`<taskName>@<number>`, qualified `<group>/<taskName>@<number>` for a group task; group names
// are resolved when mapping, with one query per response); `RevisionSummary` is the list row.

export const TERMINAL_REVISION_STATES = ['ready', 'failed'] as const

/** `<taskName>@<number>`, or `<group>/<taskName>@<number>` for a revision of a group task. */
export function revisionRef(doc: Pick<RevisionDoc, 'taskName' | 'number'>, groupName: string | null = null): string {
  return `${formatQualifiedName(groupName, doc.taskName)}@${doc.number}`
}

/** The group name of a document's space in `refs`, or null (a personal space). */
export function groupNameOf(doc: { groupId: string | null }, refs: ReadonlyMap<string, GroupRef>): string | null {
  return doc.groupId === null ? null : (refs.get(doc.groupId)?.name ?? null)
}

export function isRevisionSettled(doc: Pick<RevisionDoc, 'state'>): boolean {
  return (TERMINAL_REVISION_STATES as readonly string[]).includes(doc.state)
}

export function toApiRevision(doc: RevisionDoc, refs: ReadonlyMap<string, GroupRef>): Revision {
  return {
    id: doc._id,
    userId: doc.userId,
    ...spaceFieldsOf(doc, refs),
    taskId: doc.taskId,
    taskName: doc.taskName,
    number: doc.number,
    ref: revisionRef(doc, groupNameOf(doc, refs)),
    state: doc.state,
    message: doc.message ?? null,
    source: {
      kind: doc.source.kind,
      packSha256: doc.source.packSha256,
      packBytes: doc.source.packBytes,
      fileCount: doc.source.fileCount,
      ...(doc.source.git ? { git: { ...doc.source.git } } : {}),
    },
    manifest: doc.manifest ?? null,
    language: doc.language ?? null,
    baseImage: doc.baseImage ?? null,
    image: doc.image ?? null,
    description: doc.description ?? null,
    settingsDefaults: doc.settingsDefaults ?? null,
    privileged: doc.privileged,
    errors: doc.errors,
    createdAt: isoDate(doc.createdAt),
    startedAt: isoDateOrNull(doc.startedAt),
    finishedAt: isoDateOrNull(doc.finishedAt),
    updatedAt: isoDate(doc.updatedAt),
  }
}

/** The representation of one revision, with its group name loaded. */
export async function apiRevision(doc: RevisionDoc): Promise<Revision> {
  return toApiRevision(doc, await loadGroupRefs([doc.groupId]))
}

/** A list row; `groupName` qualifies the ref of a group task's revision. */
export function toRevisionSummary(doc: RevisionDoc, groupName: string | null = null): RevisionSummary {
  return {
    id: doc._id,
    number: doc.number,
    ref: revisionRef(doc, groupName),
    state: doc.state,
    source: { kind: doc.source.kind, packSha256: doc.source.packSha256 },
    privileged: doc.privileged,
    errorsCount: doc.errors.length,
    createdAt: isoDate(doc.createdAt),
    finishedAt: isoDateOrNull(doc.finishedAt),
  }
}

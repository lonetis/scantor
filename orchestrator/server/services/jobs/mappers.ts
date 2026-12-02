import type { JobRef } from '#shared/types/common'
import type { GroupRef, SpaceFields } from '#shared/types/groups'
import type { Job } from '#shared/types/jobs'
import type { JobDoc } from '../../types/documents'
import { isoDate, isoDateOrNull } from '../../utils/serialize'
import { loadGroupRefs, spaceFieldsOf } from '../groups/refs'

// Job representations (docs/api.md §2 `Job`, `JobRef`). A job lives in its subject's space; system jobs (no space)
// have null space fields.

export function toJobRef(doc: Pick<JobDoc, '_id' | 'kind' | 'state'>): JobRef {
  return { id: doc._id, kind: doc.kind, state: doc.state }
}

/**
 * A system job (`spaceId` null, e.g. node jobs) has no space; a job without the field (an older writer) is in its
 * creator's personal space like every other document (spaceFieldsOf).
 */
function jobSpaceFields(doc: Pick<JobDoc, 'spaceId' | 'groupId' | 'userId'>, refs: ReadonlyMap<string, GroupRef>): SpaceFields {
  if (doc.spaceId === null) return { groupId: null, group: null, ownerId: null }
  return spaceFieldsOf(doc, refs)
}

export function toApiJob(doc: JobDoc, refs: ReadonlyMap<string, GroupRef>): Job {
  return {
    id: doc._id,
    kind: doc.kind,
    userId: doc.userId,
    ...jobSpaceFields(doc, refs),
    subject: doc.subject,
    state: doc.state,
    progress: { done: doc.progress.done, total: doc.progress.total ?? null },
    attempts: doc.attempts,
    error: doc.error,
    createdAt: isoDate(doc.createdAt),
    startedAt: isoDateOrNull(doc.startedAt),
    finishedAt: isoDateOrNull(doc.finishedAt),
  }
}

/** The representations of several jobs with one batched group lookup. */
export async function toApiJobs(docs: readonly JobDoc[]): Promise<Job[]> {
  const refs = await loadGroupRefs(docs.map((doc) => doc.groupId))
  return docs.map((doc) => toApiJob(doc, refs))
}

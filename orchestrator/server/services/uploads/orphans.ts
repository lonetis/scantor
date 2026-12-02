import type { Logger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { deleteObject, isS3NotFound } from '../../utils/s3'

// Uploads a user purge kept (docs/data-model.md §5 step 90). An upload of the purged personal space that a live scan of
// another space still references (the scan was moved into a group after it started) stays in the personal space, where
// only admins reach it: the scan keeps running and retrying (workers load uploads by id), while a restart answers 404
// like for any upload that is gone. It is never handed to the scan's space, whose members could then read it. Once no
// live scan references it any more, the scanDelete job (finish phase) and the userPurge scans step of the scan's own
// space delete it here.

/** The scans that may still load their uploads: any state but deleting (its workers are being removed) and deleted. */
const LIVE_SCAN_STATE = { $nin: ['deleting' as const, 'deleted' as const] }

/** Whether a live scan (any space) references the upload. */
export async function isReferencedByLiveScan(uploadId: string): Promise<boolean> {
  const scan = await useCollections().scans.findOne({ uploadIds: uploadId, state: LIVE_SCAN_STATE }, { projection: { _id: 1 } })
  return scan !== null
}

/** The personal spaces among `spaceIds` whose user is gone or being deleted by an active userPurge job. */
async function abandonedPersonalSpaces(spaceIds: string[]): Promise<Set<string>> {
  const { authUsers, jobs } = useCollections()
  const found = await authUsers.find({ _id: { $in: spaceIds } }, { projection: { _id: 1 } }).toArray()
  const existing = new Set(found.map((user) => user._id))
  const purging =
    existing.size === 0
      ? []
      : await jobs.find({ kind: 'userPurge', 'subject.id': { $in: [...existing] }, active: true }, { projection: { subject: 1 } }).toArray()
  const beingDeleted = new Set(purging.map((job) => job.subject.id))
  return new Set(spaceIds.filter((spaceId) => !existing.has(spaceId) || beingDeleted.has(spaceId)))
}

/**
 * Deletes those of `uploadIds` that a user purge left behind and nothing needs any more: uploads of a personal space
 * whose user is gone or being deleted that no live scan references. Called once scans that referenced them are on
 * their way out (marked deleting, before their references are dropped), so it is idempotent across restarts. Uploads
 * of group spaces and of users who stay are never touched. Returns how many were deleted.
 */
export async function deleteOrphanedUploads(uploadIds: readonly string[], log: Logger): Promise<number> {
  const ids = [...new Set(uploadIds)]
  if (ids.length === 0) return 0
  const { uploads } = useCollections()
  const candidates = await uploads.find({ _id: { $in: ids }, groupId: null }, { projection: { _id: 1, spaceId: 1, key: 1 } }).toArray()
  if (candidates.length === 0) return 0
  const abandoned = await abandonedPersonalSpaces([...new Set(candidates.map((doc) => doc.spaceId))])
  let deleted = 0
  for (const doc of candidates) {
    if (!abandoned.has(doc.spaceId) || (await isReferencedByLiveScan(doc._id))) continue
    try {
      await deleteObject(doc.key)
    } catch (error) {
      if (!isS3NotFound(error)) throw error
      log.debug('upload object already gone', { key: doc.key })
    }
    deleted += (await uploads.deleteOne({ _id: doc._id, spaceId: doc.spaceId, groupId: null })).deletedCount
  }
  if (deleted > 0) log.info('deleted uploads of deleted users that no scan references any more', { uploads: deleted })
  return deleted
}

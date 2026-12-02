import type { RevisionDoc, ScanDoc } from '../../types/documents'
import { apiError } from '../../utils/errors'
import { useCollections } from '../../utils/mongo'
import { spacePolicy } from '../../utils/spaces'

// Checks shared by startScan, restartScan, resumeScan and retryFailedAnalyses (security.md PRIV-4, docs/auth.md §6.2;
// docs/api.md §4.13): privileged revisions need the `canRunPrivileged` of the scan's space (the user's flag for a
// personal space, the group's flag for a group space), and the scan's revision must still exist. The space decides,
// never the acting user: an admin or another group member acting on a scan uses the space's flag.

export async function assertPrivilegedAllowed(privileged: boolean, space: Pick<ScanDoc, 'spaceId' | 'groupId'>): Promise<void> {
  if (!privileged) return
  const policy = await spacePolicy({ spaceId: space.spaceId, groupId: space.groupId })
  if (policy.exists && policy.canRunPrivileged) return
  throw apiError(
    'privilegedNotAllowed',
    space.groupId === null
      ? 'this revision is privileged (Docker-in-Docker); the scan owner needs the canRunPrivileged permission, which an admin grants'
      : 'this revision is privileged (Docker-in-Docker); the group of the scan needs the canRunPrivileged permission, which an admin grants',
  )
}

/** The scan's revision; 409 revisionUnavailable when it was deleted (or is no longer ready). */
export async function loadScanRevision(scan: Pick<ScanDoc, 'revision' | 'task'>): Promise<RevisionDoc> {
  const revision = await useCollections().revisions.findOne({ _id: scan.revision.id })
  if (!revision || revision.state !== 'ready' || !revision.image) {
    throw apiError('revisionUnavailable', `revision ${scan.task.name}@${scan.revision.number} of this scan no longer exists`)
  }
  return revision
}

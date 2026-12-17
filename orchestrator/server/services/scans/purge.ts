import { cancelActiveJobs } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { deletePrefix } from '../../utils/s3'
import type { UserPurgeContext, UserPurgeStep } from '../../utils/user-purge'
import { EXPORT_SCAN_DELETED, stopExportWrites } from '../exports/objects'
import { deleteOrphanedUploads } from '../uploads/orphans'
import { deleteScanAnalyses, deleteScanBrokerObjects, deleteScanExports, deleteScanWorkers, settleDelayMs } from './delete'
import { cancelScansOfUser } from './lifecycle'

// The scans steps of the userPurge job (docs/data-model.md §5; server/utils/user-purge.ts): step 10 cancels the
// scans of the user's personal space, step 40 deletes them with the scan-delete logic (their exports stop writing and
// the broker objects go first, one settle delay for all scans, a final analyses sweep, the uploads of deleted users
// that only these scans still referenced) and then removes the scan documents themselves: the space is gone, so no
// tombstone is kept (the ingestor drops results of unknown scans just like those of deleted ones). Scans of group
// spaces stay, also those the user started (their `userId` keeps naming the creator). Both steps are idempotent.

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
}

export async function purgeUserScans({ userId, config, signal, log }: UserPurgeContext): Promise<void> {
  const { scans, analyses, events } = useCollections()
  const personal = { spaceId: userId, groupId: null }
  // Mark first, then read: moveScan refuses a scan that is deleting or deleted, so every scan read here stays in the
  // personal space, and a scan moved away before the mark is neither read nor touched. From here on the ingestor drops
  // results of these scans (docs/queue.md §6.2 check 4).
  await scans.updateMany({ ...personal, state: { $nin: ['deleting', 'deleted'] } }, { $set: { state: 'deleting', updatedAt: new Date() } })
  const marked = await scans.find({ ...personal, state: { $in: ['deleting', 'deleted'] } }, { projection: { _id: 1, uploadIds: 1 } }).toArray()
  const ids = marked.map((scan) => scan._id)
  if (ids.length === 0) return
  for (const scanId of ids) {
    signal.throwIfAborted()
    await cancelActiveJobs('scanRetryFailed', scanId)
    await cancelActiveJobs('scanDelete', scanId)
    await stopExportWrites({ scanId }, EXPORT_SCAN_DELETED)
    await deleteScanBrokerObjects(scanId)
  }
  const settleUntil = Date.now() + settleDelayMs(config)
  for (const scanId of ids) {
    signal.throwIfAborted()
    await deleteScanWorkers(scanId)
    await deleteScanAnalyses(scanId, -1, async () => signal.throwIfAborted(), signal)
    await deletePrefix(`files/${scanId}/`)
    await deleteScanExports(scanId, log)
    await events.deleteMany({ scanId })
  }
  const remaining = settleUntil - Date.now()
  if (remaining > 0) await sleep(remaining, signal)
  await analyses.deleteMany({ scanId: { $in: ids } })
  // While the scans still name them (a restarted step repeats this): the uploads of deleted users that only these
  // scans still referenced (services/uploads/orphans.ts).
  await deleteOrphanedUploads(marked.flatMap((scan) => scan.uploadIds ?? []), log)
  await scans.deleteMany({ _id: { $in: ids }, ...personal })
  log.info('deleted the scans of a purged user', { userId, scans: ids.length })
}

export const userPurgeSteps: UserPurgeStep[] = [
  { name: 'cancel-scans', order: 10, run: ({ userId }) => cancelScansOfUser(userId) },
  { name: 'scans', order: 40, run: purgeUserScans },
]

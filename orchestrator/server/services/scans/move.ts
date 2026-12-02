import type { Filter } from 'mongodb'
import { ACTIVE_SCAN_STATES, ACTIVE_SCRIPT_RUN_STATES, type ScanState } from '#shared/utils/enums'
import type { JobDoc, ScanDoc } from '../../types/documents'
import { resolveTargetSpace, type Space, type TargetSpace } from '../../utils/authz'
import { apiError, invalidState } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { assertPrivilegedAllowed } from './access'
import { writeEvent } from './events'
import { FOLLOW_SCAN_ROUNDS } from './follow'

/*
 * moveScan (docs/data-model.md §2.2, docs/api.md §4.13): rebinds a scan to another space the caller may create in
 * (one of their groups, any group for admins, or the caller's own personal space). Metadata only: analyses keep their
 * `userId` (the scan's creator, which never changes), and S3 files and RabbitMQ objects are keyed by the scan id.
 *
 *   1 the scan is not deleting or deleted (409 invalidState)  2 the target space (404 for a group the caller cannot
 *   use)  3 already there: 200 no-op  4 no script run that is not finished reads the scan (409 invalidState: a run
 *   reads only scans of its own space, so the move would cut it off)  5 an active privileged scan needs the target
 *   space's canRunPrivileged (403)  6 conditional update on the old space  7 a group target is re-checked and the
 *   update rolled back (404) when the group is being deleted meanwhile  8 the script runs are counted again and the
 *   update rolled back (409) when one was inserted meanwhile (createRun re-checks its scans after its insert, so one of
 *   the two always sees the other)  9 the derived documents follow: workers (placement caps per space), exports, jobs
 *   of the scan and of its exports, events  10 event `scan.moved` in the new space.
 *
 * The cascade is not transactional; it only touches documents still outside the scan's space, so repeating the move
 * (also as a no-op) finishes a cascade an earlier call left behind. Documents inserted from a scan read before the move
 * follow the scan afterwards (followScanSpace, ./follow.ts); a rollback cascades them back.
 */

/** The states a scan can be moved from. */
export const MOVE_SCAN_STATES: readonly ScanState[] = ['creating', 'running', 'paused', 'completed', 'failed', 'cancelled']

/** Script runs that are not finished and read the scan. */
async function activeScriptRunsOf(scanId: string): Promise<number> {
  return useCollections().scriptRuns.countDocuments({ scanIds: scanId, state: { $in: [...ACTIVE_SCRIPT_RUN_STATES] } })
}

/**
 * Moves the documents derived from the scan into `space` (only those still elsewhere), then into the scan's current
 * space for as long as a concurrent move changed it meanwhile (that move's own cascade may have run before this one).
 */
export async function cascadeScanSpace(scanId: string, space: Space): Promise<void> {
  const { scans, workers, exports, jobs, events } = useCollections()
  let target: Space = { spaceId: space.spaceId, groupId: space.groupId }
  for (let round = 0; round < FOLLOW_SCAN_ROUNDS; round++) {
    const set = { $set: { spaceId: target.spaceId, groupId: target.groupId } }
    const elsewhere = { spaceId: { $ne: target.spaceId } }
    await workers.updateMany({ scanId, ...elsewhere }, set)
    const exportIds = (await exports.find({ scanId }, { projection: { _id: 1 } }).toArray()).map((doc) => doc._id)
    await exports.updateMany({ scanId, ...elsewhere }, set)
    const subjects: Filter<JobDoc>[] = [{ 'subject.kind': 'scan', 'subject.id': scanId }]
    if (exportIds.length > 0) subjects.push({ 'subject.kind': 'export', 'subject.id': { $in: exportIds } })
    await jobs.updateMany({ $or: subjects, ...elsewhere }, set)
    await events.updateMany({ scanId, ...elsewhere }, set)
    const current = await scans.findOne({ _id: scanId }, { projection: { spaceId: 1, groupId: 1 } })
    if (!current || current.spaceId === target.spaceId) return
    target = { spaceId: current.spaceId, groupId: current.groupId }
  }
}

/**
 * Undoes the space change of a move that must not stand: the scan goes back while it is still in `space`, and so do the
 * documents inserted meanwhile that followed it there (followScanSpace).
 */
async function rollBackMove(scan: ScanDoc, space: Space): Promise<void> {
  const from: Space = { spaceId: scan.spaceId, groupId: scan.groupId }
  const result = await useCollections().scans.updateOne({ _id: scan._id, spaceId: space.spaceId }, { $set: { ...from, updatedAt: new Date() } })
  if (result.matchedCount > 0) await cascadeScanSpace(scan._id, from)
}

function scriptRunsReadError(scan: Pick<ScanDoc, 'state'>, runs: number) {
  const readers = runs === 1 ? 'a script run that is not finished reads' : `${runs} script runs that are not finished read`
  return apiError('invalidState', `${readers} this scan; wait for them to finish or cancel them first`, { state: scan.state, scriptRuns: runs })
}

/** POST /api/scans/{scanId}/move with the target `group` (id or name; null = the caller's personal space). */
export async function moveScan(principal: UserPrincipal, scan: ScanDoc, group: string | null): Promise<ScanDoc> {
  if (!MOVE_SCAN_STATES.includes(scan.state)) throw invalidState('scan', scan.state, MOVE_SCAN_STATES, 'move')
  const target: TargetSpace = await resolveTargetSpace(principal, group)
  const space: Space = { spaceId: target.spaceId, groupId: target.groupId }
  if (scan.spaceId === space.spaceId) {
    await cascadeScanSpace(scan._id, space)
    return scan
  }
  const runs = await activeScriptRunsOf(scan._id)
  if (runs > 0) throw scriptRunsReadError(scan, runs)
  if ((ACTIVE_SCAN_STATES as readonly ScanState[]).includes(scan.state)) await assertPrivilegedAllowed(scan.revision.privileged, space)

  const { scans } = useCollections()
  const now = new Date()
  const moved = await scans.findOneAndUpdate(
    { _id: scan._id, spaceId: scan.spaceId, state: { $in: [...MOVE_SCAN_STATES] } },
    { $set: { spaceId: space.spaceId, groupId: space.groupId, updatedAt: now } },
    { returnDocument: 'after' },
  )
  if (!moved) {
    const fresh = await scans.findOne({ _id: scan._id })
    if (!fresh) throw apiError('notFound', 'scan not found')
    if (!MOVE_SCAN_STATES.includes(fresh.state)) throw invalidState('scan', fresh.state, MOVE_SCAN_STATES, 'move')
    if (fresh.spaceId === space.spaceId) {
      await cascadeScanSpace(fresh._id, space)
      return fresh
    }
    throw apiError('invalidState', 'the scan changed concurrently; try again', { state: fresh.state })
  }
  if (space.groupId !== null && !(await isLiveGroup(space.groupId))) {
    // deleteGroup marked the group meanwhile: undo, so the deletion's usage count stays right.
    await rollBackMove(scan, space)
    throw apiError('notFound', 'group not found')
  }
  // A script run inserted since the first count was created from the scan in its old space: undo. createRun checks
  // its scans after its insert, so the run backs out instead when its insert came after this count.
  const late = await activeScriptRunsOf(scan._id)
  if (late > 0) {
    await rollBackMove(scan, space)
    throw scriptRunsReadError(moved, late)
  }
  await cascadeScanSpace(scan._id, space)
  useLogger('scans').info('scan moved', {
    scanId: scan._id,
    fromGroupId: scan.groupId ?? undefined,
    toGroupId: space.groupId ?? undefined,
    by: principal.user.id,
  })
  await writeEvent({
    type: 'scan.moved',
    level: 'info',
    userId: moved.userId,
    spaceId: space.spaceId,
    groupId: space.groupId,
    scanId: scan._id,
    message: `scan moved to ${target.group ? `group ${target.group.name}` : 'a personal space'}`,
    data: { from: { groupId: scan.groupId }, to: { groupId: space.groupId }, by: principal.user.id },
  })
  return moved
}

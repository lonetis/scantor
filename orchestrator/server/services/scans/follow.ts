import type { SpaceFieldsDoc } from '../../types/documents'
import { useCollections } from '../../utils/mongo'

// Documents derived from a scan (docs/data-model.md §2.2: workers, exports, the jobs of the scan and of its exports)
// copy the scan's space when they are inserted, from a scan read a moment earlier. A move that cascaded between that
// read and the insert (services/scans/move.ts) left them behind, so every such insert follows the scan afterwards.
// A move, and its rollback, update the scan first and cascade after, so the scan document is authoritative: once a
// read of the scan after the last write sees the space written, every later move cascades over the documents too.

/** Rounds of write and re-read before followScanSpace gives up (each one needs another move in between). */
export const FOLLOW_SCAN_ROUNDS = 8

/** The documents to follow the scan, by id. */
export interface ScanDerivedIds {
  workerIds?: readonly string[]
  exportIds?: readonly string[]
  jobIds?: readonly string[]
}

/**
 * After inserting documents derived from a scan with the space `inserted`: while the scan's space differs from the
 * space last written, the documents take the scan's current space. Returns the space they ended in (`inserted` when
 * the scan did not move or no longer exists).
 */
export async function followScanSpace(scanId: string, inserted: SpaceFieldsDoc, derived: ScanDerivedIds): Promise<SpaceFieldsDoc> {
  const { scans, workers, exports, jobs } = useCollections()
  let written: SpaceFieldsDoc = { spaceId: inserted.spaceId, groupId: inserted.groupId }
  for (let round = 0; round < FOLLOW_SCAN_ROUNDS; round++) {
    const current = await scans.findOne({ _id: scanId }, { projection: { spaceId: 1, groupId: 1 } })
    if (!current || current.spaceId === written.spaceId) return written
    written = { spaceId: current.spaceId, groupId: current.groupId }
    const set = { $set: { spaceId: written.spaceId, groupId: written.groupId } }
    if (derived.workerIds?.length) await workers.updateMany({ _id: { $in: [...derived.workerIds] } }, set)
    if (derived.exportIds?.length) await exports.updateMany({ _id: { $in: [...derived.exportIds] } }, set)
    if (derived.jobIds?.length) await jobs.updateMany({ _id: { $in: [...derived.jobIds] } }, set)
  }
  return written
}

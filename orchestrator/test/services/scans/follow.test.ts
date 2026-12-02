import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FOLLOW_SCAN_ROUNDS, followScanSpace } from '../../../server/services/scans/follow'
import type { ExportDoc, JobDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { scanDoc, workerDoc } from './fixtures'

// followScanSpace (docs/data-model.md §2.2): workers, exports and jobs inserted from a scan read before a move whose
// cascade already ran take the scan's current space after the insert; the scan document is authoritative, so the
// follow writes and re-reads the scan until a read after the last write sees the space written.

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

const store = {
  scans: new FakeCollection<ScanDoc>('scans'),
  workers: new FakeCollection<WorkerDoc>('workers'),
  exports: new FakeCollection<ExportDoc>('exports'),
  jobs: new FakeCollection<JobDoc>('jobs'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const personal = { spaceId: ALICE, groupId: null }
const team = { spaceId: TEAM_A, groupId: TEAM_A }
let scan: ScanDoc

beforeEach(async () => {
  vi.restoreAllMocks()
  for (const collection of Object.values(store)) await collection.deleteMany({})
  scan = scanDoc({ userId: ALICE, ...personal })
  await store.scans.insertOne(scan)
  await store.workers.insertOne(workerDoc(scan._id, { _id: 'w-1', userId: ALICE, ...personal }))
  await store.exports.insertOne({ _id: 'x-1', userId: BOB, ...personal, scanId: scan._id } as ExportDoc)
  await store.jobs.insertOne({ _id: 'j-1', kind: 'export', userId: BOB, ...personal, subject: { kind: 'export', id: 'x-1' } } as JobDoc)
})

async function spaceOf<T extends { spaceId: string | null; groupId: string | null }>(collection: FakeCollection<T>, id: string) {
  const doc = (await collection.findOne({ _id: id })) as T
  return { spaceId: doc.spaceId, groupId: doc.groupId }
}

describe('followScanSpace', () => {
  it('leaves documents of a scan that did not move where they are', async () => {
    const updates = vi.spyOn(store.exports, 'updateMany')
    expect(await followScanSpace(scan._id, personal, { exportIds: ['x-1'], jobIds: ['j-1'] })).toEqual(personal)
    expect(updates).not.toHaveBeenCalled()
  })

  it('moves documents inserted after the move’s cascade into the scan’s current space', async () => {
    await store.scans.updateOne({ _id: scan._id }, { $set: team })
    expect(await followScanSpace(scan._id, personal, { workerIds: ['w-1'], exportIds: ['x-1'], jobIds: ['j-1'] })).toEqual(team)
    expect(await spaceOf(store.workers, 'w-1')).toEqual(team)
    expect(await spaceOf(store.exports, 'x-1')).toEqual(team)
    expect(await spaceOf(store.jobs, 'j-1')).toEqual(team)
  })

  it('follows a scan that moves again while it follows, until a read after its write sees the space written', async () => {
    await store.scans.updateOne({ _id: scan._id }, { $set: team })
    const update = store.exports.updateMany.bind(store.exports)
    let moves = 0
    vi.spyOn(store.exports, 'updateMany').mockImplementation(async (filter, change) => {
      // between the first read and the first write, another move (back into the personal space) updated the scan and
      // cascaded, so the first write is stale
      if (moves++ === 0) await store.scans.updateOne({ _id: scan._id }, { $set: personal })
      return update(filter, change)
    })
    expect(await followScanSpace(scan._id, personal, { exportIds: ['x-1'], jobIds: ['j-1'] })).toEqual(personal)
    expect(await spaceOf(store.exports, 'x-1')).toEqual(personal)
    expect(await spaceOf(store.jobs, 'j-1')).toEqual(personal)
  })

  it('keeps the inserted space when the scan no longer exists, and gives up after a bounded number of moves', async () => {
    expect(await followScanSpace('missing', personal, { exportIds: ['x-1'] })).toEqual(personal)
    expect(await spaceOf(store.exports, 'x-1')).toEqual(personal)

    const read = store.scans.findOne.bind(store.scans)
    let reads = 0
    vi.spyOn(store.scans, 'findOne').mockImplementation(async (filter, options) => {
      // every read sees another move
      await store.scans.updateOne({ _id: scan._id }, { $set: reads++ % 2 === 0 ? team : personal })
      return read(filter, options)
    })
    await followScanSpace(scan._id, personal, { exportIds: ['x-1'] })
    expect(reads).toBe(FOLLOW_SCAN_ROUNDS)
  })
})

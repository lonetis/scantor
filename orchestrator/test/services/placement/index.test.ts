import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlacementDeps } from '../../../server/services/placement'
import type { GroupDoc, NodeDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { scanDoc, workerDoc } from '../scans/fixtures'

// Placement against the store (docs/nodes.md §12): scan moves do not run under the reconciler lock, so a worker copies
// the space of a scan read a moment earlier. It follows its scan after the insert (a move that cascaded between the
// snapshot and the insert) and in every snapshot (a worker whose space trails its scan's, e.g. a cascade cut short).

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

const store = {
  scans: new FakeCollection<ScanDoc>('scans'),
  workers: new FakeCollection<WorkerDoc>('workers'),
  nodes: new FakeCollection<NodeDoc>('nodes'),
  authUsers: new FakeCollection('authUsers'),
  groups: new FakeCollection<GroupDoc>('groups'),
  exports: new FakeCollection('exports'),
  jobs: new FakeCollection('jobs'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/inflight', () => ({ getScanInflight: () => ({ items: [] }) }))
vi.mock('../../../server/services/nodes/assignments', () => ({ notifyAssignmentsChanged: vi.fn(async () => undefined) }))
vi.mock('../../../server/services/scans/conditions', () => ({ reconcileCondition: vi.fn(async () => undefined) }))
vi.mock('../../../server/services/scans/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/services/scans/events')>()),
  writeEvents: vi.fn(async () => undefined),
}))

const { loadSnapshot, runPlacement } = await import('../../../server/services/placement')

const personal = { spaceId: ALICE, groupId: null }
const team = { spaceId: TEAM_A, groupId: TEAM_A }
const deps = {
  config: { nodeMinFreeDiskBytes: 0, placementMaxConcurrentPulls: 4, workerCapAdd: [] },
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
} as unknown as PlacementDeps

function spacesOf(scanId: string) {
  return store.workers.docs.filter((doc) => doc.scanId === scanId).map((doc) => ({ spaceId: doc.spaceId, groupId: doc.groupId }))
}

beforeEach(async () => {
  vi.restoreAllMocks()
  for (const collection of Object.values(store)) await collection.deleteMany({})
  await store.authUsers.insertOne({ _id: ALICE, maxWorkers: 0 })
  await store.groups.insertOne({ _id: TEAM_A, name: 'team-a', maxWorkers: 0, deletingAt: null } as GroupDoc)
})

describe('placement and scan moves', () => {
  it('lets a worker inserted from a scan read before a move follow the scan right after the insert', async () => {
    const scan = scanDoc({ userId: ALICE, ...personal, state: 'running', scheduling: { state: 'done' }, settings: { workers: 1 } })
    await store.scans.insertOne(scan)
    const insertMany = store.workers.insertMany.bind(store.workers)
    vi.spyOn(store.workers, 'insertMany').mockImplementation(async (docs) => {
      // the scan moved into team-a after the snapshot was read, and the move's cascade ran before this insert
      await store.scans.updateOne({ _id: scan._id }, { $set: team })
      await store.workers.updateMany({ scanId: scan._id, spaceId: { $ne: TEAM_A } }, { $set: team })
      return insertMany(docs)
    })
    const find = store.workers.find.bind(store.workers)
    const seen: { spaceId: unknown; groupId: unknown }[][] = []
    vi.spyOn(store.workers, 'find').mockImplementation((filter, options) => {
      // the spaces in the store when each snapshot is read, before the snapshot aligns anything
      seen.push(spacesOf(scan._id))
      return find(filter, options)
    })

    await runPlacement(deps)

    expect(seen).toEqual([[], [team]])
    expect(spacesOf(scan._id)).toEqual([team])
  })

  it('moves a worker whose space trails its scan’s into the scan’s space when it loads a snapshot', async () => {
    const scan = scanDoc({ userId: ALICE, ...team, state: 'running', scheduling: { state: 'done' } })
    await store.scans.insertOne(scan)
    const stale = workerDoc(scan._id, { _id: 'w-1', userId: ALICE, ...personal })
    const settled = workerDoc(scan._id, { _id: 'w-2', userId: ALICE, ...team })
    await store.workers.insertMany([stale, settled])

    const { snapshot } = await loadSnapshot(deps)

    expect(snapshot.workers.map((worker) => [worker.id, worker.spaceId, worker.groupId])).toEqual([
      ['w-1', TEAM_A, TEAM_A],
      ['w-2', TEAM_A, TEAM_A],
    ])
    expect(spacesOf(scan._id)).toEqual([team, team])
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlacementDeps } from '../../../server/services/placement'
import type { GroupDoc, NodeAllocationDoc, NodeDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { nodeDoc, scanDoc, T0, workerDoc } from '../scans/fixtures'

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
  blocklistMeta: new FakeCollection('meta'),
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
  config: { nodeMinFreeDiskBytes: 0, placementMaxConcurrentPulls: 4, workerCapAdd: [], optOutEnforcement: 'strict' },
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

describe('the opt-out gate of the snapshot', () => {
  const blocklist = (requiredRevision: number | null) => ({
    _id: 'optOutBlocklist',
    revision: 7,
    requiredRevision,
    sha256: 'b'.repeat(64),
    counts: { optOuts: 1, v4: 1, v6: 0, domains: 0, ipv4Addresses: 256, excluded: 0 },
  })

  it('requires the revision of the blocklist in strict mode and maps the tables the nodes report', async () => {
    await store.blocklistMeta.insertOne(blocklist(6))
    const reported = nodeDoc({ name: 'remote-1', builtIn: false })
    reported.info = {
      ...reported.info!,
      optOut: { state: 'applied', revision: 6, sha256: null, v4: 1, v6: 0, domains: 0, error: null, networks: [], since: new Date() },
    }
    const silent = nodeDoc({ name: 'old-daemon', builtIn: false })
    await store.nodes.insertMany([reported, silent])

    const { snapshot } = await loadSnapshot(deps)
    expect(snapshot.optOutRequiredRevision).toBe(6)
    expect(snapshot.nodes.map((node) => [node.id, node.optOut])).toEqual([
      [reported._id, { state: 'applied', revision: 6 }],
      [silent._id, null],
    ])
  })

  it('requires nothing in bestEffort mode or while only domains are opted out', async () => {
    await store.blocklistMeta.insertOne(blocklist(6))
    const bestEffort = { ...deps, config: { ...deps.config, optOutEnforcement: 'bestEffort' } } as PlacementDeps
    expect((await loadSnapshot(bestEffort)).snapshot.optOutRequiredRevision).toBeNull()
    await store.blocklistMeta.deleteMany({})
    await store.blocklistMeta.insertOne(blocklist(null))
    expect((await loadSnapshot(deps)).snapshot.optOutRequiredRevision).toBeNull()
  })
})

describe('node allocations and scan node limits (docs/nodes.md §12.9)', () => {
  // enough concurrent pulls for fresh nodes that have no image yet
  const pulls = { ...deps, config: { ...deps.config, placementMaxConcurrentPulls: 100 } } as PlacementDeps
  const slots30 = (name: string) => nodeDoc({ name, builtIn: false, info: { ...nodeDoc().info!, maxWorkers: 30, cpus: 32 } })
  const entry = (nodeId: string, workers: number | null, maxWorkers: number | null = null): NodeAllocationDoc => ({ nodeId, workers, maxWorkers })

  const workerDocs = () => store.workers.docs as unknown as WorkerDoc[]

  /** The scan's workers per node name and state. */
  function workersOf(scanId: string): Record<string, Record<string, number>> {
    const names = new Map((store.nodes.docs as unknown as NodeDoc[]).map((doc) => [doc._id, doc.name]))
    const counts: Record<string, Record<string, number>> = {}
    for (const doc of workerDocs().filter((doc) => doc.scanId === scanId)) {
      const name = doc.nodeId ? (names.get(doc.nodeId) ?? doc.nodeId) : 'none'
      counts[name] = { ...counts[name], [doc.state]: (counts[name]?.[doc.state] ?? 0) + 1 }
    }
    return counts
  }

  it('copies the allocations into the snapshot sorted by node, and reads a scan without them as none', async () => {
    const allocated = scanDoc({ userId: ALICE, ...personal, nodeAllocations: [entry('node-b', 1), entry('node-a', null, 2)] })
    const plain = scanDoc({ userId: ALICE, ...personal })
    await store.scans.insertMany([allocated, plain])

    const { snapshot } = await loadSnapshot(deps)

    expect(Object.fromEntries(snapshot.scans.map((scan) => [scan.id, scan.nodeAllocations]))).toEqual({
      [allocated._id]: [entry('node-a', null, 2), entry('node-b', 1)],
      [plain._id]: [],
    })
  })

  it('splits two scans exactly over three nodes, then drains and refills when an admin changes an allocation', async () => {
    const [one, two, three] = ['node-1', 'node-2', 'node-3'].map(slots30) as [NodeDoc, NodeDoc, NodeDoc]
    await store.nodes.insertMany([one, two, three])
    const first = scanDoc({ userId: ALICE, ...personal, settings: { workers: 30 }, nodeAllocations: [entry(one._id, 10), entry(three._id, 20)] })
    const second = scanDoc({
      userId: ALICE,
      ...personal,
      startedAt: new Date(T0.getTime() + 1000),
      settings: { workers: 30 },
      nodeAllocations: [entry(two._id, 20), entry(three._id, 10)],
    })
    await store.scans.insertMany([first, second])

    expect(await runPlacement(pulls)).toBe(60)
    expect(workersOf(first._id)).toEqual({ 'node-1': { assigned: 10 }, 'node-3': { assigned: 20 } })
    expect(workersOf(second._id)).toEqual({ 'node-2': { assigned: 20 }, 'node-3': { assigned: 10 } })

    // five of the first scan's runners move from node 3 to node 1: five drain on node 3, five new ones go to node 1
    await store.scans.updateOne({ _id: first._id }, { $set: { nodeAllocations: [entry(one._id, 15), entry(three._id, 15)] } })
    expect(await runPlacement(pulls)).toBe(5)
    expect(workersOf(first._id)).toEqual({ 'node-1': { assigned: 15 }, 'node-3': { assigned: 15, draining: 5 } })
    expect(
      workerDocs()
        .filter((doc) => doc.state === 'draining')
        .map((doc) => doc.stateReason?.message),
    ).toEqual(Array(5).fill('node allocation changed'))
    expect(workersOf(second._id)).toEqual({ 'node-2': { assigned: 20 }, 'node-3': { assigned: 10 } })

    // a scan node limit of 5 on node 3 drains the excess there; the replacements float to node 1, because node 2
    // holds its limit of 20
    await store.scans.updateOne({ _id: second._id }, { $set: { nodeAllocations: [entry(two._id, 20, 20), entry(three._id, null, 5)] } })
    expect(await runPlacement(pulls)).toBe(5)
    expect(workersOf(second._id)).toEqual({ 'node-1': { assigned: 5 }, 'node-2': { assigned: 20 }, 'node-3': { assigned: 5, draining: 5 } })
    const drained = workerDocs().filter((doc) => doc.scanId === second._id && doc.state === 'draining')
    expect(drained.map((doc) => doc.stateReason?.message)).toEqual(Array(5).fill('scan node limit lowered'))
  })

  it('keeps an allocated runner pending while its node is offline and names the cause in its state reason', async () => {
    const offline = nodeDoc({ name: 'remote-9', builtIn: false, state: 'offline' })
    const other = nodeDoc({ name: 'remote-1', builtIn: false })
    await store.nodes.insertMany([offline, other])
    const scan = scanDoc({ userId: ALICE, ...personal, settings: { workers: 2 }, nodeAllocations: [entry(offline._id, 1)] })
    await store.scans.insertOne(scan)

    expect(await runPlacement(pulls)).toBe(1)

    expect(workersOf(scan._id)).toEqual({ 'remote-1': { assigned: 1 }, none: { pending: 1 } })
    expect(workerDocs().find((doc) => doc.state === 'pending')?.stateReason).toEqual({
      code: 'nodeAllocation',
      message: 'the nodes the scan’s runners are allocated to cannot take them now (no online node is available)',
      at: expect.any(Date),
    })
  })
})

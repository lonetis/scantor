import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildEvent as buildNodeEvent, NODE_EVENT_SPACE } from '../../../server/services/nodes/events'
import { buildEvent, stateChangedEvent, subjectOf } from '../../../server/services/scans/events'
import { cancelScansOfUser } from '../../../server/services/scans/lifecycle'
import { revisionRef, toScanSummary } from '../../../server/services/scans/mappers'
import { MOVE_SCAN_STATES } from '../../../server/services/scans/move'
import { purgeUserScans } from '../../../server/services/scans/purge'
import { loadScanContext, scanRevisionRepresentation } from '../../../server/services/scans/queries'
import type { AnalysisDoc, EventDoc, ExportDoc, GroupDoc, JobDoc, RevisionDoc, ScanDoc, TaskDoc } from '../../../server/types/documents'
import type { UserPrincipal } from '../../../server/utils/principal'
import { deletePrefix } from '../../../server/utils/s3'
import type { UserPurgeContext } from '../../../server/utils/user-purge'
import { FakeCollection } from '../../helpers/fake-collection'
import { scanDoc } from './fixtures'

// Scans in spaces (docs/data-model.md §2.2): events carry the subject's space (null for node events), the scan
// representations carry the space fields and a revision ref qualified by the task's current group, and the ban and
// purge hooks act on the scans of the user's personal space only: group scans the user started keep running.

const ALICE = 'user-alice'
const TEAM_A = 'group-a'

const store = {
  scans: new FakeCollection<ScanDoc>('scans'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  analyses: new FakeCollection<AnalysisDoc>('analyses'),
  events: new FakeCollection<EventDoc>('events'),
  tasks: new FakeCollection<TaskDoc>('tasks'),
  groups: new FakeCollection<GroupDoc>('groups'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  exports: new FakeCollection<ExportDoc>('exports'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const deletes = vi.hoisted(() => ({
  deleteScanBrokerObjects: vi.fn(async () => undefined),
  deleteScanWorkers: vi.fn(async () => undefined),
  deleteScanAnalyses: vi.fn(async () => undefined),
  deleteScanExports: vi.fn(async () => undefined),
  settleDelayMs: () => 0,
}))
vi.mock('../../../server/services/scans/delete', () => deletes)
vi.mock('../../../server/utils/s3', () => ({ deletePrefix: vi.fn(async () => undefined) }))
/** Each call: the upload ids and the scan documents that still existed at that moment. */
const orphanCalls = vi.hoisted(() => [] as { uploadIds: string[]; scans: string[] }[])
vi.mock('../../../server/services/uploads/orphans', () => ({
  deleteOrphanedUploads: async (uploadIds: readonly string[]) => {
    orphanCalls.push({ uploadIds: [...uploadIds], scans: store.scans.docs.map((doc) => doc._id as string) })
    return 0
  },
}))

beforeEach(async () => {
  for (const collection of Object.values(store)) await collection.deleteMany({})
  vi.clearAllMocks()
  orphanCalls.length = 0
})

describe('events of a space', () => {
  it('store the subject’s creator and space; node events have none', () => {
    const shared = scanDoc({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A })
    expect(subjectOf(shared)).toEqual({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A })
    expect(buildEvent({ ...stateChangedEvent(shared, 'running', 'completed', 'completed'), at: new Date(0) })).toMatchObject({
      type: 'scan.stateChanged',
      userId: ALICE,
      spaceId: TEAM_A,
      groupId: TEAM_A,
      scanId: shared._id,
    })
    expect(buildNodeEvent({ type: 'node.online', level: 'info', ...NODE_EVENT_SPACE, nodeId: 'n-1', message: 'online' })).toMatchObject({
      userId: null,
      spaceId: null,
      groupId: null,
    })
  })
})

describe('scan representations', () => {
  const groups = new Map([[TEAM_A, { id: TEAM_A, name: 'team-a' }]])

  it('qualify the revision ref with the task’s current group', () => {
    const scan = scanDoc({ task: { id: 't-1', name: 'echo' } })
    expect(revisionRef(scan)).toBe('echo@1')
    expect(revisionRef(scan, { groups, taskGroups: new Map([['t-1', TEAM_A]]) })).toBe('team-a/echo@1')
    expect(revisionRef(scan, { groups, taskGroups: new Map([['t-1', null]]) })).toBe('echo@1')
  })

  it('carry groupId, group and ownerId; userId stays the creator', () => {
    const shared = scanDoc({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, task: { id: 't-1', name: 'echo' } })
    const own = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, task: { id: 't-1', name: 'echo' } })
    const context = { groups, taskGroups: new Map([['t-1', TEAM_A]]) }
    expect(toScanSummary(shared, context)).toMatchObject({
      userId: ALICE,
      groupId: TEAM_A,
      group: { id: TEAM_A, name: 'team-a' },
      ownerId: null,
      revision: { ref: 'team-a/echo@1' },
    })
    // a personal scan of a group task (startScan with group null)
    expect(toScanSummary(own, context)).toMatchObject({ userId: ALICE, groupId: null, group: null, ownerId: ALICE, revision: { ref: 'team-a/echo@1' } })
  })
})

describe('a scan whose task is in a space the viewer cannot access', () => {
  // A scan of group B whose task is in group A: members of B who are not members of A never learn A's name, neither
  // from the scan's revision ref nor from getScanRevision; members of A and admins see the qualified ref.
  const TEAM_B = 'group-b'
  const BOB = 'user-bob'
  const viewer = (id: string, groupIds: string[], isAdmin = false) => ({ kind: 'user', user: { id }, isAdmin, groupIds }) as unknown as UserPrincipal
  const memberOfB = viewer(BOB, [TEAM_B])
  const memberOfBoth = viewer(ALICE, [TEAM_A, TEAM_B])
  const admin = viewer('user-admin', [], true)
  const scan = () => scanDoc({ userId: ALICE, spaceId: TEAM_B, groupId: TEAM_B, task: { id: 't-1', name: 'echo' } })

  beforeEach(async () => {
    await store.groups.insertMany([
      { _id: TEAM_A, name: 'team-a' },
      { _id: TEAM_B, name: 'team-b' },
    ] as unknown as GroupDoc[])
    await store.tasks.insertOne({ _id: 't-1', name: 'echo', spaceId: TEAM_A, groupId: TEAM_A } as unknown as TaskDoc)
    await store.revisions.insertOne({
      _id: 'r1',
      userId: ALICE,
      spaceId: TEAM_A,
      groupId: TEAM_A,
      taskId: 't-1',
      taskName: 'echo',
      number: 1,
      state: 'ready',
      source: { kind: 'upload', packSha256: 'p', packBytes: 1, fileCount: 1 },
      privileged: false,
      errors: [],
      createdAt: new Date(0),
      updatedAt: new Date(0),
    } as unknown as RevisionDoc)
  })

  it('qualifies Scan.revision.ref only for members of the task’s group and admins', async () => {
    expect(toScanSummary(scan(), await loadScanContext([scan()], memberOfB)).revision.ref).toBe('echo@1')
    expect(toScanSummary(scan(), await loadScanContext([scan()], memberOfB))).toMatchObject({ groupId: TEAM_B, group: { id: TEAM_B, name: 'team-b' } })
    expect(toScanSummary(scan(), await loadScanContext([scan()], memberOfBoth)).revision.ref).toBe('team-a/echo@1')
    expect(toScanSummary(scan(), await loadScanContext([scan()], admin)).revision.ref).toBe('team-a/echo@1')
    // internal use (event messages) qualifies always
    expect(toScanSummary(scan(), await loadScanContext([scan()])).revision.ref).toBe('team-a/echo@1')
  })

  it('getScanRevision hides the revision’s space from a viewer outside it', async () => {
    expect(await scanRevisionRepresentation(scan(), memberOfB)).toMatchObject({ id: 'r1', ref: 'echo@1', groupId: null, group: null, ownerId: null })
    const json = JSON.stringify(await scanRevisionRepresentation(scan(), memberOfB))
    expect(json).not.toContain(TEAM_A)
    expect(json).not.toContain('team-a')
    for (const allowed of [memberOfBoth, admin]) {
      expect(await scanRevisionRepresentation(scan(), allowed)).toMatchObject({
        ref: 'team-a/echo@1',
        groupId: TEAM_A,
        group: { id: TEAM_A, name: 'team-a' },
        ownerId: null,
      })
    }
  })

  it('getScanRevision keeps the owner of a personal task hidden from others and shown to its owner', async () => {
    await store.revisions.updateOne({ _id: 'r1' }, { $set: { spaceId: ALICE, groupId: null } })
    expect(await scanRevisionRepresentation(scan(), memberOfB)).toMatchObject({ ref: 'echo@1', ownerId: null })
    expect(await scanRevisionRepresentation(scan(), memberOfBoth)).toMatchObject({ ref: 'echo@1', ownerId: ALICE })
  })
})

describe('ban and purge act on the personal space only', () => {
  it('cancels the active scans of the personal space and leaves the user’s group scans running', async () => {
    const own = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'running' })
    const shared = scanDoc({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, state: 'running' })
    await store.scans.insertMany([own, shared])
    await cancelScansOfUser(ALICE)
    expect((await store.scans.findOne({ _id: own._id }))!.state).toBe('cancelled')
    expect((await store.scans.findOne({ _id: shared._id }))!.state).toBe('running')
  })

  it('deletes the scans of the personal space and keeps the group scans the user created', async () => {
    const own = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'completed' })
    const shared = scanDoc({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, state: 'completed' })
    await store.scans.insertMany([own, shared])
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
    // A running export of the personal scan stops writing before the scan's analyses go; the group scan's keeps running.
    await store.exports.insertMany([
      { _id: 'x-own', scanId: own._id, state: 'running', error: null } as unknown as ExportDoc,
      { _id: 'x-shared', scanId: shared._id, state: 'running', error: null } as unknown as ExportDoc,
    ])
    deletes.deleteScanAnalyses.mockImplementationOnce(async () => {
      expect(store.exports.docs.map((doc) => [doc._id, doc.state])).toEqual([
        ['x-own', 'failed'],
        ['x-shared', 'running'],
      ])
    })
    await purgeUserScans({ userId: ALICE, config: {}, signal: new AbortController().signal, log } as unknown as UserPurgeContext)
    expect(await store.scans.find({}).toArray()).toEqual([expect.objectContaining({ _id: shared._id, state: 'completed' })])
    expect(deletes.deleteScanAnalyses).toHaveBeenCalledTimes(1)
    expect(await store.exports.findOne({ _id: 'x-own' })).toMatchObject({ state: 'failed', error: { code: 'scanUnavailable' } })
    expect(deletes.deleteScanExports).toHaveBeenCalledTimes(1)
    expect(deletes.deleteScanExports).toHaveBeenCalledWith(own._id, log)
  })

  it('purges only the scans it marked: a scan an admin moves into a group just before the mark keeps all its data', async () => {
    const own = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'cancelled' })
    const moved = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'cancelled' })
    await store.scans.insertMany([own, moved])
    // moveScan's conditional update (old space, a movable state) lands between the step's read and its mark.
    const updateMany = store.scans.updateMany.bind(store.scans)
    const spy = vi.spyOn(store.scans, 'updateMany').mockImplementationOnce(async (filter, update) => {
      await store.scans.updateOne(
        { _id: moved._id, spaceId: ALICE, state: { $in: [...MOVE_SCAN_STATES] } },
        { $set: { spaceId: TEAM_A, groupId: TEAM_A } },
      )
      return updateMany(filter, update)
    })
    try {
      const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
      await purgeUserScans({ userId: ALICE, config: {}, signal: new AbortController().signal, log } as unknown as UserPurgeContext)
    } finally {
      spy.mockRestore()
    }
    expect(await store.scans.find({}).toArray()).toEqual([expect.objectContaining({ _id: moved._id, spaceId: TEAM_A, state: 'cancelled' })])
    // Its broker objects, workers, analyses, files, exports and events stay: only the marked scan was purged.
    for (const fn of [deletes.deleteScanBrokerObjects, deletes.deleteScanWorkers, deletes.deleteScanAnalyses, deletes.deleteScanExports]) {
      expect((fn.mock.calls as unknown[][]).map((call) => call[0])).toEqual([own._id])
    }
    expect(vi.mocked(deletePrefix).mock.calls).toEqual([[`files/${own._id}/`]])
  })

  it('purges a scan whose move comes after the mark (moveScan refuses a deleting scan)', async () => {
    const own = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'cancelled' })
    await store.scans.insertOne(own)
    const updateMany = store.scans.updateMany.bind(store.scans)
    const spy = vi.spyOn(store.scans, 'updateMany').mockImplementationOnce(async (filter, update) => {
      const result = await updateMany(filter, update)
      const move = await store.scans.updateOne(
        { _id: own._id, spaceId: ALICE, state: { $in: [...MOVE_SCAN_STATES] } },
        { $set: { spaceId: TEAM_A, groupId: TEAM_A } },
      )
      expect(move.matchedCount).toBe(0)
      return result
    })
    try {
      const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
      await purgeUserScans({ userId: ALICE, config: {}, signal: new AbortController().signal, log } as unknown as UserPurgeContext)
    } finally {
      spy.mockRestore()
    }
    expect(await store.scans.find({}).toArray()).toEqual([])
    expect(deletes.deleteScanAnalyses).toHaveBeenCalledWith(own._id, -1, expect.any(Function), expect.anything())
  })

  it('hands the uploads of the purged scans to the orphan cleanup while the scan documents still exist', async () => {
    const own = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'cancelled', uploadIds: ['u-1', 'u-2'] })
    const tombstone = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'deleted', uploadIds: [] })
    const shared = scanDoc({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, state: 'running', uploadIds: ['u-3'] })
    await store.scans.insertMany([own, tombstone, shared])
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
    await purgeUserScans({ userId: ALICE, config: {}, signal: new AbortController().signal, log } as unknown as UserPurgeContext)
    expect(orphanCalls).toEqual([{ uploadIds: ['u-1', 'u-2'], scans: [own._id, tombstone._id, shared._id] }])
    expect((await store.scans.find({}).toArray()).map((doc) => doc._id)).toEqual([shared._id])
  })
})

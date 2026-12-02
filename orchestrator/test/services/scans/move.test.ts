import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cascadeScanSpace, moveScan } from '../../../server/services/scans/move'
import type { EventDoc, ExportDoc, GroupDoc, JobDoc, ScanDoc, ScriptRunDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { scanDoc, workerDoc } from './fixtures'

// moveScan (docs/data-model.md §2.2, docs/api.md §4.13): metadata only. The scan changes space conditionally on its
// old space; workers, exports, jobs of the scan and of its exports, and events follow; analyses keep the creator's
// userId; `scan.moved` lands in the new space. Refused while a script run that is not finished reads the scan (also one
// inserted while the move ran), for deleting scans, for groups the caller cannot use and for an active privileged scan
// into a space without the flag. A rollback cascades back what followed the scan; a cascade overtaken by another move
// ends in the scan's current space.

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const TEAM_B = 'c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f'

const store = {
  scans: new FakeCollection<ScanDoc>('scans'),
  workers: new FakeCollection<WorkerDoc>('workers'),
  exports: new FakeCollection<ExportDoc>('exports'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  events: new FakeCollection<EventDoc>('events'),
  scriptRuns: new FakeCollection<ScriptRunDoc>('scriptRuns'),
  groups: new FakeCollection<GroupDoc>('groups'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const written = vi.hoisted(() => [] as Record<string, unknown>[])
vi.mock('../../../server/services/scans/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/services/scans/events')>()),
  writeEvent: vi.fn(async (input: Record<string, unknown>) => void written.push(input)),
}))

const policy = vi.hoisted(() => ({ spacePolicy: vi.fn(async () => ({ canRunPrivileged: false, maxWorkers: 0, exists: true })) }))
vi.mock('../../../server/utils/spaces', () => policy)

const alice = { kind: 'user', via: 'session', user: { id: ALICE }, groupIds: [TEAM_A], isAdmin: false } as unknown as UserPrincipal

function group(id: string, name: string, overrides: Partial<GroupDoc> = {}): GroupDoc {
  return {
    _id: id,
    name,
    description: null,
    memberIds: [],
    canRunPrivileged: false,
    maxWorkers: 0,
    deletingAt: null,
    createdBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function job(id: string, subject: JobDoc['subject'], space: { spaceId: string | null; groupId: string | null }): JobDoc {
  return {
    _id: id,
    kind: subject.kind === 'scan' ? 'scanRetryFailed' : 'export',
    userId: ALICE,
    ...space,
    subject,
    state: 'succeeded',
    active: false,
  } as JobDoc
}

let scan: ScanDoc

beforeEach(async () => {
  for (const collection of Object.values(store)) await collection.deleteMany({})
  written.length = 0
  vi.restoreAllMocks()
  vi.clearAllMocks()
  await store.groups.insertMany([group(TEAM_A, 'team-a'), group(TEAM_B, 'team-b')])
  scan = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'completed' })
  await store.scans.insertOne(scan)
  await store.workers.insertOne(workerDoc(scan._id, { userId: ALICE, state: 'stopped' }))
  await store.exports.insertOne({ _id: 'x-1', userId: BOB, spaceId: ALICE, groupId: null, scanId: scan._id } as ExportDoc)
  await store.jobs.insertMany([
    job('j-1', { kind: 'scan', id: scan._id }, { spaceId: ALICE, groupId: null }),
    job('j-2', { kind: 'export', id: 'x-1' }, { spaceId: ALICE, groupId: null }),
    job('j-3', { kind: 'scan', id: 'another-scan' }, { spaceId: ALICE, groupId: null }),
  ])
  await store.events.insertOne({
    _id: 'e-1',
    at: new Date(),
    type: 'scan.created',
    level: 'info',
    userId: ALICE,
    spaceId: ALICE,
    groupId: null,
    scanId: scan._id,
    message: 'x',
  })
})

async function spaceOf<T extends { spaceId: string | null; groupId: string | null }>(collection: FakeCollection<T>, id: string) {
  const doc = (await collection.findOne({ _id: id })) as T
  return { spaceId: doc.spaceId, groupId: doc.groupId }
}

describe('moveScan', () => {
  it('moves the scan into a group and its workers, exports, jobs and events after it', async () => {
    const moved = await moveScan(alice, scan, 'team-a')
    expect(moved).toMatchObject({ _id: scan._id, userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A })
    const target = { spaceId: TEAM_A, groupId: TEAM_A }
    expect(await store.workers.find({ scanId: scan._id }).toArray()).toEqual([expect.objectContaining(target)])
    expect(await spaceOf(store.exports, 'x-1')).toEqual(target)
    expect(await spaceOf(store.jobs, 'j-1')).toEqual(target)
    expect(await spaceOf(store.jobs, 'j-2')).toEqual(target)
    expect(await spaceOf(store.jobs, 'j-3')).toEqual({ spaceId: ALICE, groupId: null })
    expect(await spaceOf(store.events, 'e-1')).toEqual(target)
    expect(written).toEqual([
      expect.objectContaining({
        type: 'scan.moved',
        userId: ALICE,
        spaceId: TEAM_A,
        groupId: TEAM_A,
        scanId: scan._id,
        data: { from: { groupId: null }, to: { groupId: TEAM_A }, by: ALICE },
      }),
    ])
  })

  it('moves a group scan into the caller’s personal space; the creator stays', async () => {
    const shared = scanDoc({ userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, state: 'running' })
    await store.scans.insertOne(shared)
    const moved = await moveScan(alice, shared, null)
    expect(moved).toMatchObject({ userId: BOB, spaceId: ALICE, groupId: null })
    expect(written[0]).toMatchObject({
      type: 'scan.moved',
      userId: BOB,
      spaceId: ALICE,
      groupId: null,
      data: { from: { groupId: TEAM_A }, to: { groupId: null }, by: ALICE },
    })
  })

  it('is a no-op into the current space that finishes a cascade left behind', async () => {
    await store.scans.updateOne({ _id: scan._id }, { $set: { spaceId: TEAM_A, groupId: TEAM_A } })
    const current = (await store.scans.findOne({ _id: scan._id }))!
    expect(await moveScan(alice, current, TEAM_A)).toBe(current)
    expect(await spaceOf(store.exports, 'x-1')).toEqual({ spaceId: TEAM_A, groupId: TEAM_A })
    expect(written).toEqual([])
  })

  it('refuses deleting scans, groups the caller cannot use and scans read by a script run that is not finished', async () => {
    await expect(moveScan(alice, { ...scan, state: 'deleting' }, 'team-a')).rejects.toMatchObject({ code: 'invalidState' })
    await expect(moveScan(alice, scan, 'team-b')).rejects.toMatchObject({ code: 'notFound' })
    await store.scriptRuns.insertOne({ _id: 'run-1', spaceId: ALICE, groupId: null, scanIds: [scan._id], state: 'running' } as ScriptRunDoc)
    await expect(moveScan(alice, scan, 'team-a')).rejects.toMatchObject({ code: 'invalidState', details: { scriptRuns: 1 } })
    await store.scriptRuns.updateOne({ _id: 'run-1' }, { $set: { state: 'completed' } })
    await expect(moveScan(alice, scan, 'team-a')).resolves.toMatchObject({ groupId: TEAM_A })
  })

  it('needs canRunPrivileged of the target space for an active privileged scan', async () => {
    const privileged = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'running', revision: { ...scan.revision, privileged: true } })
    await store.scans.insertOne(privileged)
    await expect(moveScan(alice, privileged, 'team-a')).rejects.toMatchObject({ code: 'privilegedNotAllowed' })
    expect(policy.spacePolicy).toHaveBeenCalledWith({ spaceId: TEAM_A, groupId: TEAM_A })
    policy.spacePolicy.mockResolvedValueOnce({ canRunPrivileged: true, maxWorkers: 0, exists: true })
    await expect(moveScan(alice, privileged, 'team-a')).resolves.toMatchObject({ groupId: TEAM_A })
  })

  it('rolls the move back when the target group is being deleted meanwhile', async () => {
    const original = store.groups.findOne.bind(store.groups)
    // resolveTargetSpace still sees the live group; the re-check after the update sees the deletion mark
    let calls = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      calls += 1
      if (calls === 2) return null
      return original(filter, options)
    })
    await expect(moveScan(alice, scan, 'team-a')).rejects.toMatchObject({ code: 'notFound' })
    expect(await spaceOf(store.scans, scan._id)).toEqual({ spaceId: ALICE, groupId: null })
    expect(await spaceOf(store.exports, 'x-1')).toEqual({ spaceId: ALICE, groupId: null })
    expect(written).toEqual([])
  })

  it('cascades documents that followed the scan into the target back when it rolls the move back', async () => {
    const original = store.groups.findOne.bind(store.groups)
    let calls = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      calls += 1
      if (calls !== 2) return original(filter, options)
      // an export inserted meanwhile followed the moved scan into the group (followScanSpace), then the group is gone
      await store.exports.updateOne({ _id: 'x-1' }, { $set: { spaceId: TEAM_A, groupId: TEAM_A } })
      await store.jobs.updateOne({ _id: 'j-2' }, { $set: { spaceId: TEAM_A, groupId: TEAM_A } })
      return null
    })
    await expect(moveScan(alice, scan, 'team-a')).rejects.toMatchObject({ code: 'notFound' })
    expect(await spaceOf(store.scans, scan._id)).toEqual({ spaceId: ALICE, groupId: null })
    expect(await spaceOf(store.exports, 'x-1')).toEqual({ spaceId: ALICE, groupId: null })
    expect(await spaceOf(store.jobs, 'j-2')).toEqual({ spaceId: ALICE, groupId: null })
  })

  it('rolls the move back when a script run was inserted between the first count and the update', async () => {
    const count = store.scriptRuns.countDocuments.bind(store.scriptRuns)
    let counts = 0
    vi.spyOn(store.scriptRuns, 'countDocuments').mockImplementation(async (filter) => {
      counts += 1
      // startScriptRun passed its scan check before the move and inserts its run right after the first count
      if (counts === 1) {
        const before = await count(filter)
        await store.scriptRuns.insertOne({ _id: 'run-1', spaceId: ALICE, groupId: null, scanIds: [scan._id], state: 'queued' } as ScriptRunDoc)
        return before
      }
      return count(filter)
    })
    await expect(moveScan(alice, scan, 'team-a')).rejects.toMatchObject({ code: 'invalidState', statusCode: 409, details: { scriptRuns: 1 } })
    expect(counts).toBe(2)
    expect(await spaceOf(store.scans, scan._id)).toEqual({ spaceId: ALICE, groupId: null })
    expect(await spaceOf(store.exports, 'x-1')).toEqual({ spaceId: ALICE, groupId: null })
    expect(written).toEqual([])
  })

  it('ends a cascade in the scan’s current space when a concurrent move overtook it', async () => {
    // another move took the scan on into team-b after this move's update; its own cascade ran before this one
    await store.scans.updateOne({ _id: scan._id }, { $set: { spaceId: TEAM_B, groupId: TEAM_B } })
    await cascadeScanSpace(scan._id, { spaceId: TEAM_A, groupId: TEAM_A })
    const current = { spaceId: TEAM_B, groupId: TEAM_B }
    expect(await store.workers.find({ scanId: scan._id }).toArray()).toEqual([expect.objectContaining(current)])
    expect(await spaceOf(store.exports, 'x-1')).toEqual(current)
    expect(await spaceOf(store.jobs, 'j-1')).toEqual(current)
    expect(await spaceOf(store.jobs, 'j-2')).toEqual(current)
    expect(await spaceOf(store.events, 'e-1')).toEqual(current)
  })

  it('reports a concurrent change of the scan’s space', async () => {
    await store.scans.updateOne({ _id: scan._id }, { $set: { spaceId: BOB, groupId: null } })
    await expect(moveScan(alice, scan, 'team-a')).rejects.toMatchObject({ code: 'invalidState' })
  })
})

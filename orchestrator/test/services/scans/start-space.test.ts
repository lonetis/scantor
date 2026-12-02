import { beforeEach, describe, expect, it, vi } from 'vitest'
import { restartScan, startScan } from '../../../server/services/scans/start'
import type { GroupDoc, RevisionDoc, ScanDoc, TaskDoc, UploadDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import { FakeCollection } from '../../helpers/fake-collection'
import { revisionDoc, scanDoc } from './fixtures'

// The space of a new scan (docs/api.md §4.13, §5.1): startScan's three-state `group` (omitted = the space of the
// revision's task, null = the caller's personal space, a group = that group), uploads in the scan's space, the
// privileged flag of the scan's space, and the rollback when the target group is being deleted. restartScan clones
// into the original's space with the acting user as creator, and needs the actor to access the revision's task.

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const TEAM_B = 'c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
const TASK = 'e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a'
const UPLOAD = 'b2f1c0d9-8e7a-4b6c-9d5e-4f3a2b1c0d9e'

const store = {
  scans: new FakeCollection<ScanDoc>('scans'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  tasks: new FakeCollection<TaskDoc>('tasks'),
  uploads: new FakeCollection<UploadDoc>('uploads'),
  groups: new FakeCollection<GroupDoc>('groups'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const resolved = vi.hoisted(() => ({ revision: null as RevisionDoc | null }))
vi.mock('../../../server/services/revisions/resolve', () => ({
  resolveRevisionRef: vi.fn(async () => {
    if (!resolved.revision) throw Object.assign(new Error('revision not found'), { code: 'notFound' })
    return resolved.revision
  }),
}))

vi.mock('../../../server/services/configs/validate', () => ({
  validateConfigs: vi.fn(async (_description: unknown, input: { taskConfig?: object; scanConfig?: object }) => {
    const configs = { taskConfig: input.taskConfig ?? {}, scanConfig: input.scanConfig ?? {} }
    return { effective: configs, masked: configs, secrets: { taskConfig: {}, scanConfig: {} } }
  }),
  restoreConfigSecrets: vi.fn((masked: unknown) => masked),
  rebindConfigSecrets: vi.fn((secrets: unknown) => secrets),
}))

vi.mock('../../../server/services/scans/broker', () => ({ assertNoBrokerAlarm: vi.fn(async () => undefined) }))

const written = vi.hoisted(() => [] as Record<string, unknown>[])
vi.mock('../../../server/services/scans/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/services/scans/events')>()),
  writeEvent: vi.fn(async (input: Record<string, unknown>) => void written.push(input)),
}))

const policy = vi.hoisted(() => ({ spacePolicy: vi.fn(async () => ({ canRunPrivileged: false, maxWorkers: 0, exists: true })) }))
vi.mock('../../../server/utils/spaces', () => policy)

const config = {
  maxScanConfigBytes: 65_536,
  maxWorkersPerScan: 100,
  maxProcessesPerWorker: 64,
  maxAnalysesPerScan: 1_000_000,
  scanConfirmThreshold: 100_000,
} as Config

const alice = { kind: 'user', via: 'session', user: { id: ALICE }, groupIds: [TEAM_A], isAdmin: false } as unknown as UserPrincipal
const bob = { kind: 'user', via: 'session', user: { id: BOB }, groupIds: [TEAM_A], isAdmin: false } as unknown as UserPrincipal
const outsider = { kind: 'user', via: 'session', user: { id: BOB }, groupIds: [], isAdmin: false } as unknown as UserPrincipal

function group(id: string, name: string): GroupDoc {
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
  }
}

/** A ready revision of a task in `space`, with upload references at /list of the scan config. */
function readyRevision(space: { spaceId: string; groupId: string | null }, overrides: Partial<RevisionDoc> = {}): RevisionDoc {
  return revisionDoc({
    _id: '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f',
    taskId: TASK,
    userId: ALICE,
    ...space,
    description: {
      schedule: { kind: 'custom' },
      uploadPaths: { taskConfig: [], scanConfig: ['/list'] },
      secretPaths: { taskConfig: [], scanConfig: [], analysisConfig: [], result: [] },
    },
    settingsDefaults: null,
    ...overrides,
  } as Partial<RevisionDoc>)
}

beforeEach(async () => {
  for (const collection of Object.values(store)) await collection.deleteMany({})
  written.length = 0
  vi.clearAllMocks()
  await store.groups.insertMany([group(TEAM_A, 'team-a'), group(TEAM_B, 'team-b')])
  resolved.revision = readyRevision({ spaceId: TEAM_A, groupId: TEAM_A })
  await store.revisions.insertOne(resolved.revision)
  await store.tasks.insertOne({ _id: TASK, userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, name: 'echo', deletingAt: null } as TaskDoc)
  await store.uploads.insertOne({ _id: UPLOAD, userId: BOB, spaceId: TEAM_A, groupId: TEAM_A } as UploadDoc)
})

describe('startScan: the space of the scan', () => {
  it('lands in the space of the revision’s task when group is omitted, created by the caller', async () => {
    const scan = await startScan(bob, { revision: 'team-a/echo@1' }, config)
    expect(scan).toMatchObject({ userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, task: { id: TASK, name: 'echo' } })
    expect(await store.scans.findOne({ _id: scan._id })).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A })
    expect(written[0]).toMatchObject({ type: 'scan.created', userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, data: { revision: 'team-a/echo@1' } })
  })

  it('lands in the caller’s personal space with group null, and in a named group of the caller', async () => {
    expect(await startScan(bob, { revision: 'team-a/echo@1', group: null }, config)).toMatchObject({ spaceId: BOB, groupId: null })
    resolved.revision = readyRevision({ spaceId: ALICE, groupId: null })
    expect(await startScan(alice, { revision: 'echo@1', group: 'team-a' }, config)).toMatchObject({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A })
  })

  it('refuses a group the caller is not a member of with 404', async () => {
    await expect(startScan(alice, { revision: 'team-a/echo@1', group: 'team-b' }, config)).rejects.toMatchObject({ code: 'notFound' })
    expect(await store.scans.countDocuments({})).toBe(0)
  })

  it('needs the uploads in the scan’s space', async () => {
    const body = { revision: 'team-a/echo@1', scanConfig: { list: UPLOAD } }
    expect(await startScan(bob, body, config)).toMatchObject({ uploadIds: [UPLOAD] })
    await expect(startScan(bob, { ...body, group: null }, config)).rejects.toMatchObject({ code: 'notFound', message: `upload ${UPLOAD} not found` })
  })

  it('checks a privileged revision against the flag of the scan’s space', async () => {
    resolved.revision = readyRevision({ spaceId: TEAM_A, groupId: TEAM_A }, { privileged: true })
    await expect(startScan(bob, { revision: 'team-a/echo@1' }, config)).rejects.toMatchObject({ code: 'privilegedNotAllowed' })
    expect(policy.spacePolicy).toHaveBeenLastCalledWith({ spaceId: TEAM_A, groupId: TEAM_A })
    policy.spacePolicy.mockResolvedValueOnce({ canRunPrivileged: true, maxWorkers: 0, exists: true })
    await expect(startScan(bob, { revision: 'team-a/echo@1' }, config)).resolves.toMatchObject({ groupId: TEAM_A })
  })

  it('removes the new scan again when the target group is being deleted meanwhile', async () => {
    const original = store.groups.findOne.bind(store.groups)
    let calls = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      calls += 1
      // the first lookup resolves the target group; the re-check after the insert sees the deletion mark
      return calls === 2 ? null : original(filter, options)
    })
    await expect(startScan(bob, { revision: 'team-a/echo@1' }, config)).rejects.toMatchObject({ code: 'notFound', message: 'group not found' })
    expect(await store.scans.countDocuments({})).toBe(0)
    expect(written).toEqual([])
  })
})

describe('restartScan: the clone’s space and creator', () => {
  it('clones into the original’s space with the acting member as creator', async () => {
    const original = scanDoc({
      userId: ALICE,
      spaceId: TEAM_A,
      groupId: TEAM_A,
      task: { id: TASK, name: 'echo' },
      revision: { ...scanDoc().revision, id: resolved.revision!._id },
      uploadIds: [UPLOAD],
    })
    await store.scans.insertOne(original)
    const clone = await restartScan(bob, original, {}, config)
    expect(clone).toMatchObject({ userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, clonedFrom: original._id })
    expect(written.map((event) => [event.type, event.userId, event.spaceId])).toEqual([
      ['scan.created', BOB, TEAM_A],
      ['scan.restarted', ALICE, TEAM_A],
    ])
    expect(written[0]).toMatchObject({ data: { revision: 'team-a/echo@1' } })
  })

  it('answers 404 when the actor can no longer access the revision’s task', async () => {
    await store.tasks.updateOne({ _id: TASK }, { $set: { spaceId: TEAM_B, groupId: TEAM_B } })
    const original = scanDoc({
      userId: ALICE,
      spaceId: BOB,
      groupId: null,
      task: { id: TASK, name: 'echo' },
      revision: { ...scanDoc().revision, id: resolved.revision!._id },
    })
    await expect(restartScan(outsider, original, {}, config)).rejects.toMatchObject({ code: 'notFound', message: 'revision not found' })
  })

  it('needs the uploads still in the scan’s space', async () => {
    await store.uploads.updateOne({ _id: UPLOAD }, { $set: { spaceId: TEAM_B, groupId: TEAM_B } })
    const original = scanDoc({
      userId: ALICE,
      spaceId: TEAM_A,
      groupId: TEAM_A,
      task: { id: TASK, name: 'echo' },
      revision: { ...scanDoc().revision, id: resolved.revision!._id },
      uploadIds: [UPLOAD],
    })
    await expect(restartScan(bob, original, {}, config)).rejects.toMatchObject({ code: 'notFound', message: `upload ${UPLOAD} not found` })
  })
})

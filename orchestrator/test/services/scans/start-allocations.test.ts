import { beforeEach, describe, expect, it, vi } from 'vitest'
import { startScanBody } from '../../../shared/schemas/scans'
import { restartScan, startScan } from '../../../server/services/scans/start'
import type { GroupDoc, NodeDoc, RevisionDoc, ScanDoc, TaskDoc, UploadDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import { FakeCollection } from '../../helpers/fake-collection'
import { nodeDoc, revisionDoc } from './fixtures'

// Node allocations at start (docs/api.md §4.13, §5.1; docs/nodes.md §12.9): only admins may send them (403
// adminRequired before the revision is resolved); they are checked like updateScanNodeAllocations against the merged
// settings and the revision (step 8) and stored sorted; a restart never clones them.

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const ADMIN = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const USER = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const TASK = 'e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a'
const N1 = '1a2b3c4d-1111-4aaa-8bbb-000000000001'
const N2 = '1a2b3c4d-2222-4aaa-8bbb-000000000002'

const store = {
  scans: new FakeCollection<ScanDoc>('scans'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  tasks: new FakeCollection<TaskDoc>('tasks'),
  uploads: new FakeCollection<UploadDoc>('uploads'),
  groups: new FakeCollection<GroupDoc>('groups'),
  nodes: new FakeCollection<NodeDoc>('nodes'),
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

vi.mock('../../../server/services/scans/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/services/scans/events')>()),
  writeEvent: vi.fn(async () => undefined),
}))

vi.mock('../../../server/utils/spaces', () => ({ spacePolicy: vi.fn(async () => ({ canRunPrivileged: true, maxWorkers: 0, exists: true })) }))

const config = {
  maxScanConfigBytes: 65_536,
  maxWorkersPerScan: 100,
  maxProcessesPerWorker: 64,
  maxAnalysesPerScan: 1_000_000,
  scanConfirmThreshold: 100_000,
} as Config

const admin = { kind: 'user', via: 'session', user: { id: ADMIN }, groupIds: [], isAdmin: true } as unknown as UserPrincipal
const user = { kind: 'user', via: 'session', user: { id: USER }, groupIds: [], isAdmin: false } as unknown as UserPrincipal

const body = (input: Record<string, unknown>) => startScanBody.parse({ revision: 'echo@1', ...input })

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  vi.clearAllMocks()
  resolved.revision = revisionDoc({
    _id: '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f',
    taskId: TASK,
    userId: ADMIN,
    description: {
      schedule: { kind: 'custom' },
      uploadPaths: { taskConfig: [], scanConfig: [] },
      secretPaths: { taskConfig: [], scanConfig: [], analysisConfig: [], result: [] },
    },
    settingsDefaults: { workers: 4 },
  } as unknown as Partial<RevisionDoc>)
  await store.revisions.insertOne(resolved.revision)
  await store.tasks.insertOne({ _id: TASK, userId: ADMIN, spaceId: ADMIN, groupId: null, name: 'echo', deletingAt: null } as TaskDoc)
  await store.nodes.insertMany([nodeDoc({ _id: N1, name: 'node-1', builtIn: false }), nodeDoc({ _id: N2, name: 'node-2', builtIn: false, pool: 'gpu' })])
})

describe('startScan: node allocations', () => {
  it('stores an admin’s node allocations sorted by node id, with none for an omitted value', async () => {
    const scan = await startScan(admin, body({ settings: { workers: 6 }, nodeAllocations: [{ nodeId: N1, workers: 4, maxWorkers: 5 }] }), config)
    expect(scan.nodeAllocations).toEqual([{ nodeId: N1, workers: 4, maxWorkers: 5 }])
    expect((await store.scans.findOne({ _id: scan._id }))?.nodeAllocations).toEqual([{ nodeId: N1, workers: 4, maxWorkers: 5 }])
    const plain = await startScan(admin, body({ nodeAllocations: [] }), config)
    expect('nodeAllocations' in plain).toBe(false)
  })

  it('refuses them from anyone else with 403 before the revision is resolved', async () => {
    resolved.revision = null
    await expect(startScan(user, body({ nodeAllocations: [{ nodeId: N1, workers: 1 }] }), config)).rejects.toMatchObject({ code: 'adminRequired' })
    expect(await store.scans.countDocuments({})).toBe(0)
  })

  it('checks them against the merged settings and the revision', async () => {
    await expect(
      startScan(
        admin,
        body({
          nodeAllocations: [
            { nodeId: N2, workers: 2 },
            { nodeId: N1, workers: 3 },
            { nodeId: '1a2b3c4d-9999-4aaa-8bbb-000000000009', maxWorkers: 0 },
          ],
        }),
        config,
      ),
    ).rejects.toMatchObject({
      code: 'validationFailed',
      details: {
        issues: [
          { path: 'nodeAllocations.0.nodeId', message: 'the node does not match the scan’s node selector' },
          { path: 'nodeAllocations.2.nodeId', message: 'node not found' },
          { path: 'settings.workers', message: 'must be at least the sum of the node allocations (5)' },
        ],
      },
    })
    await expect(startScan(admin, body({ nodeAllocations: [{ nodeId: N1 }] }), config)).rejects.toMatchObject({
      details: { issues: [{ path: 'nodeAllocations.0', message: 'set workers, maxWorkers or both' }] },
    })
    // The node selector of the request decides, merged over the revision's defaults.
    const scan = await startScan(admin, body({ settings: { nodeSelector: { pool: 'gpu' } }, nodeAllocations: [{ nodeId: N2, workers: 4 }] }), config)
    expect(scan.nodeAllocations).toEqual([{ nodeId: N2, workers: 4, maxWorkers: null }])
    expect(await store.scans.countDocuments({})).toBe(1)
  })

  it('is never cloned by a restart', async () => {
    const original = await startScan(admin, body({ nodeAllocations: [{ nodeId: N1, workers: 2 }] }), config)
    const clone = await restartScan(admin, original, {}, config)
    expect(clone.clonedFrom).toBe(original._id)
    expect('nodeAllocations' in clone).toBe(false)
  })
})

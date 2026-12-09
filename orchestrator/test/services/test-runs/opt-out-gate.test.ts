import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDoc, NodeDoc, NodeOptOutDoc, OptOutBlocklistDoc, TaskDoc, TestRunDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import type { JobContext } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import { FakeCollection } from '../../helpers/fake-collection'

// The opt-out gate of test runs (docs/nodes.md §9.4): test runs run on the master's scantor-egress, outside placement,
// so in strict mode the testRun job waits (deferred, before any channel or cancellation handle exists) until the
// built-in node enforces the required blocklist revision there, fails the run with a platform error after 120 s, and
// checks once more right before the container starts, waiting there as long again (in-process, no second build) for a
// revision that advanced during the build. bestEffort gates nothing. The job also hands the published disclaimer URL
// to the local-mode spec.

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks'),
  testRuns: new FakeCollection<TestRunDoc>('testRuns'),
  testRunAnalyses: new FakeCollection('testRunAnalyses'),
  nodes: new FakeCollection<NodeDoc>('nodes'),
  blocklistMeta: new FakeCollection<OptOutBlocklistDoc>('meta'),
  groups: new FakeCollection('groups'),
}

const mocks = vi.hoisted(() => ({
  runTaskBuild: vi.fn(),
  runTestRunContainer: vi.fn(),
  localSpec: vi.fn((_input: unknown, _config: unknown) => ({})),
  cancellationFor: vi.fn(() => new AbortController()),
  openTestRunChannel: vi.fn(),
  releaseCancellation: vi.fn(),
}))

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/docker', async (original) => ({
  ...(await original<typeof import('../../../server/utils/docker')>()),
  useDocker: () => ({
    getImage: () => ({
      inspect: async () => {
        throw Object.assign(new Error('no such image'), { statusCode: 404 })
      },
    }),
  }),
}))
vi.mock('../../../server/utils/s3', async (original) => ({
  ...(await original<typeof import('../../../server/utils/s3')>()),
  putObject: vi.fn(async () => undefined),
  getObjectStream: vi.fn(async () => Readable.from([])),
}))
vi.mock('../../../server/utils/spaces', () => ({ spacePolicy: async () => ({ exists: true, canRunPrivileged: false }) }))
vi.mock('../../../server/services/tasks/follow', () => ({
  snapshotTaskToTmp: async (task: TaskDoc) => ({ task, snapshot: { packSha256: 'a'.repeat(64), tmpKey: 'tmp/snapshot' } }),
}))
vi.mock('../../../server/services/pipeline/snapshot', () => ({ discardTmpSnapshot: async () => undefined }))
vi.mock('../../../server/services/pipeline/slots', () => ({ useBuildSlots: () => ({ acquire: async () => () => undefined }) }))
vi.mock('../../../server/services/pipeline/task-build', async (original) => ({
  ...(await original<typeof import('../../../server/services/pipeline/task-build')>()),
  runTaskBuild: mocks.runTaskBuild,
}))
vi.mock('../../../server/services/configs/validate', () => ({
  validateConfigs: async () => ({ effective: { taskConfig: {}, scanConfig: {} }, secrets: { taskConfig: {}, scanConfig: {} } }),
}))
vi.mock('../../../server/services/disclaimer/settings', () => ({ publishedDisclaimerUrl: async () => 'https://disclaimer.example.com' }))
vi.mock('../../../server/services/test-runs/container', async (original) => ({
  ...(await original<typeof import('../../../server/services/test-runs/container')>()),
  runTestRunContainer: mocks.runTestRunContainer,
  localSpec: mocks.localSpec,
}))
vi.mock('../../../server/services/test-runs/live', async (original) => ({
  ...(await original<typeof import('../../../server/services/test-runs/live')>()),
  cancellationFor: mocks.cancellationFor,
  openTestRunChannel: mocks.openTestRunChannel,
  releaseCancellation: mocks.releaseCancellation,
}))

const { testRunJobKind } = await import('../../../server/services/test-runs/job')
const { JobDeferredError } = await import('../../../server/utils/jobs')

const TASK_ID = '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c'
const TEST_RUN_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const GATE_MESSAGE = 'the opt-out list is not enforced on the built-in node (its opt-out table is failed: noNft); test runs wait for it in strict mode'

function report(state: NodeOptOutDoc['state'], revision: number | null, networks = ['scantor-egress', 'scantor-sandbox']): NodeOptOutDoc {
  return { state, revision, sha256: null, v4: 1, v6: 0, domains: 0, error: state === 'failed' ? 'noNft' : null, networks, since: new Date() }
}

async function builtIn(optOut: NodeOptOutDoc): Promise<void> {
  await store.nodes.deleteMany({})
  await store.nodes.insertOne({
    _id: 'builtin',
    name: 'builtin',
    builtIn: true,
    state: 'online',
    lastSeenAt: new Date(),
    info: { optOut },
  } as unknown as NodeDoc)
}

function job(cursor: Record<string, unknown> = {}): JobDoc {
  return { _id: 'job-1', kind: 'testRun', params: { testRunId: TEST_RUN_ID }, subject: { kind: 'testRun', id: TEST_RUN_ID }, cursor } as unknown as JobDoc
}

function context(enforcement: 'strict' | 'bestEffort', cursors: Record<string, unknown>[]): JobContext {
  return {
    job: job(),
    log: useLogger('test'),
    config: {
      optOutEnforcement: enforcement,
      nodeOfflineAfterMs: 600_000,
      testRunTimeoutMs: 600_000,
      workerCapAdd: [],
      maxFilesPerAnalysis: 10,
    } as unknown as Config,
    signal: new AbortController().signal,
    saveCursor: async (cursor) => {
      cursors.push(cursor)
    },
    setProgress: async () => undefined,
  }
}

const storedRun = () => store.testRuns.docs[0] as unknown as TestRunDoc

function buildResult() {
  return {
    exitCode: 0,
    timedOut: false,
    result: {
      ok: true,
      description: { secretPaths: { taskConfig: [], scanConfig: [], analysisConfig: [], result: [] }, uploadPaths: { taskConfig: [], scanConfig: [] } },
      image: { id: 'sha256:image', digest: 'sha256:image' },
      manifest: { entry: 'main.py' },
      settingsDefaults: null,
      errors: [],
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  for (const mock of Object.values(mocks)) mock.mockClear()
  mocks.runTaskBuild.mockResolvedValue({
    exitCode: 0,
    timedOut: false,
    result: {
      ok: true,
      description: { secretPaths: { taskConfig: [], scanConfig: [], analysisConfig: [], result: [] }, uploadPaths: { taskConfig: [], scanConfig: [] } },
      image: { id: 'sha256:image', digest: 'sha256:image' },
      manifest: { entry: 'main.py' },
      settingsDefaults: null,
      errors: [],
    },
  })
  await store.tasks.insertOne({ _id: TASK_ID, name: 'echo', spaceId: 'u1', groupId: null, deletingAt: null } as unknown as TaskDoc)
  await store.testRuns.insertOne({
    _id: TEST_RUN_ID,
    taskId: TASK_ID,
    userId: 'u1',
    spaceId: 'u1',
    groupId: null,
    state: 'queued',
    input: { limit: 1, maxAttempts: 1, timeoutMs: 1000 },
    buildLogKey: `test-runs/${TEST_RUN_ID}/build.ndjson`,
    logKey: `test-runs/${TEST_RUN_ID}/log.ndjson`,
    errors: [],
    summary: { analyses: 0, succeeded: 0, failed: 0 },
    createdAt: new Date(),
    updatedAt: new Date(),
    startedAt: null,
    finishedAt: null,
    expiresAt: new Date(Date.now() + 86_400_000),
  } as unknown as TestRunDoc)
  await store.blocklistMeta.insertOne({
    _id: 'optOutBlocklist',
    revision: 7,
    requiredRevision: 6,
    sha256: 'b'.repeat(64),
    counts: { optOuts: 1, v4: 1, v6: 0, domains: 0, ipv4Addresses: 256, excluded: 0 },
  } as unknown as OptOutBlocklistDoc)
})

describe('the opt-out gate of test runs', () => {
  it('defers while the built-in node does not enforce the list, before any channel is opened', async () => {
    await builtIn(report('failed', null))
    const cursors: Record<string, unknown>[] = []
    const before = Date.now()
    const error = await testRunJobKind.handler(job(), context('strict', cursors)).then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(JobDeferredError)
    expect((error as InstanceType<typeof JobDeferredError>).until.getTime()).toBeGreaterThanOrEqual(before + 5000)
    expect(cursors).toEqual([{ optOutWaitSince: expect.any(Number) }])
    expect(mocks.cancellationFor).not.toHaveBeenCalled()
    expect(mocks.openTestRunChannel).not.toHaveBeenCalled()
    expect(storedRun().state).toBe('queued')

    // a later attempt keeps the time of the first deferral
    const since = cursors[0]!.optOutWaitSince as number
    const again: Record<string, unknown>[] = []
    await expect(testRunJobKind.handler(job({ optOutWaitSince: since }), context('strict', again))).rejects.toBeInstanceOf(JobDeferredError)
    expect(again).toEqual([{ optOutWaitSince: since }])
  })

  it('fails the test run with a platform error after 120 s, through the normal finish', async () => {
    await builtIn(report('failed', null))
    await testRunJobKind.handler(job({ optOutWaitSince: Date.now() - 121_000 }), context('strict', []))
    expect(storedRun()).toMatchObject({ state: 'failed', errors: [{ phase: 'platform', message: GATE_MESSAGE }] })
    expect(mocks.runTaskBuild).not.toHaveBeenCalled()
    expect(mocks.releaseCancellation).toHaveBeenCalledTimes(1)
  })

  it('runs once the built-in node enforces the list on scantor-egress, with the published disclaimer URL', async () => {
    await builtIn(report('applied', 6))
    const cursors: Record<string, unknown>[] = []
    mocks.runTestRunContainer.mockRejectedValue(new Error('container stopped here'))
    await testRunJobKind.handler(job({ optOutWaitSince: Date.now() - 10_000 }), context('strict', cursors))
    // the finished wait is cleared from the cursor
    expect(cursors).toEqual([{}])
    expect(mocks.localSpec.mock.calls[0]![0]).toMatchObject({ testRunId: TEST_RUN_ID, disclaimerUrl: 'https://disclaimer.example.com' })
    expect(mocks.runTestRunContainer).toHaveBeenCalledTimes(1)
  })

  it('checks once more right before the container starts and fails after waiting 120 s there', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await builtIn(report('applied', 6))
    // the node stops enforcing while the image builds
    mocks.runTaskBuild.mockImplementation(async () => {
      await builtIn(report('failed', null))
      return buildResult()
    })
    const run = testRunJobKind.handler(job(), context('strict', []))
    await vi.advanceTimersByTimeAsync(119_000)
    expect(storedRun().state).toBe('building')
    await vi.advanceTimersByTimeAsync(2_000)
    await run
    expect(mocks.runTaskBuild).toHaveBeenCalledTimes(1)
    expect(mocks.runTestRunContainer).not.toHaveBeenCalled()
    expect(storedRun()).toMatchObject({ state: 'failed', errors: [{ phase: 'platform', message: GATE_MESSAGE }] })
  })

  it('starts the container once the built-in node applies a revision that advanced during the build, without building again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await builtIn(report('applied', 6))
    mocks.runTestRunContainer.mockRejectedValue(new Error('container stopped here'))
    // an approval during the build requires revision 7, which the node applies 8 s later
    mocks.runTaskBuild.mockImplementation(async () => {
      await store.blocklistMeta.updateOne({ _id: 'optOutBlocklist' }, { $set: { requiredRevision: 7 } })
      setTimeout(() => void builtIn(report('applied', 7)), 8_000)
      return buildResult()
    })
    const run = testRunJobKind.handler(job(), context('strict', []))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.runTestRunContainer).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)
    await run
    expect(mocks.runTaskBuild).toHaveBeenCalledTimes(1)
    expect(mocks.runTestRunContainer).toHaveBeenCalledTimes(1)
  })

  it('gates nothing in bestEffort mode; in strict mode the table must cover scantor-egress', async () => {
    await builtIn(report('failed', null))
    mocks.runTestRunContainer.mockRejectedValue(new Error('container stopped here'))
    await testRunJobKind.handler(job(), context('bestEffort', []))
    expect(mocks.runTestRunContainer).toHaveBeenCalledTimes(1)

    await store.testRuns.updateOne({ _id: TEST_RUN_ID }, { $set: { state: 'queued' } })
    await builtIn(report('applied', 7, ['scantor-sandbox']))
    await expect(testRunJobKind.handler(job(), context('strict', []))).rejects.toBeInstanceOf(JobDeferredError)
  })
})

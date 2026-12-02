import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc, JobDoc, MoveMarkerDoc, ScriptDoc, ScriptRunDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import { FakeCollection } from '../../helpers/fake-collection'

// Moving a script (moveScript; docs/scripts.md, docs/api.md): into a group of the caller or the caller's own personal
// space; the name must be free in the target (unique index), no run of the script may have an active job (also one that
// appears after the marker), a group target must stay live; the folder moves with the helper (an existing target folder
// rolls the move back, no folder at all moves the document alone); the runs and the jobs of the script and its runs
// follow; `script.moved` is written into the new space. An unknown helper failure leaves the marker, which the scripts
// GC takes over and settles once it is stale (finishing or rolling back the move); a party whose marker was taken over
// or rolled back makes the runs and jobs follow the script's current space instead.

const store = {
  scripts: new FakeCollection<ScriptDoc>('scripts', [{ keys: ['spaceId', 'name'] }]),
  scriptRuns: new FakeCollection<ScriptRunDoc>('scriptRuns'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  groups: new FakeCollection<GroupDoc>('groups'),
  locks: new FakeCollection('locks'),
}
const helper = {
  moves: [] as unknown[],
  error: null as Error | null,
  /** runs once inside the next helper call, before it succeeds or fails (a concurrent party acting meanwhile) */
  during: null as null | (() => Promise<void>),
}
const events: Record<string, unknown>[] = []

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/helpers/ops', () => ({
  moveFolder: async (input: unknown, folder: unknown) => {
    helper.moves.push({ input, folder })
    const during = helper.during
    helper.during = null
    if (during) await during()
    if (helper.error) throw helper.error
    return { moved: true }
  },
}))
vi.mock('../../../server/services/scans/events', () => ({
  writeEvent: async (input: Record<string, unknown>) => {
    events.push(input)
  },
}))
vi.mock('../../../server/utils/docker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/utils/docker')>()),
  useDocker: () => ({ listContainers: async () => [], listImages: async () => [] }),
}))

const { finishScriptMove, moveScript, settleStaleScriptMove, STALE_MOVE_MARGIN_MS } = await import('../../../server/services/scripts/move')
const { newScriptDoc } = await import('../../../server/services/scripts/store')
const { ScriptsGc } = await import('../../../server/services/scripts/gc')
const { HelperError } = await import('../../../server/services/helpers/protocol')
const { ApiError } = await import('../../../server/utils/errors')

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1c7a7a1f-4d1f-4b7f-8a1f-6e2a9c1b8d22'
const ADMIN = '6c9b1d2e-7f3a-4b5c-8d9e-0f1a2b3c4d5e'
const GROUP = '7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a'
const FOREIGN = '8e9f0a1b-2c3d-4e4f-9a5b-6c7d8e9f0a1b'
const alice = { kind: 'user', via: 'session', user: { id: ALICE }, isAdmin: false, groupIds: [GROUP] } as unknown as UserPrincipal
const bob = { kind: 'user', via: 'session', user: { id: BOB }, isAdmin: false, groupIds: [GROUP] } as unknown as UserPrincipal
const admin = { kind: 'user', via: 'session', user: { id: ADMIN }, isAdmin: true, groupIds: [] } as unknown as UserPrincipal
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => quiet }

function group(id: string, name: string): GroupDoc {
  const now = new Date()
  return {
    _id: id,
    name,
    description: null,
    memberIds: [],
    canRunPrivileged: false,
    maxWorkers: 0,
    deletingAt: null,
    createdBy: null,
    createdAt: now,
    updatedAt: now,
  }
}

function script(spaceId: string, name = 'csp', userId = ALICE): ScriptDoc {
  return newScriptDoc({
    userId,
    spaceId,
    groupId: spaceId === GROUP || spaceId === FOREIGN ? spaceId : null,
    name,
    language: 'python',
    source: { kind: 'upload' },
  })
}

function seedRun(id: string, doc: ScriptDoc, state: ScriptRunDoc['state'] = 'completed'): void {
  store.scriptRuns.docs.push({
    _id: id,
    scriptId: doc._id,
    userId: BOB,
    spaceId: doc.spaceId,
    groupId: doc.groupId,
    scanIds: [],
    state,
    createdAt: new Date(),
  } as unknown as ScriptRunDoc)
}

function seedJob(id: string, subject: JobDoc['subject'], active: boolean, spaceId: string, groupId: string | null): void {
  store.jobs.docs.push({
    _id: id,
    kind: subject.kind === 'script' ? 'scriptDelete' : 'scriptRun',
    subject,
    active,
    state: active ? 'running' : 'completed',
    spaceId,
    groupId,
  } as unknown as JobDoc)
}

function stored(id: string): ScriptDoc {
  return store.scripts.docs.find((doc) => doc._id === id) as ScriptDoc
}

function helperError(code: string, mapped: ConstructorParameters<typeof ApiError>[0] = 'internal') {
  return new HelperError('move', { code: mapped, message: `helper ${code}` }, code, '')
}

beforeEach(() => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  store.groups.docs.push(group(GROUP, 'team-a'), group(FOREIGN, 'team-b'))
  helper.moves.length = 0
  helper.error = null
  helper.during = null
  events.length = 0
})

describe('moveScript', () => {
  it('moves a personal script into a group with its folder, runs and jobs, and writes script.moved into the group', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    seedRun('run-1', doc)
    seedJob('job-script', { kind: 'script', id: doc._id }, false, ALICE, null)
    seedJob('job-run', { kind: 'scriptRun', id: 'run-1' }, false, ALICE, null)
    seedJob('job-other', { kind: 'scriptRun', id: 'run-elsewhere' }, false, ALICE, null)

    const moved = await moveScript(alice, doc, 'team-a')
    expect(moved).toMatchObject({ _id: doc._id, userId: ALICE, spaceId: GROUP, groupId: GROUP, moving: null })
    expect(stored(doc._id)).toMatchObject({ spaceId: GROUP, groupId: GROUP, moving: null, userId: ALICE })
    expect(helper.moves).toEqual([
      { input: { from: { kind: 'user', id: ALICE }, to: { kind: 'group', id: GROUP }, actorId: ALICE }, folder: { script: 'csp' } },
    ])
    expect(store.scriptRuns.docs[0]).toMatchObject({ spaceId: GROUP, groupId: GROUP, userId: BOB })
    expect(store.jobs.docs.map((job) => [job._id, job.spaceId])).toEqual([
      ['job-script', GROUP],
      ['job-run', GROUP],
      ['job-other', ALICE],
    ])
    expect(events).toEqual([
      expect.objectContaining({
        type: 'script.moved',
        userId: ALICE,
        spaceId: GROUP,
        groupId: GROUP,
        scriptId: doc._id,
        data: { from: { groupId: null }, to: { groupId: GROUP }, by: ALICE },
      }),
    ])
  })

  it('moves a group script into the caller’s own personal space; the creator stays', async () => {
    const doc = script(GROUP)
    await store.scripts.insertOne(doc)
    const moved = await moveScript(bob, doc, null)
    expect(moved).toMatchObject({ spaceId: BOB, groupId: null, userId: ALICE })
    expect(helper.moves).toEqual([{ input: { from: { kind: 'group', id: GROUP }, to: { kind: 'user', id: BOB }, actorId: BOB }, folder: { script: 'csp' } }])
    // an admin moving another user's script takes it into the admin's personal space
    const again = await moveScript(admin, stored(doc._id), null)
    expect(again).toMatchObject({ spaceId: ADMIN, groupId: null, userId: ALICE })
  })

  it('is a no-op when the script already is in the target space', async () => {
    const doc = script(GROUP)
    await store.scripts.insertOne(doc)
    await expect(moveScript(alice, doc, GROUP)).resolves.toBe(doc)
    expect(helper.moves).toEqual([])
    expect(events).toEqual([])
  })

  it('answers 404 for a group of which the caller is no member, changing nothing', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    await expect(moveScript(alice, doc, 'team-b')).rejects.toMatchObject({ code: 'notFound', statusCode: 404 })
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, moving: null })
    expect(helper.moves).toEqual([])
  })

  it('answers 409 alreadyExists when the target space has a script of that name', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    await store.scripts.insertOne(script(GROUP, 'csp', BOB))
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({
      code: 'alreadyExists',
      message: 'a script named csp already exists in group team-a',
    })
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(helper.moves).toEqual([])
  })

  it('answers 409 invalidState while a run of the script is active or its job still stops a container', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    seedRun('run-1', doc, 'running')
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'invalidState', details: { activeRuns: 1 } })
    store.scriptRuns.docs[0]!.state = 'cancelled'
    seedJob('job-run', { kind: 'scriptRun', id: 'run-1' }, true, ALICE, null)
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'invalidState' })
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, moving: null })
  })

  it('rolls back when a run started before the marker became visible', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    const realUpdate = store.scripts.findOneAndUpdate.bind(store.scripts)
    store.scripts.findOneAndUpdate = async (...args: Parameters<typeof realUpdate>) => {
      const result = await realUpdate(...args)
      seedRun('raced', doc, 'queued')
      return result
    }
    try {
      await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'invalidState' })
    } finally {
      store.scripts.findOneAndUpdate = realUpdate
    }
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(helper.moves).toEqual([])
  })

  it('rolls back with 404 when the target group began to be deleted', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    const realUpdate = store.scripts.findOneAndUpdate.bind(store.scripts)
    store.scripts.findOneAndUpdate = async (...args: Parameters<typeof realUpdate>) => {
      store.groups.docs[0]!.deletingAt = new Date()
      return realUpdate(...args)
    }
    try {
      await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'notFound', message: 'group not found' })
    } finally {
      store.scripts.findOneAndUpdate = realUpdate
    }
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, moving: null })
  })

  it('refuses a script that is being moved, and one that a concurrent move took away', async () => {
    const doc = script(ALICE)
    const marker: MoveMarkerDoc = { from: { spaceId: ALICE, groupId: null }, to: { spaceId: GROUP, groupId: GROUP }, at: new Date() }
    await store.scripts.insertOne({ ...doc, spaceId: GROUP, groupId: GROUP, moving: marker })
    await expect(moveScript(alice, stored(doc._id), null)).rejects.toMatchObject({ code: 'invalidState' })
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'invalidState' })
    expect(helper.moves).toEqual([])
  })

  it('rolls back with 409 alreadyExists when the target workspace has a folder of that name', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    helper.error = helperError('exists', 'alreadyExists')
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({
      code: 'alreadyExists',
      message: 'a folder .scripts/csp already exists in the workspace of the target space',
    })
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(events).toEqual([])
  })

  it('rolls back when the target workspace is full or no helper slot was free', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    helper.error = helperError('workspaceFull', 'payloadTooLarge')
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'payloadTooLarge' })
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, moving: null })
    helper.error = new ApiError('tooManyRequests', 'busy')
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'tooManyRequests' })
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, moving: null })
  })

  it('moves the document alone when neither workspace has the folder', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    helper.error = helperError('notFound', 'notFound')
    await expect(moveScript(alice, doc, 'team-a')).resolves.toMatchObject({ spaceId: GROUP, moving: null })
  })

  it('leaves the marker after an unknown helper failure, for the scripts GC', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    helper.error = helperError('crash')
    await expect(moveScript(alice, doc, 'team-a')).rejects.toMatchObject({ code: 'internal' })
    expect(stored(doc._id)).toMatchObject({
      spaceId: GROUP,
      groupId: GROUP,
      moving: { from: { spaceId: ALICE, groupId: null }, to: { spaceId: GROUP, groupId: GROUP } },
    })
  })
})

describe('stale script moves', () => {
  async function stale(spaceId: string, at: Date, name = 'csp'): Promise<ScriptDoc> {
    const doc = script(ALICE, name)
    const marker: MoveMarkerDoc = { from: { spaceId: ALICE, groupId: null }, to: { spaceId, groupId: spaceId === ALICE ? null : spaceId }, at }
    const moving = { ...doc, spaceId: marker.to.spaceId, groupId: marker.to.groupId, moving: marker }
    await store.scripts.insertOne(moving)
    return moving
  }

  it('finishes a stale move whose folder moved (the helper move is idempotent)', async () => {
    const doc = await stale(GROUP, new Date(0))
    seedRun('run-1', { ...doc, spaceId: ALICE, groupId: null })
    await expect(settleStaleScriptMove(doc, quiet as never)).resolves.toBe('finished')
    expect(stored(doc._id)).toMatchObject({ spaceId: GROUP, moving: null })
    expect(store.scriptRuns.docs[0]).toMatchObject({ spaceId: GROUP, groupId: GROUP })
    expect(events).toEqual([expect.objectContaining({ type: 'script.moved', data: { from: { groupId: null }, to: { groupId: GROUP }, by: null } })])
  })

  it('rolls back a stale move the helper refuses', async () => {
    const doc = await stale(GROUP, new Date(0))
    helper.error = helperError('exists', 'alreadyExists')
    await expect(settleStaleScriptMove(doc, quiet as never)).resolves.toBe('rolledBack')
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
  })

  it('keeps the marker for the next sweep when the helper fails otherwise', async () => {
    const doc = await stale(GROUP, new Date(0))
    helper.error = helperError('crash')
    await expect(settleStaleScriptMove(doc, quiet as never)).rejects.toMatchObject({ code: 'internal' })
    expect(stored(doc._id).moving).not.toBeNull()
  })

  it('does nothing for a marker that ended after the sweep read it (the request rolled back meanwhile)', async () => {
    const doc = await stale(GROUP, new Date(0))
    seedRun('run-1', { ...doc, spaceId: ALICE, groupId: null })
    await store.scripts.updateOne({ _id: doc._id }, { $set: { spaceId: ALICE, groupId: null, moving: null } })
    await expect(settleStaleScriptMove(doc, quiet as never)).resolves.toBe('gone')
    expect(helper.moves).toEqual([])
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, moving: null })
    expect(store.scriptRuns.docs[0]).toMatchObject({ spaceId: ALICE, groupId: null })
    expect(events).toEqual([])
  })

  it('takes the marker over, and the request it took it from makes the runs follow the rolled-back script', async () => {
    const doc = script(ALICE)
    await store.scripts.insertOne(doc)
    seedRun('run-1', doc)
    seedJob('job-run', { kind: 'scriptRun', id: 'run-1' }, false, ALICE, null)
    // The request waits long enough for its marker to count as stale; the GC takes it over and the helper refuses.
    helper.during = async () => {
      const marked = structuredClone(stored(doc._id))
      helper.error = helperError('exists', 'alreadyExists')
      await expect(settleStaleScriptMove(marked, quiet as never)).resolves.toBe('rolledBack')
      expect(await store.scripts.findOne({ _id: doc._id, 'moving.at': marked.moving!.at })).toBeNull()
      helper.error = null
    }
    const moved = await moveScript(alice, doc, 'team-a')
    expect(moved).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(stored(doc._id)).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(store.scriptRuns.docs[0]).toMatchObject({ spaceId: ALICE, groupId: null })
    expect(store.jobs.docs[0]).toMatchObject({ spaceId: ALICE, groupId: null })
    expect(events).toEqual([])
  })

  it('finishScriptMove is idempotent and writes the event once', async () => {
    const doc = await stale(GROUP, new Date(0))
    const marker = doc.moving!
    await finishScriptMove(doc, marker, ALICE)
    await finishScriptMove(doc, marker, ALICE)
    expect(events).toHaveLength(1)
    expect(stored(doc._id).moving).toBeNull()
  })

  it('are settled by the scripts GC only once older than the helper timeout plus the margin', async () => {
    const now = Date.parse('2026-12-02T12:00:00Z')
    const helperTimeoutMs = 5 * 60_000
    const old = await stale(GROUP, new Date(now - helperTimeoutMs - STALE_MOVE_MARGIN_MS - 1000))
    const fresh = await stale(GROUP, new Date(now - 60_000), 'fresh')
    const config = { scriptRunTimeoutMs: 3_600_000, scriptRunRetentionDays: 30, draftImageRetentionMs: 86_400_000, helperTimeoutMs } as unknown as Config
    const gc = new ScriptsGc(config, quiet as never, { listContainers: async () => [], listImages: async () => [] } as never)
    await gc.settleStaleMoves(now)
    expect(stored(old._id).moving).toBeNull()
    expect(stored(fresh._id).moving).not.toBeNull()
    expect(helper.moves).toHaveLength(1)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BundleDoc, EventDoc, GroupDoc, JobDoc, RevisionDoc, TaskDoc, TestRunDoc } from '../../../server/types/documents'
import { useLogger } from '../../../server/utils/logger'
import { FakeCollection } from '../../helpers/fake-collection'

// moveTask (docs/api.md moveTask, docs/tasks.md "Moving a task"): the document takes the target space and a marker
// (the unique (spaceId, name) index reserves the name), the folder moves with helper `move`, the derived documents and
// their jobs follow, the marker goes and a `task.moved` event lands in the new space; failures that prove the folder did
// not move roll the document back, other failures leave the marker, and the tasks GC takes a stale marker over and
// finishes or rolls back the move (recoverTaskMove). A party whose marker was taken over or rolled back makes the derived
// documents follow the task's current space instead.

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
const ADMIN = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a'
const TEAM_A = '3e4f5a6b-7c8d-4e9f-8a0b-2c3d4e5f6a7b'
const TEAM_B = '4f5a6b7c-8d9e-4f0a-9b1c-3d4e5f6a7b8c'

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks', [{ keys: ['spaceId', 'name'] }]),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  testRuns: new FakeCollection<TestRunDoc>('testRuns'),
  bundles: new FakeCollection<BundleDoc>('bundles'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  events: new FakeCollection<EventDoc>('events'),
  groups: new FakeCollection<GroupDoc>('groups'),
}

interface MoveCall {
  from: { kind: string; id: string }
  to: { kind: string; id: string }
  actorId?: string
  folder: unknown
}
const moves: MoveCall[] = []
const helper = {
  fail: null as null | (() => Error),
  /** runs once inside the next helper call, before it succeeds or fails (a concurrent party acting meanwhile) */
  during: null as null | (() => Promise<void>),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/helpers/ops', () => ({
  moveFolder: async (input: Omit<MoveCall, 'folder'>, folder: unknown) => {
    moves.push({ ...input, folder })
    const during = helper.during
    helper.during = null
    if (during) await during()
    if (helper.fail) throw helper.fail()
    return { moved: true }
  },
}))

const { moveTask, recoverTaskMove, staleMoveMs } = await import('../../../server/services/tasks/move')
const { newTaskDoc } = await import('../../../server/services/tasks/store')
const { HelperError } = await import('../../../server/services/helpers/protocol')
const { ApiError } = await import('../../../server/utils/errors')
type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

function principal(id: string, groupIds: string[] = [], isAdmin = false): UserPrincipal {
  return { kind: 'user', user: { id }, isAdmin, groupIds } as unknown as UserPrincipal
}

const alice = principal(ALICE, [TEAM_A, TEAM_B])
const bob = principal(BOB, [TEAM_A])

function helperFailure(code: string, mapped: 'alreadyExists' | 'notFound' | 'payloadTooLarge' | 'invalidPath' | 'internal'): () => Error {
  return () => new HelperError('move', { code: mapped, message: code }, code, '')
}

async function code(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? String(error)
  }
}

let task: TaskDoc
const reload = async () => (await store.tasks.findOne({ _id: task._id }))!

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  moves.length = 0
  helper.fail = null
  helper.during = null
  await store.groups.insertMany([
    { _id: TEAM_A, name: 'team-a', memberIds: [ALICE, BOB], deletingAt: null },
    { _id: TEAM_B, name: 'team-b', memberIds: [ALICE], deletingAt: null },
  ] as unknown as GroupDoc[])
  task = newTaskDoc({ userId: ALICE, spaceId: ALICE, groupId: null, name: 'echo', language: 'python', source: { kind: 'scaffold', template: 'single' } })
  await store.tasks.insertOne(task)
  await store.revisions.insertOne({ _id: 'rev-1', taskId: task._id, userId: ALICE, spaceId: ALICE, groupId: null } as unknown as RevisionDoc)
  await store.testRuns.insertOne({ _id: 'tr-1', taskId: task._id, userId: ALICE, spaceId: ALICE, groupId: null } as unknown as TestRunDoc)
  await store.bundles.insertOne({ _id: 'b-1', taskId: task._id, userId: ALICE, spaceId: ALICE, groupId: null } as unknown as BundleDoc)
  await store.jobs.insertMany([
    { _id: 'j-task', kind: 'taskDelete', subject: { kind: 'task', id: task._id }, spaceId: ALICE, groupId: null },
    { _id: 'j-rev', kind: 'revisionBuild', subject: { kind: 'revision', id: 'rev-1' }, spaceId: ALICE, groupId: null },
    { _id: 'j-tr', kind: 'testRun', subject: { kind: 'testRun', id: 'tr-1' }, spaceId: ALICE, groupId: null },
    { _id: 'j-b', kind: 'bundle', subject: { kind: 'bundle', id: 'b-1' }, spaceId: ALICE, groupId: null },
    { _id: 'j-other', kind: 'revisionBuild', subject: { kind: 'revision', id: 'rev-other' }, spaceId: ALICE, groupId: null },
  ] as unknown as JobDoc[])
})

describe('moveTask', () => {
  it('moves a personal task into a group with its folder, derived documents and jobs', async () => {
    const moved = await moveTask(alice, task, 'team-a')
    expect(moved).toMatchObject({ _id: task._id, userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, moving: null })
    expect(moves).toEqual([{ from: { kind: 'user', id: ALICE }, to: { kind: 'group', id: TEAM_A }, actorId: ALICE, folder: 'echo' }])
    for (const collection of [store.revisions, store.testRuns, store.bundles]) {
      expect(collection.docs[0], collection.collectionName).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A })
    }
    for (const id of ['j-task', 'j-rev', 'j-tr', 'j-b'])
      expect(
        store.jobs.docs.find((job) => job._id === id),
        id,
      ).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A })
    expect(store.jobs.docs.find((job) => job._id === 'j-other')).toMatchObject({ spaceId: ALICE, groupId: null })
    expect(store.events.docs).toHaveLength(1)
    expect(store.events.docs[0]).toMatchObject({
      type: 'task.moved',
      userId: ALICE,
      spaceId: TEAM_A,
      groupId: TEAM_A,
      taskId: task._id,
      data: { from: { groupId: null }, to: { groupId: TEAM_A }, by: ALICE },
    })
  })

  it('moves a group task into the mover’s personal space and between groups; the creator stays', async () => {
    const inGroup = await moveTask(alice, task, TEAM_A)
    const toBob = await moveTask(bob, inGroup, null)
    expect(toBob).toMatchObject({ userId: ALICE, spaceId: BOB, groupId: null })
    expect(moves.at(-1)).toMatchObject({ from: { kind: 'group', id: TEAM_A }, to: { kind: 'user', id: BOB }, actorId: BOB })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: BOB, groupId: null })
    const back = await moveTask(bob, toBob, 'team-a')
    const across = await moveTask(alice, back, 'team-b')
    expect(across).toMatchObject({ spaceId: TEAM_B, groupId: TEAM_B })
    expect(moves.at(-1)).toMatchObject({ from: { kind: 'group', id: TEAM_A }, to: { kind: 'group', id: TEAM_B } })
  })

  it('returns a task that is already in the target space unchanged', async () => {
    expect(await moveTask(alice, task, null)).toBe(task)
    expect(moves).toEqual([])
    expect(store.events.docs).toHaveLength(0)
  })

  it('answers 404 for a group the mover is not a member of (admins: any group)', async () => {
    expect(await code(moveTask(bob, task, 'team-b'))).toBe('notFound')
    expect(await reload()).toMatchObject({ spaceId: ALICE, moving: null })
    expect(await moveTask(principal(ADMIN, [], true), task, 'team-b')).toMatchObject({ spaceId: TEAM_B })
  })

  it('answers 409 alreadyExists when the name is taken in the target space, without touching the folder', async () => {
    await store.tasks.insertOne(newTaskDoc({ userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, name: 'echo', language: 'go', source: { kind: 'upload' } }))
    expect(await code(moveTask(alice, task, 'team-a'))).toBe('alreadyExists')
    expect(moves).toEqual([])
    expect(await reload()).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
  })

  it('rolls back when a folder of that name exists in the target workspace (409), and on a full workspace (413)', async () => {
    helper.fail = helperFailure('exists', 'alreadyExists')
    const error = await moveTask(alice, task, 'team-a').catch((caught: unknown) => caught as { code: string; message: string })
    expect(error).toMatchObject({ code: 'alreadyExists', message: 'a folder named echo already exists in the target workspace' })
    expect(await reload()).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: ALICE, groupId: null })

    helper.fail = helperFailure('workspaceFull', 'payloadTooLarge')
    expect(await code(moveTask(alice, task, 'team-a'))).toBe('payloadTooLarge')
    expect(await reload()).toMatchObject({ spaceId: ALICE, moving: null })
    expect(store.events.docs).toHaveLength(0)
  })

  it('rolls back when the folder is a symlink (422) or no helper slot of the mover was free (429)', async () => {
    helper.fail = helperFailure('invalidPath', 'invalidPath')
    expect(await code(moveTask(alice, task, 'team-a'))).toBe('invalidPath')
    expect(await reload()).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    helper.fail = () => new ApiError('tooManyRequests', 'busy')
    expect(await code(moveTask(alice, task, 'team-a'))).toBe('tooManyRequests')
    expect(await reload()).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
  })

  it('keeps the marker after a helper failure whose outcome is unknown, and the tasks GC finishes the move', async () => {
    const unknown: [() => Error, string][] = [
      [helperFailure('internal', 'internal'), 'internal'], // a helper without result, a crash
      [() => new ApiError('internal', 'workspace move timed out'), 'internal'],
      [() => new ApiError('unavailable', 'the Docker daemon is not reachable'), 'unavailable'],
    ]
    for (const [failure, expected] of unknown) {
      await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: ALICE, groupId: null, moving: null } })
      helper.fail = failure
      expect(await code(moveTask(alice, await reload(), 'team-a'))).toBe(expected)
      // the folder may already be in the target workspace: the document stays there, marked, and nothing cascaded yet
      expect(await reload()).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A, moving: { from: { spaceId: ALICE }, to: { spaceId: TEAM_A } } })
      expect(store.revisions.docs[0]).toMatchObject({ spaceId: ALICE, groupId: null })
      expect(store.events.docs).toHaveLength(0)
      expect(await code(moveTask(alice, await reload(), null))).toBe('invalidState')
    }
    helper.fail = null
    expect(await recoverTaskMove(await reload(), useLogger('test'))).toBe('completed')
    expect(await reload()).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A, moving: null })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A })
    expect(store.events.docs).toEqual([expect.objectContaining({ type: 'task.moved', data: expect.objectContaining({ by: null }) })])
  })

  it('makes the derived documents follow the task when the tasks GC took the marker over and rolled the move back', async () => {
    // The request waits long enough for its marker to count as stale; meanwhile the GC takes it over and rolls back.
    helper.during = async () => {
      const stale = await reload()
      helper.fail = helperFailure('exists', 'alreadyExists')
      expect(await recoverTaskMove(stale, useLogger('test'))).toBe('rolledBack')
      helper.fail = null
    }
    const moved = await moveTask(alice, task, 'team-a')
    expect(moved).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(await reload()).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    for (const collection of [store.revisions, store.testRuns, store.bundles]) {
      expect(collection.docs[0], collection.collectionName).toMatchObject({ spaceId: ALICE, groupId: null })
    }
    expect(store.jobs.docs.find((job) => job._id === 'j-rev')).toMatchObject({ spaceId: ALICE, groupId: null })
    expect(store.events.docs).toHaveLength(0)
  })

  it('moves the document of a task whose folder exists in neither workspace', async () => {
    helper.fail = helperFailure('notFound', 'notFound')
    expect(await moveTask(alice, task, 'team-a')).toMatchObject({ spaceId: TEAM_A, moving: null })
  })

  it('rolls back a move into a group that is being deleted meanwhile (404)', async () => {
    const findOne = store.groups.findOne.bind(store.groups)
    let reads = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      reads += 1
      if (reads > 1) await store.groups.updateOne({ _id: TEAM_A }, { $set: { deletingAt: new Date() } })
      return findOne(filter, options)
    })
    expect(await code(moveTask(alice, task, 'team-a'))).toBe('notFound')
    expect(moves).toEqual([])
    expect(await reload()).toMatchObject({ spaceId: ALICE, moving: null })
  })

  it('refuses tasks being moved or deleted', async () => {
    const marker = { from: { spaceId: ALICE, groupId: null }, to: { spaceId: TEAM_B, groupId: TEAM_B }, at: new Date() }
    await store.tasks.updateOne({ _id: task._id }, { $set: { moving: marker } })
    expect(await code(moveTask(alice, await reload(), 'team-a'))).toBe('invalidState')
    // A concurrent move set the marker after the task was resolved.
    await store.tasks.updateOne({ _id: task._id }, { $set: { moving: null } })
    const stale = await reload()
    await store.tasks.updateOne({ _id: task._id }, { $set: { moving: marker } })
    expect(await code(moveTask(alice, stale, 'team-a'))).toBe('invalidState')
    await store.tasks.updateOne({ _id: task._id }, { $set: { moving: null, deletingAt: new Date() } })
    expect(await code(moveTask(alice, stale, 'team-a'))).toBe('notFound')
    expect(moves).toEqual([])
  })

  it('refuses a second move into the target of a move in flight (the task already carries that space)', async () => {
    const marker = { from: { spaceId: ALICE, groupId: null }, to: { spaceId: TEAM_A, groupId: TEAM_A }, at: new Date() }
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: TEAM_A, groupId: TEAM_A, moving: marker } })
    await expect(moveTask(alice, await reload(), 'team-a')).rejects.toMatchObject({
      code: 'invalidState',
      details: { state: 'moving', allowed: ['idle'] },
    })
    expect(moves).toEqual([])
    expect(await reload()).toMatchObject({ spaceId: TEAM_A, moving: { at: marker.at } })
  })
})

describe('recoverTaskMove', () => {
  const log = useLogger('test')
  const marked = async () => {
    const marker = { from: { spaceId: ALICE, groupId: null }, to: { spaceId: TEAM_A, groupId: TEAM_A }, at: new Date(Date.now() - 3_600_000) }
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: TEAM_A, groupId: TEAM_A, moving: marker } })
    return reload()
  }

  it('finishes a move whose request died after the document update (the folder move is repeated)', async () => {
    expect(await recoverTaskMove(await marked(), log)).toBe('completed')
    expect(moves).toEqual([{ from: { kind: 'user', id: ALICE }, to: { kind: 'group', id: TEAM_A }, folder: 'echo' }])
    expect(await reload()).toMatchObject({ spaceId: TEAM_A, moving: null })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: TEAM_A })
    expect(store.events.docs[0]).toMatchObject({ type: 'task.moved', spaceId: TEAM_A, data: { by: null } })
  })

  it('finishes a move whose folder already moved (the helper answers moved: false)', async () => {
    helper.fail = null
    expect(await recoverTaskMove(await marked(), log)).toBe('completed')
    expect(await reload()).toMatchObject({ spaceId: TEAM_A, moving: null })
  })

  it('rolls back a move that cannot finish', async () => {
    helper.fail = helperFailure('exists', 'alreadyExists')
    expect(await recoverTaskMove(await marked(), log)).toBe('rolledBack')
    expect(await reload()).toMatchObject({ spaceId: ALICE, groupId: null, moving: null })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: ALICE, groupId: null })
  })

  it('leaves the marker for a later sweep when the helper failed for another reason', async () => {
    helper.fail = helperFailure('internal', 'internal')
    await expect(recoverTaskMove(await marked(), log)).rejects.toMatchObject({ code: 'internal' })
    expect((await reload()).moving).not.toBeNull()
  })

  it('does nothing for a marker that ended after the sweep read it (the request rolled back meanwhile)', async () => {
    const stale = await marked()
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: ALICE, groupId: null, moving: null } })
    expect(await recoverTaskMove(stale, log)).toBe('gone')
    expect(moves).toEqual([])
    expect(await reload()).toMatchObject({ spaceId: ALICE, moving: null })
    expect(store.revisions.docs[0]).toMatchObject({ spaceId: ALICE, groupId: null })
    expect(store.events.docs).toHaveLength(0)
  })

  it('takes the marker over, so a request that set it can no longer roll the move back', async () => {
    const stale = await marked()
    helper.during = async () => {
      const current = await reload()
      expect(current.moving!.at.getTime()).toBeGreaterThan(stale.moving!.at.getTime())
      // what the request's rollback would match
      expect(await store.tasks.findOne({ _id: task._id, 'moving.at': stale.moving!.at })).toBeNull()
    }
    expect(await recoverTaskMove(stale, log)).toBe('completed')
    expect(await reload()).toMatchObject({ spaceId: TEAM_A, moving: null })
  })

  it('treats a marker as stale only after every request could have ended', () => {
    expect(staleMoveMs({ helperTimeoutMs: 120_000 })).toBe(120_000 + 60_000 + 300_000)
  })
})

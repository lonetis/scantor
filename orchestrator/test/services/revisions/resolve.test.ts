import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc, RevisionDoc, TaskDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// Revision references in create bodies (docs/api.md §1.3, §1.4, §5.1 steps 2–3): only ready revisions of tasks in a
// space the caller can create in resolve: the caller's personal space and the caller's groups (admins: any group),
// never another user's personal space, also for admins. A task being deleted behaves as not found, also for a revision
// addressed by its id (docs/data-model.md §4.1), so no scan can start on what the taskDelete job is removing. The
// resolved revision carries the task's current space (the scan's default space).

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  groups: new FakeCollection<GroupDoc>('groups'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ tasks: store.tasks.asCollection(), revisions: store.revisions.asCollection(), groups: store.groups.asCollection() }),
}))

const { resolveRevisionRef } = await import('../../../server/services/revisions/resolve')
const { newTaskDoc } = await import('../../../server/services/tasks/store')
type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
const ADMIN = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a'
const GROUP_ID = '3e4f5a6b-7c8d-4e9f-8a0b-2c3d4e5f6a7b'
const REVISION_ID = '7d0a3c52-8f4e-4b55-9a51-3c1e2f6b8d90'
const GROUP_REVISION_ID = '8e1b4d63-9a5f-4c66-8b62-4d2f3a7c9e01'

function principal(id: string, groupIds: string[] = [], isAdmin = false): UserPrincipal {
  return { kind: 'user', user: { id }, isAdmin, groupIds } as unknown as UserPrincipal
}

const alice = principal(ALICE, [GROUP_ID])
const bob = principal(BOB)
const admin = principal(ADMIN, [], true)
let task: TaskDoc
let groupTask: TaskDoc

async function code(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? 'other'
  }
}

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  await store.groups.insertOne({ _id: GROUP_ID, name: 'team-a', memberIds: [ALICE], deletingAt: null } as unknown as GroupDoc)
  task = newTaskDoc({ userId: ALICE, spaceId: ALICE, groupId: null, name: 'echo', language: 'python', source: { kind: 'scaffold', template: 'single' } })
  groupTask = newTaskDoc({ userId: ALICE, spaceId: GROUP_ID, groupId: GROUP_ID, name: 'echo', language: 'python', source: { kind: 'upload' } })
  await store.tasks.insertMany([task, groupTask])
  await store.revisions.insertMany([
    { _id: REVISION_ID, taskId: task._id, userId: ALICE, spaceId: ALICE, groupId: null, taskName: 'echo', number: 1, state: 'ready' },
    { _id: GROUP_REVISION_ID, taskId: groupTask._id, userId: ALICE, spaceId: GROUP_ID, groupId: GROUP_ID, taskName: 'echo', number: 1, state: 'ready' },
  ] as unknown as RevisionDoc[])
})

describe('resolveRevisionRef', () => {
  it('resolves a ready revision of the personal space by id, by number and as latest', async () => {
    for (const ref of [REVISION_ID, 'echo@1', 'echo@latest', 'echo']) {
      expect(await resolveRevisionRef(alice, ref)).toMatchObject({ _id: REVISION_ID, spaceId: ALICE, groupId: null })
    }
  })

  it('resolves a group revision for a member by qualified name and by id, in the group space', async () => {
    for (const ref of [GROUP_REVISION_ID, 'team-a/echo@1', 'team-a/echo@latest', 'team-a/echo']) {
      expect(await resolveRevisionRef(alice, ref)).toMatchObject({ _id: GROUP_REVISION_ID, spaceId: GROUP_ID, groupId: GROUP_ID })
    }
  })

  it('never resolves revisions outside the caller’s spaces', async () => {
    for (const ref of [REVISION_ID, GROUP_REVISION_ID, 'team-a/echo@1', `${task._id}@1`]) expect(await code(resolveRevisionRef(bob, ref)), ref).toBe('notFound')
  })

  it('lets admins reference any group’s revisions but never another user’s personal revision', async () => {
    expect(await resolveRevisionRef(admin, GROUP_REVISION_ID)).toMatchObject({ _id: GROUP_REVISION_ID, groupId: GROUP_ID })
    expect(await resolveRevisionRef(admin, 'team-a/echo@1')).toMatchObject({ _id: GROUP_REVISION_ID })
    expect(await code(resolveRevisionRef(admin, REVISION_ID))).toBe('notFound')
    expect(await code(resolveRevisionRef(admin, `${task._id}@1`))).toBe('notFound')
    await store.groups.updateOne({ _id: GROUP_ID }, { $set: { deletingAt: new Date() } })
    expect(await code(resolveRevisionRef(admin, GROUP_REVISION_ID))).toBe('notFound')
  })

  it('carries the task’s current space while a move of the task is still cascading', async () => {
    await store.tasks.updateOne({ _id: task._id }, { $set: { spaceId: GROUP_ID, groupId: GROUP_ID, name: 'moved' } })
    expect(await resolveRevisionRef(alice, `${task._id}@1`)).toMatchObject({ _id: REVISION_ID, spaceId: GROUP_ID, groupId: GROUP_ID })
  })

  it('treats every revision of a task being deleted as not found, also by id', async () => {
    await store.tasks.updateOne({ _id: task._id }, { $set: { deletingAt: new Date() } })
    for (const ref of [REVISION_ID, 'echo@1', 'echo@latest']) expect(await code(resolveRevisionRef(alice, ref))).toBe('notFound')
  })

  it('answers revisionNotReady for an unfinished revision and for @latest without a ready one', async () => {
    await store.revisions.updateOne({ _id: REVISION_ID }, { $set: { state: 'building' } })
    expect(await code(resolveRevisionRef(alice, REVISION_ID))).toBe('revisionNotReady')
    await store.revisions.updateOne({ _id: GROUP_REVISION_ID }, { $set: { state: 'building' } })
    await store.tasks.updateOne(
      { _id: groupTask._id },
      { $set: { latestRevision: { id: GROUP_REVISION_ID, number: 1, state: 'building', packSha256: 'a', createdAt: new Date() } } },
    )
    expect(await code(resolveRevisionRef(alice, 'team-a/echo@latest'))).toBe('revisionNotReady')
    // A non-member learns nothing about the group's task.
    expect(await code(resolveRevisionRef(bob, 'team-a/echo@latest'))).toBe('notFound')
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthUserDoc, CredentialDoc, EventDoc, GroupDoc, JobDoc, ScanDoc, ScriptDoc, TaskDoc, UploadDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import type { JobContext } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import type { UserPrincipal } from '../../../server/utils/principal'
import type { UserPurgeContext } from '../../../server/utils/user-purge'
import { FakeCollection } from '../../helpers/fake-collection'

// Groups (docs/api.md §4 groups, docs/auth.md §6.5, docs/data-model.md §4.22): admins create groups with unique names,
// add and remove members within the limits (a removal runs the membership hooks), a group that holds resources is
// not deleted (409 groupInUse with counts), and the groupDelete job stops the members' editors, purges the workspace,
// drops the space's history and removes the group. The space fields of every representation come from refs.ts.

const store = {
  groups: new FakeCollection<GroupDoc>('groups', [{ keys: ['name'] }]),
  authUsers: new FakeCollection<AuthUserDoc>('user'),
  jobs: new FakeCollection<JobDoc>('jobs', [{ keys: ['kind', 'subject.id'], partialFilter: { active: true } }]),
  events: new FakeCollection<EventDoc>('events'),
  tasks: new FakeCollection<TaskDoc>('tasks'),
  scripts: new FakeCollection<ScriptDoc>('scripts'),
  scans: new FakeCollection<ScanDoc>('scans'),
  uploads: new FakeCollection<UploadDoc>('uploads'),
  credentials: new FakeCollection<CredentialDoc>('credentials'),
}
const purged: string[] = []

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => ({ userMaxWorkers: 7 }) }))
vi.mock('../../../server/services/helpers/ops', () => ({
  purgeGroupDirs: async (groupId: string) => {
    purged.push(groupId)
    return { removed: [`groups/${groupId}`] }
  },
}))

const groupsService = await import('../../../server/services/groups')
const { groupDeleteJobKind, GROUP_DELETE_PHASES } = await import('../../../server/services/groups/delete')
const { loadGroupRefs, spaceFieldsOf } = await import('../../../server/services/groups/refs')
const groupsUtils = await import('../../../server/utils/groups')
const { FatalJobError } = await import('../../../server/utils/jobs')
const { ApiError } = await import('../../../server/utils/errors')
const { resolveGroup } = await import('../../../server/utils/authz')

const ADMIN = '2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33'
const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1c7a7a1f-4d1f-4b7f-8a1f-6e2a9c1b8d22'
const CAROL = '3e9c9c3b-6f3b-4d9b-8c3b-8a4c1e3d0f44'
const GHOST = '4f0d0d4c-7a4c-4e0c-9d4c-9b5d2f4e1a55'

function principal(id: string, groupIds: string[], isAdmin = false): UserPrincipal {
  return { kind: 'user', via: 'session', user: { id, email: `${id}@x`, name: id, role: isAdmin ? 'admin' : 'user' }, isAdmin, groupIds }
}
const admin = principal(ADMIN, [], true)

async function expectCode(promise: Promise<unknown>, code: string): Promise<InstanceType<typeof ApiError>> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(ApiError)
  expect((error as InstanceType<typeof ApiError>).code).toBe(code)
  return error as InstanceType<typeof ApiError>
}

const hookCalls: string[] = []
let failingHook: string | null = null

function context(job: JobDoc) {
  const cursors: string[] = []
  const ctx: JobContext = {
    job,
    log: useLogger('test'),
    config: {} as Config,
    signal: new AbortController().signal,
    saveCursor: async (cursor) => {
      cursors.push(String(cursor.phase))
    },
    setProgress: async () => undefined,
  }
  return { ctx, cursors }
}

beforeEach(async () => {
  for (const collection of Object.values(store)) {
    collection.docs.splice(0)
    collection.filters.splice(0)
  }
  purged.length = 0
  hookCalls.length = 0
  failingHook = null
  groupsUtils.resetGroupMembershipHooks()
  for (const name of ['editor', 'audit']) {
    groupsUtils.registerGroupMembershipHook({
      name,
      order: name === 'editor' ? 50 : 60,
      async run(userId, groupId, change) {
        hookCalls.push(`${name}:${change}:${userId}:${groupId}`)
        if (failingHook === name) throw new Error(`${name} failed`)
      },
    })
  }
  for (const [id, name] of [
    [ADMIN, 'Admin'],
    [ALICE, 'Alice'],
    [BOB, 'Bob'],
    [CAROL, 'Carol'],
  ] as const) {
    await store.authUsers.insertOne({ _id: id, name, email: `${name.toLowerCase()}@example.org` } as AuthUserDoc)
  }
})

afterEach(() => {
  groupsUtils.resetGroupMembershipHooks()
  vi.restoreAllMocks()
})

/** Runs `concurrently` right before the next membership write of the groups collection (a racing request). */
function beforeNextAdd(concurrently: () => Promise<unknown>) {
  const original = store.groups.findOneAndUpdate.bind(store.groups)
  vi.spyOn(store.groups, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
    await concurrently()
    return original(...args)
  })
}

/** Puts `userId` into `count` further groups directly. */
async function joinGroups(userId: string, count: number, prefix = 'g') {
  for (let index = 0; index < count; index++) {
    await store.groups.insertOne({
      _id: `${prefix}${index}`,
      name: `${prefix}${index}`,
      memberIds: [userId],
      deletingAt: null,
      createdAt: new Date(),
    } as GroupDoc)
  }
}

async function createTeam(name = 'team-a', memberIds = [ALICE, CAROL]) {
  return groupsService.createGroup(admin, { name, memberIds, canRunPrivileged: false })
}

describe('createGroup', () => {
  it('creates a group with deduplicated members, the deployment worker cap and its creator', async () => {
    const group = await groupsService.createGroup(admin, {
      name: 'team-a',
      description: 'A team',
      memberIds: [ALICE, ALICE.toUpperCase(), CAROL],
      canRunPrivileged: true,
    })
    expect(group).toMatchObject({ name: 'team-a', description: 'A team', memberCount: 2, canRunPrivileged: true, maxWorkers: 7, deleting: false })
    expect(group.members).toEqual([
      { id: ALICE, name: 'Alice', email: 'alice@example.org' },
      { id: CAROL, name: 'Carol', email: 'carol@example.org' },
    ])
    expect(group.usage).toEqual({ tasks: 0, scripts: 0, scans: 0, uploads: 0, credentials: 0 })
    expect(store.groups.docs[0]).toMatchObject({ memberIds: [ALICE, CAROL], createdBy: ADMIN, deletingAt: null })
  })

  it('refuses a taken name, unknown members and members being deleted', async () => {
    await createTeam()
    await expectCode(createTeam('team-a', []), 'alreadyExists')
    await expectCode(createTeam('team-b', [ALICE, GHOST]), 'notFound')
    await store.jobs.insertOne({ _id: 'purge', kind: 'userPurge', subject: { kind: 'user', id: BOB }, active: true } as JobDoc)
    await expectCode(createTeam('team-b', [BOB]), 'invalidState')
    expect(store.groups.docs).toHaveLength(1)
  })

  it('keeps a user within USER_MAX_GROUPS', async () => {
    await joinGroups(BOB, groupsUtils.USER_MAX_GROUPS)
    await expectCode(createTeam('team-b', [BOB]), 'invalidState')
  })

  it('deletes the new group again when a member passed USER_MAX_GROUPS concurrently', async () => {
    await joinGroups(BOB, groupsUtils.USER_MAX_GROUPS - 1)
    const original = store.groups.insertOne.bind(store.groups)
    vi.spyOn(store.groups, 'insertOne').mockImplementationOnce(async (doc) => {
      // another request adds Bob to his 100th group between the check and the insert
      await original({ _id: 'late', name: 'late', memberIds: [BOB], deletingAt: null, createdAt: new Date() } as GroupDoc)
      return original(doc)
    })
    const error = await expectCode(createTeam('team-b', [ALICE, BOB]), 'invalidState')
    expect(error.data?.details).toEqual({ limit: groupsUtils.USER_MAX_GROUPS })
    expect(store.groups.docs.find((group) => group.name === 'team-b')).toBeUndefined()
    expect(store.groups.docs.filter((group) => (group.memberIds as string[]).includes(BOB))).toHaveLength(groupsUtils.USER_MAX_GROUPS)
  })
})

describe('reading groups', () => {
  it('lists a member’s live groups only, and every group (deleting ones marked) for admins', async () => {
    const a = await createTeam('team-a', [ALICE])
    const b = await createTeam('team-b', [BOB])
    const c = await createTeam('team-c', [ALICE])
    // distinct creation times: lists are newest first
    for (const [index, group] of [a, b, c].entries()) await store.groups.updateOne({ _id: group.id }, { $set: { createdAt: new Date(1_000 + index) } })
    await store.groups.updateOne({ _id: c.id }, { $set: { deletingAt: new Date() } })
    const alice = principal(ALICE, [a.id])
    expect((await groupsService.listApiGroups(alice, {})).items.map((group) => group.name)).toEqual(['team-a'])
    const all = await groupsService.listApiGroups(admin, {})
    expect(all.items.map((group) => [group.name, group.deleting])).toEqual([
      ['team-c', true],
      ['team-b', false],
      ['team-a', false],
    ])
    // summaries never carry member identities
    expect(Object.keys(all.items[0]!).sort()).toEqual(['createdAt', 'deleting', 'description', 'id', 'memberCount', 'name'])
    expect((await groupsService.listApiGroups(admin, { userId: BOB })).items.map((group) => group.id)).toEqual([b.id])
    expect((await groupsService.listApiGroups(admin, { q: 'team-b' })).items.map((group) => group.id)).toEqual([b.id])
    expect((await groupsService.listApiGroups(alice, { userId: ALICE })).items).toHaveLength(1)
    expect((await groupsService.listApiGroups(alice, { userId: ALICE.toUpperCase() })).items).toHaveLength(1)
    expect((await groupsService.listApiGroups(admin, { userId: BOB.toUpperCase() })).items.map((group) => group.id)).toEqual([b.id])
    await expectCode(groupsService.listApiGroups(alice, { userId: BOB }), 'adminRequired')
  })

  it('shows members without emails and without usage to members; 404 to everyone else', async () => {
    const team = await createTeam()
    const group = await groupsService.getApiGroup(principal(ALICE, [team.id]), 'team-a')
    expect(group.members).toEqual([
      { id: ALICE, name: 'Alice' },
      { id: CAROL, name: 'Carol' },
    ])
    expect(group.usage).toBeUndefined()
    await expectCode(groupsService.getApiGroup(principal(BOB, []), 'team-a'), 'notFound')
    expect((await groupsService.getApiGroup(admin, team.id)).members[0]).toEqual({ id: ALICE, name: 'Alice', email: 'alice@example.org' })
  })

  it('lists a user’s live groups by name for the account', async () => {
    await createTeam('team-b', [ALICE])
    const a = await createTeam('team-a', [ALICE])
    await createTeam('team-c', [BOB])
    expect((await groupsService.groupRefsOfUser(ALICE)).map((ref) => ref.name)).toEqual(['team-a', 'team-b'])
    await store.groups.updateOne({ _id: a.id }, { $set: { deletingAt: new Date() } })
    expect((await groupsService.groupRefsOfUser(ALICE)).map((ref) => ref.name)).toEqual(['team-b'])
  })

  it('updates description, privileged flag and worker cap, never the name', async () => {
    await createTeam()
    // the route resolves the group before it reads the body
    const updated = await groupsService.updateGroup(admin, await resolveGroup(admin, 'team-a'), { description: null, canRunPrivileged: true, maxWorkers: 3 })
    expect(updated).toMatchObject({ name: 'team-a', description: null, canRunPrivileged: true, maxWorkers: 3 })
  })
})

describe('members', () => {
  it('adds members idempotently', async () => {
    await createTeam('team-a', [ALICE])
    expect((await groupsService.addGroupMember(admin, 'team-a', BOB)).members.map((member) => member.id)).toEqual([ALICE, BOB])
    expect((await groupsService.addGroupMember(admin, 'team-a', BOB.toUpperCase())).memberCount).toBe(2)
    expect(store.groups.docs[0]!.memberIds).toEqual([ALICE, BOB])
  })

  it('refuses unknown users and groups (404), users being deleted and full groups or users (409)', async () => {
    await createTeam('team-a', [ALICE])
    await expectCode(groupsService.addGroupMember(admin, 'team-a', GHOST), 'notFound')
    await expectCode(groupsService.addGroupMember(admin, 'team-x', BOB), 'notFound')
    await store.jobs.insertOne({ _id: 'purge', kind: 'userPurge', subject: { kind: 'user', id: BOB }, active: true } as JobDoc)
    await expectCode(groupsService.addGroupMember(admin, 'team-a', BOB), 'invalidState')

    const full = Array.from({ length: groupsUtils.GROUP_MAX_MEMBERS }, (_, index) => `m${index}`)
    await store.groups.updateOne({ name: 'team-a' }, { $set: { memberIds: full } })
    const error = await expectCode(groupsService.addGroupMember(admin, 'team-a', CAROL), 'invalidState')
    expect(error.data?.details).toEqual({ limit: groupsUtils.GROUP_MAX_MEMBERS })
    expect(store.groups.docs[0]!.memberIds).toHaveLength(groupsUtils.GROUP_MAX_MEMBERS)

    for (let index = 0; index < groupsUtils.USER_MAX_GROUPS; index++) {
      await store.groups.insertOne({ _id: `g${index}`, name: `g${index}`, memberIds: [CAROL], deletingAt: null, createdAt: new Date() } as GroupDoc)
    }
    await createTeam('team-b', [])
    await expectCode(groupsService.addGroupMember(admin, 'team-b', CAROL), 'invalidState')
  })

  it('rolls an add back when concurrent adds took the user past USER_MAX_GROUPS', async () => {
    const team = await createTeam('team-a', [ALICE])
    await joinGroups(BOB, groupsUtils.USER_MAX_GROUPS - 1)
    beforeNextAdd(() => joinGroups(BOB, 1, 'late'))
    const error = await expectCode(groupsService.addGroupMember(admin, 'team-a', BOB), 'invalidState')
    expect(error.data?.details).toEqual({ limit: groupsUtils.USER_MAX_GROUPS })
    expect(store.groups.docs.find((group) => group._id === team.id)!.memberIds).toEqual([ALICE])
    // the rollback is a removal: the hooks ran
    expect(hookCalls).toEqual([`editor:removed:${BOB}:${team.id}`, `audit:removed:${BOB}:${team.id}`])
    // at the limit itself, an add succeeds
    store.groups.docs.splice(
      store.groups.docs.findIndex((group) => group._id === 'late0'),
      1,
    )
    expect((await groupsService.addGroupMember(admin, 'team-a', BOB)).memberCount).toBe(2)
  })

  it('rolls an add back when the user’s deletion started or finished meanwhile (the add-after-purge race)', async () => {
    const team = await createTeam('team-a', [ALICE])
    beforeNextAdd(() => store.jobs.insertOne({ _id: 'purge', kind: 'userPurge', subject: { kind: 'user', id: BOB }, active: true } as JobDoc))
    await expectCode(groupsService.addGroupMember(admin, 'team-a', BOB), 'invalidState')
    expect(store.groups.docs.find((group) => group._id === team.id)!.memberIds).toEqual([ALICE])

    store.jobs.docs.splice(0)
    beforeNextAdd(() => store.authUsers.deleteOne({ _id: BOB }))
    await expectCode(groupsService.addGroupMember(admin, 'team-a', BOB), 'notFound')
    expect(store.groups.docs.find((group) => group._id === team.id)!.memberIds).toEqual([ALICE])
  })

  it('answers a concurrent add of the same user idempotently', async () => {
    const team = await createTeam('team-a', [ALICE])
    beforeNextAdd(() => store.groups.updateOne({ _id: team.id }, { $addToSet: { memberIds: BOB } }))
    expect((await groupsService.addGroupMember(admin, 'team-a', BOB)).members.map((member) => member.id)).toEqual([ALICE, BOB])
    expect(store.groups.docs.find((group) => group._id === team.id)!.memberIds).toEqual([ALICE, BOB])
  })

  it('removes a member and runs every membership hook, also after a failed one', async () => {
    const team = await createTeam()
    await groupsService.removeGroupMember(admin, 'team-a', ALICE)
    expect(store.groups.docs[0]!.memberIds).toEqual([CAROL])
    expect(hookCalls).toEqual([`editor:removed:${ALICE}:${team.id}`, `audit:removed:${ALICE}:${team.id}`])

    hookCalls.length = 0
    failingHook = 'editor'
    await expect(groupsService.removeGroupMember(admin, 'team-a', CAROL)).rejects.toBeInstanceOf(groupsUtils.GroupMembershipHooksError)
    expect(hookCalls).toEqual([`editor:removed:${CAROL}:${team.id}`, `audit:removed:${CAROL}:${team.id}`])
    expect(store.groups.docs[0]!.memberIds).toEqual([])
    // repeating the removal retries the hooks
    failingHook = null
    hookCalls.length = 0
    await groupsService.removeGroupMember(admin, 'team-a', CAROL)
    expect(hookCalls).toHaveLength(2)
  })

  it('takes a deleted user out of every group (user purge step 5)', async () => {
    await createTeam('team-a', [ALICE, BOB])
    await createTeam('team-b', [BOB])
    const [step] = groupsService.groupPurgeSteps
    expect(step).toMatchObject({ name: 'group-memberships', order: 5 })
    await step!.run({ userId: BOB } as UserPurgeContext)
    expect(store.groups.docs.map((group) => group.memberIds)).toEqual([[ALICE], []])
  })
})

describe('deleteGroup', () => {
  async function fill(groupId: string) {
    await store.tasks.insertOne({ _id: 't1', spaceId: groupId, groupId, name: 'echo', deletingAt: new Date() } as TaskDoc)
    // a task moving out still has its folder in the group workspace
    await store.tasks.insertOne({
      _id: 't2',
      spaceId: ALICE,
      groupId: null,
      name: 'other',
      moving: { from: { spaceId: groupId, groupId }, to: { spaceId: ALICE, groupId: null }, at: new Date() },
    } as TaskDoc)
    await store.scans.insertOne({ _id: 's1', spaceId: groupId, groupId, state: 'deleting' } as ScanDoc)
    await store.scans.insertOne({ _id: 's2', spaceId: groupId, groupId, state: 'deleted' } as ScanDoc)
    await store.uploads.insertOne({ _id: 'u1', spaceId: groupId, groupId } as UploadDoc)
  }

  it('answers 409 groupInUse with the counts while the space holds resources and leaves the group visible', async () => {
    const team = await createTeam()
    await fill(team.id)
    const groupWrites = vi.spyOn(store.groups, 'updateOne')
    const error = await expectCode(groupsService.requestGroupDeletion(admin, 'team-a'), 'groupInUse')
    expect(error.data?.details).toEqual({ tasks: 2, scripts: 0, scans: 1, uploads: 1, credentials: 0 })
    expect(error.message).toBe('the group still holds 2 tasks, 1 scan, 1 upload; move or delete them first')
    // never marked, not even while counting: its members, script runs, builds and editors keep working
    expect(groupWrites).not.toHaveBeenCalled()
    expect(store.groups.docs[0]!.deletingAt).toBeNull()
    expect(store.jobs.docs).toEqual([])
    expect((await groupsService.getApiGroup(admin, 'team-a')).usage).toEqual({ tasks: 2, scripts: 0, scans: 1, uploads: 1, credentials: 0 })
  })

  it('counts again under the mark: a resource created while the group was marked refuses the deletion and clears the mark', async () => {
    const team = await createTeam()
    const original = store.groups.updateOne.bind(store.groups)
    vi.spyOn(store.groups, 'updateOne').mockImplementationOnce(async (filter, update) => {
      // a concurrent upload lands after the first count, before the mark
      await store.uploads.insertOne({ _id: 'u1', spaceId: team.id, groupId: team.id } as UploadDoc)
      return original(filter, update)
    })
    const error = await expectCode(groupsService.requestGroupDeletion(admin, team.id), 'groupInUse')
    expect(error.data?.details).toMatchObject({ uploads: 1 })
    expect(store.groups.docs[0]!.deletingAt).toBeNull()
    expect(store.jobs.docs).toEqual([])
  })

  it('hides an empty group at once from everyone but admins and creates the groupDelete job in the group space', async () => {
    const team = await createTeam()
    const job = await groupsService.requestGroupDeletion(admin, team.id)
    expect(job).toMatchObject({ kind: 'groupDelete', state: 'queued' })
    expect(store.jobs.docs[0]).toMatchObject({
      kind: 'groupDelete',
      userId: ADMIN,
      spaceId: team.id,
      groupId: team.id,
      subject: { kind: 'group', id: team.id },
    })
    expect(store.groups.docs[0]!.deletingAt).toBeInstanceOf(Date)
    await expectCode(groupsService.getApiGroup(principal(ALICE, [team.id]), 'team-a'), 'notFound')
    // admins follow the deletion; repeating it answers with the same job
    expect(await groupsService.getApiGroup(admin, 'team-a')).toMatchObject({ id: team.id, deleting: true })
    expect(await groupsService.requestGroupDeletion(admin, 'team-a')).toEqual(job)
    expect(store.jobs.docs).toHaveLength(1)
    // nothing else reaches it, also for admins
    await expectCode(resolveGroup(admin, 'team-a'), 'notFound')
    // an update that resolved the group before the mark changes nothing
    await expectCode(groupsService.updateGroup(admin, store.groups.docs[0] as unknown as GroupDoc, { description: 'x' }), 'notFound')
    expect(store.groups.docs[0]!.description).toBeNull()
    await expectCode(groupsService.addGroupMember(admin, 'team-a', BOB), 'notFound')
  })

  it('clears the mark again when the count fails, and when the job cannot be created', async () => {
    const team = await createTeam()
    // the first count fails before anything is marked
    const groupWrites = vi.spyOn(store.groups, 'updateOne')
    vi.spyOn(store.scans, 'countDocuments').mockRejectedValueOnce(new Error('election'))
    await expect(groupsService.requestGroupDeletion(admin, team.id)).rejects.toThrow('election')
    expect(groupWrites).not.toHaveBeenCalled()
    expect(store.groups.docs[0]!.deletingAt).toBeNull()
    groupWrites.mockRestore()

    // the count under the mark fails
    vi.spyOn(store.scans, 'countDocuments').mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('failover'))
    await expect(groupsService.requestGroupDeletion(admin, team.id)).rejects.toThrow('failover')
    expect(store.groups.docs[0]!.deletingAt).toBeNull()

    vi.spyOn(store.jobs, 'insertOne').mockRejectedValueOnce(new Error('write failed'))
    await expect(groupsService.requestGroupDeletion(admin, team.id)).rejects.toThrow('write failed')
    expect(store.groups.docs[0]!.deletingAt).toBeNull()
    expect(store.jobs.docs).toEqual([])
    expect((await groupsService.getApiGroup(principal(ALICE, [team.id]), 'team-a')).id).toBe(team.id)
  })

  it('lets an admin resume a group that stayed marked without a job (the request that marked it died)', async () => {
    const team = await createTeam()
    const stuck = new Date(1_000)
    await store.groups.updateOne({ _id: team.id }, { $set: { deletingAt: stuck } })
    expect(await groupsService.getApiGroup(admin, team.id)).toMatchObject({ deleting: true, usage: { tasks: 0 } })
    const job = await groupsService.requestGroupDeletion(admin, 'team-a')
    expect(job).toMatchObject({ kind: 'groupDelete', state: 'queued' })
    expect(store.jobs.docs[0]).toMatchObject({ subject: { kind: 'group', id: team.id }, spaceId: team.id })
    // the original mark stays
    expect(store.groups.docs[0]!.deletingAt).toEqual(stuck)
  })

  it('makes a stuck group visible again when resuming finds resources', async () => {
    const team = await createTeam()
    await store.groups.updateOne({ _id: team.id }, { $set: { deletingAt: new Date(1_000) } })
    await store.uploads.insertOne({ _id: 'u1', spaceId: team.id, groupId: team.id } as UploadDoc)
    const error = await expectCode(groupsService.requestGroupDeletion(admin, 'team-a'), 'groupInUse')
    expect(error.data?.details).toMatchObject({ uploads: 1 })
    expect(store.groups.docs[0]!.deletingAt).toBeNull()
    expect(store.jobs.docs).toEqual([])
  })

  it('shares the mark with a concurrent deletion request instead of answering 404', async () => {
    const team = await createTeam()
    const concurrentMark = new Date(2_000)
    const original = store.groups.updateOne.bind(store.groups)
    vi.spyOn(store.groups, 'updateOne').mockImplementationOnce(async (filter, update) => {
      // the other request marks first
      await original({ _id: team.id }, { $set: { deletingAt: concurrentMark } })
      return original(filter, update)
    })
    const job = await groupsService.requestGroupDeletion(admin, team.id)
    expect(job).toMatchObject({ kind: 'groupDelete' })
    expect(store.groups.docs[0]!.deletingAt).toEqual(concurrentMark)
    // the other request's createJob gets the same job
    expect(await groupsService.requestGroupDeletion(admin, team.id)).toEqual(job)
  })

  it('runs the job: member hooks, workspace purge, history of the space, the group', async () => {
    const team = await createTeam()
    await groupsService.requestGroupDeletion(admin, team.id)
    await store.jobs.insertOne({
      _id: 'old',
      kind: 'export',
      spaceId: team.id,
      groupId: team.id,
      subject: { kind: 'export', id: 'x' },
      active: false,
    } as JobDoc)
    await store.jobs.insertOne({ _id: 'mine', kind: 'export', spaceId: ALICE, groupId: null, subject: { kind: 'export', id: 'y' }, active: false } as JobDoc)
    await store.events.insertOne({ _id: 'e1', spaceId: team.id, groupId: team.id, type: 'scan.moved' } as EventDoc)
    const job = store.jobs.docs.find((doc) => doc.kind === 'groupDelete') as unknown as JobDoc
    const { ctx, cursors } = context({ ...job, cursor: {} })
    await groupDeleteJobKind.handler(job, ctx)
    expect(cursors).toEqual([...GROUP_DELETE_PHASES])
    expect(hookCalls).toEqual([
      `editor:deleted:${ALICE}:${team.id}`,
      `audit:deleted:${ALICE}:${team.id}`,
      `editor:deleted:${CAROL}:${team.id}`,
      `audit:deleted:${CAROL}:${team.id}`,
    ])
    expect(purged).toEqual([team.id])
    expect(store.jobs.docs.map((doc) => doc._id).sort()).toEqual([job._id, 'mine'].sort())
    expect(store.events.docs).toEqual([])
    expect(store.groups.docs).toEqual([])
    // idempotent: a restarted job finds nothing left to do
    await groupDeleteJobKind.handler(job, context(job).ctx)
  })

  it('fails without touching anything when resources appeared, and the failure makes the group visible again', async () => {
    const team = await createTeam()
    await groupsService.requestGroupDeletion(admin, team.id)
    await store.credentials.insertOne({ _id: 'c1', spaceId: team.id, groupId: team.id } as CredentialDoc)
    const job = store.jobs.docs[0] as unknown as JobDoc
    await expect(groupDeleteJobKind.handler(job, context(job).ctx)).rejects.toBeInstanceOf(FatalJobError)
    expect(purged).toEqual([])
    expect(hookCalls).toEqual([])
    await groupDeleteJobKind.onFailed!(job, { code: 'groupInUse', message: '' }, { log: useLogger('test'), config: {} as Config })
    expect(store.groups.docs[0]!.deletingAt).toBeNull()
    expect((await groupsService.getApiGroup(admin, 'team-a')).id).toBe(team.id)
  })

  it('never deletes a group whose mark was cleared while the job ran', async () => {
    const team = await createTeam()
    await groupsService.requestGroupDeletion(admin, team.id)
    const job = store.jobs.docs[0] as unknown as JobDoc
    await groupsService.clearGroupDeletion(team.id)
    const marked = { ...store.groups.docs[0]!, deletingAt: new Date() } as GroupDoc
    vi.spyOn(store.groups, 'findOne').mockResolvedValueOnce(marked)
    await expect(groupDeleteJobKind.handler({ ...job, cursor: { phase: 'group' } }, context(job).ctx)).rejects.toBeInstanceOf(FatalJobError)
    expect(store.groups.docs).toHaveLength(1)
  })

  it('resumes at its saved phase and retries a failed member hook', async () => {
    const team = await createTeam()
    await groupsService.requestGroupDeletion(admin, team.id)
    const job = store.jobs.docs[0] as unknown as JobDoc
    failingHook = 'editor'
    await expect(groupDeleteJobKind.handler(job, context(job).ctx)).rejects.toThrow(/2 member/)
    // every member's hooks ran despite the failure
    expect(hookCalls).toHaveLength(4)
    expect(purged).toEqual([])
    failingHook = null
    await groupDeleteJobKind.handler({ ...job, cursor: { phase: 'workspace' } }, context(job).ctx)
    expect(purged).toEqual([team.id])
    expect(store.groups.docs).toEqual([])
  })
})

describe('space fields of representations', () => {
  it('resolves group names with one query and maps personal and group documents', async () => {
    const team = await createTeam()
    store.groups.filters.splice(0)
    const refs = await loadGroupRefs([team.id, null, team.id, undefined])
    expect(store.groups.filters).toEqual([{ _id: { $in: [team.id] } }])
    expect(spaceFieldsOf({ spaceId: team.id, groupId: team.id }, refs)).toEqual({ groupId: team.id, group: { id: team.id, name: 'team-a' }, ownerId: null })
    expect(spaceFieldsOf({ spaceId: ALICE, groupId: null }, refs)).toEqual({ groupId: null, group: null, ownerId: ALICE })
    expect((await loadGroupRefs([null])).size).toBe(0)
  })

  it('maps a document without space fields into its creator’s personal space, never to undefined', () => {
    const refs = new Map()
    expect(spaceFieldsOf({ userId: ALICE }, refs)).toEqual({ groupId: null, group: null, ownerId: ALICE })
    expect(spaceFieldsOf({ spaceId: ALICE }, refs)).toEqual({ groupId: null, group: null, ownerId: ALICE })
    expect(spaceFieldsOf({}, refs)).toEqual({ groupId: null, group: null, ownerId: null })
    // a group that vanished keeps its id
    expect(spaceFieldsOf({ spaceId: 'gone', groupId: 'gone' }, refs)).toEqual({ groupId: 'gone', group: null, ownerId: null })
  })
})

describe('memberships', () => {
  it('groupIdsOf reads the live groups of a user', async () => {
    const a = await createTeam('team-a', [ALICE])
    const b = await createTeam('team-b', [ALICE, BOB])
    expect((await groupsUtils.groupIdsOf(ALICE)).sort()).toEqual([a.id, b.id].sort())
    await store.groups.updateOne({ _id: b.id }, { $set: { deletingAt: new Date() } })
    expect(await groupsUtils.groupIdsOf(ALICE)).toEqual([a.id])
    expect(await groupsUtils.groupIdsOf(CAROL)).toEqual([])
  })

  it('isLiveGroup is false for a missing or deleting group (the re-check of creates and moves)', async () => {
    const team = await createTeam()
    expect(await groupsUtils.isLiveGroup(team.id)).toBe(true)
    await groupsService.requestGroupDeletion(admin, team.id)
    expect(await groupsUtils.isLiveGroup(team.id)).toBe(false)
    expect(await groupsUtils.isLiveGroup(GHOST)).toBe(false)
  })

  it('refuses a membership hook registered twice', () => {
    expect(() => groupsUtils.registerGroupMembershipHook({ name: 'editor', order: 1, run: async () => undefined })).toThrow(/twice/)
  })
})

import type { H3Event } from 'h3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc, RevisionDoc, ScanDoc, ScriptDoc, ScriptRunDoc, TaskDoc, UploadDoc } from '../../server/types/documents'
import { FakeCollection } from '../helpers/fake-collection'

// Ownership helpers (docs/auth.md §9) over spaces (docs/data-model.md §2.2): 401 → 404 → 403; a resource of a space
// the caller cannot access is 404; one query per load; a user accesses the personal space and the groups they are a
// member of (fresh memberships on the principal), admins every space; a bare name means the caller's personal space
// only, `<group>/<name>` a group's, and a group the caller cannot see answers like an unknown name; create references
// lie in the target space.

const store = {
  tasks: new FakeCollection<TaskDoc>('tasks'),
  revisions: new FakeCollection<RevisionDoc>('revisions'),
  scans: new FakeCollection<ScanDoc>('scans'),
  analyses: new FakeCollection('analyses'),
  scripts: new FakeCollection<ScriptDoc>('scripts'),
  scriptRuns: new FakeCollection<ScriptRunDoc>('scriptRuns'),
  uploads: new FakeCollection<UploadDoc>('uploads'),
  groups: new FakeCollection<GroupDoc>('groups'),
}

vi.mock('../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const {
  accessFilter,
  assertCurrentEpoch,
  loadOwned,
  loadOwnedAnalysis,
  loadOwnedScan,
  loadOwnedScriptRun,
  loadRunAnalysis,
  loadRunScan,
  loadScansForScriptRun,
  referenceFilter,
  requireAdmin,
  requireScriptRun,
  requireSession,
  requireUser,
  requireWorker,
  resolveGroup,
  resolveRevisionRef,
  resolveScript,
  resolveTargetSpace,
  resolveTask,
  spaceRef,
  spacesOf,
} = await import('../../server/utils/authz')
const { ApiError } = await import('../../server/utils/errors')
type UserPrincipal = import('../../server/utils/principal').UserPrincipal
type Principal = import('../../server/utils/principal').Principal
type ScriptRunPrincipal = import('../../server/utils/principal').ScriptRunPrincipal

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1c7a7a1f-4d1f-4b7f-8a1f-6e2a9c1b8d22'
const ADMIN = '2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33'
const CAROL = '3e9c9c3b-6f3b-4d9b-8c3b-8a4c1e3d0f44'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const TEAM_B = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'
const GONE_TEAM = 'c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f'
const ALICE_TASK = '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c'
const BOB_TASK = '8a4c3d2b-0e5f-4a7b-9c3d-2e4f6a8b0c1d'
const TEAM_TASK = '9b5d4e3c-1f6a-4b8c-8d4e-3f5a7b9c1d2f'
const ALICE_GONE_TASK = '9b5d4e3c-1f6a-4b8c-8d4e-3f5a7b9c1d2e'
const ALICE_REVISION_2 = 'd2e3f4a5-6b7c-4d8e-9f0a-1b2c3d4e5f6a'
const TEAM_REVISION = 'f4a5b6c7-8d9e-4f0a-9b1c-2d3e4f5a6b7c'
const ALICE_SCAN = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'
const ALICE_SCAN_2 = '6f2a1d3e-9b8c-4d4e-8f2a-3b4c5d6e7f80'
const ALICE_DELETING_SCAN = '7a3b2e4f-0c9d-4e5f-9a3b-4c5d6e7f8091'
const BOB_SCAN = '8b4c3f5a-1d0e-4f6a-8b4c-5d6e7f8091a2'
const TEAM_SCAN = '9c5d4a6b-2e1f-4a7b-9c5d-6e7f8091a2b3'
const ALICE_SCRIPT = '4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d'
const BOB_SCRIPT = '5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e'
const TEAM_SCRIPT = '7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0b'
const ALICE_RUN = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f'
const TEAM_RUN = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'
const ALICE_UPLOAD = '6e7f8091-a2b3-4c4d-8e5f-6a7b8c9d0e1f'
const TEAM_UPLOAD = '7f8091a2-b3c4-4d5e-9f6a-7b8c9d0e1f2a'

function user(id: string, groupIds: string[], overrides: Partial<UserPrincipal> = {}): UserPrincipal {
  return { kind: 'user', via: 'session', user: { id, email: `${id}@x`, name: id, role: 'user' }, isAdmin: false, groupIds, ...overrides }
}
const alice = user(ALICE, [TEAM_A])
const bob = user(BOB, [TEAM_B])
const admin = user(ADMIN, [], { isAdmin: true, user: { id: ADMIN, email: 'a@x', name: 'a', role: 'admin' } })

function eventWith(principal: Principal | null): H3Event {
  return { context: { principal } } as unknown as H3Event
}

async function expectCode(promise: Promise<unknown> | (() => unknown), code: string, message?: string): Promise<void> {
  try {
    await (typeof promise === 'function' ? promise() : promise)
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    expect((error as InstanceType<typeof ApiError>).code).toBe(code)
    if (message !== undefined) expect((error as Error).message).toBe(message)
    return
  }
  throw new Error(`expected ${code}`)
}

const personal = (userId: string) => ({ userId, spaceId: userId, groupId: null })
const inGroup = (groupId: string, userId: string) => ({ userId, spaceId: groupId, groupId })

function group(id: string, name: string, memberIds: string[], extra: Partial<GroupDoc> = {}): GroupDoc {
  return { _id: id, name, description: null, memberIds, canRunPrivileged: false, maxWorkers: 0, deletingAt: null, ...extra } as GroupDoc
}

beforeEach(() => {
  for (const collection of Object.values(store)) {
    collection.docs.splice(0)
    collection.filters.splice(0)
  }
  store.groups.docs.push(
    group(TEAM_A, 'team-a', [ALICE, CAROL]),
    group(TEAM_B, 'team-b', [BOB]),
    group(GONE_TEAM, 'gone-team', [ALICE], { deletingAt: new Date() }),
  )
  store.tasks.docs.push(
    { _id: ALICE_TASK, ...personal(ALICE), name: 'alpha', deletingAt: null } as TaskDoc,
    { _id: BOB_TASK, ...personal(BOB), name: 'alpha', deletingAt: null } as TaskDoc,
    // created by Carol, in team-a: every member uses it
    { _id: TEAM_TASK, ...inGroup(TEAM_A, CAROL), name: 'alpha', deletingAt: null } as TaskDoc,
    { _id: ALICE_GONE_TASK, ...personal(ALICE), name: 'gone', deletingAt: new Date() } as TaskDoc,
  )
  store.revisions.docs.push(
    { _id: 'c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f', taskId: ALICE_TASK, ...personal(ALICE), number: 1, state: 'ready' } as RevisionDoc,
    { _id: ALICE_REVISION_2, taskId: ALICE_TASK, ...personal(ALICE), number: 2, state: 'ready' } as RevisionDoc,
    { _id: 'e3f4a5b6-7c8d-4e9f-8a1b-2c3d4e5f6a7b', taskId: ALICE_TASK, ...personal(ALICE), number: 3, state: 'failed' } as RevisionDoc,
    { _id: TEAM_REVISION, taskId: TEAM_TASK, ...inGroup(TEAM_A, CAROL), number: 1, state: 'ready' } as RevisionDoc,
  )
  store.scans.docs.push(
    { _id: ALICE_SCAN, ...personal(ALICE), state: 'completed' } as ScanDoc,
    { _id: ALICE_SCAN_2, ...personal(ALICE), state: 'running' } as ScanDoc,
    { _id: ALICE_DELETING_SCAN, ...personal(ALICE), state: 'deleting' } as ScanDoc,
    { _id: BOB_SCAN, ...personal(BOB), state: 'completed' } as ScanDoc,
    { _id: TEAM_SCAN, ...inGroup(TEAM_A, CAROL), state: 'completed' } as ScanDoc,
  )
  store.analyses.docs.push({ _id: `${ALICE_SCAN}-7`, scanId: ALICE_SCAN, seq: 7 }, { _id: `${TEAM_SCAN}-1`, scanId: TEAM_SCAN, seq: 1 })
  store.scripts.docs.push(
    { _id: ALICE_SCRIPT, ...personal(ALICE), name: 'csp', deletingAt: null } as ScriptDoc,
    { _id: BOB_SCRIPT, ...personal(BOB), name: 'csp', deletingAt: null } as ScriptDoc,
    { _id: TEAM_SCRIPT, ...inGroup(TEAM_A, CAROL), name: 'csp', deletingAt: null } as ScriptDoc,
    { _id: '6c7d8e9f-0a1b-4c2d-9e3f-4a5b6c7d8e9f', ...personal(ALICE), name: 'gone', deletingAt: new Date() } as ScriptDoc,
  )
  store.scriptRuns.docs.push(
    { _id: ALICE_RUN, ...personal(ALICE), scriptId: ALICE_SCRIPT, scanIds: [ALICE_SCAN] } as ScriptRunDoc,
    // started by Alice, lives in the script's space
    { _id: TEAM_RUN, ...inGroup(TEAM_A, ALICE), scriptId: TEAM_SCRIPT, scanIds: [TEAM_SCAN] } as ScriptRunDoc,
  )
  store.uploads.docs.push({ _id: ALICE_UPLOAD, ...personal(ALICE) } as UploadDoc, { _id: TEAM_UPLOAD, ...inGroup(TEAM_A, ALICE) } as UploadDoc)
})

describe('principal helpers', () => {
  it('requireUser: 401 without a user principal; 403 for editor keys where forbidden', async () => {
    await expectCode(() => requireUser(eventWith(null)), 'unauthorized')
    await expectCode(() => requireUser(eventWith({ kind: 'setup' })), 'unauthorized')
    expect(requireUser(eventWith(alice))).toBe(alice)
    const editor = user(ALICE, [TEAM_A], { via: 'apiKey', apiKey: { id: 'k', configId: 'editor' } })
    expect(requireUser(eventWith(editor))).toBe(editor)
    await expectCode(() => requireUser(eventWith(editor), { editorKey: false }), 'forbidden')
  })

  it('requireAdmin and requireSession', async () => {
    await expectCode(() => requireAdmin(eventWith(alice)), 'adminRequired')
    expect(requireAdmin(eventWith(admin))).toBe(admin)
    await expectCode(() => requireSession(eventWith(user(ALICE, [], { via: 'apiKey' }))), 'sessionRequired')
    expect(requireSession(eventWith(alice))).toBe(alice)
  })

  it('requireWorker binds the role and the epoch', async () => {
    const runner: Principal = { kind: 'worker', worker: { id: 'w', scanId: 's', userId: ALICE, role: 'runner', nodeId: 'n', epoch: 0 } }
    expect(requireWorker(eventWith(runner)).worker.id).toBe('w')
    await expectCode(() => requireWorker(eventWith(runner), { role: 'scheduler' }), 'forbidden')
    await expectCode(() => requireWorker(eventWith(alice)), 'unauthorized')
    await expectCode(() => assertCurrentEpoch(1, 2), 'staleEpoch')
    expect(() => assertCurrentEpoch(2, 2)).not.toThrow()
  })

  it('requireScriptRun accepts only a script-run principal', async () => {
    const run: Principal = {
      kind: 'scriptRun',
      scriptRun: { id: ALICE_RUN, userId: ALICE, spaceId: ALICE, groupId: null, scriptId: ALICE_SCRIPT, scanIds: [ALICE_SCAN], limit: null },
    }
    expect(requireScriptRun(eventWith(run)).scriptRun.id).toBe(ALICE_RUN)
    await expectCode(() => requireScriptRun(eventWith(alice)), 'unauthorized')
    await expectCode(() => requireScriptRun(eventWith(null)), 'unauthorized')
    await expectCode(() => requireUser(eventWith(run)), 'unauthorized')
  })
})

describe('spacesOf', () => {
  it('is the personal space and the live groups of the request', () => {
    expect(spacesOf(alice)).toEqual([ALICE, TEAM_A])
    expect(spacesOf(admin)).toEqual([ADMIN])
  })
})

describe('resolveGroup and resolveTargetSpace', () => {
  it('resolves a member’s group by id (any case) or name', async () => {
    expect((await resolveGroup(alice, TEAM_A))._id).toBe(TEAM_A)
    expect((await resolveGroup(alice, TEAM_A.toUpperCase()))._id).toBe(TEAM_A)
    expect((await resolveGroup(alice, 'team-a'))._id).toBe(TEAM_A)
  })

  it('answers 404 alike for another group, a deleting group and an unknown one; admins reach every live group', async () => {
    for (const ref of [TEAM_B, 'team-b', 'gone-team', GONE_TEAM, 'nope', '00000000-0000-4000-8000-000000000000']) {
      await expectCode(resolveGroup(alice, ref), 'notFound', 'group not found')
    }
    expect((await resolveGroup(admin, 'team-b'))._id).toBe(TEAM_B)
    await expectCode(resolveGroup(admin, 'gone-team'), 'notFound')
  })

  it('validates the reference before any filter', async () => {
    for (const ref of ['Team-A', '{"$ne":null}', 'a/b', '']) await expectCode(resolveGroup(admin, ref), 'notFound')
    expect(store.groups.filters).toEqual([])
  })

  it('lets admins, and only admins, reach a deleting group with includeDeleting (getGroup, deleteGroup)', async () => {
    expect((await resolveGroup(admin, 'gone-team', { includeDeleting: true }))._id).toBe(GONE_TEAM)
    expect((await resolveGroup(admin, GONE_TEAM, { includeDeleting: true }))._id).toBe(GONE_TEAM)
    expect(store.groups.filters.at(-1)).toEqual({ _id: GONE_TEAM })
    // a member never does, and live groups still resolve
    await expectCode(resolveGroup(alice, 'gone-team', { includeDeleting: true }), 'notFound', 'group not found')
    expect(store.groups.filters.at(-1)).toEqual({ name: 'gone-team', deletingAt: null })
    expect((await resolveGroup(admin, 'team-b', { includeDeleting: true }))._id).toBe(TEAM_B)
    // creates and moves never land in it
    await expectCode(resolveTargetSpace(admin, GONE_TEAM), 'notFound')
  })

  it('uses the request’s membership snapshot: a member removed in the database but not on the principal still resolves', async () => {
    // memberships are read once per request (auth middleware); every check of that request agrees with spacesOf
    const stale = user(BOB, [TEAM_A])
    expect((await resolveGroup(stale, 'team-a'))._id).toBe(TEAM_A)
    await expectCode(resolveGroup(user(CAROL, []), 'team-a'), 'notFound')
  })

  it('targets the caller’s personal space for omitted or null, a group space otherwise', async () => {
    expect(await resolveTargetSpace(alice, undefined)).toEqual({ spaceId: ALICE, groupId: null })
    expect(await resolveTargetSpace(admin, null)).toEqual({ spaceId: ADMIN, groupId: null })
    expect(await resolveTargetSpace(alice, 'team-a')).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A, group: { name: 'team-a' } })
    expect(await resolveTargetSpace(admin, TEAM_B)).toMatchObject({ spaceId: TEAM_B, groupId: TEAM_B })
    await expectCode(resolveTargetSpace(alice, 'team-b'), 'notFound')
    await expectCode(resolveTargetSpace(admin, 'gone-team'), 'notFound')
  })
})

describe('accessFilter', () => {
  it('scopes users to their spaces, or to one of them', async () => {
    expect(await accessFilter(alice)).toEqual({ spaceId: { $in: [ALICE, TEAM_A] } })
    expect(await accessFilter(alice, { mine: true })).toEqual({ spaceId: { $in: [ALICE, TEAM_A] } })
    expect(await accessFilter(alice, { userId: ALICE })).toEqual({ spaceId: ALICE, groupId: null })
    expect(await accessFilter(alice, { group: 'team-a' })).toEqual({ spaceId: TEAM_A })
    expect(await accessFilter(alice, { group: TEAM_A })).toEqual({ spaceId: TEAM_A })
  })

  it('refuses another user’s personal space with 403 and another group with 404', async () => {
    await expectCode(accessFilter(alice, { userId: BOB }), 'adminRequired')
    await expectCode(accessFilter(alice, { group: 'team-b' }), 'notFound')
    await expectCode(accessFilter(alice, { group: 'gone-team' }), 'notFound')
  })

  it('lets admins list everything or select any space', async () => {
    expect(await accessFilter(admin)).toEqual({})
    expect(await accessFilter(admin, { mine: false })).toEqual({})
    expect(await accessFilter(admin, { userId: BOB })).toEqual({ spaceId: BOB, groupId: null })
    expect(await accessFilter(admin, { group: 'team-b' })).toEqual({ spaceId: TEAM_B })
    expect(await accessFilter(admin, { mine: true })).toEqual({ spaceId: { $in: [ADMIN] } })
  })

  it('accepts at most one selector', async () => {
    await expectCode(accessFilter(admin, { userId: BOB, group: 'team-b' }), 'validationFailed')
    await expectCode(accessFilter(alice, { mine: true, userId: ALICE }), 'validationFailed')
  })

  it('refuses a userId that is not a uuid with 400 before anything reaches a filter, and matches ids in any case', async () => {
    for (const userId of ['nope', '{"$ne":null}', '', `${ALICE}x`]) {
      await expectCode(accessFilter(admin, { userId }), 'validationFailed')
      await expectCode(accessFilter(alice, { userId }), 'validationFailed')
    }
    await expectCode(accessFilter(admin, { userId: { $ne: null } as unknown as string }), 'validationFailed')
    expect(await accessFilter(alice, { userId: ALICE.toUpperCase() })).toEqual({ spaceId: ALICE, groupId: null })
    expect(await accessFilter(admin, { userId: BOB.toUpperCase() })).toEqual({ spaceId: BOB, groupId: null })
  })
})

describe('referenceFilter', () => {
  it('lists one space the caller may create in: personal by default, admins included', async () => {
    expect(await referenceFilter(alice)).toEqual({ spaceId: ALICE })
    expect(await referenceFilter(admin)).toEqual({ spaceId: ADMIN })
    expect(await referenceFilter(admin, { group: null })).toEqual({ spaceId: ADMIN })
    expect(await referenceFilter(alice, { group: 'team-a' })).toEqual({ spaceId: TEAM_A })
    expect(await referenceFilter(admin, { group: 'team-b' })).toEqual({ spaceId: TEAM_B })
    await expectCode(referenceFilter(alice, { group: 'team-b' }), 'notFound')
  })

  it('lets admins list another user’s personal space with userId, users only their own (403 otherwise)', async () => {
    // an admin working on Bob's task picks from Bob's uploads and credentials, which spaceRef accepts for that task
    expect(await referenceFilter(admin, { userId: BOB })).toEqual({ spaceId: BOB })
    expect(await referenceFilter(admin, { userId: BOB.toUpperCase() })).toEqual({ spaceId: BOB })
    expect(await referenceFilter(alice, { userId: ALICE })).toEqual({ spaceId: ALICE })
    await expectCode(referenceFilter(alice, { userId: BOB }), 'adminRequired')
    for (const userId of ['nope', '{"$ne":null}', '']) await expectCode(referenceFilter(admin, { userId }), 'validationFailed')
    await expectCode(referenceFilter(admin, { userId: BOB, group: 'team-b' }), 'validationFailed')
    expect(await referenceFilter(admin, { userId: BOB, group: null })).toEqual({ spaceId: BOB })
  })
})

describe('loadOwned and spaceRef', () => {
  it('loads with one query scoped to the caller’s spaces, and admins by id only', async () => {
    expect((await loadOwned(store.tasks.asCollection(), ALICE_TASK, alice))._id).toBe(ALICE_TASK)
    expect(store.tasks.filters.at(-1)).toEqual({ _id: ALICE_TASK, spaceId: { $in: [ALICE, TEAM_A] } })
    // a member loads a group document another member created
    expect((await loadOwned(store.tasks.asCollection(), TEAM_TASK, alice))._id).toBe(TEAM_TASK)
    expect((await loadOwned(store.tasks.asCollection(), BOB_TASK, admin))._id).toBe(BOB_TASK)
    expect(store.tasks.filters.at(-1)).toEqual({ _id: BOB_TASK })
  })

  it('reads with the projection it is given, in the same scoped query', async () => {
    expect(await loadOwned(store.tasks.asCollection(), ALICE_TASK, alice, { projection: { _id: 1, name: 1 } })).toEqual({ _id: ALICE_TASK, name: 'alpha' })
    expect(store.tasks.filters.at(-1)).toEqual({ _id: ALICE_TASK, spaceId: { $in: [ALICE, TEAM_A] } })
    await expectCode(loadOwned(store.tasks.asCollection(), BOB_TASK, alice, { projection: { _id: 1 } }), 'notFound')
  })

  it('answers 404 for other spaces, missing, malformed and invisible documents', async () => {
    await expectCode(loadOwned(store.tasks.asCollection(), BOB_TASK, alice), 'notFound')
    await expectCode(loadOwned(store.tasks.asCollection(), TEAM_TASK, bob), 'notFound')
    await expectCode(loadOwned(store.tasks.asCollection(), '00000000-0000-4000-8000-000000000000', alice), 'notFound')
    const before = store.tasks.filters.length
    await expectCode(loadOwned(store.tasks.asCollection(), '{"$ne":null}', alice), 'notFound')
    expect(store.tasks.filters.length).toBe(before)
    await expectCode(loadOwned(store.tasks.asCollection(), ALICE_GONE_TASK, alice, { visible: (doc) => !doc.deletingAt }), 'notFound')
  })

  it('spaceRef accepts only documents of the target space, whoever asks', async () => {
    expect((await spaceRef(store.uploads.asCollection(), TEAM_UPLOAD, TEAM_A, 'upload'))._id).toBe(TEAM_UPLOAD)
    expect((await spaceRef(store.uploads.asCollection(), ALICE_UPLOAD.toUpperCase(), ALICE, 'upload'))._id).toBe(ALICE_UPLOAD)
    // a personal upload is never a reference of a group create (and the other way round)
    await expectCode(spaceRef(store.uploads.asCollection(), ALICE_UPLOAD, TEAM_A, 'upload'), 'notFound', 'upload not found')
    await expectCode(spaceRef(store.uploads.asCollection(), TEAM_UPLOAD, ALICE, 'upload'), 'notFound')
    await expectCode(spaceRef(store.uploads.asCollection(), 'nope', ALICE), 'notFound')
    expect(store.uploads.filters.at(-1)).toEqual({ _id: TEAM_UPLOAD, spaceId: ALICE })
  })
})

describe('resolveTask', () => {
  it('resolves a bare name in the caller’s personal space only, admins included', async () => {
    expect((await resolveTask(alice, 'alpha'))._id).toBe(ALICE_TASK)
    expect((await resolveTask(bob, 'alpha'))._id).toBe(BOB_TASK)
    expect(store.tasks.filters.at(-1)).toEqual({ spaceId: BOB, name: 'alpha', deletingAt: null })
    await expectCode(resolveTask(admin, 'alpha'), 'notFound')
  })

  it('resolves a qualified name in a group the caller is a member of, and for admins', async () => {
    expect((await resolveTask(alice, 'team-a/alpha'))._id).toBe(TEAM_TASK)
    expect(store.tasks.filters.at(-1)).toEqual({ spaceId: TEAM_A, name: 'alpha', deletingAt: null })
    expect((await resolveTask(admin, 'team-a/alpha'))._id).toBe(TEAM_TASK)
  })

  it('answers a non-member exactly like an unknown name', async () => {
    for (const ref of ['team-a/alpha', 'team-a/missing', 'nope/alpha', 'team-b/missing']) {
      await expectCode(resolveTask(bob, ref), 'notFound', 'task not found')
    }
    await expectCode(resolveTask(alice, 'gone-team/alpha'), 'notFound', 'task not found')
  })

  it.each(['team-a/', '/alpha', 'Team-A/alpha', 'team-a/alpha/x', 'team-a/Alpha', `${TEAM_A}/alpha`, 'Not A Slug', 'gone'])('%j is 404', async (ref) => {
    await expectCode(resolveTask(alice, ref), 'notFound')
  })

  it('resolves ids in every accessible space; deleted tasks are invisible', async () => {
    expect((await resolveTask(admin, BOB_TASK))._id).toBe(BOB_TASK)
    expect((await resolveTask(alice, TEAM_TASK.toUpperCase()))._id).toBe(TEAM_TASK)
    await expectCode(resolveTask(alice, BOB_TASK), 'notFound')
    await expectCode(resolveTask(bob, TEAM_TASK), 'notFound')
    await expectCode(resolveTask(alice, ALICE_GONE_TASK), 'notFound')
  })
})

describe('resolveRevisionRef', () => {
  it.each([
    ['alpha@1', ALICE_TASK, 1],
    ['alpha@latest', ALICE_TASK, 2],
    ['alpha', ALICE_TASK, 2],
    [`${ALICE_TASK}@3`, ALICE_TASK, 3],
    [ALICE_REVISION_2, ALICE_TASK, 2],
    [ALICE_TASK, ALICE_TASK, 2],
    ['team-a/alpha@1', TEAM_TASK, 1],
    ['team-a/alpha@latest', TEAM_TASK, 1],
    ['team-a/alpha', TEAM_TASK, 1],
    [TEAM_REVISION, TEAM_TASK, 1],
  ])('%s → revision %s@%d', async (ref, taskId, number) => {
    const revision = await resolveRevisionRef(alice, ref)
    expect([revision.taskId, revision.number]).toEqual([taskId, number])
  })

  it.each(['alpha@9', 'alpha@x', 'beta@1', `${BOB_TASK}@latest`, 'd2e3f4a5-6b7c-4d8e-9f0a-1b2c3d4e5f6b', 'team-b/alpha@1', 'team-a/alpha@2'])(
    '%s is 404 for alice',
    async (ref) => {
      await expectCode(resolveRevisionRef(alice, ref), 'notFound')
    },
  )

  it('resolves revision ids of accessible spaces only', async () => {
    await expectCode(resolveRevisionRef(bob, ALICE_REVISION_2), 'notFound')
    await expectCode(resolveRevisionRef(bob, TEAM_REVISION), 'notFound')
    await expectCode(resolveRevisionRef(bob, 'team-a/alpha@1'), 'notFound')
    const bobFilter = JSON.stringify({ _id: TEAM_REVISION, spaceId: { $in: [BOB, TEAM_B] } })
    expect(store.revisions.filters.some((filter) => JSON.stringify(filter) === bobFilter)).toBe(true)
    expect((await resolveRevisionRef(admin, ALICE_REVISION_2)).number).toBe(2)
    expect((await resolveRevisionRef(admin, 'team-a/alpha@1'))._id).toBe(TEAM_REVISION)
  })
})

describe('loadOwnedScan and loadOwnedAnalysis', () => {
  it('loads analyses through the accessible scan', async () => {
    expect((await loadOwnedScan(alice, ALICE_SCAN))._id).toBe(ALICE_SCAN)
    expect((await loadOwnedAnalysis(alice, `${ALICE_SCAN}-7`)).analysis._id).toBe(`${ALICE_SCAN}-7`)
    expect(store.analyses.filters.at(-1)).toEqual({ _id: `${ALICE_SCAN}-7`, scanId: ALICE_SCAN })
    expect((await loadOwnedAnalysis(alice, `${TEAM_SCAN}-1`)).scan._id).toBe(TEAM_SCAN)
  })

  it.each([`${ALICE_SCAN}-8`, `${ALICE_SCAN}--1`, `${ALICE_SCAN}-1.5`, 'x-1', `${ALICE_SCAN}-99999999999999999`])('%s is 404', async (id) => {
    await expectCode(loadOwnedAnalysis(alice, id), 'notFound')
  })

  it('hides the analyses of other spaces', async () => {
    await expectCode(loadOwnedAnalysis(bob, `${ALICE_SCAN}-7`), 'notFound')
    await expectCode(loadOwnedAnalysis(bob, `${TEAM_SCAN}-1`), 'notFound')
  })
})

describe('scripts and script runs', () => {
  const runOf = (scanIds: string[], space: { spaceId: string; groupId: string | null } = { spaceId: ALICE, groupId: null }): ScriptRunPrincipal => ({
    kind: 'scriptRun',
    scriptRun: { id: ALICE_RUN, userId: ALICE, ...space, scriptId: ALICE_SCRIPT, scanIds, limit: null },
  })
  const teamRun = (scanIds: string[]) => runOf(scanIds, { spaceId: TEAM_A, groupId: TEAM_A })

  it('resolves script names like task names: bare = personal, qualified = a group', async () => {
    expect((await resolveScript(alice, 'csp'))._id).toBe(ALICE_SCRIPT)
    expect((await resolveScript(bob, 'csp'))._id).toBe(BOB_SCRIPT)
    expect((await resolveScript(alice, 'team-a/csp'))._id).toBe(TEAM_SCRIPT)
    await expectCode(resolveScript(bob, 'team-a/csp'), 'notFound', 'script not found')
    // An admin's bare name stays in the admin's personal space; other spaces by id or qualified name.
    await expectCode(resolveScript(admin, 'csp'), 'notFound')
    expect((await resolveScript(admin, BOB_SCRIPT))._id).toBe(BOB_SCRIPT)
    expect((await resolveScript(admin, 'team-a/csp'))._id).toBe(TEAM_SCRIPT)
    expect((await resolveScript(alice, ALICE_SCRIPT.toUpperCase()))._id).toBe(ALICE_SCRIPT)
    await expectCode(resolveScript(alice, BOB_SCRIPT), 'notFound')
  })

  it.each(['gone', '6c7d8e9f-0a1b-4c2d-9e3f-4a5b6c7d8e9f', 'upload', 'Not_A_Name', 'missing', 'team-a/missing', 'team-a/'])('script %s is 404', async (ref) => {
    await expectCode(resolveScript(alice, ref), 'notFound')
  })

  it('loads script runs of the accessible spaces, whoever started them', async () => {
    expect((await loadOwnedScriptRun(alice, ALICE_RUN)).scriptId).toBe(ALICE_SCRIPT)
    expect((await loadOwnedScriptRun(user(CAROL, [TEAM_A]), TEAM_RUN))._id).toBe(TEAM_RUN)
    expect((await loadOwnedScriptRun(admin, ALICE_RUN))._id).toBe(ALICE_RUN)
    await expectCode(loadOwnedScriptRun(bob, ALICE_RUN), 'notFound')
    // Alice started it, but after leaving team-a she no longer sees it
    await expectCode(loadOwnedScriptRun(user(ALICE, []), TEAM_RUN), 'notFound')
    await expectCode(loadOwnedScriptRun(alice, 'not-a-uuid'), 'notFound')
  })

  it('binds live scans of the script’s space, deduplicated in request order', async () => {
    const scans = await loadScansForScriptRun({ spaceId: ALICE }, [ALICE_SCAN_2, ALICE_SCAN, ALICE_SCAN_2.toUpperCase()])
    expect(scans.map((scan) => scan._id)).toEqual([ALICE_SCAN_2, ALICE_SCAN])
    expect(store.scans.filters.at(-1)).toEqual({ _id: { $in: [ALICE_SCAN_2, ALICE_SCAN] }, spaceId: ALICE, state: { $nin: ['deleting', 'deleted'] } })
    expect((await loadScansForScriptRun({ spaceId: TEAM_A }, [TEAM_SCAN])).map((scan) => scan._id)).toEqual([TEAM_SCAN])
  })

  it.each([
    ['a scan of another user', ALICE, [ALICE_SCAN, BOB_SCAN]],
    ['a personal scan for a group script', TEAM_A, [TEAM_SCAN, ALICE_SCAN]],
    ['a group scan for a personal script', ALICE, [TEAM_SCAN]],
    ['a scan being deleted', ALICE, [ALICE_DELETING_SCAN]],
    ['an unknown scan', ALICE, ['9c5d4a6b-2e1f-4a7b-9c5d-6e7f8091a2b4']],
    ['a malformed id', ALICE, ['nope']],
    ['no scan', ALICE, []],
    ['more than 20 scans', ALICE, Array.from({ length: 21 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)],
  ])('refuses to bind %s with 404', async (_what, spaceId, ids) => {
    await expectCode(loadScansForScriptRun({ spaceId }, ids), 'notFound')
  })

  it('lets a script-run container read only its own live scans of the run’s space', async () => {
    expect((await loadRunScan(runOf([ALICE_SCAN]), ALICE_SCAN))._id).toBe(ALICE_SCAN)
    expect((await loadRunScan(runOf([ALICE_SCAN]), ALICE_SCAN.toUpperCase()))._id).toBe(ALICE_SCAN)
    expect((await loadRunScan(teamRun([TEAM_SCAN]), TEAM_SCAN))._id).toBe(TEAM_SCAN)
    expect(store.scans.filters.at(-1)).toEqual({ _id: TEAM_SCAN, spaceId: TEAM_A, state: { $nin: ['deleting', 'deleted'] } })
    await expectCode(loadRunScan(runOf([ALICE_SCAN]), ALICE_SCAN_2), 'notFound')
    await expectCode(loadRunScan(runOf([ALICE_DELETING_SCAN]), ALICE_DELETING_SCAN), 'notFound')
    // Even a scan id in the run's list is refused when the scan is not in the run's space (moved away, or another one).
    await expectCode(loadRunScan(runOf([BOB_SCAN]), BOB_SCAN), 'notFound')
    await expectCode(loadRunScan(teamRun([ALICE_SCAN]), ALICE_SCAN), 'notFound')
    await expectCode(loadRunScan(runOf([ALICE_SCAN]), 'nope'), 'notFound')
  })

  it('loads analyses for a script-run container through loadRunScan', async () => {
    const { analysis } = await loadRunAnalysis(runOf([ALICE_SCAN]), `${ALICE_SCAN}-7`)
    expect(analysis._id).toBe(`${ALICE_SCAN}-7`)
    expect(store.analyses.filters.at(-1)).toEqual({ _id: `${ALICE_SCAN}-7`, scanId: ALICE_SCAN })
    await expectCode(loadRunAnalysis(runOf([ALICE_SCAN_2]), `${ALICE_SCAN}-7`), 'notFound')
    await expectCode(loadRunAnalysis(runOf([ALICE_SCAN]), `${ALICE_SCAN}-8`), 'notFound')
    await expectCode(loadRunAnalysis(runOf([ALICE_SCAN]), 'x-1'), 'notFound')
  })
})

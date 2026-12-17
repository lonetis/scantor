import { randomUUID } from 'node:crypto'
import type { Account } from '#shared/types/account'
import type { JobAccepted, Page } from '#shared/types/common'
import type { Credential } from '#shared/types/credentials'
import type { ExportLinks } from '#shared/types/export-links'
import type { Export } from '#shared/types/exports'
import type { Group, GroupSummary } from '#shared/types/groups'
import type { Job } from '#shared/types/jobs'
import type { Revision, RevisionSummary } from '#shared/types/revisions'
import type { Scan, ScanSummary } from '#shared/types/scans'
import type { Script, ScriptRun } from '#shared/types/scripts'
import type { Task } from '#shared/types/tasks'
import type { TestRun } from '#shared/types/test-runs'
import type { Upload } from '#shared/types/uploads'
import type { Worker } from '#shared/types/workers'
import { ok, type ApiClient } from '../helpers/api-client'
import { stackValue } from '../helpers/api-auth'
import { createPlatformTenant, deletePlatformTenant } from '../helpers/api-platform-tenant'
import { cancelIfActive, eventTypes, getScan, scanOps, UNPLACEABLE_SETTINGS, waitFor, waitForJob, withKeyClient } from '../helpers/api-scans'
import { exampleWithDefaults, lifecycleTask } from '../helpers/api-scans-tasks'
import { runInWorkspace, writeTaskFiles } from '../helpers/api-tasks-support'
import { GIT_REPOS, ntfyMessages } from '../helpers/fixtures-server'
import { dlRequest, fetchExportObject, readyParquetExport } from '../helpers/parquet'
import { SMALL_SETTINGS, waitForScanState } from '../helpers/scans'
import { probeScriptFiles, startRun, waitForScriptRun, type ProbeResult } from '../helpers/scripts'
import { exampleTaskDir, fixtureTaskDir, removeDir, waitForRevision, type UploadedTask } from '../helpers/tasks'
import { expect, test as base, unique } from '../fixtures'
import {
  addMember,
  createCredential,
  createGroupRequest,
  createTask,
  createUpload,
  errorOf,
  getGroup,
  idsOf,
  listAll,
  move,
  releaseGroup,
  removeMember,
  uploadScriptInto,
  uploadTaskInto,
  withMember,
  type CreateGroupOptions,
  type Member,
} from './groups-kit'

// Groups and spaces (docs/api.md §4 groups, docs/auth.md §6, docs/data-model.md §2): admin-managed groups whose
// members share a group space, the space fields of every resource, qualified names `<group>/<name>`, the list
// selectors, same-space references, moves between spaces, the restart secrets rule, group deletion, the user purge,
// and the per-space worker cap, privileged flag and notifications.
//
// Every worker has three members of its own (alice, bob, carol; carol is the outsider unless a test adds her) and one
// shared group with alice and bob whose lifecycle task (helpers/api-scans-tasks.ts) is built once per worker. Tests
// that change memberships or group settings create their own groups. Every group is released at teardown
// (api/groups-kit.ts), since a group space outlives its members' purge.

interface SharedSpace {
  group: Group
  /** The group's lifecycle task with a ready revision (uploaded by alice), built on first use. */
  task(): Promise<UploadedTask>
}

interface GroupsFixture {
  /** Creates a group (admin, 201 expected), released at teardown. */
  create(options?: CreateGroupOptions): Promise<Group>
}

interface Cleanup {
  /** Runs `fn` at teardown, the last registered first. */
  defer(fn: () => Promise<unknown>): void
}

const test = base.extend<{ groups: GroupsFixture; cleanup: Cleanup }, { alice: Member; bob: Member; carol: Member; space: SharedSpace }>({
  alice: [async ({ adminApi, openapi }, use, info) => withMember(adminApi, openapi, `w${info.workerIndex}-alice`, use), { scope: 'worker', timeout: 150_000 }],
  bob: [async ({ adminApi, openapi }, use, info) => withMember(adminApi, openapi, `w${info.workerIndex}-bob`, use), { scope: 'worker', timeout: 150_000 }],
  carol: [async ({ adminApi, openapi }, use, info) => withMember(adminApi, openapi, `w${info.workerIndex}-carol`, use), { scope: 'worker', timeout: 150_000 }],

  space: [
    async ({ adminApi, alice, bob }, use) => {
      const group = ok(await createGroupRequest(adminApi, { name: unique('space'), members: [alice, bob] }), 'createGroup')
      let built: Promise<UploadedTask> | undefined
      const build = async (): Promise<UploadedTask> => {
        const dir = await lifecycleTask()
        try {
          const uploaded = ok(await uploadTaskInto(alice.api, dir, unique('lifecycle'), { group: group.name, publish: true, wait: 120 }), 'uploadTask')
          const revision = await waitForRevision(alice.api, uploaded.task.id, uploaded.revision!.id)
          if (revision.state !== 'ready') throw new Error(`the shared group task did not build: ${JSON.stringify(revision.errors)}`)
          return { task: uploaded.task, revision }
        } finally {
          await removeDir(dir)
        }
      }
      try {
        await use({
          group,
          task: () => {
            built ??= build()
            built.catch(() => (built = undefined))
            return built
          },
        })
      } finally {
        if (built) await built.catch(() => undefined)
        await releaseGroup(adminApi, alice, group.id)
      }
    },
    { scope: 'worker', timeout: 300_000 },
  ],

  // Depends on `groups`, so the test's own cleanups (cancelled scans and runs) run before the groups are released.
  cleanup: async ({ groups: _groups }, use) => {
    const deferred: (() => Promise<unknown>)[] = []
    await use({ defer: (fn) => void deferred.push(fn) })
    const errors: unknown[] = []
    for (const fn of deferred.reverse()) await fn().catch((error: unknown) => errors.push(error))
    if (errors.length > 0) throw errors[0]
  },

  // Releasing a group waits for its runs and scans to stop and for task deletions: a timeout of its own.
  groups: [
    async ({ adminApi, alice }, use) => {
      const created: string[] = []
      await use({
        create: async (options = {}) => {
          const response = await createGroupRequest(adminApi, options)
          expect(response.status, response.raw.toString('utf8')).toBe(201)
          created.push(response.body.id)
          return response.body
        },
      })
      for (const groupId of created.reverse()) await releaseGroup(adminApi, alice, groupId)
    },
    { timeout: 300_000 },
  ],
})

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** The space fields of a resource in `group`, and of one in `userId`'s personal space. */
const inGroup = (group: Pick<Group, 'id' | 'name'>) => ({ groupId: group.id, group: { id: group.id, name: group.name }, ownerId: null })
const personalOf = (userId: string) => ({ groupId: null, group: null, ownerId: userId })

const listGroups = (api: ApiClient, query: Record<string, string> = {}) => api.call<Page<GroupSummary>>('listGroups', { query })
const accountGroups = async (api: ApiClient) => ok(await api.getAccount(), 'getAccount').groups

/** Starts a scan that stays running without workers (no node is in its pool). */
function startIdle(api: ApiClient, body: Record<string, unknown>) {
  return api.startScan({ settings: UNPLACEABLE_SETTINGS, ...body })
}

function exportScan(api: ApiClient, scanId: string) {
  return api.call<Export>('exportScan', { path: { scanId }, body: { format: 'jsonl' }, query: { wait: 60 } })
}

/**
 * The status of an export link's export manifest, requested without any credential. A 429 (the failure limit of /dl,
 * which every spec's client network shares) is waited out once.
 */
async function linkStatus(links: ExportLinks): Promise<number> {
  const response = await dlRequest(`${links.base}o/manifest.json`)
  if (response.status === 410) expect(response.json<{ error: { code: string } }>().error.code).toBe('exportGone')
  return response.status
}

test.describe('group administration', () => {
  test(
    'admins create, update and list groups; members read their groups without emails, everyone else gets 404',
    { tag: ['@GROUP-001', '@GROUP-002', '@GROUP-003', '@GROUP-004'] },
    async ({ adminApi, alice, carol, groups }) => {
      const name = unique('admin')
      const group = await groups.create({ name, description: 'The admin test group.', members: [alice] })
      expect(group).toEqual({
        id: expect.stringMatching(UUID),
        name,
        description: 'The admin test group.',
        memberCount: 1,
        deleting: false,
        createdAt: expect.stringMatching(ISO),
        members: [{ id: alice.id, name: alice.name, email: alice.email }],
        canRunPrivileged: false,
        maxWorkers: Number(stackValue('SCANTOR_USER_MAX_WORKERS')),
        usage: { tasks: 0, scripts: 0, scans: 0, uploads: 0, credentials: 0 },
      })

      // Names follow the task-name rules, are unique and never uuid-shaped; members must exist.
      expect(errorOf(await createGroupRequest(adminApi, { name }), 409, 'alreadyExists').message).toContain(name)
      for (const invalid of ['Upper-case', 'under_score', '-leading', 'trailing-', 'x'.repeat(65), randomUUID()]) {
        errorOf(await createGroupRequest(adminApi, { name: invalid }), 400, 'validationFailed')
      }
      errorOf(await createGroupRequest(adminApi, { members: [{ id: randomUUID() }] }), 404, 'notFound')

      // Only admins write groups.
      errorOf(await createGroupRequest(alice.api), 403, 'adminRequired')
      errorOf(await alice.api.call('updateGroup', { path: { group: name }, body: { maxWorkers: 1 } }), 403, 'adminRequired')
      errorOf(await alice.api.call('deleteGroup', { path: { group: name } }), 403, 'adminRequired')
      errorOf(await addMember(alice.api, name, carol.id), 403, 'adminRequired')
      errorOf(await removeMember(alice.api, name, alice.id), 403, 'adminRequired')

      // The update addresses the group by name; the name itself never changes.
      const updated = ok(
        await adminApi.call<Group>('updateGroup', { path: { group: name }, body: { description: null, canRunPrivileged: true, maxWorkers: 3 } }),
        'updateGroup',
      )
      expect(updated).toMatchObject({ id: group.id, name, description: null, canRunPrivileged: true, maxWorkers: 3 })
      for (const body of [{ name: unique('renamed') }, {}, { maxWorkers: -1 }]) {
        errorOf(await adminApi.call('updateGroup', { path: { group: group.id }, body }), 400, 'validationFailed')
      }

      // Lists: a member sees the group (summaries carry no member identities), an outsider does not, admins see all.
      const summary = { id: group.id, name, description: null, memberCount: 1, deleting: false, createdAt: group.createdAt }
      const mine = ok(await listGroups(alice.api), 'listGroups').items
      expect(mine.find((item) => item.id === group.id)).toEqual(summary)
      expect(idsOf(mine).sort()).toEqual(idsOf(await accountGroups(alice.api)).sort())
      expect(idsOf(ok(await listGroups(carol.api), 'listGroups').items)).not.toContain(group.id)
      expect(idsOf(ok(await listGroups(adminApi, { q: name }), 'listGroups').items)).toEqual([group.id])
      expect(idsOf(ok(await listGroups(adminApi, { userId: alice.id, q: name }), 'listGroups').items)).toEqual([group.id])
      expect(idsOf(ok(await listGroups(adminApi, { userId: carol.id, q: name }), 'listGroups').items)).toEqual([])
      expect(idsOf(ok(await listGroups(alice.api, { userId: alice.id }), 'listGroups').items)).toContain(group.id)
      errorOf(await listGroups(alice.api, { userId: carol.id }), 403, 'adminRequired')
      errorOf(await listGroups(alice.api, { q: 'Not A Prefix' }), 400, 'validationFailed')

      // getGroup by id or name: members get names only, admins also emails and the usage; others 404.
      const read = ok(await getGroup(alice.api, name), 'getGroup')
      expect(read).toEqual({ ...summary, members: [{ id: alice.id, name: alice.name }], canRunPrivileged: true, maxWorkers: 3 })
      expect(ok(await getGroup(adminApi, group.id), 'getGroup')).toMatchObject({
        members: [{ id: alice.id, name: alice.name, email: alice.email }],
        usage: { tasks: 0, scripts: 0, scans: 0, uploads: 0, credentials: 0 },
      })
      expect(errorOf(await getGroup(carol.api, group.id), 404, 'notFound').message).toBe('group not found')
      errorOf(await getGroup(carol.api, name), 404, 'notFound')
      errorOf(await getGroup(alice.api, unique('nosuch')), 404, 'notFound')

      // The account lists the caller's groups by name.
      expect(await accountGroups(alice.api)).toContainEqual({ id: group.id, name })
      expect(idsOf(await accountGroups(carol.api))).not.toContain(group.id)
      const account: Account = ok(await alice.api.getAccount(), 'getAccount')
      expect(account.groups.map((ref) => ref.name)).toEqual([...account.groups.map((ref) => ref.name)].sort())
    },
  )

  test(
    'members are added and removed idempotently; a group holds at most 500 members and a user is in at most 100 groups',
    { tag: ['@GROUP-005'] },
    async ({ adminApi, alice, bob, groups, docker }) => {
      const group = await groups.create({ members: [alice] })
      const added = ok(await addMember(adminApi, group.id, bob.id), 'addGroupMember')
      expect(added.memberCount).toBe(2)
      expect(added.members.map((member) => member.id)).toEqual([alice.id, bob.id])
      expect(ok(await addMember(adminApi, group.name, bob.id), 'addGroupMember again').memberCount).toBe(2)
      errorOf(await addMember(adminApi, group.id, randomUUID()), 404, 'notFound')
      errorOf(await addMember(adminApi, unique('nosuch'), bob.id), 404, 'notFound')
      expect((await removeMember(adminApi, group.name, bob.id)).status).toBe(204)
      expect((await removeMember(adminApi, group.id, bob.id)).status).toBe(204)
      expect(ok(await getGroup(adminApi, group.id), 'getGroup').memberCount).toBe(1)

      // White-box: the limits need hundreds of memberships, so the groups are inserted directly and removed after.
      const now = Date.now()
      const groupDoc = (id: string, name: string, memberIds: string[]) =>
        `{ _id: ${JSON.stringify(id)}, name: ${JSON.stringify(name)}, description: null, memberIds: ${JSON.stringify(memberIds)}, canRunPrivileged: false, maxWorkers: 0, deletingAt: null, createdBy: null, createdAt: new Date(${now}), updatedAt: new Date(${now}) }`
      const lonely = ok(await adminApi.createUser({ email: `${unique('lonely')}@scantor.test`, name: unique('lonely') }), 'createUser')
      const full = { id: randomUUID(), name: unique('full') }
      const crowd = Array.from({ length: 100 }, (_, index) => ({ id: randomUUID(), name: unique(`crowd${index}`) }))
      const inserted = [full.id, ...crowd.map((doc) => doc.id)]
      try {
        await docker.mongosh(
          `db.groups.insertMany([${[
            groupDoc(
              full.id,
              full.name,
              Array.from({ length: 500 }, () => randomUUID()),
            ),
            ...crowd.map((doc) => groupDoc(doc.id, doc.name, [lonely.id])),
          ].join(', ')}])`,
          { as: 'root' },
        )
        expect(errorOf(await addMember(adminApi, full.id, bob.id), 409, 'invalidState').details).toMatchObject({ limit: 500 })
        expect(errorOf(await addMember(adminApi, group.id, lonely.id), 409, 'invalidState').details).toMatchObject({ limit: 100 })
        expect(errorOf(await createGroupRequest(adminApi, { members: [lonely] }), 409, 'invalidState').details).toMatchObject({ limit: 100 })
        // A member at the limit is still added idempotently to a group it is in.
        expect(ok(await addMember(adminApi, crowd[0]!.id, lonely.id), 'addGroupMember').memberCount).toBe(1)
      } finally {
        await docker.mongosh(`db.groups.deleteMany({ _id: { $in: ${JSON.stringify(inserted)} } })`, { as: 'root' })
        await adminApi.deleteUser(lonely.id)
      }
    },
  )

  test(
    'membership applies with the next request; what a removed member created stays with the group',
    { tag: ['@GROUP-006'] },
    async ({ adminApi, alice, carol, groups }) => {
      const group = await groups.create({ members: [alice] })
      const name = unique('fresh')
      const task = ok(await createTask(alice.api, name, group.name), 'createTask')
      const qualified = `${group.name}/${name}`
      errorOf(await carol.api.getTask(task.id), 404, 'notFound')
      errorOf(await carol.api.getTask(qualified), 404, 'notFound')

      ok(await addMember(adminApi, group.id, carol.id), 'addGroupMember')
      expect(ok(await carol.api.getTask(qualified), 'getTask').id).toBe(task.id)
      expect(idsOf(await accountGroups(carol.api))).toContain(group.id)
      const credential = ok(await createCredential(carol.api, unique('left-behind'), group.id), 'createCredential')

      expect((await removeMember(adminApi, group.id, carol.id)).status).toBe(204)
      errorOf(await carol.api.getTask(task.id), 404, 'notFound')
      errorOf(await carol.api.getTask(qualified), 404, 'notFound')
      errorOf(await carol.api.listTasks({ group: group.id }), 404, 'notFound')
      errorOf(await carol.api.call('moveCredential', { path: { credentialId: credential.id }, body: { group: null } }), 404, 'notFound')
      errorOf(await getGroup(carol.api, group.id), 404, 'notFound')
      expect(idsOf(await accountGroups(carol.api))).not.toContain(group.id)

      const kept = ok(await alice.api.call<{ items: Credential[] }>('listCredentials', { query: { group: group.id } }), 'listCredentials').items
      expect(kept.find((item) => item.id === credential.id)).toMatchObject({ userId: carol.id, ...inGroup(group) })
    },
  )
})

test.describe('resources in a space', () => {
  test(
    'creates land in the target space with its space fields; non-members get 404 and admins may use any group',
    { tag: ['@GROUP-007'] },
    async ({ adminApi, alice, bob, carol, groups }) => {
      const group = await groups.create({ members: [alice, bob] })
      const fields = inGroup(group)

      const task = ok(await createTask(alice.api, unique('t'), group.name), 'createTask')
      expect(task).toMatchObject({ ...fields, userId: alice.id })
      const own = ok(await createTask(alice.api, unique('t')), 'createTask')
      expect(own).toMatchObject({ ...personalOf(alice.id), userId: alice.id })
      const script = ok(await alice.api.call<Script>('createScript', { body: { name: unique('s'), group: group.id } }), 'createScript')
      expect(script).toMatchObject({ ...fields, userId: alice.id, ref: `${group.name}/${script.name}` })
      const upload = ok(await createUpload(alice.api, `${unique('u')}\n`, group.name), 'createUpload')
      expect(upload).toMatchObject({ ...fields, userId: alice.id })
      const credential = ok(await createCredential(alice.api, unique('c'), group.id), 'createCredential')
      expect(credential).toMatchObject({ ...fields, userId: alice.id })
      const ownCredential = ok(await createCredential(alice.api, unique('c'), null), 'createCredential')
      expect(ownCredential).toMatchObject({ ...personalOf(alice.id), userId: alice.id })

      // Archive uploads choose the space with ?group; the other member is their creator.
      const uploaded = ok(await uploadTaskInto(bob.api, exampleTaskDir('echo'), unique('up'), { group: group.name }), 'uploadTask')
      expect(uploaded.task).toMatchObject({ ...fields, userId: bob.id })
      const uploadedScript = await uploadScriptInto(bob.api, probeScriptFiles(), unique('probe'), group.id)
      expect(uploadedScript).toMatchObject({ ...fields, userId: bob.id, ref: `${group.name}/${uploadedScript.name}` })

      // Members see each other's group resources.
      expect(ok(await bob.api.getTask(task.id), 'getTask').name).toBe(task.name)
      expect(ok(await bob.api.call<Upload>('getUpload', { path: { uploadId: upload.id } }), 'getUpload').id).toBe(upload.id)
      expect(idsOf(ok(await bob.api.call<{ items: Credential[] }>('listCredentials', { query: { group: group.name } }), 'listCredentials').items)).toEqual([
        credential.id,
      ])
      errorOf(await bob.api.getTask(own.id), 404, 'notFound')

      // A non-member cannot create in the group (the same 404 as an unknown group).
      const refused = [
        await createTask(carol.api, unique('t'), group.name),
        await carol.api.call('createScript', { body: { name: unique('s'), group: group.id } }),
        await createUpload(carol.api, `${unique('u')}\n`, group.id),
        await createCredential(carol.api, unique('c'), group.name),
        await uploadTaskInto(carol.api, exampleTaskDir('echo'), unique('up'), { group: group.id }),
        await createTask(carol.api, unique('t'), unique('nosuch')),
      ]
      for (const response of refused) expect(errorOf(response, 404, 'notFound').message).toBe('group not found')

      // Admins may create in any group; the resource stays in the group space.
      const admin = ok(await adminApi.getAccount(), 'getAccount')
      const byAdmin = ok(await createTask(adminApi, unique('t'), group.id), 'createTask')
      expect(byAdmin).toMatchObject({ ...fields, userId: admin.id })
    },
  )

  test('names and upload contents are unique per space: once personal and once per group', { tag: ['@GROUP-008', '@GROUP-009'] }, async ({ alice, groups }) => {
    const group = await groups.create({ members: [alice] })
    const name = unique('same')
    expect(ok(await createTask(alice.api, name), 'createTask').groupId).toBeNull()
    expect(ok(await createTask(alice.api, name, group.name), 'createTask').groupId).toBe(group.id)
    expect(errorOf(await createTask(alice.api, name, group.id), 409, 'alreadyExists').message).toContain(`group ${group.name}`)
    expect(errorOf(await createTask(alice.api, name), 409, 'alreadyExists').message).toContain('personal space')
    // A bare name always means the personal space; the qualified name the group's task.
    expect(ok(await alice.api.getTask(name), 'getTask').groupId).toBeNull()
    expect(ok(await alice.api.getTask(`${group.name}/${name}`), 'getTask').groupId).toBe(group.id)

    const script = unique('same-script')
    const createScript = (scriptGroup?: string) => alice.api.call<Script>('createScript', { body: { name: script, group: scriptGroup } })
    expect(ok(await createScript(), 'createScript').ref).toBe(script)
    expect(ok(await createScript(group.id), 'createScript').ref).toBe(`${group.name}/${script}`)
    errorOf(await createScript(group.name), 409, 'alreadyExists')
    expect(ok(await alice.api.call<Script>('getScript', { path: { script: `${group.name}/${script}` } }), 'getScript').groupId).toBe(group.id)

    const credential = unique('same-cred')
    ok(await createCredential(alice.api, credential), 'createCredential')
    ok(await createCredential(alice.api, credential, group.id), 'createCredential')
    errorOf(await createCredential(alice.api, credential, group.name), 409, 'alreadyExists')

    // Identical content: one upload per space.
    const content = `${unique('dedupe')}\n`
    const first = await createUpload(alice.api, content, group.id)
    expect(first.status).toBe(201)
    const again = await createUpload(alice.api, content, group.name)
    expect(again.status).toBe(200)
    expect(again.body.id).toBe(first.body.id)
    const own = await createUpload(alice.api, content)
    expect(own.status).toBe(201)
    expect(own.body).toMatchObject({ ...personalOf(alice.id), sha256: first.body.sha256 })
    expect(own.body.id).not.toBe(first.body.id)
    expect(idsOf(await listAll<Upload>(alice.api, 'listUploads', { group: group.id }))).toEqual([first.body.id])
    expect(idsOf(await listAll<Upload>(alice.api, 'listUploads'))).not.toContain(first.body.id)
  })

  test(
    'group tasks are addressed as <group>/<name> with %2F through the proxy; revision and scan refs are qualified',
    { tag: ['@GROUP-009'] },
    async ({ adminApi, bob, carol, space, groups, cleanup }) => {
      // The first test of a worker that uses the shared space also builds its task.
      test.setTimeout(300_000)
      const { task, revision } = await space.task()
      const group = space.group
      const qualified = `${group.name}/${task.name}`
      expect(revision.ref).toBe(`${qualified}@${revision.number}`)
      expect(revision).toMatchObject({ ...inGroup(group), taskName: task.name })

      // The client sends the slash percent-encoded in one path segment; Traefik passes it to the orchestrator.
      const raw = await bob.api.request.get(`/api/tasks/${encodeURIComponent(qualified)}`)
      expect(raw.url()).toContain(`${group.name}%2F${task.name}`)
      expect(raw.status(), await raw.text()).toBe(200)
      expect(((await raw.json()) as Task).id).toBe(task.id)
      expect(ok(await bob.api.getRevision(qualified, 'latest'), 'getRevision').ref).toMatch(new RegExp(`^${qualified}@\\d+$`))
      expect(ok(await bob.api.getRevision(qualified, revision.number), 'getRevision').id).toBe(revision.id)
      const revisions = ok(await bob.api.call<Page<RevisionSummary>>('listRevisions', { path: { task: qualified } }), 'listRevisions').items
      expect(revisions.length).toBeGreaterThan(0)
      for (const item of revisions) expect(item.ref).toBe(`${qualified}@${item.number}`)

      // A scan of the qualified revision lands in the group and names it qualified.
      const scan = ok(await startIdle(bob.api, { revision: `${qualified}@${revision.number}` }), 'startScan')
      cleanup.defer(() => cancelIfActive(bob.api, scan.id))
      expect(scan).toMatchObject({ ...inGroup(group), userId: bob.id, revision: { id: revision.id, ref: revision.ref } })
      const latest = ok(await startIdle(bob.api, { revision: `${qualified}@latest` }), 'startScan')
      cleanup.defer(() => cancelIfActive(bob.api, latest.id))
      expect(latest.revision.ref).toMatch(new RegExp(`^${qualified}@\\d+$`))
      const summary = (await listAll<ScanSummary>(bob.api, 'listScans', { task: qualified })).find((item) => item.id === scan.id)
      expect(summary).toMatchObject({ ...inGroup(group), revision: { ref: revision.ref } })

      // A scan of the group's revision in another space (a group of bob and carol): the task's group is named only to
      // callers who can access it. Carol is no member of the task's group: a bare ref, and the revision without its space.
      const pair = await groups.create({ members: [bob, carol] })
      const elsewhere = ok(await startIdle(bob.api, { revision: revision.ref, group: pair.id }), 'startScan')
      cleanup.defer(() => cancelIfActive(bob.api, elsewhere.id))
      expect(elsewhere).toMatchObject({ ...inGroup(pair), revision: { id: revision.id, ref: revision.ref } })
      const bare = `${task.name}@${revision.number}`
      expect(ok(await carol.api.getScan(elsewhere.id), 'getScan')).toMatchObject({ ...inGroup(pair), revision: { id: revision.id, ref: bare } })
      const listed = (await listAll<ScanSummary>(carol.api, 'listScans', { group: pair.id })).find((item) => item.id === elsewhere.id)
      expect(listed?.revision.ref).toBe(bare)
      const scanRevision = (api: ApiClient) => api.call<Revision>('getScanRevision', { path: { scanId: elsewhere.id } })
      const hiddenSpace = ok(await scanRevision(carol.api), 'getScanRevision')
      expect(hiddenSpace).toMatchObject({ id: revision.id, ref: bare, groupId: null, group: null, ownerId: null })
      expect(JSON.stringify(hiddenSpace)).not.toContain(group.id)
      expect(JSON.stringify(hiddenSpace)).not.toContain(`${group.name}/`)
      // Members of the task's group and admins see it qualified.
      expect(ok(await scanRevision(bob.api), 'getScanRevision')).toMatchObject({ id: revision.id, ref: revision.ref, ...inGroup(group) })
      expect(ok(await adminApi.getScan(elsewhere.id), 'getScan').revision.ref).toBe(revision.ref)
      expect(ok(await scanRevision(adminApi), 'getScanRevision')).toMatchObject({ ref: revision.ref, ...inGroup(group) })

      // A bare name always means the caller's personal space, also for admins; admins reach groups by qualified name.
      errorOf(await bob.api.getTask(task.name), 404, 'notFound')
      errorOf(await adminApi.getTask(task.name), 404, 'notFound')
      expect(ok(await adminApi.getTask(qualified), 'getTask').id).toBe(task.id)

      // A non-member gets the same answer as for a task that does not exist.
      const hidden = errorOf(await carol.api.getTask(qualified), 404, 'notFound')
      const unknown = errorOf(await carol.api.getTask(`${group.name}/${unique('nosuch')}`), 404, 'notFound')
      expect(hidden).toEqual(unknown)
      errorOf(await carol.api.getTask(task.id), 404, 'notFound')
      errorOf(await startIdle(carol.api, { revision: `${qualified}@latest` }), 404, 'notFound')
      for (const ref of [`${qualified}/x`, `${group.name.toUpperCase()}/${task.name}`, `/${task.name}`, `${group.name}/`]) {
        expect((await bob.api.getTask(ref)).status, ref).toBe(404)
      }
    },
  )

  test(
    'lists default to every space of the caller and take at most one of group, userId and mine',
    { tag: ['@GROUP-010'] },
    async ({ adminApi, alice, bob, carol, space, cleanup }) => {
      // The first test of a worker that uses the shared space also builds its task.
      test.setTimeout(300_000)
      const { task, revision } = await space.task()
      const group = space.group
      const own = ok(await createTask(bob.api, unique('own')), 'createTask')
      cleanup.defer(() => bob.api.deleteTask(own.id))
      const tasks = async (api: ApiClient, query: Record<string, string | boolean> = {}) => idsOf(await listAll<Task>(api, 'listTasks', query))

      expect(await tasks(bob.api)).toEqual(expect.arrayContaining([task.id, own.id]))
      expect(await tasks(bob.api, { group: group.name })).toContain(task.id)
      expect(await tasks(bob.api, { group: group.id })).not.toContain(own.id)
      expect(await tasks(bob.api, { userId: bob.id })).toContain(own.id)
      expect(await tasks(bob.api, { userId: bob.id })).not.toContain(task.id)
      expect(await tasks(bob.api, { mine: true })).toEqual(expect.arrayContaining([task.id, own.id]))
      for (const query of [
        { group: group.id, mine: true },
        { group: group.id, userId: bob.id },
        { userId: bob.id, mine: true },
      ]) {
        errorOf(await bob.api.listTasks(query), 400, 'validationFailed')
      }
      errorOf(await bob.api.listTasks({ userId: alice.id }), 403, 'adminRequired')
      errorOf(await carol.api.listTasks({ group: group.id }), 404, 'notFound')
      expect(await tasks(carol.api)).not.toContain(task.id)

      // Admins: everything by default, a group, a user's personal space (not what the user created in groups), or their own.
      expect(await tasks(adminApi, { q: task.name })).toContain(task.id)
      expect(await tasks(adminApi, { group: group.id, q: task.name })).toEqual([task.id])
      expect(await tasks(adminApi, { userId: alice.id, q: task.name })).toEqual([])
      expect(await tasks(adminApi, { mine: true, q: task.name })).toEqual([])

      // Scans and jobs take the same selectors.
      const scan = ok(await startIdle(bob.api, { revision: revision.ref }), 'startScan')
      cleanup.defer(() => cancelIfActive(bob.api, scan.id))
      const scans = async (api: ApiClient, query: Record<string, string | boolean>) =>
        idsOf(await listAll<ScanSummary>(api, 'listScans', { task: task.id, ...query }))
      expect(await scans(alice.api, {})).toContain(scan.id)
      expect(await scans(alice.api, { group: group.id })).toContain(scan.id)
      expect(await scans(bob.api, { userId: bob.id })).not.toContain(scan.id)
      errorOf(await carol.api.listScans({ group: group.name }), 404, 'notFound')
      errorOf(await bob.api.listScans({ group: group.id, mine: true }), 400, 'validationFailed')
      // The scanDelete job of bob's group scan lives in the group: alice lists it there, not in her personal space.
      ok(await bob.api.cancelScan(scan.id), 'cancelScan')
      await waitForScanState(bob.api, scan.id, 'cancelled', 60_000)
      const deletion = ok(await bob.api.call<JobAccepted>('deleteScan', { path: { scanId: scan.id } }), 'deleteScan').job
      const jobs = async (api: ApiClient, query: Record<string, string | boolean>) =>
        idsOf(await listAll<Job>(api, 'listJobs', { kind: 'scanDelete', ...query })).filter((id) => id === deletion.id)
      expect(await jobs(alice.api, {})).toEqual([deletion.id])
      expect(await jobs(alice.api, { group: group.name })).toEqual([deletion.id])
      expect(await jobs(alice.api, { userId: alice.id })).toEqual([])
      expect(await jobs(bob.api, { userId: bob.id })).toEqual([])
      expect(await jobs(bob.api, { mine: true })).toEqual([deletion.id])
      errorOf(await carol.api.call('listJobs', { query: { group: group.id } }), 404, 'notFound')
      errorOf(await bob.api.call('listJobs', { query: { group: group.id, userId: bob.id } }), 400, 'validationFailed')

      // Uploads and credentials list one space: personal by default, or ?group.
      const shared = ok(await createUpload(alice.api, `${unique('shared')}\n`, group.id), 'createUpload')
      expect(idsOf(await listAll<Upload>(bob.api, 'listUploads', { group: group.id }))).toContain(shared.id)
      expect(idsOf(await listAll<Upload>(bob.api, 'listUploads'))).not.toContain(shared.id)
      errorOf(await carol.api.call('listUploads', { query: { group: group.id } }), 404, 'notFound')
      errorOf(await carol.api.call('listCredentials', { query: { group: group.id } }), 404, 'notFound')
    },
  )

  test('members publish, start, restart, export and delete each other’s group work', { tag: ['@GROUP-011'] }, async ({ alice, bob, carol, space, cleanup }) => {
    test.setTimeout(300_000)
    const { task } = await space.task()
    const group = space.group
    const qualified = `${group.name}/${task.name}`

    // Bob edits the task alice uploaded (an extra file, so the content differs from alice's published revision, which a
    // publish of identical content would return) and publishes a revision of it.
    ok(await writeTaskFiles(bob.api, qualified, { [`bob-${unique('note')}.txt`]: 'edited by bob\n' }), 'writeTaskFiles')
    const published = ok(await bob.api.publishRevision(qualified, { message: 'published by bob' }), 'publishRevision')
    expect(published).toMatchObject({ ...inGroup(group), userId: bob.id, taskId: task.id, ref: `${qualified}@${published.number}` })
    const ready = await waitForRevision(alice.api, task.id, published.id)
    expect(ready.state, JSON.stringify(ready.errors)).toBe('ready')

    // Alice starts a scan of bob's revision; bob cancels and restarts it: the clone stays in the group, bob created it.
    const scan = ok(await startIdle(alice.api, { revision: ready.id }), 'startScan')
    cleanup.defer(() => cancelIfActive(alice.api, scan.id))
    expect(scan).toMatchObject({ ...inGroup(group), userId: alice.id })
    ok(await bob.api.cancelScan(scan.id), 'cancelScan')
    await waitForScanState(bob.api, scan.id, 'cancelled', 60_000)
    const clone = ok(await scanOps(bob.api).restart(scan.id), 'restartScan')
    cleanup.defer(() => cancelIfActive(bob.api, clone.id))
    expect(clone).toMatchObject({ ...inGroup(group), clonedFrom: scan.id, userId: bob.id })

    // An export one member requested is read by the other.
    const exported = ok(await exportScan(bob.api, scan.id), 'exportScan')
    expect(exported).toMatchObject({ ...inGroup(group), userId: bob.id, scanId: scan.id })
    expect(ok(await alice.api.call<Export>('getExport', { path: { exportId: exported.id } }), 'getExport').id).toBe(exported.id)
    errorOf(await carol.api.call('getExport', { path: { exportId: exported.id } }), 404, 'notFound')

    // Alice deletes bob's clone; the scanDelete job lives in the group and is bob's to follow too.
    ok(await alice.api.cancelScan(clone.id), 'cancelScan')
    await waitForScanState(alice.api, clone.id, 'cancelled', 60_000)
    const deleted = ok(await alice.api.call<JobAccepted>('deleteScan', { path: { scanId: clone.id } }), 'deleteScan')
    const job = ok(await bob.api.getJob(deleted.job.id), 'getJob')
    expect(job).toMatchObject({ kind: 'scanDelete', ...inGroup(group), userId: alice.id, subject: { kind: 'scan', id: clone.id } })
    errorOf(await carol.api.getJob(deleted.job.id), 404, 'notFound')
  })

  test(
    'references of a create lie in the target space: uploads, test-run uploads, git credentials and script-run scans',
    { tag: ['@GROUP-012'] },
    async ({ alice, bob, space, cleanup }) => {
      test.setTimeout(300_000)
      const { task, revision } = await space.task()
      const group = space.group
      const mine = ok(await createUpload(alice.api, `${unique('mine')}\n`), 'createUpload')
      const ours = ok(await createUpload(alice.api, `${unique('ours')}\n`, group.id), 'createUpload')
      const start = async (body: Record<string, unknown>) => {
        const response = await startIdle(alice.api, { revision: revision.ref, ...body })
        if (response.status === 201) cleanup.defer(() => cancelIfActive(alice.api, response.body.id))
        return response
      }

      // Without `group` the scan lands in the revision's task's space: only that space's uploads.
      errorOf(await start({ taskConfig: { lists: [mine.id] } }), 404, 'notFound')
      const groupScan = ok(await start({ taskConfig: { lists: [ours.id] } }), 'startScan')
      expect(groupScan).toMatchObject({ ...inGroup(group), uploadIds: [ours.id] })
      // `group: null` runs the group's revision in the personal space: only personal uploads.
      errorOf(await start({ group: null, taskConfig: { lists: [ours.id] } }), 404, 'notFound')
      const personalScan = ok(await start({ group: null, taskConfig: { lists: [mine.id] } }), 'startScan')
      expect(personalScan).toMatchObject({ ...personalOf(alice.id), userId: alice.id, uploadIds: [mine.id] })

      // A test run of the group task never reads an upload of another space: it fails with a config error.
      const own = ok(await createUpload(bob.api, `${unique('bob')}\n`), 'createUpload')
      const run = ok(
        await bob.api.call<TestRun>('testTask', {
          path: { task: `${group.name}/${task.name}` },
          body: { taskConfig: { lists: [own.id] }, scanConfig: { count: 1 }, limit: 1 },
          query: { wait: 120 },
        }),
        'testTask',
      )
      expect(run).toMatchObject({ ...inGroup(group), userId: bob.id })
      const settled = await waitFor(
        'the test run settles',
        async () => ok(await bob.api.call<TestRun>('getTestRun', { path: { testRunId: run.id }, query: { wait: 50 } }), 'getTestRun'),
        (current) => ['completed', 'failed', 'cancelled'].includes(current.state),
        { timeoutMs: 240_000, intervalMs: 0 },
      )
      expect(settled.state).toBe('failed')
      expect(settled.errors).toContainEqual(expect.objectContaining({ phase: 'config', message: `upload ${own.id} not found` }))

      // A git import into the group takes only a credential of the group space (checked before any clone).
      const credential = ok(await createCredential(alice.api, unique('git')), 'createCredential')
      const imported = await alice.api.call('importGitTask', { body: { url: GIT_REPOS.single, credentialId: credential.id, group: group.id } })
      expect(errorOf(imported, 404, 'notFound').message).toBe('credential not found')

      // A group script binds only scans of the group space.
      const script = ok(await alice.api.call<Script>('createScript', { body: { name: unique('refs'), group: group.id } }), 'createScript')
      const foreign = await alice.api.call('startScriptRun', { path: { script: script.ref }, body: { scans: [personalScan.id] } })
      expect(errorOf(foreign, 404, 'notFound').message).toContain(personalScan.id)
    },
  )
})

test.describe('moves', () => {
  test(
    'tasks, scans, uploads and credentials move between spaces with their derived documents; the old space loses access',
    { tag: ['@GROUP-013'] },
    async ({ alice, bob, groups, space, cleanup }) => {
      test.setTimeout(300_000)
      const [shared, pair, solo] = await Promise.all([space.task(), groups.create({ members: [alice, bob] }), groups.create({ members: [alice] })])

      // A task with a (statically failed, so quickly built) revision and its build job.
      const name = unique('mv')
      const uploaded = ok(await uploadTaskInto(alice.api, fixtureTaskDir('hostile-label'), name, { publish: true }), 'uploadTask')
      const revision = await waitForRevision(alice.api, uploaded.task.id, uploaded.revision!.id)
      expect(revision.state).toBe('failed')
      errorOf(await bob.api.getTask(uploaded.task.id), 404, 'notFound')
      const moved = ok(await move<Task>(alice.api, 'task', name, pair.name), 'moveTask')
      expect(moved).toMatchObject({ id: uploaded.task.id, name, userId: alice.id, ...inGroup(pair) })
      expect(ok(await bob.api.getRevision(`${pair.name}/${name}`, 1), 'getRevision')).toMatchObject({
        id: revision.id,
        userId: alice.id,
        ref: `${pair.name}/${name}@1`,
        ...inGroup(pair),
      })
      const build = (await listAll<Job>(bob.api, 'listJobs', { group: pair.id, kind: 'revisionBuild' })).find((job) => job.subject.id === revision.id)
      expect(build).toMatchObject({ userId: alice.id, ...inGroup(pair) })
      errorOf(await alice.api.getTask(name), 404, 'notFound')
      // Into the current space nothing changes; into a group of alice only, bob loses access at once.
      expect(ok(await move<Task>(bob.api, 'task', uploaded.task.id, pair.id), 'moveTask')).toMatchObject(inGroup(pair))
      expect(ok(await move<Task>(alice.api, 'task', uploaded.task.id, solo.id), 'moveTask').groupId).toBe(solo.id)
      errorOf(await bob.api.getTask(uploaded.task.id), 404, 'notFound')
      errorOf(await bob.api.call('getRevision', { path: { task: uploaded.task.id, revision: '1' } }), 404, 'notFound')
      // A group the caller is not a member of is 404; null is the caller's own personal space.
      const bobs = ok(await createTask(bob.api, unique('bobs')), 'createTask')
      cleanup.defer(() => bob.api.deleteTask(bobs.id))
      expect(errorOf(await move(bob.api, 'task', bobs.id, solo.name), 404, 'notFound').message).toBe('group not found')
      expect(ok(await move<Task>(alice.api, 'task', uploaded.task.id, null), 'moveTask')).toMatchObject(personalOf(alice.id))

      // A scan moves with its exports and records the move in its events.
      const scan = ok(await startIdle(alice.api, { revision: shared.revision.ref, group: null }), 'startScan')
      cleanup.defer(() => cancelIfActive(alice.api, scan.id))
      ok(await alice.api.cancelScan(scan.id), 'cancelScan')
      await waitForScanState(alice.api, scan.id, 'cancelled', 60_000)
      const exported = ok(await exportScan(alice.api, scan.id), 'exportScan')
      expect(exported).toMatchObject(personalOf(alice.id))
      errorOf(await bob.api.getScan(scan.id), 404, 'notFound')
      expect(ok(await move<Scan>(alice.api, 'scan', scan.id, pair.id), 'moveScan')).toMatchObject({ id: scan.id, userId: alice.id, ...inGroup(pair) })
      expect(ok(await bob.api.call<Export>('getExport', { path: { exportId: exported.id } }), 'getExport')).toMatchObject({
        userId: alice.id,
        ...inGroup(pair),
      })
      expect(await eventTypes(bob.api, scan.id, 'scan.moved')).toEqual(['scan.moved'])
      const events = ok(await scanOps(bob.api).events(scan.id, { type: 'scan.moved' }), 'listScanEvents').items
      expect(events[0]?.data).toMatchObject({ from: { groupId: null }, to: { groupId: pair.id }, by: alice.id })

      // Uploads and credentials move as metadata.
      const upload = ok(await createUpload(alice.api, `${unique('mv')}\n`), 'createUpload')
      expect(ok(await move<Upload>(alice.api, 'upload', upload.id, pair.name), 'moveUpload')).toMatchObject({
        id: upload.id,
        userId: alice.id,
        ...inGroup(pair),
      })
      expect(ok(await bob.api.call<Upload>('getUpload', { path: { uploadId: upload.id } }), 'getUpload').sha256).toBe(upload.sha256)
      const credential = ok(await createCredential(alice.api, unique('mv')), 'createCredential')
      expect(ok(await move<Credential>(alice.api, 'credential', credential.id, pair.id), 'moveCredential')).toMatchObject({
        id: credential.id,
        userId: alice.id,
        ...inGroup(pair),
      })
      const listed = ok(await bob.api.call<{ items: Credential[] }>('listCredentials', { query: { group: pair.id } }), 'listCredentials').items
      expect(idsOf(listed)).toContain(credential.id)
      expect(idsOf(ok(await alice.api.call<{ items: Credential[] }>('listCredentials'), 'listCredentials').items)).not.toContain(credential.id)
    },
  )

  test(
    'moves are refused with 409 for a taken name or folder, a used upload, an active script run and a scan a run reads',
    { tag: ['@GROUP-014'] },
    async ({ alice, groups, space, cleanup }) => {
      test.setTimeout(420_000)
      const [shared, group] = await Promise.all([space.task(), groups.create({ members: [alice] })])

      // A task or credential name the target holds already.
      const name = unique('taken')
      ok(await createTask(alice.api, name), 'createTask')
      ok(await createTask(alice.api, name, group.id), 'createTask')
      expect(errorOf(await move(alice.api, 'task', name, group.id), 409, 'alreadyExists').message).toContain(`group ${group.name}`)
      const credentialName = unique('taken')
      const credential = ok(await createCredential(alice.api, credentialName), 'createCredential')
      ok(await createCredential(alice.api, credentialName, group.id), 'createCredential')
      errorOf(await move(alice.api, 'credential', credential.id, group.id), 409, 'alreadyExists')

      // A folder a member created in the group workspace (no task of that name) is never overwritten.
      const folder = unique('folder')
      await runInWorkspace(`groups/${group.id}`, `mkdir /w/${folder} && echo kept > /w/${folder}/note.txt`)
      ok(await createTask(alice.api, folder), 'createTask')
      expect(errorOf(await move(alice.api, 'task', folder, group.name), 409, 'alreadyExists').message).toContain('folder')
      expect(ok(await alice.api.getTask(folder), 'getTask')).toMatchObject(personalOf(alice.id))
      expect(await runInWorkspace(`groups/${group.id}`, `cat /w/${folder}/note.txt`)).toBe('kept\n')

      // An upload whose content the target holds, and one a scan outside the target uses (counts only).
      const content = `${unique('twin')}\n`
      const twin = ok(await createUpload(alice.api, content), 'createUpload')
      const groupTwin = ok(await createUpload(alice.api, content, group.id), 'createUpload')
      expect(errorOf(await move(alice.api, 'upload', twin.id, group.id), 409, 'alreadyExists').details).toMatchObject({ uploadId: groupTwin.id })
      const used = ok(await createUpload(alice.api, `${unique('used')}\n`), 'createUpload')
      const scan = ok(await startIdle(alice.api, { revision: shared.revision.ref, group: null, taskConfig: { lists: [used.id] } }), 'startScan')
      cleanup.defer(() => cancelIfActive(alice.api, scan.id))
      expect(errorOf(await move(alice.api, 'upload', used.id, group.id), 409, 'uploadInUse').details).toEqual({ scans: 1, testRuns: 0 })

      // A script with an unfinished run cannot move, and neither can a scan the run reads.
      const script = await uploadScriptInto(alice.api, probeScriptFiles(), unique('busy'))
      const run = await startRun(alice.api, script.id, { scans: [scan.id], config: { mode: 'wait', label: 'move' } })
      cleanup.defer(() => alice.api.call('cancelScriptRun', { path: { scriptRunId: run.id } }))
      expect(errorOf(await move(alice.api, 'script', script.id, group.id), 409, 'invalidState').details).toMatchObject({ activeRuns: 1 })
      expect(errorOf(await move(alice.api, 'scan', scan.id, group.id), 409, 'invalidState').details).toMatchObject({ scriptRuns: 1 })

      // Once the run is cancelled (and its job ended) both move, and the run follows its script.
      ok(await alice.api.call('cancelScriptRun', { path: { scriptRunId: run.id } }), 'cancelScriptRun')
      await waitForScriptRun(alice.api, run.id, 'cancelled')
      expect(ok(await move<Scan>(alice.api, 'scan', scan.id, group.id), 'moveScan').groupId).toBe(group.id)
      const movedScript = await waitFor(
        'the script moves once its run job ended',
        () => move<Script>(alice.api, 'script', script.id, group.id),
        (response) => response.status !== 409,
        { timeoutMs: 120_000, intervalMs: 2000 },
      )
      expect(ok(movedScript, 'moveScript')).toMatchObject({ id: script.id, ref: `${group.name}/${script.name}`, ...inGroup(group) })
      expect(ok(await alice.api.call<ScriptRun>('getScriptRun', { path: { scriptRunId: run.id } }), 'getScriptRun')).toMatchObject({
        scriptRef: `${group.name}/${script.name}`,
        ...inGroup(group),
      })
    },
  )
})

test.describe('export links of a group space', () => {
  test(
    'a removed member’s export link answers 410 while a remaining member’s works, and a scan move ends the links of those who cannot read its new space',
    { tag: ['@GROUP-023'] },
    async ({ adminApi, alice, bob, carol, groups, space, cleanup }) => {
      test.setTimeout(300_000)
      const [shared, group] = await Promise.all([space.task(), groups.create({ members: [alice, bob, carol] })])

      // A scan of alice's that never ran (cancelled, no analyses), moved into the group, and bob's parquet export of it.
      const scan = ok(await startIdle(alice.api, { revision: shared.revision.ref, group: null }), 'startScan')
      cleanup.defer(() => cancelIfActive(alice.api, scan.id))
      ok(await alice.api.cancelScan(scan.id), 'cancelScan')
      await waitForScanState(alice.api, scan.id, 'cancelled', 60_000)
      expect(ok(await move<Scan>(alice.api, 'scan', scan.id, group.id), 'moveScan')).toMatchObject(inGroup(group))
      const exported = await readyParquetExport(bob.api, scan.id)
      expect(exported).toMatchObject({ ...inGroup(group), userId: bob.id, format: 'parquet' })

      // Every member gets links of their own; each works.
      const linksOf = async (member: Member) => ok(await member.api.call<ExportLinks>('getExportLinks', { path: { exportId: exported.id } }), 'getExportLinks')
      const [aliceLinks, bobLinks, carolLinks] = await Promise.all([linksOf(alice), linksOf(bob), linksOf(carol)])
      expect(new Set([aliceLinks.base, bobLinks.base, carolLinks.base]).size).toBe(3)
      for (const links of [aliceLinks, bobLinks, carolLinks]) expect((await fetchExportObject(links, 'manifest.json')).length).toBe(links.manifest.bytes)

      // Carol leaves the group: her link answers 410 at its next request, bob's keeps working.
      ok(await removeMember(adminApi, group.id, carol.id), 'removeGroupMember')
      await expect.poll(() => linkStatus(carolLinks), { timeout: 20_000, intervals: [1_000] }).toBe(410)
      expect((await fetchExportObject(bobLinks, 'manifest.json')).length).toBe(bobLinks.manifest.bytes)
      errorOf(await carol.api.call('getExportLinks', { path: { exportId: exported.id } }), 404, 'notFound')

      // Alice moves the scan (and its export) into her personal space: bob can no longer read it, alice still can.
      expect(ok(await move<Scan>(alice.api, 'scan', scan.id, null), 'moveScan')).toMatchObject(personalOf(alice.id))
      await expect.poll(() => linkStatus(bobLinks), { timeout: 20_000, intervals: [1_000] }).toBe(410)
      expect((await fetchExportObject(aliceLinks, 'manifest.json')).length).toBe(aliceLinks.manifest.bytes)
    },
  )
})

test.describe('a task being moved', () => {
  test(
    'a task with a move marker refuses writes, snapshots, deletion and further moves, and a same-named upload never takes its folder',
    { tag: ['@GROUP-022'] },
    async ({ alice, groups, docker, cleanup }) => {
      const group = await groups.create({ members: [alice] })
      const name = unique('moving')
      const task = ok(await createTask(alice.api, name), 'createTask')
      const yaml = ok(await alice.api.call<{ content: string }>('readTaskFile', { path: { task: task.id }, query: { path: 'scantor.yaml' } }), 'readTaskFile')
      // White-box: the state of a move into the group between its first step (the document names the target and
      // carries the marker) and the rename of the folder, which is still in alice's personal workspace.
      const setMarker = (marked: boolean) =>
        docker.mongosh(
          marked
            ? `db.tasks.updateOne({ _id: ${JSON.stringify(task.id)} }, { $set: { spaceId: ${JSON.stringify(group.id)}, groupId: ${JSON.stringify(group.id)}, moving: { from: { spaceId: ${JSON.stringify(alice.id)}, groupId: null }, to: { spaceId: ${JSON.stringify(group.id)}, groupId: ${JSON.stringify(group.id)} }, at: new Date() } } })`
            : `db.tasks.updateOne({ _id: ${JSON.stringify(task.id)} }, { $set: { spaceId: ${JSON.stringify(alice.id)}, groupId: null, moving: null } })`,
          { as: 'root' },
        )
      cleanup.defer(async () => {
        await setMarker(false)
        await alice.api.deleteTask(task.id)
      })
      await setMarker(true)

      const refused = (response: Parameters<typeof errorOf>[0], what: string) =>
        expect(errorOf(response, 409, 'invalidState').message, what).toBe(`task ${name} is being moved; retry when the move finished`)
      // Further moves, also into the target the marker names.
      refused(await move(alice.api, 'task', task.id, group.id), 'moveTask into the target')
      refused(await move(alice.api, 'task', task.id, null), 'moveTask back')
      // File writes and deletes, snapshots (publishing) and the deletion.
      refused(await alice.api.call('writeTaskFiles', { path: { task: task.id }, body: { files: { 'notes.txt': 'x' } } }), 'writeTaskFiles')
      refused(await alice.api.call('deleteTaskFile', { path: { task: task.id }, query: { path: 'scantor.yaml' } }), 'deleteTaskFile')
      refused(await alice.api.call('publishRevision', { path: { task: task.id }, body: {} }), 'publishRevision')
      expect(errorOf(await alice.api.deleteTask(task.id), 409, 'invalidState').message).toContain('is being moved')

      // A new task of the same name in the space the task is leaving never replaces its folder, even with force.
      const upload = await uploadTaskInto(alice.api, exampleTaskDir('echo'), name, { force: true })
      expect(errorOf(upload, 409, 'invalidState').message).toBe(`a task named ${name} is being moved out of this space; retry when the move finished`)
      expect(idsOf(await listAll<Task>(alice.api, 'listTasks', { userId: alice.id, q: name }))).toEqual([])

      // Without the marker the task and its folder are unchanged.
      await setMarker(false)
      expect(
        ok(await alice.api.call<{ content: string }>('readTaskFile', { path: { task: task.id }, query: { path: 'scantor.yaml' } }), 'readTaskFile').content,
      ).toBe(yaml.content)
      expect(ok(await alice.api.getTask(name), 'getTask')).toMatchObject({ id: task.id, ...personalOf(alice.id) })
    },
  )
})

test.describe('script runs of a group', () => {
  test(
    'a group script reads another member’s scans; a restart by another member needs the secrets again',
    { tag: ['@GROUP-011', '@GROUP-015'] },
    async ({ alice, bob, carol, space, cleanup }) => {
      test.setTimeout(420_000)
      const { revision } = await space.task()
      const group = space.group
      const scan = ok(await startIdle(bob.api, { revision: revision.ref, name: unique('read-me') }), 'startScan')
      cleanup.defer(() => cancelIfActive(bob.api, scan.id))
      const script = await uploadScriptInto(alice.api, probeScriptFiles(), unique('probe'), group.name)
      expect(script).toMatchObject({ ...inGroup(group), ref: `${group.name}/${script.name}` })

      const run = await startRun(alice.api, script.ref, { scans: [scan.id], config: { mode: 'ok' }, secrets: { PROBE_TOKEN: 'from-alice' } })
      expect(run).toMatchObject({
        ...inGroup(group),
        userId: alice.id,
        scriptRef: script.ref,
        secrets: ['PROBE_TOKEN'],
        scans: [{ id: scan.id, name: scan.name }],
      })
      const done = await waitForScriptRun(bob.api, run.id, 'completed')
      expect((done.result as ProbeResult).scans).toEqual([scan.name])
      errorOf(await carol.api.call('getScriptRun', { path: { scriptRunId: run.id } }), 404, 'notFound')

      // Bob restarts alice's run: her secrets are never reused for code another member starts.
      const restart = (api: ApiClient, body: Record<string, unknown> = {}) => api.call<ScriptRun>('restartScriptRun', { path: { scriptRunId: run.id }, body })
      const refused = errorOf(await restart(bob.api), 400, 'validationFailed')
      expect(refused.details?.issues).toEqual([expect.objectContaining({ path: 'secrets.PROBE_TOKEN' })])
      const bobs = await restart(bob.api, { secrets: { PROBE_TOKEN: 'from-bob' } })
      expect(bobs.status, bobs.raw.toString('utf8')).toBe(201)
      expect(bobs.body).toMatchObject({ ...inGroup(group), userId: bob.id, secrets: ['PROBE_TOKEN'] })
      // The starter restarts with the original secrets.
      const alices = await restart(alice.api)
      expect(alices.status, alices.raw.toString('utf8')).toBe(201)
      expect(alices.body).toMatchObject({ userId: alice.id, secrets: ['PROBE_TOKEN'] })
      for (const id of [bobs.body.id, alices.body.id]) await waitForScriptRun(alice.api, id, 'completed')
    },
  )
})

test.describe('deletion and purge', () => {
  test(
    'a group that holds resources cannot be deleted; an empty one disappears at once and its job removes it',
    { tag: ['@GROUP-016'] },
    async ({ adminApi, alice, groups }) => {
      test.setTimeout(240_000)
      const group = await groups.create({ members: [alice] })
      const upload = ok(await createUpload(alice.api, `${unique('held')}\n`, group.id), 'createUpload')
      const credential = ok(await createCredential(alice.api, unique('held'), group.id), 'createCredential')

      const inUse = errorOf(await adminApi.call('deleteGroup', { path: { group: group.name } }), 409, 'groupInUse')
      expect(inUse.details).toEqual({ tasks: 0, scripts: 0, scans: 0, uploads: 1, credentials: 1 })
      expect(ok(await getGroup(alice.api, group.id), 'getGroup').deleting).toBe(false)

      expect((await alice.api.call('deleteUpload', { path: { uploadId: upload.id } })).status).toBe(204)
      expect((await alice.api.call('deleteCredential', { path: { credentialId: credential.id } })).status).toBe(204)
      const accepted = await adminApi.call<JobAccepted>('deleteGroup', { path: { group: group.id } })
      expect(accepted.status, accepted.raw.toString('utf8')).toBe(202)
      expect(accepted.body.job).toMatchObject({ id: expect.stringMatching(UUID), kind: 'groupDelete' })

      // Gone for members at once; nothing lands in it any more.
      errorOf(await getGroup(alice.api, group.id), 404, 'notFound')
      expect(idsOf(ok(await listGroups(alice.api), 'listGroups').items)).not.toContain(group.id)
      expect(idsOf(await accountGroups(alice.api))).not.toContain(group.id)
      errorOf(await createTask(alice.api, unique('late'), group.id), 404, 'notFound')
      const marked = await getGroup(adminApi, group.id)
      if (marked.status === 200) expect(marked.body.deleting).toBe(true)

      const job = await waitForJob(adminApi, accepted.body.job.id, 180_000)
      expect(job.state, JSON.stringify(job.error)).toBe('succeeded')
      errorOf(await getGroup(adminApi, group.id), 404, 'notFound')
    },
  )

  test(
    'deleting a user removes them from their groups and keeps what they created there',
    { tag: ['@GROUP-017'] },
    async ({ adminApi, openapi, alice, groups }) => {
      test.setTimeout(300_000)
      const group = await groups.create({ members: [alice] })
      const frank = await createPlatformTenant(adminApi, openapi, { prefix: 'purged' })
      try {
        ok(await addMember(adminApi, group.id, frank.id), 'addGroupMember')
        const created = await withKeyClient(openapi, frank, async (api) => ({
          task: ok(await createTask(api, unique('left'), group.id), 'createTask'),
          upload: ok(await createUpload(api, `${unique('left')}\n`, group.id), 'createUpload'),
          personal: ok(await createTask(api, unique('gone')), 'createTask'),
        }))

        const purge = ok(await adminApi.deleteUser(frank.id), 'deleteUser')
        const job = await waitForJob(adminApi, purge.job.id, 240_000)
        expect(job.state, JSON.stringify(job.error)).toBe('succeeded')

        expect(ok(await alice.api.getTask(`${group.name}/${created.task.name}`), 'getTask')).toMatchObject({
          id: created.task.id,
          userId: frank.id,
          ...inGroup(group),
        })
        expect(ok(await alice.api.call<Upload>('getUpload', { path: { uploadId: created.upload.id } }), 'getUpload').userId).toBe(frank.id)
        expect(ok(await getGroup(adminApi, group.id), 'getGroup').members.map((member) => member.id)).toEqual([alice.id])
        errorOf(await adminApi.getTask(created.personal.id), 404, 'notFound')
      } finally {
        await deletePlatformTenant(adminApi, frank)
      }
    },
  )

  test(
    'the purge waits while a group scan runs on a personal task and keeps the personal upload such a scan uses',
    { tag: ['@GROUP-021'] },
    async ({ adminApi, openapi, alice, groups, cleanup }) => {
      // A build, a purge that waits up to its 60 s recheck after the cancel, and the purges of other workers ahead of it.
      test.setTimeout(600_000)
      const group = await groups.create({ members: [alice] })
      const frank = await createPlatformTenant(adminApi, openapi, { prefix: 'purge-wait' })
      const dir = await lifecycleTask()
      try {
        ok(await addMember(adminApi, group.id, frank.id), 'addGroupMember')
        // Frank's personal task and upload, and a scan of both that frank moves into the group: a group scan that runs
        // on a personal revision and references a personal upload.
        const { task, scan, upload } = await withKeyClient(openapi, frank, async (api) => {
          const uploaded = ok(await uploadTaskInto(api, dir, unique('own'), { publish: true, wait: 120 }), 'uploadTask')
          const revision = await waitForRevision(api, uploaded.task.id, uploaded.revision!.id)
          expect(revision.state, JSON.stringify(revision.errors)).toBe('ready')
          const upload = ok(await createUpload(api, `${unique('kept')}\n`), 'createUpload')
          const scan = ok(await startIdle(api, { revision: revision.id, taskConfig: { lists: [upload.id] } }), 'startScan')
          expect(ok(await move<Scan>(api, 'scan', scan.id, group.id), 'moveScan')).toMatchObject(inGroup(group))
          return { task: uploaded.task, scan, upload }
        })
        cleanup.defer(() => cancelIfActive(alice.api, scan.id))

        // The purge starts (frank leaves the group first) and then waits at the revisions of frank's personal task,
        // which the running group scan uses.
        const purge = ok(await adminApi.deleteUser(frank.id), 'deleteUser')
        await waitFor(
          'the purge removes frank from the group',
          () => getGroup(adminApi, group.id),
          (response) => response.status === 200 && !response.body.members.some((member) => member.id === frank.id),
          { timeoutMs: 180_000, intervalMs: 1000 },
        )
        await new Promise((resolve) => setTimeout(resolve, 20_000))
        const waiting = ok(await adminApi.getJob(purge.job.id), 'getJob')
        expect(['queued', 'running'], `the purge waits for the scan: ${JSON.stringify(waiting)}`).toContain(waiting.state)
        expect(ok(await adminApi.getTask(task.id), 'getTask').id).toBe(task.id)

        // Once a member cancelled the scan, the purge finishes.
        ok(await alice.api.cancelScan(scan.id), 'cancelScan')
        await waitForScanState(alice.api, scan.id, 'cancelled', 90_000)
        const job = await waitForJob(adminApi, purge.job.id, 240_000)
        expect(job.state, JSON.stringify(job.error)).toBe('succeeded')
        errorOf(await adminApi.getTask(task.id), 404, 'notFound')

        // The scan stays with the group, and the upload it references stays in frank's personal space: admins reach it,
        // the members do not. A restart answers 409 revisionUnavailable: the purge removed the revision of frank's
        // personal task once no scan ran on it any more.
        expect(ok(await alice.api.getScan(scan.id), 'getScan')).toMatchObject({ userId: frank.id, uploadIds: [upload.id], ...inGroup(group) })
        expect(ok(await adminApi.call<Upload>('getUpload', { path: { uploadId: upload.id } }), 'getUpload')).toMatchObject({
          id: upload.id,
          userId: frank.id,
          ...personalOf(frank.id),
        })
        errorOf(await alice.api.call('getUpload', { path: { uploadId: upload.id } }), 404, 'notFound')
        expect(idsOf(await listAll<Upload>(alice.api, 'listUploads', { group: group.id }))).not.toContain(upload.id)
        errorOf(await alice.api.call('restartScan', { path: { scanId: scan.id }, body: {} }), 409, 'revisionUnavailable')
      } finally {
        await removeDir(dir)
        await deletePlatformTenant(adminApi, frank)
      }
    },
  )
})

test.describe('policies of a group space', () => {
  test(
    'the group’s maxWorkers caps the workers of its scans with the pending reason groupMaxWorkers',
    { tag: ['@GROUP-018'] },
    async ({ adminApi, alice, space, cleanup }) => {
      test.setTimeout(300_000)
      const { revision } = await space.task()
      const group = space.group
      ok(await adminApi.call('updateGroup', { path: { group: group.id }, body: { maxWorkers: 1 } }), 'updateGroup')
      cleanup.defer(async () => ok(await adminApi.call('updateGroup', { path: { group: group.id }, body: { maxWorkers: group.maxWorkers } }), 'updateGroup'))

      // The scheduler yields slowly, so it holds the group's only worker while the runner waits.
      const scan = ok(await alice.api.startScan({ revision: revision.ref, scanConfig: { count: 30, item_delay: 10 }, settings: SMALL_SETTINGS }), 'startScan')
      cleanup.defer(() => cancelIfActive(alice.api, scan.id))
      const pendingOf = (current: Scan) => current.conditions.find((condition) => condition.type === 'workersPending')
      const capped = await waitFor(
        'the runner waits for the group’s worker limit',
        () => getScan(alice.api, scan.id),
        (current) => (pendingOf(current)?.details as { reasons?: Record<string, number> } | undefined)?.reasons?.groupMaxWorkers === 1,
        { timeoutMs: 240_000, intervalMs: 2000 },
      )
      expect(pendingOf(capped)?.details).toEqual({ count: 1, reasons: { groupMaxWorkers: 1 } })
      const workers = ok(await alice.api.listScanWorkers(scan.id), 'listScanWorkers').items
      const runner = workers.find((worker: Worker) => worker.role === 'runner')
      expect(runner).toMatchObject({ state: 'pending', stateReason: { code: 'groupMaxWorkers' } })
      expect(workers.find((worker: Worker) => worker.role === 'scheduler')?.state).not.toBe('pending')
    },
  )

  test('privileged revisions follow the space’s permission, not the member’s', { tag: ['@GROUP-019'] }, async ({ adminApi, alice, groups, cleanup }) => {
    test.setTimeout(420_000)
    const group = await groups.create({ members: [alice], canRunPrivileged: true })
    const dir = await exampleWithDefaults('sleep', { privileged: true })
    try {
      // Alice may not run privileged tasks herself, but the group may: the revision builds in the group.
      expect(ok(await alice.api.getAccount(), 'getAccount').canRunPrivileged).toBe(false)
      const uploaded = ok(await uploadTaskInto(alice.api, dir, unique('priv'), { group: group.name, publish: true, wait: 120 }), 'uploadTask')
      const revision = await waitForRevision(alice.api, uploaded.task.id, uploaded.revision!.id)
      expect(revision).toMatchObject({ state: 'ready', privileged: true, ...inGroup(group) })
      const scan = ok(await startIdle(alice.api, { revision: revision.id }), 'startScan')
      cleanup.defer(() => cancelIfActive(alice.api, scan.id))
      expect(scan).toMatchObject(inGroup(group))
      errorOf(await startIdle(alice.api, { revision: revision.id, group: null }), 403, 'privilegedNotAllowed')

      // The same folder in her personal space does not build.
      const personal = ok(await uploadTaskInto(alice.api, dir, unique('priv-own'), { publish: true, wait: 120 }), 'uploadTask')
      cleanup.defer(() => alice.api.deleteTask(personal.task.id))
      expect((await waitForRevision(alice.api, personal.task.id, personal.revision!.id)).state).toBe('failed')

      // Once the group loses the permission, starting the revision there is refused too.
      ok(await adminApi.call('updateGroup', { path: { group: group.id }, body: { canRunPrivileged: false } }), 'updateGroup')
      errorOf(await startIdle(alice.api, { revision: revision.id }), 403, 'privilegedNotAllowed')
    } finally {
      await removeDir(dir)
    }
  })

  test(
    'notifications of a group scan reach every subscribed member with the group name in the title',
    { tag: ['@GROUP-020'] },
    async ({ alice, bob, carol, space, request }) => {
      test.setTimeout(300_000)
      const { revision } = await space.task()
      const members = [alice, bob, carol]
      const topics = members.map(() => unique('group-notif'))
      const subscribe = (member: Member, topic: string, enabled: boolean) =>
        member.api.call('updateNotificationSettings', { body: { ntfy: { topic, enabled, triggers: ['scanFinished'] } } })
      for (const [index, member] of members.entries()) ok(await subscribe(member, topics[index]!, true), 'updateNotificationSettings')
      try {
        const scan = ok(await alice.api.startScan({ revision: revision.ref, scanConfig: { count: 1 }, settings: SMALL_SETTINGS }), 'startScan')
        await waitForScanState(alice.api, scan.id, 'completed', 240_000)
        const title = `${space.group.name}: Scan ${scan.id.slice(0, 8)} completed`
        for (const topic of topics.slice(0, 2)) {
          await expect.poll(async () => (await ntfyMessages(request, topic)).map((message) => message.title), { timeout: 60_000 }).toContain(title)
        }
        // Carol is no member: she never hears of it.
        expect((await ntfyMessages(request, topics[2]!)).map((message) => message.title)).not.toContain(title)
      } finally {
        for (const [index, member] of members.entries()) await subscribe(member, topics[index]!, false)
      }
    },
  )
})

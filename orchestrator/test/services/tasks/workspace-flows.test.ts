import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialDoc, GroupDoc, TaskDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// uploadTask and pullGitTask decisions (docs/api.md §5.3, docs/tasks.md §13–§14, docs/editor.md §9.6–§9.7) with
// the workspace helpers replaced by a recorder: the target space of an upload, the folder rules of new group tasks and
// the git credential of a pull, which must be in the task's space.

const GROUP_ID = '3e4f5a6b-7c8d-4e9f-8a0b-2c3d4e5f6a7b'
const CREDENTIAL_ID = '4f5a6b7c-8d9e-4f0a-9b1c-3d4e5f6a7b8c'
const store = {
  tasks: new FakeCollection<TaskDoc>('tasks', [{ keys: ['spaceId', 'name'] }]),
  credentials: new FakeCollection<CredentialDoc>('credentials'),
  groups: new FakeCollection<GroupDoc>('groups'),
}
const calls: { op: string; input: unknown; target?: unknown }[] = []
const helper = {
  extracted: { packSha256: 'up', fileCount: 2, bytes: 20 },
  manifest: { name: 'echo', language: 'python' } as Record<string, unknown>,
  current: null as { packSha256: string; fileCount: number; bytes: number } | null,
  pull: null as Record<string, unknown> | null,
  commitFails: null as Error | null,
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ tasks: store.tasks.asCollection(), credentials: store.credentials.asCollection(), groups: store.groups.asCollection() }),
}))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => ({ gitAllowPrivate: true, caCert: null }) }))
vi.mock('../../../server/services/credentials', () => ({
  credentialForGit: async (spaceId: string, credentialId: string) => {
    calls.push({ op: 'credential', input: { spaceId, credentialId } })
    return { env: { GIT_CONFIG_COUNT: '1' }, secrets: ['token'] }
  },
}))
vi.mock('../../../server/services/helpers/ops', () => ({
  extract: async (target: unknown, stagingId: string, body: Readable) => {
    for await (const _chunk of body) {
      // drain
    }
    calls.push({ op: 'extract', input: stagingId, target })
    return { staging: stagingId, manifest: helper.manifest, summary: helper.extracted }
  },
  snapshotHash: async (target: unknown) => {
    calls.push({ op: 'snapshotHash', input: null, target })
    return helper.current
  },
  commit: async (target: unknown, input: { expect: string; task: string; from?: string }) => {
    calls.push({ op: 'commit', input, target })
    if (helper.commitFails) throw helper.commitFails
    return { task: input.task, changed: true, previousPackSha256: helper.current?.packSha256 ?? null, workspace: { packSha256: 'committed', fileCount: 2, bytes: 20 } }
  },
  discard: async (target: unknown) => {
    calls.push({ op: 'discard', input: null, target })
  },
  gitPull: async (target: unknown, _input: unknown, access: unknown) => {
    calls.push({ op: 'gitPull', input: access, target })
    return helper.pull
  },
}))
vi.mock('../../../server/services/revisions/publish', () => ({
  publishRevision: async (task: TaskDoc, options: { actorId: string }) => {
    calls.push({ op: 'publish', input: { name: task.name, actorId: options.actorId } })
    return { revision: { _id: 'rev' }, created: true }
  },
}))

const { uploadTask } = await import('../../../server/services/tasks/upload')
const { pullGitTask } = await import('../../../server/services/tasks/git')
const { newTaskDoc } = await import('../../../server/services/tasks/store')
const { ApiError } = await import('../../../server/utils/errors')
type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const user = { kind: 'user', user: { id: 'u1' }, isAdmin: false, groupIds: [GROUP_ID] } as unknown as UserPrincipal
const outsider = { kind: 'user', user: { id: 'u9' }, isAdmin: false, groupIds: [] } as unknown as UserPrincipal
const personal = { space: { kind: 'user', id: 'u1' }, actorId: 'u1' }
const inGroup = { space: { kind: 'group', id: GROUP_ID }, actorId: 'u1' }
const body = () => Readable.from([Buffer.from('tar.gz')])
const ops = () => calls.map((call) => call.op)
const commitInput = () => calls.find((call) => call.op === 'commit')?.input as { expect: string; from?: string } | undefined
const targetsOf = (op: string) => calls.filter((call) => call.op === op).map((call) => call.target)

async function errorCode(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    return error instanceof ApiError ? error.code : String(error)
  }
}

async function existingTask(fields: Partial<TaskDoc> = {}): Promise<TaskDoc> {
  const task = {
    ...newTaskDoc({ userId: 'u1', spaceId: 'u1', groupId: null, name: 'echo', language: 'python', source: { kind: 'scaffold', template: 'single' } }),
    ...fields,
  }
  await store.tasks.insertOne(task)
  return task
}

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  calls.length = 0
  helper.current = null
  helper.manifest = { name: 'echo', language: 'python' }
  helper.pull = null
  helper.commitFails = null
  await store.groups.insertOne({ _id: GROUP_ID, name: 'team-a', memberIds: ['u1'], deletingAt: null } as unknown as GroupDoc)
})

describe('uploadTask', () => {
  it('creates the task from the manifest, commits and publishes', async () => {
    const outcome = await uploadTask(user, { body: body(), maxBytes: 1000, publish: true, force: false })
    expect(outcome.created).toBe(true)
    expect(outcome.task).toMatchObject({ name: 'echo', language: 'python', source: { kind: 'upload' } })
    expect(ops()).toEqual(['extract', 'commit', 'publish'])
    expect(commitInput()?.expect).toBe('any')
    const stored = (await store.tasks.findOne({ name: 'echo' }))!
    expect(stored).toMatchObject({ userId: 'u1', spaceId: 'u1', groupId: null })
    expect(stored.workspace).toMatchObject({ packSha256: 'committed', lastSyncSha256: 'committed' })
    expect(targetsOf('extract')).toEqual([personal])
    expect(calls.find((call) => call.op === 'publish')?.input).toEqual({ name: 'echo', actorId: 'u1' })
  })

  it('creates a task of a group space there, never replacing an untracked folder without force', async () => {
    const outcome = await uploadTask(user, { group: 'team-a', body: body(), maxBytes: 1000, publish: false, force: false })
    expect(outcome.task).toMatchObject({ userId: 'u1', spaceId: GROUP_ID, groupId: GROUP_ID, name: 'echo' })
    expect(commitInput()?.expect).toBe('absent')
    expect(targetsOf('extract')).toEqual([inGroup])
    expect(targetsOf('commit')).toEqual([inGroup])
  })

  it('rolls a new group task back when its folder exists (409 workspaceDirty), and replaces it with force', async () => {
    const { apiError } = await import('../../../server/utils/errors')
    helper.commitFails = apiError('workspaceDirty', 'the folder exists')
    expect(await errorCode(uploadTask(user, { group: GROUP_ID, body: body(), maxBytes: 1000, publish: false, force: false }))).toBe('workspaceDirty')
    expect(store.tasks.docs).toHaveLength(0)
    expect(targetsOf('discard')).toEqual([inGroup])
    helper.commitFails = null
    calls.length = 0
    await uploadTask(user, { group: GROUP_ID, body: body(), maxBytes: 1000, publish: false, force: true })
    expect(commitInput()?.expect).toBe('any')
  })

  it('keeps tasks of the same name in the personal and the group space apart', async () => {
    await existingTask()
    const outcome = await uploadTask(user, { group: 'team-a', body: body(), maxBytes: 1000, publish: false, force: false })
    expect(outcome.created).toBe(true)
    expect(store.tasks.docs.map((doc) => doc.spaceId).sort()).toEqual([GROUP_ID, 'u1'].sort())
  })

  it('answers 404 for a group the caller is not a member of, before anything is extracted', async () => {
    expect(await errorCode(uploadTask(outsider, { group: 'team-a', body: body(), maxBytes: 1000, publish: false, force: false }))).toBe('notFound')
    expect(ops()).toEqual([])
  })

  it('refuses a task that is being moved and never takes over the folder of a task moving out', async () => {
    const marker = { from: { spaceId: 'u1', groupId: null }, to: { spaceId: GROUP_ID, groupId: GROUP_ID }, at: new Date() }
    await existingTask({ spaceId: GROUP_ID, groupId: GROUP_ID, moving: marker })
    // In the target space the task exists but is moving: 409.
    expect(await errorCode(uploadTask(user, { group: 'team-a', body: body(), maxBytes: 1000, publish: false, force: false }))).toBe('invalidState')
    // In the source space the name is free, but the folder still belongs to the moving task.
    calls.length = 0
    await uploadTask(user, { body: body(), maxBytes: 1000, publish: false, force: false })
    expect(commitInput()?.expect).toBe('absent')
  })

  it('never takes over the folder of a task moving out, not even with force: 409 invalidState while it is there', async () => {
    const marker = { from: { spaceId: 'u1', groupId: null }, to: { spaceId: GROUP_ID, groupId: GROUP_ID }, at: new Date() }
    await existingTask({ spaceId: GROUP_ID, groupId: GROUP_ID, moving: marker })
    const { apiError } = await import('../../../server/utils/errors')
    helper.commitFails = apiError('workspaceDirty', 'the folder exists')
    const error = await uploadTask(user, { body: body(), maxBytes: 1000, publish: false, force: true }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'invalidState', message: 'a task named echo is being moved out of this space; retry when the move finished' })
    expect(commitInput()?.expect).toBe('absent')
    // the new task of the personal space is removed again; the moving task stays
    expect(store.tasks.docs).toHaveLength(1)
    expect(store.tasks.docs[0]).toMatchObject({ spaceId: GROUP_ID, moving: marker })
  })

  it('rolls a new group task back when the group is being deleted meanwhile', async () => {
    const findOne = store.groups.findOne.bind(store.groups)
    let reads = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      reads += 1
      // the target is resolved first; the liveness check after the insert sees the deletion mark
      if (reads > 1) await store.groups.updateOne({ _id: GROUP_ID }, { $set: { deletingAt: new Date() } })
      return findOne(filter, options)
    })
    expect(await errorCode(uploadTask(user, { group: 'team-a', body: body(), maxBytes: 1000, publish: false, force: false }))).toBe('notFound')
    expect(store.tasks.docs).toHaveLength(0)
    expect(ops()).toEqual(['extract', 'discard'])
  })

  it('refuses unpublished workspace changes with workspaceDirty and discards the staging', async () => {
    await existingTask({ latestRevision: { id: 'r', number: 1, state: 'ready', packSha256: 'published', createdAt: new Date() } })
    helper.current = { packSha256: 'edited', fileCount: 1, bytes: 1 }
    expect(await errorCode(uploadTask(user, { body: body(), maxBytes: 1000, publish: true, force: false }))).toBe('workspaceDirty')
    expect(ops()).toEqual(['extract', 'snapshotHash', 'discard'])
  })

  it('replaces them with force (commit --expect any)', async () => {
    await existingTask()
    helper.current = { packSha256: 'edited', fileCount: 1, bytes: 1 }
    const outcome = await uploadTask(user, { body: body(), maxBytes: 1000, publish: false, force: true })
    expect(outcome.revision).toBeNull()
    expect(commitInput()?.expect).toBe('any')
    expect(ops()).toEqual(['extract', 'snapshotHash', 'commit'])
  })

  it('passes the decided hash to commit when the workspace is unchanged since the last sync', async () => {
    await existingTask({ workspace: { packSha256: 'synced', fileCount: 1, bytes: 1, checkedAt: null, lastSyncSha256: 'synced' } })
    helper.current = { packSha256: 'synced', fileCount: 1, bytes: 1 }
    await uploadTask(user, { body: body(), maxBytes: 1000, publish: false, force: false })
    expect(commitInput()?.expect).toBe('synced')
  })

  it('rejects a new task with an unknown language', async () => {
    helper.manifest = { name: 'rusty', language: 'rust' }
    expect(await errorCode(uploadTask(user, { body: body(), maxBytes: 1000, publish: true, force: false }))).toBe('manifestInvalid')
    expect(ops()).toEqual(['extract', 'discard'])
    expect(store.tasks.docs).toHaveLength(0)
  })

  it('answers 413 when the body exceeds the cap', async () => {
    expect(await errorCode(uploadTask(user, { body: Readable.from([Buffer.alloc(64)]), maxBytes: 10, publish: true, force: false }))).toBe('payloadTooLarge')
  })
})

describe('pullGitTask', () => {
  const git = { url: 'https://example.org/r.git', ref: 'main', path: 'echo', commit: 'c1', packSha256: 'pulled', pulledAt: new Date() }
  const candidate = { path: 'echo', name: 'echo', language: 'python', valid: true, errors: [], rejection: null, summary: { packSha256: 'new', fileCount: 1, bytes: 1 } }

  it('refuses tasks not imported from git', async () => {
    const task = await existingTask()
    expect(await errorCode(pullGitTask(task, 'u1', { force: false }))).toBe('invalidState')
  })

  it('refuses non-fast-forward remotes and local changes unless forced', async () => {
    const task = await existingTask({ source: { kind: 'git', git } })
    helper.pull = { commit: 'c2', previousCommit: 'c1', fastForward: false, changed: true, candidate, current: { packSha256: 'pulled', fileCount: 1, bytes: 1 } }
    expect(await errorCode(pullGitTask(task, 'u1', { force: false }))).toBe('gitDiverged')
    helper.pull = { ...helper.pull, fastForward: true, current: { packSha256: 'edited', fileCount: 1, bytes: 1 } }
    expect(await errorCode(pullGitTask(task, 'u1', { force: false }))).toBe('gitDiverged')
    expect(ops().filter((op) => op === 'commit')).toEqual([])
    const forced = await pullGitTask(task, 'u1', { force: true })
    expect(forced).toMatchObject({ previousCommit: 'c1', commit: 'c2', changed: true })
    expect(commitInput()?.expect).toBe('any')
  })

  it('fast-forwards, recording the commit, the pack hash and lastSyncSha256', async () => {
    const task = await existingTask({ source: { kind: 'git', git } })
    helper.pull = { commit: 'c2', previousCommit: 'c1', fastForward: true, changed: true, candidate, current: { packSha256: 'pulled', fileCount: 1, bytes: 1 } }
    const outcome = await pullGitTask(task, 'u1', { force: false })
    expect(commitInput()).toMatchObject({ expect: 'pulled', from: 'echo' })
    expect(outcome.task.source.git).toMatchObject({ commit: 'c2', packSha256: 'committed' })
    expect(outcome.task.workspace.lastSyncSha256).toBe('committed')
  })

  it('answers a symlink in the pulled folder with invalidPath, without committing', async () => {
    const task = await existingTask({ source: { kind: 'git', git } })
    const message = '"link.py" is a symlink; symlinks are not supported in imported tasks'
    const linked = {
      ...candidate,
      valid: false,
      errors: [{ phase: 'static', file: 'link.py', message }],
      rejection: { code: 'invalidPath', message, path: 'link.py', details: { path: 'link.py' } },
    }
    helper.pull = { commit: 'c2', previousCommit: 'c1', fastForward: true, changed: true, candidate: linked, current: { packSha256: 'pulled', fileCount: 1, bytes: 1 } }
    const error = await pullGitTask(task, 'u1', { force: false }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: 'invalidPath', message, details: { path: 'link.py' } })
    expect(ops().filter((op) => op === 'commit')).toEqual([])
  })

  it('reports an unchanged remote without committing', async () => {
    const task = await existingTask({ source: { kind: 'git', git } })
    helper.pull = { commit: 'c1', previousCommit: 'c1', fastForward: true, changed: false, candidate, current: { packSha256: 'pulled', fileCount: 1, bytes: 1 } }
    expect(await pullGitTask(task, 'u1', { force: false })).toMatchObject({ changed: false, commit: 'c1' })
    expect(ops()).toEqual(['gitPull', 'discard'])
  })

  describe('git credentials', () => {
    const pulled = () => ({
      commit: 'c2',
      previousCommit: 'c1',
      fastForward: true,
      changed: true,
      candidate,
      current: { packSha256: 'pulled', fileCount: 1, bytes: 1 },
    })
    const credential = (spaceId: string, id = CREDENTIAL_ID) =>
      store.credentials.insertOne({
        _id: id,
        userId: 'u1',
        spaceId,
        groupId: spaceId === GROUP_ID ? GROUP_ID : null,
        host: 'example.org',
      } as unknown as CredentialDoc)
    const groupTask = () => existingTask({ spaceId: GROUP_ID, groupId: GROUP_ID, source: { kind: 'git', git: { ...git, credentialId: CREDENTIAL_ID } } })
    const usedCredentials = () => calls.filter((call) => call.op === 'credential').map((call) => call.input)

    beforeEach(() => {
      helper.pull = pulled()
    })

    it('uses the stored credential while it is in the task’s space, in the task’s workspace', async () => {
      await credential(GROUP_ID)
      await pullGitTask(await groupTask(), 'u2', { force: false })
      expect(usedCredentials()).toEqual([{ spaceId: GROUP_ID, credentialId: CREDENTIAL_ID }])
      expect(targetsOf('gitPull')).toEqual([{ space: { kind: 'group', id: GROUP_ID }, actorId: 'u2' }])
    })

    it('refuses a stored credential of another space (the task or the credential moved), before git runs', async () => {
      await credential('u1')
      const error = await pullGitTask(await groupTask(), 'u1', { force: false }).catch((caught: unknown) => caught as { code: string; details?: unknown })
      expect(error).toMatchObject({ code: 'invalidState', details: { reason: 'credentialNotInSpace' } })
      expect(ops()).toEqual([])
    })

    it('pulls without a stored credential that was deleted', async () => {
      await pullGitTask(await groupTask(), 'u1', { force: false })
      expect(usedCredentials()).toEqual([])
      expect(ops()).toContain('gitPull')
    })

    it('replaces the credential with credentialId of the task’s space and stores it once pulled', async () => {
      const other = '5a6b7c8d-9e0f-4a1b-8c2d-4e5f6a7b8c9d'
      await credential(GROUP_ID, other)
      const outcome = await pullGitTask(await groupTask(), 'u1', { force: false, credentialId: other })
      expect(usedCredentials()).toEqual([{ spaceId: GROUP_ID, credentialId: other }])
      expect(outcome.task.source.git?.credentialId).toBe(other)
    })

    it('answers 404 for a credentialId of another space and pulls without one for null', async () => {
      await credential('u1')
      expect(await errorCode(pullGitTask(await groupTask(), 'u1', { force: false, credentialId: CREDENTIAL_ID }))).toBe('notFound')
      expect(ops()).toEqual([])
      const outcome = await pullGitTask((await store.tasks.findOne({ spaceId: GROUP_ID }))!, 'u1', { force: false, credentialId: null })
      expect(usedCredentials()).toEqual([])
      expect(outcome.task.source.git?.credentialId).toBeNull()
    })
  })
})

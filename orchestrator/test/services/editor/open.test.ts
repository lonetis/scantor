import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createEditorSessionBody } from '#shared/schemas/editor'
import type { GroupDoc, ScriptDoc, TaskDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// The folder of an editor session (docs/editor.md §8.3, docs/scripts.md): `open` (a task) and `openScript` (a script)
// are looked up by name, a bare name in the caller's personal space, `<group>/<name>` or `group` in one of the caller's
// groups, by membership only (never another user's personal space, never a group the caller is not in, not even for
// admins, never a task or script being deleted). The folder is absolute and comes from the one (kind, name) → path
// mapping; a group the running editor does not mount is 409 with details.restartRequired.

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const store = {
  scripts: new FakeCollection<ScriptDoc>('scripts'),
  tasks: new FakeCollection<TaskDoc>('tasks'),
  groups: new FakeCollection<GroupDoc>('groups'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const { assertFolderMounted, editorFolderPath, resolveEditorFolder, workspaceFolderPath } = await import('../../../server/services/editor/open')
const { editorLandingPath } = await import('../../../server/services/editor/sessions')

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '6c9b1d2e-7f3a-4b5c-8d9e-0f1a2b3c4d5e'
const TEAM = '7a2c4e6f-8b1d-4c3e-9f5a-6b7c8d9e0f12'
const GONE = '8a2c4e6f-8b1d-4c3e-9f5a-6b7c8d9e0f13'
const alice = { kind: 'user', via: 'session', user: { id: ALICE }, isAdmin: false, groupIds: [TEAM] } as unknown as UserPrincipal
const adminBob = { kind: 'user', via: 'session', user: { id: BOB }, isAdmin: true, groupIds: [] } as unknown as UserPrincipal

function personal(userId: string) {
  return { userId, spaceId: userId, groupId: null }
}

const inTeam = { userId: BOB, spaceId: TEAM, groupId: TEAM }

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  await store.scripts.insertOne({ _id: 's-alice', ...personal(ALICE), name: 'csp', deletingAt: null } as unknown as ScriptDoc)
  await store.scripts.insertOne({ _id: 's-gone', ...personal(ALICE), name: 'gone', deletingAt: new Date() } as unknown as ScriptDoc)
  await store.scripts.insertOne({ _id: 's-bob', ...personal(BOB), name: 'bobs', deletingAt: null } as unknown as ScriptDoc)
  await store.scripts.insertOne({ _id: 's-team', ...inTeam, name: 'report', deletingAt: null } as unknown as ScriptDoc)
  await store.tasks.insertOne({ _id: 't-alice', ...personal(ALICE), name: 'echo', deletingAt: null } as unknown as TaskDoc)
  await store.tasks.insertOne({ _id: 't-team', ...inTeam, name: 'echo', deletingAt: null } as unknown as TaskDoc)
  await store.tasks.insertOne({ _id: 't-team-only', ...inTeam, name: 'shared', deletingAt: null } as unknown as TaskDoc)
  await store.groups.insertOne({ _id: TEAM, name: 'team-a', memberIds: [ALICE, BOB], deletingAt: null } as unknown as GroupDoc)
  await store.groups.insertOne({ _id: GONE, name: 'gone', memberIds: [ALICE], deletingAt: new Date() } as unknown as GroupDoc)
})

describe('folder paths', () => {
  it('maps a task to its name and a script to .scripts/<name>, absolute below the personal or the group workspace', () => {
    expect(workspaceFolderPath('task', 'echo')).toBe('echo')
    expect(workspaceFolderPath('script', 'csp')).toBe('.scripts/csp')
    expect(editorFolderPath(null, 'task', 'echo')).toBe('/home/coder/workspace/echo')
    expect(editorFolderPath('team-a', 'script', 'csp')).toBe('/home/coder/groups/team-a/.scripts/csp')
    expect(editorLandingPath(editorFolderPath(null, 'script', 'csp'))).toBe('/?folder=/home/coder/workspace/.scripts/csp')
  })
})

describe('resolveEditorFolder', () => {
  it('opens the workspace root without a folder', async () => {
    expect(await resolveEditorFolder(alice, {})).toBeNull()
  })

  it('opens a script folder of the caller’s personal space by name', async () => {
    expect(await resolveEditorFolder(alice, { openScript: 'csp' })).toEqual({ folder: '/home/coder/workspace/.scripts/csp', group: null })
    expect(store.scripts.filters.at(-1)).toEqual({ spaceId: ALICE, name: 'csp', deletingAt: null })
  })

  it('never opens another user’s script, not even for admins, nor a script being deleted', async () => {
    await expect(resolveEditorFolder(alice, { openScript: 'bobs' })).rejects.toMatchObject({ code: 'notFound' })
    await expect(resolveEditorFolder(adminBob, { openScript: 'csp' })).rejects.toMatchObject({ code: 'notFound' })
    await expect(resolveEditorFolder(alice, { openScript: 'gone' })).rejects.toMatchObject({ code: 'notFound' })
  })

  it('opens a task folder of the caller’s personal space by name', async () => {
    expect(await resolveEditorFolder(alice, { open: 'echo' })).toEqual({ folder: '/home/coder/workspace/echo', group: null })
    await expect(resolveEditorFolder(adminBob, { open: 'echo' })).rejects.toMatchObject({ code: 'notFound' })
    // A bare name never means a group's task.
    await expect(resolveEditorFolder(alice, { open: 'shared' })).rejects.toMatchObject({ code: 'notFound' })
  })

  it('opens a task or script of a group the caller is a member of, by qualified name or with group', async () => {
    const team = { id: TEAM, name: 'team-a' }
    const echo = { folder: '/home/coder/groups/team-a/echo', group: team }
    expect(await resolveEditorFolder(alice, { open: 'team-a/echo' })).toEqual(echo)
    expect(await resolveEditorFolder(alice, { open: 'echo', group: 'team-a' })).toEqual(echo)
    expect(await resolveEditorFolder(alice, { open: 'echo', group: TEAM })).toEqual(echo)
    expect(store.tasks.filters.at(-1)).toEqual({ spaceId: TEAM, name: 'echo', deletingAt: null })
    expect(await resolveEditorFolder(alice, { openScript: 'team-a/report' })).toEqual({ folder: '/home/coder/groups/team-a/.scripts/report', group: team })
    await expect(resolveEditorFolder(alice, { openScript: 'team-a/csp' })).rejects.toMatchObject({ code: 'notFound' })
  })

  it('refuses groups by membership only: a non-member admin, an unknown group and a group being deleted are 404', async () => {
    await expect(resolveEditorFolder(adminBob, { open: 'team-a/echo' })).rejects.toMatchObject({ code: 'notFound' })
    await expect(resolveEditorFolder(adminBob, { open: 'echo', group: TEAM })).rejects.toMatchObject({ code: 'notFound' })
    await expect(resolveEditorFolder(alice, { open: 'nobody/echo' })).rejects.toMatchObject({ code: 'notFound' })
    await expect(resolveEditorFolder(alice, { open: 'gone/echo' })).rejects.toMatchObject({ code: 'notFound' })
    // An ex-member: the stored members still list Alice, but her request's memberships do not.
    const exMember = { ...alice, groupIds: [] } as unknown as UserPrincipal
    await expect(resolveEditorFolder(exMember, { open: 'team-a/echo' })).rejects.toMatchObject({ code: 'notFound' })
  })
})

describe('assertFolderMounted', () => {
  const team = { id: TEAM, name: 'team-a' }
  const groupFolder = { folder: '/home/coder/groups/team-a/echo', group: team }

  it('answers 409 restartRequired for a group the running editor does not mount', () => {
    let error: unknown
    try {
      assertFolderMounted({ state: 'running', groups: [] }, groupFolder)
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: 'invalidState', statusCode: 409, details: { state: 'running', restartRequired: true, group: team } })
    expect(() => assertFolderMounted({ state: 'starting', groups: [{ id: GONE, name: 'gone' }] }, groupFolder)).toThrow(/restart the editor/)
  })

  it('passes mounted groups, personal folders, the root and a start that has not read the memberships yet', () => {
    expect(() => assertFolderMounted({ state: 'running', groups: [team] }, groupFolder)).not.toThrow()
    expect(() => assertFolderMounted({ state: 'running', groups: [] }, { folder: '/home/coder/workspace/echo', group: null })).not.toThrow()
    expect(() => assertFolderMounted({ state: 'running', groups: [] }, null)).not.toThrow()
    expect(() => assertFolderMounted({ state: 'starting' }, groupFolder)).not.toThrow()
  })
})

describe('createEditorSessionBody', () => {
  it('accepts open or openScript, not both, and names only (no ids, no paths)', () => {
    expect(createEditorSessionBody.parse({ openScript: 'csp' })).toEqual({ openScript: 'csp' })
    expect(createEditorSessionBody.parse({ open: 'echo' })).toEqual({ open: 'echo' })
    expect(createEditorSessionBody.safeParse({ open: 'echo', openScript: 'csp' }).success).toBe(false)
    for (const openScript of ['.scripts/csp', '../csp', '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11', 'upload', 'CSP', 'a/b/c', 'team-a/', '/csp']) {
      expect(createEditorSessionBody.safeParse({ openScript }).success, openScript).toBe(false)
    }
  })

  it('accepts a group-qualified name or a group with a bare name', () => {
    expect(createEditorSessionBody.parse({ open: 'team-a/echo' })).toEqual({ open: 'team-a/echo' })
    expect(createEditorSessionBody.parse({ openScript: 'echo', group: 'team-a' })).toEqual({ openScript: 'echo', group: 'team-a' })
    expect(createEditorSessionBody.parse({ open: 'echo', group: TEAM })).toEqual({ open: 'echo', group: TEAM })
    for (const body of [
      { group: 'team-a' },
      { open: 'team-a/echo', group: 'team-a' },
      { open: 'echo', group: '../x' },
      { open: `${TEAM}/echo` },
      { open: 'Team/echo' },
    ]) {
      expect(createEditorSessionBody.safeParse(body).success, JSON.stringify(body)).toBe(false)
    }
  })
})

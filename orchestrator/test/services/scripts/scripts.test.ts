import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc, ScriptDoc, ScriptRunDoc } from '../../../server/types/documents'
import { ApiError } from '../../../server/utils/errors'
import { FakeCollection } from '../../helpers/fake-collection'

// Scripts (docs/scripts.md, docs/api.md tag `scripts`): createScript creates into the caller's personal space or a group
// of theirs, renders the script scaffold into that space's workspace and rolls the document back when the helper fails
// or the group began to be deleted, names are unique per space, the list filter selects the accessible spaces, escapes
// `q` and hides scripts being deleted, and the Script representation carries the space fields and the qualified ref and
// embeds the newest runs through the run summary of the script-run lifecycle (a test double here).

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const store = {
  scripts: new FakeCollection<ScriptDoc>('scripts', [{ keys: ['spaceId', 'name'] }]),
  scriptRuns: new FakeCollection<ScriptRunDoc>('scriptRuns'),
  groups: new FakeCollection<GroupDoc>('groups'),
}
const scaffolds: unknown[] = []
const targets: unknown[] = []
let scaffoldError: Error | null = null

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/helpers/ops', () => ({
  scaffold: async (target: unknown, input: unknown) => {
    targets.push(target)
    scaffolds.push(input)
    if (scaffoldError) throw scaffoldError
    return { workspace: { packSha256: 'sha-scaffold', fileCount: 9, bytes: 4096 } }
  },
}))
vi.mock('../../../server/services/script-runs/mappers', () => ({
  toScriptRunSummary: (doc: Pick<ScriptRunDoc, '_id' | 'state'>) => ({ id: doc._id, state: doc.state }),
}))

const { createScript, listScripts, listScriptsFilter, recentScriptRuns, scriptRepresentation } = await import('../../../server/services/scripts')
const { RECENT_RUNS_LIMIT, RUN_SUMMARY_PROJECTION, toApiScript } = await import('../../../server/services/scripts/mappers')
const { newScriptDoc } = await import('../../../server/services/scripts/store')
const { scriptLanguageNames } = await import('../../../server/services/catalog/languages')

const USER_ID = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const OTHER_ID = '6c9b1d2e-7f3a-4b5c-8d9e-0f1a2b3c4d5e'
const GROUP_ID = '7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a'
const FOREIGN_GROUP_ID = '8e9f0a1b-2c3d-4e4f-9a5b-6c7d8e9f0a1b'
const alice = { kind: 'user', via: 'session', user: { id: USER_ID }, isAdmin: false, groupIds: [GROUP_ID] } as unknown as UserPrincipal
const admin = { kind: 'user', via: 'session', user: { id: OTHER_ID }, isAdmin: true, groupIds: [] } as unknown as UserPrincipal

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

beforeEach(() => {
  store.scripts.docs.length = 0
  store.scriptRuns.docs.length = 0
  store.groups.docs.length = 0
  store.groups.docs.push(group(GROUP_ID, 'team-a'), group(FOREIGN_GROUP_ID, 'team-b'))
  scaffolds.length = 0
  targets.length = 0
  scaffoldError = null
})

describe('createScript', () => {
  it('renders the script scaffold of the first script language and caches the folder summary', async () => {
    const script = await createScript(alice, { name: 'csp', description: 'counts CSP headers' })
    const [language] = scriptLanguageNames()
    expect(scaffolds).toEqual([{ script: 'csp', language, description: 'counts CSP headers' }])
    expect(targets).toEqual([{ space: { kind: 'user', id: USER_ID }, actorId: USER_ID }])
    expect(script).toMatchObject({
      userId: USER_ID,
      groupId: null,
      group: null,
      ownerId: USER_ID,
      name: 'csp',
      ref: 'csp',
      language,
      description: 'counts CSP headers',
      source: { kind: 'scaffold' },
      workspace: { packSha256: 'sha-scaffold', fileCount: 9, bytes: 4096 },
      describe: null,
      latestRun: null,
      recentRuns: [],
    })
    expect(store.scripts.docs[0]).toMatchObject({ spaceId: USER_ID, groupId: null, deletingAt: null, moving: null, workspace: { lastSyncSha256: null } })
  })

  it('creates into a group of the caller (by name or id), scaffolding into the group workspace', async () => {
    const script = await createScript(alice, { name: 'csp', group: 'team-a' })
    expect(targets).toEqual([{ space: { kind: 'group', id: GROUP_ID }, actorId: USER_ID }])
    expect(script).toMatchObject({ userId: USER_ID, groupId: GROUP_ID, group: { id: GROUP_ID, name: 'team-a' }, ownerId: null, ref: 'team-a/csp' })
    expect(store.scripts.docs[0]).toMatchObject({ spaceId: GROUP_ID, groupId: GROUP_ID, userId: USER_ID })
    // names are unique per space: the same name in the personal space is free, a second one in the group is not
    await expect(createScript(alice, { name: 'csp', group: null })).resolves.toMatchObject({ groupId: null })
    await expect(createScript(alice, { name: 'csp', group: GROUP_ID })).rejects.toMatchObject({
      code: 'alreadyExists',
      message: 'a script named csp already exists in group team-a',
    })
  })

  it('answers 404 for a group of which the caller is no member (admins may use any group)', async () => {
    await expect(createScript(alice, { name: 'csp', group: 'team-b' })).rejects.toMatchObject({ code: 'notFound', statusCode: 404 })
    await expect(createScript(alice, { name: 'csp', group: 'nope' })).rejects.toMatchObject({ code: 'notFound' })
    expect(store.scripts.docs).toHaveLength(0)
    expect(scaffolds).toHaveLength(0)
    await expect(createScript(admin, { name: 'csp', group: 'team-b' })).resolves.toMatchObject({ groupId: FOREIGN_GROUP_ID, userId: OTHER_ID })
  })

  it('rolls the document back with 404 when the group began to be deleted during the create', async () => {
    const realInsert = store.scripts.insertOne.bind(store.scripts)
    store.scripts.insertOne = async (doc: ScriptDoc) => {
      const result = await realInsert(doc)
      store.groups.docs[0]!.deletingAt = new Date()
      return result
    }
    try {
      await expect(createScript(alice, { name: 'csp', group: 'team-a' })).rejects.toMatchObject({ code: 'notFound', message: 'group not found' })
    } finally {
      store.scripts.insertOne = realInsert
    }
    expect(store.scripts.docs).toHaveLength(0)
    expect(scaffolds).toHaveLength(0)
  })

  it('answers 409 alreadyExists for a taken name without rendering anything', async () => {
    await createScript(alice, { name: 'csp' })
    await expect(createScript(alice, { name: 'csp' })).rejects.toMatchObject({ code: 'alreadyExists', statusCode: 409 })
    expect(scaffolds).toHaveLength(1)
  })

  it('removes the document when the scaffold fails, so the name stays free', async () => {
    scaffoldError = new ApiError('payloadTooLarge', 'the workspace is full')
    await expect(createScript(alice, { name: 'csp' })).rejects.toMatchObject({ code: 'payloadTooLarge' })
    expect(store.scripts.docs).toHaveLength(0)
    scaffoldError = null
    await expect(createScript(alice, { name: 'csp' })).resolves.toMatchObject({ name: 'csp' })
  })
})

describe('listScriptsFilter', () => {
  it('limits users to their spaces, hides scripts being deleted and escapes q', async () => {
    const filter = (await listScriptsFilter(alice, { q: 'a.b(c' })) as { $and: Record<string, unknown>[] }
    expect(filter.$and[0]).toEqual({ spaceId: { $in: [USER_ID, GROUP_ID] } })
    expect(filter.$and[1]).toEqual({ deletingAt: null })
    const pattern = (filter.$and[2] as { $or: { name: RegExp }[] }).$or[0]!.name
    expect(pattern.source).toBe('a\\.b\\(c')
    expect(pattern.flags).toBe('i')
    expect(pattern.test('xA.B(Cx')).toBe(true)
    expect(pattern.test('aXb(c')).toBe(false)
  })

  it('selects one space with group, userId or mine', async () => {
    const first = async (principal: UserPrincipal, query: Parameters<typeof listScriptsFilter>[1]) =>
      ((await listScriptsFilter(principal, query)) as { $and: unknown[] }).$and[0]
    expect(await first(alice, { group: 'team-a' })).toEqual({ spaceId: GROUP_ID })
    expect(await first(alice, { userId: USER_ID })).toEqual({ spaceId: USER_ID, groupId: null })
    expect(await first(alice, { mine: true })).toEqual({ spaceId: { $in: [USER_ID, GROUP_ID] } })
    await expect(listScriptsFilter(alice, { group: 'team-b' })).rejects.toMatchObject({ code: 'notFound' })
    await expect(listScriptsFilter(alice, { group: 'team-a', mine: true })).rejects.toMatchObject({ code: 'validationFailed' })
  })

  it('lets admins list everyone, one user or one group, and refuses another user for non-admins', async () => {
    expect(((await listScriptsFilter(admin, {})) as { $and: unknown[] }).$and[0]).toEqual({})
    expect(((await listScriptsFilter(admin, { userId: USER_ID })) as { $and: unknown[] }).$and[0]).toEqual({ spaceId: USER_ID, groupId: null })
    expect(((await listScriptsFilter(admin, { group: 'team-b' })) as { $and: unknown[] }).$and[0]).toEqual({ spaceId: FOREIGN_GROUP_ID })
    await expect(listScriptsFilter(alice, { userId: OTHER_ID })).rejects.toMatchObject({ code: 'adminRequired', statusCode: 403 })
  })

  it('lists the scripts of the spaces with their group refs', async () => {
    await createScript(alice, { name: 'mine' })
    await createScript(alice, { name: 'shared', group: 'team-a' })
    await createScript(admin, { name: 'theirs', group: 'team-b' })
    const page = await listScripts(alice, {})
    expect(page.items.map((item) => item.ref).sort()).toEqual(['mine', 'team-a/shared'])
    expect(page.items.find((item) => item.name === 'shared')).toMatchObject({ group: { id: GROUP_ID, name: 'team-a' }, ownerId: null })
  })
})

describe('Script representation', () => {
  it('embeds at most 10 newest runs of the script, loading only the summary fields', async () => {
    const script = newScriptDoc({ userId: USER_ID, spaceId: USER_ID, groupId: null, name: 'csp', language: 'python', source: { kind: 'scaffold' } })
    for (let index = 0; index < 12; index++) {
      await store.scriptRuns.insertOne({
        _id: `run-${String(index).padStart(2, '0')}`,
        scriptId: script._id,
        state: 'completed',
        result: { large: true },
        createdAt: new Date(Date.UTC(2026, 10, 1, 0, index)),
      } as unknown as ScriptRunDoc)
    }
    await store.scriptRuns.insertOne({ _id: 'foreign', scriptId: 'other', state: 'running', createdAt: new Date() } as unknown as ScriptRunDoc)

    const runs = await recentScriptRuns(script._id)
    expect(runs.map((run) => run._id)).toEqual(['run-11', 'run-10', 'run-09', 'run-08', 'run-07', 'run-06', 'run-05', 'run-04', 'run-03', 'run-02'])
    expect(runs[0]).not.toHaveProperty('result')
    expect(Object.keys(RUN_SUMMARY_PROJECTION).sort()).toEqual(['_id', 'cancelRequest', 'createdAt', 'finishedAt', 'progress', 'state'])

    const representation = await scriptRepresentation(script)
    expect(representation.recentRuns).toHaveLength(RECENT_RUNS_LIMIT)
    expect(representation.recentRuns?.[0]).toEqual({ id: 'run-11', state: 'completed' })
  })

  it('maps the document without internal fields', () => {
    const doc: ScriptDoc = {
      ...newScriptDoc(
        { userId: USER_ID, spaceId: USER_ID, groupId: null, name: 'csp', language: 'python', description: null, source: { kind: 'upload' } },
        new Date('2026-11-01T10:00:00.000Z'),
      ),
      workspace: { packSha256: 'sha-ws', fileCount: 4, bytes: 512, checkedAt: new Date('2026-11-01T11:00:00.000Z'), lastSyncSha256: 'sha-sync' },
      describe: { packSha256: 'sha-ws', configSchema: { type: 'object' }, resultSchema: null, at: new Date('2026-11-01T12:00:00.000Z') },
      latestRun: { id: 'run-1', state: 'running', createdAt: new Date('2026-11-01T12:00:00.000Z'), finishedAt: null },
      deletingAt: null,
    }
    const script = toApiScript(doc, new Map())
    expect(script).toEqual({
      id: doc._id,
      userId: USER_ID,
      groupId: null,
      group: null,
      ownerId: USER_ID,
      name: 'csp',
      ref: 'csp',
      language: 'python',
      description: null,
      source: { kind: 'upload' },
      workspace: { packSha256: 'sha-ws', fileCount: 4, bytes: 512, checkedAt: '2026-11-01T11:00:00.000Z' },
      describe: { packSha256: 'sha-ws', configSchema: { type: 'object' }, resultSchema: null, at: '2026-11-01T12:00:00.000Z' },
      latestRun: { id: 'run-1', state: 'running', createdAt: '2026-11-01T12:00:00.000Z', finishedAt: null },
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
    })
    expect(script).not.toHaveProperty('recentRuns')
    expect(script).not.toHaveProperty('spaceId')
    expect(script).not.toHaveProperty('moving')
  })

  it('names the group of a group script and qualifies its ref', () => {
    const doc = newScriptDoc({ userId: USER_ID, spaceId: GROUP_ID, groupId: GROUP_ID, name: 'csp', language: 'python', source: { kind: 'upload' } })
    expect(toApiScript(doc, new Map([[GROUP_ID, { id: GROUP_ID, name: 'team-a' }]]))).toMatchObject({
      userId: USER_ID,
      groupId: GROUP_ID,
      group: { id: GROUP_ID, name: 'team-a' },
      ownerId: null,
      ref: 'team-a/csp',
    })
  })
})

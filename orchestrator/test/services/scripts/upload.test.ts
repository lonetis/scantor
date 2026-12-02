import { PassThrough, type Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc, ScriptDoc } from '../../../server/types/documents'
import { ApiError } from '../../../server/utils/errors'
import { FakeCollection } from '../../helpers/fake-collection'

// Script upload (docs/scripts.md, docs/api.md uploadScript): the target space (`group`, else the caller's personal
// space) whose workspace every helper call uses, the conflict rule without revisions (the folder hash against the
// uploaded hash and lastSyncSha256), the commit expectation (a new group script expects no folder), creation by manifest
// name in the target space with rollback, scripts being deleted or moved refused, the manifest as the source of
// language and description, and the manifest file named by a bare manifestInvalid.

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const store = {
  scripts: new FakeCollection<ScriptDoc>('scripts', [{ keys: ['spaceId', 'name'] }]),
  groups: new FakeCollection<GroupDoc>('groups'),
}
const helper = {
  manifest: { name: 'csp', language: 'python', description: 'counts CSP headers' } as Record<string, unknown>,
  uploaded: 'sha-uploaded',
  current: null as { packSha256: string; fileCount: number; bytes: number } | null,
  commitError: null as Error | null,
  extractKinds: [] as (string | undefined)[],
  commits: [] as { script?: string; expect: string }[],
  discarded: [] as string[],
  targets: [] as unknown[],
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/helpers/ops', () => ({
  extract: async (target: unknown, stagingId: string, stdin: Readable, options: { kind?: string } = {}) => {
    helper.targets.push(target)
    helper.extractKinds.push(options.kind)
    for await (const chunk of stdin) void chunk
    return { staging: stagingId, manifest: helper.manifest, summary: { packSha256: helper.uploaded, fileCount: 3, bytes: 300 } }
  },
  snapshotHash: async () => helper.current,
  commit: async (target: unknown, input: { script?: string; expect: string }) => {
    helper.targets.push(target)
    helper.commits.push({ script: input.script, expect: input.expect })
    if (helper.commitError) throw helper.commitError
    return {
      script: input.script,
      changed: true,
      previousPackSha256: helper.current?.packSha256 ?? null,
      workspace: { packSha256: helper.uploaded, fileCount: 3, bytes: 300 },
    }
  },
  discard: async (_userId: string, stagingId: string) => {
    helper.discarded.push(stagingId)
  },
}))

const { assertScriptUploadContentType, scriptCommitExpectation, scriptUploadConflicts, uploadScript } = await import('../../../server/services/scripts/upload')
const { newScriptDoc } = await import('../../../server/services/scripts/store')
const { mapHelperError } = await import('../../../server/services/helpers/protocol')

const USER_ID = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const GROUP_ID = '7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a'
const FOREIGN_GROUP_ID = '8e9f0a1b-2c3d-4e4f-9a5b-6c7d8e9f0a1b'
const alice = { kind: 'user', via: 'session', user: { id: USER_ID }, isAdmin: false, groupIds: [GROUP_ID] } as unknown as UserPrincipal
const PERSONAL = { space: { kind: 'user', id: USER_ID }, actorId: USER_ID }
const GROUP_WORKSPACE = { space: { kind: 'group', id: GROUP_ID }, actorId: USER_ID }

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

function body(): PassThrough {
  const stream = new PassThrough()
  stream.end(Buffer.from('tar.gz bytes'))
  return stream
}

async function upload(force = false, group?: string) {
  return uploadScript(alice, { body: body(), maxBytes: 1024 ** 2, force, ...(group === undefined ? {} : { group }) })
}

function summary(packSha256: string) {
  return { packSha256, fileCount: 1, bytes: 1 }
}

function scriptWith(lastSyncSha256: string | null): Pick<ScriptDoc, 'workspace'> {
  return { workspace: { packSha256: null, fileCount: 0, bytes: 0, checkedAt: null, lastSyncSha256 } }
}

async function existingScript(lastSyncSha256: string | null, spaceId = USER_ID): Promise<ScriptDoc> {
  const groupId = spaceId === USER_ID ? null : spaceId
  const doc = newScriptDoc({ userId: USER_ID, spaceId, groupId, name: 'csp', language: 'python', description: 'old', source: { kind: 'scaffold' } })
  doc.workspace.lastSyncSha256 = lastSyncSha256
  await store.scripts.insertOne(doc)
  return doc
}

beforeEach(() => {
  store.scripts.docs.length = 0
  store.groups.docs.length = 0
  store.groups.docs.push(group(GROUP_ID, 'team-a'), group(FOREIGN_GROUP_ID, 'team-b'))
  helper.targets.length = 0
  helper.manifest = { name: 'csp', language: 'python', description: 'counts CSP headers' }
  helper.uploaded = 'sha-uploaded'
  helper.current = null
  helper.commitError = null
  helper.extractKinds.length = 0
  helper.commits.length = 0
  helper.discarded.length = 0
})

describe('scriptUploadConflicts', () => {
  it('never conflicts when the folder does not exist', () => {
    expect(scriptUploadConflicts(null, 'new', scriptWith(null))).toBe(false)
  })

  it('does not conflict when the folder equals the upload or the last upload', () => {
    expect(scriptUploadConflicts(summary('new'), 'new', scriptWith(null))).toBe(false)
    expect(scriptUploadConflicts(summary('synced'), 'new', scriptWith('synced'))).toBe(false)
  })

  it('conflicts for changes that exist only in the folder, including an untouched scaffold', () => {
    expect(scriptUploadConflicts(summary('edited'), 'new', scriptWith('synced'))).toBe(true)
    expect(scriptUploadConflicts(summary('scaffolded'), 'new', scriptWith(null))).toBe(true)
  })
})

describe('scriptCommitExpectation', () => {
  const settled = { movingOut: false }

  it('expects the decided hash, absent without a folder, and anything for new scripts or force', () => {
    expect(scriptCommitExpectation(summary('h'), { created: false, force: false, group: false, ...settled })).toBe('h')
    expect(scriptCommitExpectation(null, { created: false, force: false, group: false, ...settled })).toBe('absent')
    expect(scriptCommitExpectation(summary('h'), { created: true, force: false, group: false, ...settled })).toBe('any')
    expect(scriptCommitExpectation(summary('h'), { created: false, force: true, group: false, ...settled })).toBe('any')
  })

  it('expects no folder for a new script of a group space unless forced', () => {
    expect(scriptCommitExpectation(null, { created: true, force: false, group: true, ...settled })).toBe('absent')
    expect(scriptCommitExpectation(null, { created: true, force: true, group: true, ...settled })).toBe('any')
    expect(scriptCommitExpectation(summary('h'), { created: false, force: false, group: true, ...settled })).toBe('h')
  })

  it('expects no folder for a new script while a script of that name moves out of the space, even with force', () => {
    for (const group of [false, true]) {
      expect(scriptCommitExpectation(null, { created: true, force: false, group, movingOut: true })).toBe('absent')
      expect(scriptCommitExpectation(null, { created: true, force: true, group, movingOut: true })).toBe('absent')
    }
  })
})

describe('assertScriptUploadContentType', () => {
  it('accepts gzip only', () => {
    expect(() => assertScriptUploadContentType('application/gzip')).not.toThrow()
    expect(() => assertScriptUploadContentType('application/x-gzip; charset=binary')).not.toThrow()
    for (const type of [undefined, 'application/json', 'application/octet-stream']) {
      expect(() => assertScriptUploadContentType(type)).toThrow(ApiError)
    }
  })
})

describe('uploadScript', () => {
  it('creates a script named by the manifest, extracts with --kind script and records the uploaded hash', async () => {
    const outcome = await upload()
    expect(outcome.created).toBe(true)
    expect(helper.extractKinds).toEqual(['script'])
    expect(helper.commits).toEqual([{ script: 'csp', expect: 'any' }])
    expect(helper.targets).toEqual([PERSONAL, PERSONAL])
    expect(outcome.script).toMatchObject({
      userId: USER_ID,
      spaceId: USER_ID,
      groupId: null,
      name: 'csp',
      language: 'python',
      description: 'counts CSP headers',
      source: { kind: 'upload' },
      workspace: { packSha256: 'sha-uploaded', fileCount: 3, bytes: 300, lastSyncSha256: 'sha-uploaded' },
    })
    expect(store.scripts.docs).toHaveLength(1)
    expect(helper.discarded).toEqual([])
  })

  it('replaces an unchanged folder of an existing script, expecting its current hash, and takes the manifest description', async () => {
    const script = await existingScript('sha-synced')
    helper.current = summary('sha-synced')
    const outcome = await upload()
    expect(outcome).toMatchObject({ created: false, script: { _id: script._id, description: 'counts CSP headers', source: { kind: 'scaffold' } } })
    expect(helper.commits).toEqual([{ script: 'csp', expect: 'sha-synced' }])
    expect(store.scripts.docs[0]).toMatchObject({ workspace: { lastSyncSha256: 'sha-uploaded' } })
  })

  it('answers 409 workspaceDirty for changes that exist only in the folder and discards the staging directory', async () => {
    await existingScript('sha-synced')
    helper.current = summary('sha-edited')
    await expect(upload()).rejects.toMatchObject({ code: 'workspaceDirty', details: { current: 'sha-edited', uploaded: 'sha-uploaded' } })
    expect(helper.commits).toEqual([])
    expect(helper.discarded).toHaveLength(1)
    expect(store.scripts.docs[0]).toMatchObject({ workspace: { lastSyncSha256: 'sha-synced' } })
  })

  it('replaces such changes with force', async () => {
    await existingScript('sha-synced')
    helper.current = summary('sha-edited')
    await expect(upload(true)).resolves.toMatchObject({ created: false })
    expect(helper.commits).toEqual([{ script: 'csp', expect: 'any' }])
  })

  it('removes the new script again when the commit fails', async () => {
    helper.commitError = new ApiError('payloadTooLarge', 'the workspace is full')
    await expect(upload()).rejects.toMatchObject({ code: 'payloadTooLarge' })
    expect(store.scripts.docs).toHaveLength(0)
    expect(helper.discarded).toHaveLength(1)
  })

  it('refuses a script that is being deleted', async () => {
    const script = await existingScript(null)
    await store.scripts.updateOne({ _id: script._id }, { $set: { deletingAt: new Date() } })
    await expect(upload()).rejects.toMatchObject({ code: 'alreadyExists' })
    expect(helper.commits).toEqual([])
  })

  it('refuses a script that is being moved with 409 invalidState', async () => {
    const script = await existingScript(null)
    const marker = { from: { spaceId: USER_ID, groupId: null }, to: { spaceId: USER_ID, groupId: null }, at: new Date() }
    await store.scripts.updateOne({ _id: script._id }, { $set: { moving: marker } })
    await expect(upload()).rejects.toMatchObject({ code: 'invalidState', statusCode: 409 })
    expect(helper.commits).toEqual([])
    expect(helper.discarded).toHaveLength(1)
  })

  describe('while a script of that name is being moved out of the space', () => {
    // The moving script's document already lives in the group; its folder may still be in the personal workspace.
    async function movingOut(): Promise<ScriptDoc> {
      const doc = newScriptDoc({ userId: USER_ID, spaceId: GROUP_ID, groupId: GROUP_ID, name: 'csp', language: 'python', source: { kind: 'upload' } })
      doc.moving = { from: { spaceId: USER_ID, groupId: null }, to: { spaceId: GROUP_ID, groupId: GROUP_ID }, at: new Date() }
      await store.scripts.insertOne(doc)
      return doc
    }

    it('creates the new script expecting no folder, so a folder the move has not renamed yet is never replaced', async () => {
      await movingOut()
      await expect(upload()).resolves.toMatchObject({ created: true, script: { spaceId: USER_ID, groupId: null } })
      expect(helper.commits).toEqual([{ script: 'csp', expect: 'absent' }])
    })

    it('answers 409 invalidState while the folder is still there, also with force, and removes the new script', async () => {
      const moving = await movingOut()
      helper.commitError = new ApiError('workspaceDirty', 'the folder exists')
      for (const force of [false, true]) {
        await expect(upload(force)).rejects.toMatchObject({
          code: 'invalidState',
          statusCode: 409,
          message: 'a script named csp is being moved out of this space; retry when the move finished',
        })
      }
      expect(helper.commits).toEqual([
        { script: 'csp', expect: 'absent' },
        { script: 'csp', expect: 'absent' },
      ])
      expect(store.scripts.docs.map((doc) => doc._id)).toEqual([moving._id])
      expect(helper.discarded).toHaveLength(2)
    })
  })

  it('creates a group script in the group workspace, expecting no folder there', async () => {
    const outcome = await upload(false, 'team-a')
    expect(outcome).toMatchObject({ created: true, script: { userId: USER_ID, spaceId: GROUP_ID, groupId: GROUP_ID, name: 'csp' } })
    expect(helper.targets).toEqual([GROUP_WORKSPACE, GROUP_WORKSPACE])
    expect(helper.commits).toEqual([{ script: 'csp', expect: 'absent' }])
  })

  it('never overwrites an untracked folder of a group: 409 workspaceDirty and the new script is removed, force replaces it', async () => {
    helper.commitError = new ApiError('workspaceDirty', 'the folder changed')
    await expect(upload(false, GROUP_ID)).rejects.toMatchObject({
      code: 'workspaceDirty',
      message: expect.stringContaining('retry with force=true'),
      details: { current: null, uploaded: 'sha-uploaded' },
    })
    expect(store.scripts.docs).toHaveLength(0)
    helper.commitError = null
    await expect(upload(true, GROUP_ID)).resolves.toMatchObject({ created: true })
    expect(helper.commits.at(-1)).toEqual({ script: 'csp', expect: 'any' })
  })

  it('selects the script of the target space by manifest name (the same name may exist in another space)', async () => {
    const personal = await existingScript('sha-synced')
    helper.current = summary('sha-synced')
    const outcome = await upload(false, 'team-a')
    expect(outcome.created).toBe(true)
    expect(outcome.script._id).not.toBe(personal._id)
    const grouped = await existingScript('sha-synced', FOREIGN_GROUP_ID)
    expect(grouped.spaceId).toBe(FOREIGN_GROUP_ID)
  })

  it('answers 404 for a group of which the caller is no member, before reading the body', async () => {
    await expect(upload(false, 'team-b')).rejects.toMatchObject({ code: 'notFound', statusCode: 404 })
    expect(helper.extractKinds).toEqual([])
    expect(store.scripts.docs).toHaveLength(0)
  })

  it('removes a new group script again with 404 when the group began to be deleted', async () => {
    const realInsert = store.scripts.insertOne.bind(store.scripts)
    store.scripts.insertOne = async (doc: ScriptDoc) => {
      const result = await realInsert(doc)
      store.groups.docs[0]!.deletingAt = new Date()
      return result
    }
    try {
      await expect(upload(false, 'team-a')).rejects.toMatchObject({ code: 'notFound', message: 'group not found' })
    } finally {
      store.scripts.insertOne = realInsert
    }
    expect(store.scripts.docs).toHaveLength(0)
    expect(helper.commits).toEqual([])
    expect(helper.discarded).toHaveLength(1)
  })

  it('refuses a manifest language without script support, naming scantor-script.yaml', async () => {
    helper.manifest = { name: 'csp', language: 'go' }
    await expect(upload()).rejects.toMatchObject({
      code: 'manifestInvalid',
      details: { errors: [{ phase: 'static', file: 'scantor-script.yaml' }] },
    })
    expect(store.scripts.docs).toHaveLength(0)
  })
})

describe('mapHelperError for script folders', () => {
  it('names the script manifest in a manifestInvalid without structured errors', () => {
    const bare = { code: 'manifestInvalid', message: 'scantor-script.yaml is missing' }
    expect(mapHelperError('extract', bare, [], { kind: 'script' }).details).toEqual({
      errors: [{ phase: 'static', file: 'scantor-script.yaml', message: 'scantor-script.yaml is missing' }],
    })
    expect(mapHelperError('extract', bare).details).toEqual({ errors: [{ phase: 'static', file: 'scantor.yaml', message: 'scantor-script.yaml is missing' }] })
  })
})

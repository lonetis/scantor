import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventDoc, GroupDoc, ScanDoc, TestRunDoc, UploadDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// Uploaded list files (docs/api.md §4.9, docs/data-model.md §4.10, security.md WS-9), with S3 replaced by a recorder
// that consumes the body like the multipart upload does. Uploads live in a space (docs/data-model.md §2.2): one object
// per upload, de-duplicated per space, listed per space, moved between spaces as metadata.

const store = {
  uploads: new FakeCollection<UploadDoc>('uploads', [{ keys: ['spaceId', 'sha256'] }]),
  scans: new FakeCollection<ScanDoc>('scans'),
  testRuns: new FakeCollection<TestRunDoc>('testRuns'),
  groups: new FakeCollection<GroupDoc>('groups'),
  events: new FakeCollection<EventDoc>('events'),
}
const s3 = { stored: new Map<string, Buffer>(), deleted: [] as string[] }

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/s3', () => ({
  uploadStream: async (key: string, body: Readable) => {
    const chunks: Buffer[] = []
    for await (const chunk of body) chunks.push(chunk as Buffer)
    s3.stored.set(key, Buffer.concat(chunks))
  },
  copyObject: async (from: string, to: string) => {
    s3.stored.set(to, s3.stored.get(from)!)
  },
  deleteObject: async (key: string) => {
    s3.deleted.push(key)
    s3.stored.delete(key)
  },
  isS3NotFound: () => false,
}))
vi.mock('../../../server/utils/event-sinks', () => ({ publishEvents: () => {} }))

const { LineCounter, createUpload, deleteUpload, getUpload, listUploads, loadUpload, moveUpload, uploadContentType, uploadKey } =
  await import('../../../server/services/uploads')
const { ApiError } = await import('../../../server/utils/errors')
type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

/** The route loads the upload (404 for an inaccessible one) before it reads the body, then moves it. */
async function move(principal: UserPrincipal, id: string, group: string | null) {
  return moveUpload(principal, await loadUpload(principal, id), group)
}

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const CAROL = '3e9c9c3b-6f3b-4d9b-8c3b-8a4c1e3d0f44'
const BOB = '1c7a7a1f-4d1f-4b7f-8a1f-6e2a9c1b8d22'
const ADMIN = '2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const TEAM_B = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'

function principal(id: string, groupIds: string[] = [], isAdmin = false): UserPrincipal {
  return { kind: 'user', user: { id }, isAdmin, groupIds } as unknown as UserPrincipal
}

const alice = principal(ALICE, [TEAM_A])
const carol = principal(CAROL, [TEAM_A, TEAM_B])
const bob = principal(BOB)
const admin = principal(ADMIN, [], true)

function group(id: string, name: string, deletingAt: Date | null = null): GroupDoc {
  const now = new Date()
  return {
    _id: id,
    name,
    description: null,
    memberIds: [],
    canRunPrivileged: false,
    maxWorkers: 0,
    deletingAt,
    createdBy: null,
    createdAt: now,
    updatedAt: now,
  }
}

/** A request-like body: `chunks` chunks of `size` bytes of `fill` lines, produced on demand. */
function requestBody(chunks: number, size: number, fill = 'a\n'): Readable & { produced: number } {
  const body = new Readable({
    read() {
      if (body.produced >= chunks) {
        this.push(null)
        return
      }
      body.produced++
      this.push(Buffer.alloc(size, fill))
    },
  }) as Readable & { produced: number }
  body.produced = 0
  return body
}

function upload(caller: UserPrincipal, content: string, group?: string | null) {
  return createUpload(caller, { body: Readable.from([Buffer.from(content)]), contentType: 'text/plain', name: 'list.txt', kind: 'list', maxBytes: 1000, group })
}

async function errorOf(promise: Promise<unknown>): Promise<InstanceType<typeof ApiError>> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(ApiError)
  return error as InstanceType<typeof ApiError>
}

function doc(id: string): UploadDoc {
  return store.uploads.docs.find((entry) => entry._id === id) as unknown as UploadDoc
}

beforeEach(() => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  store.groups.docs.push(group(TEAM_A, 'team-a') as never, group(TEAM_B, 'team-b') as never)
  s3.stored.clear()
  s3.deleted.length = 0
})

describe('createUpload', () => {
  it('stores a body within the cap with its hash, size and line count under its own key', async () => {
    const { upload: created, created: isNew } = await createUpload(alice, {
      body: requestBody(2, 1000),
      contentType: 'text/plain',
      name: 'list.txt',
      kind: 'list',
      maxBytes: 2000,
    })
    expect(isNew).toBe(true)
    expect(created).toMatchObject({ name: 'list.txt', bytes: 2000, lines: 1000, userId: ALICE, groupId: null, group: null, ownerId: ALICE })
    expect([...s3.stored.keys()]).toEqual([uploadKey(created.id)])
    expect(uploadKey('9f0e')).toBe('uploads/9f0e')
    expect(doc(created.id)).toMatchObject({ spaceId: ALICE, groupId: null, key: `uploads/${created.id}` })
  })

  it('answers 413 above the cap without destroying the request, so the response still reaches the client', async () => {
    const body = requestBody(100, 64 * 1024)
    const error = await createUpload(alice, { body, contentType: 'text/plain', name: 'big.txt', kind: 'list', maxBytes: 100 * 1024 }).catch(
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ code: 'payloadTooLarge', statusCode: 413, details: { limit: 100 * 1024 } })
    // Paused, not destroyed: destroying the request closes the socket, and Traefik then answers 502.
    expect(body.destroyed).toBe(false)
    expect(body.readableFlowing).toBe(false)
    // Not read further than the cap (plus what the stream buffers ahead).
    expect(body.produced).toBeLessThan(10)
    // Nothing stored: the temporary object is deleted, and no upload document exists.
    expect(s3.deleted).toHaveLength(1)
    expect(s3.stored.size).toBe(0)
    expect(store.uploads.docs).toHaveLength(0)
  })

  it('creates into a group of the caller, de-duplicated per space', async () => {
    const first = await upload(alice, 'a.example\n', 'team-a')
    expect(first).toMatchObject({ created: true, upload: { groupId: TEAM_A, group: { id: TEAM_A, name: 'team-a' }, ownerId: null, userId: ALICE } })
    // Another member uploading the same content gets the group's upload.
    const again = await upload(carol, 'a.example\n', TEAM_A)
    expect(again).toMatchObject({ created: false, upload: { id: first.upload.id } })
    // The same content in a personal space is a separate upload with its own object.
    const personal = await upload(alice, 'a.example\n')
    expect(personal.created).toBe(true)
    expect(personal.upload.id).not.toBe(first.upload.id)
    expect([...s3.stored.keys()].sort()).toEqual([uploadKey(first.upload.id), uploadKey(personal.upload.id)].sort())
  })

  it('refuses a group the caller is not a member of before reading the body, admins may use any group', async () => {
    const body = requestBody(1, 10)
    expect((await errorOf(createUpload(bob, { body, contentType: 'text/plain', name: 'x', kind: 'list', maxBytes: 100, group: 'team-a' }))).code).toBe(
      'notFound',
    )
    expect(body.produced).toBe(0)
    expect((await upload(admin, 'b\n', 'team-b')).upload).toMatchObject({ groupId: TEAM_B, userId: ADMIN })
  })

  it('rolls back an upload into a group that is being deleted', async () => {
    // The group became deleting between the target check and the insert.
    const groups = store.groups.docs as unknown as GroupDoc[]
    const original = store.groups.findOne.bind(store.groups)
    let calls = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      calls++
      if (calls === 2) groups[0]!.deletingAt = new Date()
      return original(filter, options)
    })
    expect((await errorOf(upload(alice, 'c\n', 'team-a'))).code).toBe('notFound')
    expect(store.uploads.docs).toHaveLength(0)
    expect(s3.stored.size).toBe(0)
    vi.restoreAllMocks()
  })
})

describe('listUploads and getUpload', () => {
  it('lists one space: the personal space by default (admins too), a member group with group', async () => {
    const mine = await upload(alice, 'a\n')
    const team = await upload(carol, 'b\n', 'team-a')
    const own = await upload(admin, 'c\n')
    expect((await listUploads(alice, {})).items.map((item) => item.id)).toEqual([mine.upload.id])
    expect((await listUploads(alice, { group: 'team-a' })).items.map((item) => item.id)).toEqual([team.upload.id])
    expect((await listUploads(admin, {})).items.map((item) => item.id)).toEqual([own.upload.id])
    expect((await listUploads(admin, { group: TEAM_A })).items.map((item) => item.id)).toEqual([team.upload.id])
    expect((await errorOf(listUploads(bob, { group: 'team-a' }))).code).toBe('notFound')
  })

  it('lists another user’s personal space for admins with userId (the uploads that user’s test runs accept)', async () => {
    const mine = await upload(alice, 'a\n')
    await upload(admin, 'c\n')
    expect((await listUploads(admin, { userId: ALICE })).items.map((item) => item.id)).toEqual([mine.upload.id])
    expect((await listUploads(alice, { userId: ALICE })).items.map((item) => item.id)).toEqual([mine.upload.id])
    expect((await errorOf(listUploads(bob, { userId: ALICE }))).code).toBe('adminRequired')
  })

  it('gets an upload of an accessible space, 404 otherwise', async () => {
    const team = await upload(carol, 'b\n', 'team-a')
    expect(await getUpload(alice, team.upload.id)).toMatchObject({ id: team.upload.id, group: { name: 'team-a' } })
    expect((await errorOf(getUpload(bob, team.upload.id))).code).toBe('notFound')
  })
})

describe('deleteUpload', () => {
  it('deletes the document and exactly its object; any member may delete a group upload', async () => {
    const team = await upload(carol, 'b\n', 'team-a')
    await deleteUpload(alice, team.upload.id)
    expect(store.uploads.docs).toHaveLength(0)
    expect(s3.deleted).toContain(uploadKey(team.upload.id))
  })

  it('refuses while a scan references the upload, naming the scan only when the caller can access it', async () => {
    const team = await upload(alice, 'b\n', 'team-a')
    store.scans.docs.push({ _id: 'scan-b', spaceId: BOB, groupId: null, state: 'completed', uploadIds: [team.upload.id] })
    const hidden = await errorOf(deleteUpload(alice, team.upload.id))
    expect(hidden).toMatchObject({ code: 'uploadInUse', details: { scans: 1 } })
    expect(hidden.details).not.toHaveProperty('scanId')
    expect(hidden.message).not.toContain('scan-b')
    store.scans.docs.push({ _id: 'scan-a', spaceId: TEAM_A, groupId: TEAM_A, state: 'running', uploadIds: [team.upload.id] })
    expect(await errorOf(deleteUpload(carol, team.upload.id))).toMatchObject({ details: { scans: 2, scanId: 'scan-a' } })
    expect(store.uploads.docs).toHaveLength(1)
  })
})

describe('moveUpload', () => {
  it('moves an upload into a member group and back into the caller’s personal space, keeping its key and creator', async () => {
    const mine = await upload(alice, 'a\n')
    const moved = await move(alice, mine.upload.id, 'team-a')
    expect(moved).toMatchObject({ id: mine.upload.id, userId: ALICE, groupId: TEAM_A, group: { id: TEAM_A, name: 'team-a' }, ownerId: null })
    expect(doc(mine.upload.id)).toMatchObject({ spaceId: TEAM_A, groupId: TEAM_A, key: uploadKey(mine.upload.id), userId: ALICE })
    expect(store.events.docs).toEqual([
      expect.objectContaining({
        type: 'upload.moved',
        userId: ALICE,
        spaceId: TEAM_A,
        groupId: TEAM_A,
        data: { uploadId: mine.upload.id, from: { groupId: null }, to: { groupId: TEAM_A }, by: ALICE },
      }),
    ])
    // Carol moves it into her own personal space: members lose it, the creator stays Alice.
    expect(await move(carol, mine.upload.id, null)).toMatchObject({ groupId: null, ownerId: CAROL, userId: ALICE })
    expect((await errorOf(getUpload(alice, mine.upload.id))).code).toBe('notFound')
  })

  it('is a no-op into the space it is in', async () => {
    const mine = await upload(alice, 'a\n')
    expect(await move(alice, mine.upload.id, null)).toMatchObject({ id: mine.upload.id, ownerId: ALICE })
    expect(store.events.docs).toHaveLength(0)
  })

  it('refuses another space’s upload and a group the caller is not in (404)', async () => {
    const mine = await upload(alice, 'a\n')
    expect((await errorOf(move(bob, mine.upload.id, null))).code).toBe('notFound')
    expect((await errorOf(move(alice, mine.upload.id, 'team-b'))).code).toBe('notFound')
    expect(doc(mine.upload.id).spaceId).toBe(ALICE)
  })

  it('refuses the same content in the target space (409 alreadyExists)', async () => {
    const mine = await upload(alice, 'a\n')
    const team = await upload(carol, 'a\n', 'team-a')
    expect(await errorOf(move(alice, mine.upload.id, 'team-a'))).toMatchObject({ code: 'alreadyExists', details: { uploadId: team.upload.id } })
  })

  it('refuses while scans or unfinished test runs outside the target space reference it (counts only), not those inside', async () => {
    const mine = await upload(alice, 'a\n')
    store.scans.docs.push(
      { _id: 'scan-1', spaceId: ALICE, groupId: null, state: 'running', uploadIds: [mine.upload.id] },
      { _id: 'scan-2', spaceId: TEAM_A, groupId: TEAM_A, state: 'completed', uploadIds: [mine.upload.id] },
      { _id: 'scan-3', spaceId: ALICE, groupId: null, state: 'deleted', uploadIds: [mine.upload.id] },
    )
    store.testRuns.docs.push(
      { _id: 'tr-1', spaceId: ALICE, groupId: null, state: 'running', uploadIds: [mine.upload.id] },
      { _id: 'tr-2', spaceId: ALICE, groupId: null, state: 'completed', uploadIds: [mine.upload.id] },
    )
    const error = await errorOf(move(alice, mine.upload.id, 'team-a'))
    expect(error).toMatchObject({ code: 'uploadInUse', details: { scans: 1, testRuns: 1 } })
    expect(JSON.stringify(error.details)).not.toContain('scan-1')
    // Once the scan moved (and the test run finished), the upload follows.
    store.scans.docs[0]!.spaceId = TEAM_A
    store.testRuns.docs[0]!.state = 'completed'
    expect(await move(alice, mine.upload.id, 'team-a')).toMatchObject({ groupId: TEAM_A })
  })

  it('rolls the move back when the target group is being deleted', async () => {
    const mine = await upload(alice, 'a\n')
    const groups = store.groups.docs as unknown as GroupDoc[]
    const original = store.groups.findOne.bind(store.groups)
    let calls = 0
    vi.spyOn(store.groups, 'findOne').mockImplementation(async (filter, options) => {
      calls++
      if (calls === 2) groups[0]!.deletingAt = new Date()
      return original(filter, options)
    })
    expect((await errorOf(move(alice, mine.upload.id, 'team-a'))).code).toBe('notFound')
    expect(doc(mine.upload.id)).toMatchObject({ spaceId: ALICE, groupId: null })
    expect(store.events.docs).toHaveLength(0)
    vi.restoreAllMocks()
  })
})

describe('LineCounter', () => {
  it('counts non-empty lines across chunk boundaries', () => {
    const counter = new LineCounter()
    counter.update(Buffer.from('a.example\n\n  \nb.exa'))
    counter.update(Buffer.from('mple\r\n\t\nc'))
    expect(counter.finish()).toBe(3)
  })

  it('counts nothing for blank content', () => {
    const counter = new LineCounter()
    counter.update(Buffer.from('\n \n\r\n'))
    expect(counter.finish()).toBe(0)
  })
})

describe('uploads', () => {
  it('accepts text/plain and application/octet-stream only', () => {
    expect(uploadContentType('text/plain; charset=utf-8')).toBe('text/plain')
    expect(uploadContentType('application/octet-stream')).toBe('application/octet-stream')
    expect(() => uploadContentType('application/json')).toThrow(ApiError)
    expect(() => uploadContentType(undefined)).toThrow(ApiError)
  })
})

describe('upload schemas', () => {
  it('take the target space and the listed space as `group`, strictly', async () => {
    const { createUploadQuery, listUploadsQuery } = await import('#shared/schemas/tasks')
    expect(createUploadQuery.parse({ group: 'team-a' })).toEqual({ group: 'team-a', kind: 'list' })
    expect(createUploadQuery.safeParse({ group: 'team-a', extra: '1' }).success).toBe(false)
    expect(createUploadQuery.safeParse({ group: 'Team A' }).success).toBe(false)
    expect(listUploadsQuery.safeParse({ group: TEAM_A, limit: '10' }).success).toBe(true)
    // another user's personal space (admins pick the uploads of that user's task), never together with a group
    expect(listUploadsQuery.safeParse({ userId: ALICE }).success).toBe(true)
    expect(listUploadsQuery.safeParse({ userId: 'alice' }).success).toBe(false)
    expect(listUploadsQuery.safeParse({ userId: ALICE, group: TEAM_A }).success).toBe(false)
    expect(listUploadsQuery.safeParse({ mine: 'true' }).success).toBe(false)
  })
})

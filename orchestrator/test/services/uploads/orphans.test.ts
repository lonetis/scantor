import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthUserDoc, JobDoc, ScanDoc, UploadDoc } from '../../../server/types/documents'
import { useLogger } from '../../../server/utils/logger'
import { FakeCollection } from '../../helpers/fake-collection'

// Uploads a user purge kept (docs/data-model.md §5 step 90): an upload of a deleted user's personal space that a scan
// of another space referenced stays there until no live scan references it any more; then the scanDelete job and the
// purge of the scan's space delete it, object and document. Uploads of users who stay and of groups are never touched.

const store = {
  uploads: new FakeCollection<UploadDoc>('uploads'),
  scans: new FakeCollection<ScanDoc>('scans'),
  authUsers: new FakeCollection<AuthUserDoc>('user'),
  jobs: new FakeCollection<JobDoc>('jobs'),
}
const s3 = { deleted: [] as string[] }

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/utils/s3', () => ({
  deleteObject: async (key: string) => {
    s3.deleted.push(key)
  },
  isS3NotFound: () => false,
}))

const { deleteOrphanedUploads, isReferencedByLiveScan } = await import('../../../server/services/uploads/orphans')

const GONE = 'user-gone'
const LEAVING = 'user-leaving'
const STAYING = 'user-staying'
const TEAM = 'team-1'
const log = useLogger('test')

function upload(id: string, spaceId: string, groupId: string | null = null): UploadDoc {
  return { _id: id, userId: spaceId, spaceId, groupId, sha256: id, key: `uploads/${id}` } as unknown as UploadDoc
}

function scan(id: string, state: ScanDoc['state'], uploadIds: string[]): ScanDoc {
  return { _id: id, spaceId: TEAM, groupId: TEAM, state, uploadIds } as unknown as ScanDoc
}

function purgeJob(active: boolean): JobDoc {
  return { _id: 'purge', kind: 'userPurge', subject: { kind: 'user', id: LEAVING }, active } as unknown as JobDoc
}

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  s3.deleted.length = 0
  await store.authUsers.insertMany([{ _id: LEAVING } as AuthUserDoc, { _id: STAYING } as AuthUserDoc])
  await store.jobs.insertOne(purgeJob(true))
})

describe('isReferencedByLiveScan', () => {
  it('counts scans in any state but deleting and deleted', async () => {
    await store.scans.insertMany([scan('s-deleting', 'deleting', ['u-1']), scan('s-deleted', 'deleted', ['u-1'])])
    expect(await isReferencedByLiveScan('u-1')).toBe(false)
    await store.scans.insertOne(scan('s-cancelled', 'cancelled', ['u-1']))
    expect(await isReferencedByLiveScan('u-1')).toBe(true)
  })
})

describe('deleteOrphanedUploads', () => {
  it('deletes uploads of deleted users and users being deleted that no live scan references, by key', async () => {
    await store.uploads.insertMany([upload('u-gone', GONE), upload('u-leaving', LEAVING), upload('u-staying', STAYING), upload('u-team', TEAM, TEAM)])
    // The scan being deleted that referenced them all.
    await store.scans.insertOne(scan('s-deleting', 'deleting', ['u-gone', 'u-leaving', 'u-staying', 'u-team']))
    expect(await deleteOrphanedUploads(['u-gone', 'u-leaving', 'u-staying', 'u-team', 'u-gone'], log)).toBe(2)
    expect(store.uploads.docs.map((doc) => doc._id).sort()).toEqual(['u-staying', 'u-team'])
    expect(s3.deleted.sort()).toEqual(['uploads/u-gone', 'uploads/u-leaving'])
  })

  it('keeps an upload of a deleted user while another live scan references it, and deletes it after that scan went', async () => {
    await store.uploads.insertOne(upload('u-gone', GONE))
    await store.scans.insertMany([scan('s-deleting', 'deleting', ['u-gone']), scan('s-paused', 'paused', ['u-gone'])])
    expect(await deleteOrphanedUploads(['u-gone'], log)).toBe(0)
    expect(store.uploads.docs).toHaveLength(1)
    expect(s3.deleted).toEqual([])

    await store.scans.updateOne({ _id: 's-paused' }, { $set: { state: 'deleted', uploadIds: [] } })
    expect(await deleteOrphanedUploads(['u-gone'], log)).toBe(1)
    expect(store.uploads.docs).toHaveLength(0)
    expect(s3.deleted).toEqual(['uploads/u-gone'])
  })

  it('keeps the uploads of a user whose purge job ended without deleting the account', async () => {
    store.jobs.docs.length = 0
    await store.jobs.insertOne(purgeJob(false))
    await store.uploads.insertOne(upload('u-leaving', LEAVING))
    expect(await deleteOrphanedUploads(['u-leaving', 'u-unknown'], log)).toBe(0)
    expect(store.uploads.docs).toHaveLength(1)
  })

  it('does nothing without uploads', async () => {
    expect(await deleteOrphanedUploads([], log)).toBe(0)
    expect(s3.deleted).toEqual([])
  })
})

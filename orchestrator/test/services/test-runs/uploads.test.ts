import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UploadDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// The uploads of a test run (docs/tasks.md §11.3): only uploads of the task's space resolve, by id; an upload of
// another space (the starter's or the creator's personal uploads in a group task's run) is "not found".

const store = { uploads: new FakeCollection<UploadDoc>('uploads') }

vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => ({ uploads: store.uploads.asCollection() }) }))

const { findTestRunUploads } = await import('../../../server/services/test-runs/job')

beforeEach(async () => {
  store.uploads.docs.length = 0
  await store.uploads.insertMany([
    { _id: 'up-group', userId: 'u1', spaceId: 'g1', groupId: 'g1' },
    { _id: 'up-creator', userId: 'u1', spaceId: 'u1', groupId: null },
    { _id: 'up-starter', userId: 'u2', spaceId: 'u2', groupId: null },
  ] as unknown as UploadDoc[])
})

describe('findTestRunUploads', () => {
  it('finds the uploads of the task’s space in request order', async () => {
    expect(await findTestRunUploads('g1', ['up-group'])).toMatchObject({ found: [{ _id: 'up-group' }], missing: [] })
    expect(await findTestRunUploads('u1', [])).toEqual({ found: [], missing: [] })
  })

  it('never resolves personal uploads of the creator or the starter for a group task', async () => {
    const { found, missing } = await findTestRunUploads('g1', ['up-creator', 'up-group', 'up-starter', 'up-unknown'])
    expect(found.map((doc) => doc._id)).toEqual(['up-group'])
    expect(missing).toEqual(['up-creator', 'up-starter', 'up-unknown'])
  })
})

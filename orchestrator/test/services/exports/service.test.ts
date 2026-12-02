import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createExport, exportKey, listExports, toApiExport } from '../../../server/services/exports/service'
import type { ExportDoc, GroupDoc, JobDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { scanDoc } from '../scans/fixtures'

// Exports (docs/api.md §4.15, docs/data-model.md §4.14): an export lives in its scan's space and is created by the
// requesting user; the S3 key names the scan, never the space or the creator, so a scan move never touches S3 and a
// user purge never deletes another space's exports by prefix. An export created from a scan read before a move follows
// the scan with its job. The representation carries the space fields.

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

const store = {
  exports: new FakeCollection<ExportDoc>('exports'),
  groups: new FakeCollection<GroupDoc>('groups'),
  scans: new FakeCollection<ScanDoc>('scans'),
  jobs: new FakeCollection<JobDoc>('jobs'),
  workers: new FakeCollection<WorkerDoc>('workers'),
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))

const jobs = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
}))
vi.mock('../../../server/utils/jobs', () => ({
  createJob: vi.fn(async (input: Record<string, unknown>) => {
    jobs.created.push(input)
    const job = { _id: 'job-1', ...input } as unknown as JobDoc
    await store.jobs.insertOne(job)
    return { job, created: true }
  }),
  cancelActiveJobs: vi.fn(async () => 0),
}))

beforeEach(async () => {
  for (const collection of Object.values(store)) await collection.deleteMany({})
  jobs.created.length = 0
  await store.groups.insertOne({ _id: TEAM_A, name: 'team-a' } as GroupDoc)
})

describe('exports in spaces', () => {
  it('keys the object by scan and export, never by the creator', () => {
    expect(exportKey('s-1', 'x-1', 'jsonl')).toBe('exports/s-1/x-1.jsonl')
  })

  it('creates an export in the scan’s space by the requesting user, and its job there', async () => {
    const scan = scanDoc({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, state: 'completed' })
    const doc = await createExport(scan, { format: 'csv' }, { exportRetentionDays: 7 }, BOB, store.exports.asCollection())
    expect(doc).toMatchObject({ userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, scanId: scan._id, key: `exports/${scan._id}/${doc._id}.csv`, jobId: 'job-1' })
    expect(jobs.created).toEqual([
      expect.objectContaining({ kind: 'export', userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, subject: { kind: 'export', id: doc._id } }),
    ])
  })

  it('follows a scan moved after the route read it: the export and its job take the scan’s current space', async () => {
    // the route read the scan in ALICE's personal space; a move into team-a and its cascade finished before the insert
    const read = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'completed' })
    await store.scans.insertOne({ ...read, spaceId: TEAM_A, groupId: TEAM_A })
    const doc = await createExport(read, { format: 'jsonl' }, { exportRetentionDays: 7 }, ALICE, store.exports.asCollection())
    const team = { spaceId: TEAM_A, groupId: TEAM_A }
    expect(doc).toMatchObject(team)
    expect(await store.exports.findOne({ _id: doc._id })).toMatchObject(team)
    expect(await store.jobs.findOne({ _id: 'job-1' })).toMatchObject(team)
  })

  it('represents the space: the group of a group export, the owner of a personal one', async () => {
    const base = {
      scanId: 's-1',
      format: 'jsonl',
      filter: {},
      fields: null,
      afterSeq: null,
      state: 'queued',
      key: 'k',
      bytes: 0,
      rows: 0,
      error: null,
      jobId: 'j',
    }
    const dates = { createdAt: new Date(), finishedAt: null, updatedAt: new Date(), expiresAt: new Date() }
    const shared = { _id: 'x-1', userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, ...base, ...dates } as ExportDoc
    const own = { _id: 'x-2', userId: ALICE, spaceId: ALICE, groupId: null, ...base, ...dates } as ExportDoc
    expect(await toApiExport(shared)).toMatchObject({ userId: BOB, groupId: TEAM_A, group: { id: TEAM_A, name: 'team-a' }, ownerId: null })
    expect(await toApiExport(own)).toMatchObject({ userId: ALICE, groupId: null, group: null, ownerId: ALICE })

    await store.exports.insertMany([shared, own])
    const page = await listExports({ spaceId: { $in: [TEAM_A] } }, undefined, {}, store.exports.asCollection())
    expect(page.items.map((item) => [item.id, item.group?.name ?? null])).toEqual([['x-1', 'team-a']])
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { measureUsage, reserveStorage, resetStorageUsageCache, storageSpaceKey } from '../../../server/services/runtime/uploads'
import type { AnalysisDoc, ScanDoc, ScriptRunDoc, TestRunAnalysisDoc, TestRunDoc } from '../../../server/types/documents'
import { FakeCollection, matches } from '../../helpers/fake-collection'
import { analysisDoc, scanDoc } from '../scans/fixtures'

// The storage quota (SCANTOR_USER_STORAGE_QUOTA_BYTES, docs/data-model.md §2.2): measured and enforced per space, the
// personal space of a user or a group space, never per creator. A group scan that a member started counts against the
// group, not against the member's personal space, and the usage cache keeps the spaces apart.

const USER = 'u-1'
const GROUP = 'g-1'

const store = {
  scans: new FakeCollection<ScanDoc>('scans'),
  testRuns: new FakeCollection<TestRunDoc>('testRuns'),
}
const analyses: AnalysisDoc[] = []
const testRunAnalyses: TestRunAnalysisDoc[] = []
// whole documents: the fake's projection does not reach into arrays (`outputs.size`)
const scriptRuns: ScriptRunDoc[] = []

type Doc = Record<string, unknown>
type Stage = { $match?: Doc }

/**
 * The two aggregations of the quota: the bytes of the files of the documents matched by the `$match` clauses on
 * `keys` (the fake cannot match paths inside arrays such as `files.key`; `fileBytes` applies that part).
 */
function bytesOf<T>(docs: T[], keys: string[], fileBytes: (doc: T) => number) {
  return (pipeline: Stage[]) => ({
    toArray: async () => {
      const match = Object.fromEntries(Object.entries(pipeline[0]!.$match!).filter(([key]) => keys.includes(key)))
      const matched = docs.filter((doc) => matches(doc as Doc, match))
      return matched.length === 0 ? [] : [{ bytes: matched.reduce((sum, doc) => sum + fileBytes(doc), 0) }]
    },
  })
}

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({
    scans: store.scans.asCollection(),
    testRuns: store.testRuns.asCollection(),
    scriptRuns: { find: (filter: Doc) => ({ toArray: async () => scriptRuns.filter((doc) => matches(doc as unknown as Doc, filter)) }) },
    analyses: { aggregate: bytesOf(analyses, ['scanId', 'status'], (doc) => doc.files.reduce((sum, file) => sum + file.size, 0)) },
    testRunAnalyses: { aggregate: bytesOf(testRunAnalyses, ['testRunId'], (doc) => doc.files.reduce((sum, file) => sum + (file.key ? file.size : 0), 0)) },
  }),
}))

const personal = { spaceId: USER, groupId: null }
const group = { spaceId: GROUP, groupId: GROUP }

function fileOf(size: number) {
  return { id: 'f', name: 'a.txt', size, sha256: 'a'.repeat(64), contentType: 'text/plain', key: 'files/x' }
}

beforeEach(async () => {
  resetStorageUsageCache()
  for (const collection of Object.values(store)) await collection.deleteMany({})
  analyses.length = 0
  testRunAnalyses.length = 0
  scriptRuns.length = 0
  // the user's personal scan holds 100 bytes; the group scan the same user started holds 1000 bytes
  const own = scanDoc({ userId: USER, spaceId: USER, groupId: null })
  const shared = scanDoc({ userId: USER, spaceId: GROUP, groupId: GROUP })
  await store.scans.insertMany([own, shared])
  analyses.push(analysisDoc(own._id, 0, 'succeeded', { files: [fileOf(100)] }) as AnalysisDoc)
  analyses.push(analysisDoc(shared._id, 0, 'succeeded', { files: [fileOf(1000)] }) as AnalysisDoc)
  await store.testRuns.insertOne({ _id: 't-1', userId: USER, spaceId: GROUP, groupId: GROUP } as TestRunDoc)
  testRunAnalyses.push({ testRunId: 't-1', files: [fileOf(10)] } as unknown as TestRunAnalysisDoc)
  scriptRuns.push({
    _id: 'r-1',
    userId: USER,
    spaceId: USER,
    groupId: null,
    outputs: [{ state: 'stored', size: 5, reservedBytes: 0 }],
  } as unknown as ScriptRunDoc)
})

describe('storage quota per space', () => {
  it('measures the scans, test runs and script runs of one space, whoever created them', async () => {
    expect(await measureUsage(personal)).toBe(105)
    expect(await measureUsage(group)).toBe(1010)
  })

  it('reserves against the space and keeps the usage of the spaces apart', async () => {
    expect(storageSpaceKey(personal)).toBe(`user:${USER}`)
    expect(storageSpaceKey(group)).toBe(`group:${GROUP}`)
    // the personal space has room for 1000 more bytes even though the user's group scan holds 1010
    await reserveStorage(personal, 1000, 1200)
    await expect(reserveStorage(personal, 100, 1200)).rejects.toMatchObject({ data: { code: 'quotaExceeded' } })
    await reserveStorage(group, 190, 1200)
    await expect(reserveStorage(group, 1, 1200)).rejects.toThrow(/storage quota of the group/)
  })

  it('reserves nothing without a quota', async () => {
    await reserveStorage(group, 10 ** 12, 0)
    await reserveStorage(group, 1, 1200)
  })
})

import { Ajv2020 } from 'ajv/dist/2020.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteExportObjects, EXPORT_DELETED, isExportPrefix, stopExportWrites } from '../../../server/services/exports/objects'
import { emptyParquetState, toParquetSummary } from '../../../server/services/exports/parquet-state'
import {
  createExport,
  deleteExport,
  EXPORT_REPRESENTATION_PROJECTION,
  exportKey,
  listExports,
  loadExportForWait,
  PARQUET_EXPORT_MAX_ATTEMPTS,
  toApiExport,
} from '../../../server/services/exports/service'
import type { ExportDoc, ExportParquetDoc, GroupDoc, JobDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import { deletePrefix } from '../../../server/utils/s3'
import { FakeCollection } from '../../helpers/fake-collection'
import { routeOpenApiDocument } from '../../helpers/route-openapi'
import { scanDoc } from '../scans/fixtures'

// Exports (docs/api.md §2, §4.15, docs/data-model.md §4.14, §9): an export lives in its scan's space and is created by
// the requesting user; the S3 key names the scan, never the space or the creator, so a scan move never touches S3 and a
// user purge never deletes another space's exports by prefix. An export created from a scan read before a move follows
// the scan with its job. The representation carries the space fields. A parquet export's stored key is its own prefix,
// deleted only when it is exactly `exports/<scanId>/<exportId>/`; it refuses `fields`, counts against a per-scan cap,
// and its representation carries the parquet summary with a presigned export manifest instead of a download, never an
// export link.

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '7d1e0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1c'
const TEAM_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const SCAN = '5e1f0c4b-2a19-4f8e-8d7c-6b5a4f3e2d1d'
const EXPORT = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const OTHER_EXPORT = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const CONFIG = { exportRetentionDays: 7, exportParquetMaxPerScan: 3 }
const EXPIRES = new Date('2026-12-17T10:10:00.000Z')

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

/** Every side effect of a delete in order: `cancel:<id>`, `object:<key>`, `prefix:<prefix>`. */
const calls = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  effects: [] as string[],
  presigned: [] as Record<string, unknown>[],
  /** keys whose delete answers S3's 404 */
  missing: new Set<string>(),
}))
vi.mock('../../../server/utils/jobs', () => ({
  createJob: vi.fn(async (input: Record<string, unknown>) => {
    calls.created.push(input)
    const job = { _id: `job-${calls.created.length}`, ...input } as unknown as JobDoc
    await store.jobs.insertOne(job)
    return { job, created: true }
  }),
  cancelActiveJobs: vi.fn(async (_kind: string, id: string) => {
    calls.effects.push(`cancel:${id}`)
    return 0
  }),
}))
vi.mock('../../../server/utils/s3', () => ({
  deleteObject: vi.fn(async (key: string) => {
    if (calls.missing.has(key)) throw Object.assign(new Error('gone'), { name: 'NoSuchKey' })
    calls.effects.push(`object:${key}`)
  }),
  deletePrefix: vi.fn(async (prefix: string) => {
    calls.effects.push(`prefix:${prefix}`)
    return 0
  }),
  isS3NotFound: (error: unknown) => (error as { name?: string } | null)?.name === 'NoSuchKey',
  presignDownload: vi.fn(async (options: { key: string }) => {
    calls.presigned.push(options)
    return { url: `https://s3.example.org/scantor/${options.key}?X-Amz-Signature=0`, expiresAt: EXPIRES, inline: false }
  }),
}))

vi.mock('../../../server/services/exports/link-access', () => ({
  forgetExportLinkAccess: vi.fn((filter: { exportId?: string }) => {
    calls.effects.push(`forget:${filter.exportId}`)
  }),
}))

beforeEach(async () => {
  for (const collection of Object.values(store)) await collection.deleteMany({})
  calls.created.length = 0
  calls.effects.length = 0
  calls.presigned.length = 0
  calls.missing.clear()
  vi.restoreAllMocks()
  await store.groups.insertOne({ _id: TEAM_A, name: 'team-a' } as GroupDoc)
})

const DATES = {
  createdAt: new Date('2026-12-17T09:00:00.000Z'),
  finishedAt: null,
  updatedAt: new Date('2026-12-17T09:30:00.000Z'),
  expiresAt: new Date('2026-12-24T09:00:00.000Z'),
}

function exportDoc(overrides: Partial<ExportDoc> = {}): ExportDoc {
  return {
    _id: EXPORT,
    userId: ALICE,
    spaceId: ALICE,
    groupId: null,
    scanId: SCAN,
    format: 'jsonl',
    filter: {},
    fields: null,
    afterSeq: null,
    state: 'queued',
    key: `exports/${SCAN}/${EXPORT}.jsonl`,
    bytes: 0,
    rows: 0,
    error: null,
    jobId: 'j',
    ...DATES,
    ...overrides,
  }
}

function parquetDoc(overrides: Partial<ExportDoc> = {}, state: Partial<ExportParquetDoc> = {}): ExportDoc {
  return exportDoc({
    format: 'parquet',
    key: `exports/${SCAN}/${EXPORT}/`,
    linkEpoch: 0,
    ...overrides,
    parquet: { ...emptyParquetState(), ...state },
  })
}

/** A parquet export after two committed parts of a scan whose highest seq was 99. */
function runningState(): Partial<ExportParquetDoc> {
  return {
    snapshotAt: DATES.createdAt,
    scanStateAtStart: 'completed',
    untilSeq: 99,
    schemaSource: 'revision',
    columns: { config: 'typed', result: 'json', configJsonPaths: [], resultJsonPaths: [] },
    columnTree: { structFieldOrder: 'schema', analyses: [], files: [] },
    partCount: 2,
    lastSeq: 49,
    totals: {
      analysesBytes: 4000,
      filesTableBytes: 900,
      listsBytes: 300,
      filesRows: 12,
      fileCount: 12,
      fileBytes: 120_000,
      listed: 11,
      listedBytes: 110_000,
      unlisted: 1,
      unverifiable: 0,
      nonconformingConfig: 0,
      nonconformingResult: 2,
      statuses: { succeeded: 48, failed: 2 },
    },
  }
}

const FINAL = {
  manifest: { path: 'manifest.json', bytes: 2048, sha256: 'a'.repeat(64) },
  sums: { path: 'SHA256SUMS', bytes: 512, sha256: 'b'.repeat(64) },
  index: { path: 'index.txt', bytes: 256, sha256: 'c'.repeat(64) },
  indexAria2: { path: 'index.aria2', bytes: 768, sha256: 'd'.repeat(64) },
}

/** Validates a representation against the Export schema of the route meta, as the Playwright API client does. */
function exportSchemaProblems(value: unknown): string[] {
  const document = routeOpenApiDocument()
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false })
  const validate = ajv.compile({ $ref: '#/components/schemas/Export', components: document.components })
  return validate(value) ? [] : (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message}`)
}

describe('exports in spaces', () => {
  it('keys the object by scan and export, never by the creator', () => {
    expect(exportKey('s-1', 'x-1', 'jsonl')).toBe('exports/s-1/x-1.jsonl')
  })

  it('creates an export in the scan’s space by the requesting user, and its job there', async () => {
    const scan = scanDoc({ userId: ALICE, spaceId: TEAM_A, groupId: TEAM_A, state: 'completed' })
    const doc = await createExport(scan, { format: 'csv' }, CONFIG, BOB, store.exports.asCollection())
    expect(doc).toMatchObject({ userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, scanId: scan._id, key: `exports/${scan._id}/${doc._id}.csv`, jobId: 'job-1' })
    expect(doc).not.toHaveProperty('parquet')
    expect(doc).not.toHaveProperty('linkEpoch')
    expect(calls.created).toEqual([
      expect.objectContaining({ kind: 'export', userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, subject: { kind: 'export', id: doc._id } }),
    ])
    // jsonl and csv keep the kind's attempts
    expect(calls.created[0]).not.toHaveProperty('maxAttempts')
  })

  it('follows a scan moved after the route read it: the export and its job take the scan’s current space', async () => {
    // the route read the scan in ALICE's personal space; a move into team-a and its cascade finished before the insert
    const read = scanDoc({ userId: ALICE, spaceId: ALICE, groupId: null, state: 'completed' })
    await store.scans.insertOne({ ...read, spaceId: TEAM_A, groupId: TEAM_A })
    const doc = await createExport(read, { format: 'jsonl' }, CONFIG, ALICE, store.exports.asCollection())
    const team = { spaceId: TEAM_A, groupId: TEAM_A }
    expect(doc).toMatchObject(team)
    expect(await store.exports.findOne({ _id: doc._id })).toMatchObject(team)
    expect(await store.jobs.findOne({ _id: 'job-1' })).toMatchObject(team)
  })

  it('represents the space: the group of a group export, the owner of a personal one', async () => {
    const shared = exportDoc({ _id: 'x-1', userId: BOB, spaceId: TEAM_A, groupId: TEAM_A, key: 'k' })
    const own = exportDoc({ _id: 'x-2', userId: ALICE, spaceId: ALICE, groupId: null, key: 'k' })
    expect(await toApiExport(shared)).toMatchObject({ userId: BOB, groupId: TEAM_A, group: { id: TEAM_A, name: 'team-a' }, ownerId: null })
    expect(await toApiExport(own)).toMatchObject({ userId: ALICE, groupId: null, group: null, ownerId: ALICE })

    await store.exports.insertMany([shared, own])
    const page = await listExports({ spaceId: { $in: [TEAM_A] } }, undefined, {}, store.exports.asCollection())
    expect(page.items.map((item) => [item.id, item.group?.name ?? null])).toEqual([['x-1', 'team-a']])
  })
})

describe('creating a parquet export', () => {
  const completed = () => scanDoc({ _id: SCAN, userId: ALICE, state: 'completed' })

  it('stores the export’s own prefix as its key, link epoch 0 and an empty parquet state, and gives its job more attempts', async () => {
    expect(exportKey(SCAN, EXPORT, 'parquet')).toBe(`exports/${SCAN}/${EXPORT}/`)
    const doc = await createExport(completed(), { format: 'parquet', filter: { status: 'succeeded' } }, CONFIG, ALICE, store.exports.asCollection())
    const stored = await store.exports.findOne({ _id: doc._id })
    expect(stored).toMatchObject({ format: 'parquet', key: `exports/${SCAN}/${doc._id}/`, fields: null, linkEpoch: 0, state: 'queued', rows: 0, bytes: 0 })
    expect(stored?.parquet).toEqual(emptyParquetState())
    expect(isExportPrefix(stored!.key, doc._id)).toBe(true)
    expect(calls.created).toEqual([
      expect.objectContaining({ kind: 'export', subject: { kind: 'export', id: doc._id }, maxAttempts: PARQUET_EXPORT_MAX_ATTEMPTS }),
    ])
    expect(PARQUET_EXPORT_MAX_ATTEMPTS).toBe(8)
  })

  it('refuses fields (400 at fields) before anything is stored', async () => {
    await expect(createExport(completed(), { format: 'parquet', fields: ['seq'] }, CONFIG, ALICE, store.exports.asCollection())).rejects.toMatchObject({
      code: 'validationFailed',
      statusCode: 400,
      details: { issues: [{ path: 'fields', message: 'fields applies to jsonl and csv exports' }] },
    })
    expect(store.exports.docs).toEqual([])
    expect(calls.created).toEqual([])
  })

  it('caps the queued, running and ready parquet exports of one scan (409 exportLimitReached with the limit)', async () => {
    const other = '9c8b7a6f-5e4d-4c3b-8a19-0f1e2d3c4b5a'
    await store.exports.insertMany([
      parquetDoc({ _id: 'p-queued', state: 'queued' }),
      parquetDoc({ _id: 'p-running', state: 'running' }),
      // neither a failed parquet export, a jsonl export nor another scan's parquet export counts
      parquetDoc({ _id: 'p-failed', state: 'failed' }),
      exportDoc({ _id: 'j-ready', state: 'ready' }),
      parquetDoc({ _id: 'p-other', scanId: other, state: 'ready' }),
    ])
    const third = await createExport(completed(), { format: 'parquet' }, CONFIG, ALICE, store.exports.asCollection())
    expect(third.format).toBe('parquet')

    await expect(createExport(completed(), { format: 'parquet' }, CONFIG, ALICE, store.exports.asCollection())).rejects.toMatchObject({
      code: 'exportLimitReached',
      statusCode: 409,
      details: { limit: 3 },
    })
    // a jsonl export is never capped
    await createExport(completed(), { format: 'jsonl' }, CONFIG, ALICE, store.exports.asCollection())
    // deleting one frees its place
    await store.exports.deleteOne({ _id: 'p-queued' })
    await createExport(completed(), { format: 'parquet' }, CONFIG, ALICE, store.exports.asCollection())
  })

  it('refuses a scan being deleted before the cap is counted', async () => {
    const scan = scanDoc({ _id: SCAN, userId: ALICE, state: 'deleting' })
    await expect(
      createExport(scan, { format: 'parquet' }, { ...CONFIG, exportParquetMaxPerScan: 1 }, ALICE, store.exports.asCollection()),
    ).rejects.toMatchObject({
      code: 'invalidState',
    })
  })
})

describe('the representation of a parquet export', () => {
  it('summarises a queued export with nulls and zeros, without download, manifest or link', async () => {
    const representation = await toApiExport(parquetDoc())
    expect(representation.download).toBeUndefined()
    expect(representation.parquet).toEqual({
      parts: 0,
      untilSeq: null,
      progress: null,
      tables: { analyses: { rows: 0, bytes: 0 }, files: { rows: 0, bytes: 0 } },
      files: { count: 0, bytes: 0, listed: 0, listedBytes: 0, unlisted: 0 },
      lists: { bytes: 0 },
      schemaSource: null,
      columns: null,
      complete: null,
      manifest: null,
    })
    expect(representation).not.toHaveProperty('linkEpoch')
    expect(calls.presigned).toEqual([])
    expect(exportSchemaProblems(representation)).toEqual([])
  })

  it('reports the committed parts of a running export and the seqs they cover', async () => {
    const representation = await toApiExport(parquetDoc({ state: 'running', rows: 50, bytes: 5200 }, runningState()))
    expect(representation).toMatchObject({ format: 'parquet', fields: null, rows: 50, bytes: 5200 })
    expect(representation.parquet).toEqual({
      parts: 2,
      untilSeq: 99,
      progress: { done: 50, total: 100 },
      tables: { analyses: { rows: 50, bytes: 4000 }, files: { rows: 12, bytes: 900 } },
      files: { count: 12, bytes: 120_000, listed: 11, listedBytes: 110_000, unlisted: 1 },
      lists: { bytes: 300 },
      schemaSource: 'revision',
      columns: { config: 'typed', result: 'json' },
      complete: null,
      manifest: null,
    })
    expect(calls.presigned).toEqual([])
    expect(exportSchemaProblems(representation)).toEqual([])
  })

  it('counts progress from afterSeq and covers the whole range once ready', async () => {
    expect(toParquetSummary(parquetDoc({ state: 'running', afterSeq: 9 }, { untilSeq: 99, lastSeq: 59 })).progress).toEqual({ done: 50, total: 90 })
    expect(toParquetSummary(parquetDoc({ state: 'running', afterSeq: 9 }, { untilSeq: 99, lastSeq: null })).progress).toEqual({ done: 0, total: 90 })
    // a scan without analyses, and an afterSeq past the scan's end
    expect(toParquetSummary(parquetDoc({ state: 'running' }, { untilSeq: -1 })).progress).toEqual({ done: 0, total: 0 })
    expect(toParquetSummary(parquetDoc({ state: 'running', afterSeq: 200 }, { untilSeq: 99 })).progress).toEqual({ done: 0, total: 0 })
    // a filter left the end of the range without rows: a ready export still covered all of it
    expect(toParquetSummary(parquetDoc({ state: 'ready' }, { untilSeq: 99, lastSeq: 80 })).progress).toEqual({ done: 100, total: 100 })
  })

  it('presigns the export manifest of a ready export (attachment, 10 minutes) instead of a download', async () => {
    const doc = parquetDoc(
      { state: 'ready', rows: 100, bytes: 9000, finishedAt: DATES.updatedAt },
      { ...runningState(), lastSeq: 99, final: FINAL, complete: true },
    )
    const representation = await toApiExport(doc)
    expect(representation.download).toBeUndefined()
    expect(calls.presigned).toEqual([
      { key: `exports/${SCAN}/${EXPORT}/manifest.json`, name: 'scantor-export-0f6c1a2b-manifest.json', contentType: 'application/json' },
    ])
    expect(representation.parquet).toMatchObject({
      progress: { done: 100, total: 100 },
      complete: true,
      manifest: {
        bytes: 2048,
        sha256: 'a'.repeat(64),
        download: { url: `https://s3.example.org/scantor/exports/${SCAN}/${EXPORT}/manifest.json?X-Amz-Signature=0`, expiresAt: EXPIRES.toISOString() },
      },
    })
    // no export link anywhere: links come only from getExportLinks
    const text = JSON.stringify(representation)
    expect(text).not.toContain('sdl_')
    expect(text).not.toContain('/dl/')
    expect(exportSchemaProblems(representation)).toEqual([])
  })

  it('keeps the download of a ready jsonl export', async () => {
    const representation = await toApiExport(exportDoc({ state: 'ready', rows: 3, bytes: 99 }))
    expect(representation.parquet).toBeUndefined()
    expect(representation.download).toEqual({
      url: `https://s3.example.org/scantor/exports/${SCAN}/${EXPORT}.jsonl?X-Amz-Signature=0`,
      expiresAt: EXPIRES.toISOString(),
    })
    expect(calls.presigned).toEqual([expect.objectContaining({ key: `exports/${SCAN}/${EXPORT}.jsonl`, name: `scantor-${SCAN}-0f6c1a2b.jsonl` })])
    expect(exportSchemaProblems(representation)).toEqual([])
  })

  it('leaves the parts, the column tree and the frozen manifest inputs out of every read that builds a representation', async () => {
    await store.exports.insertOne(parquetDoc({ state: 'running' }, runningState()))
    const findOne = vi.spyOn(store.exports, 'findOne')
    const find = vi.spyOn(store.exports, 'find')
    await loadExportForWait({ _id: EXPORT }, store.exports.asCollection())
    await listExports({}, SCAN, {}, store.exports.asCollection())
    expect(EXPORT_REPRESENTATION_PROJECTION).toEqual({ 'parquet.parts': 0, 'parquet.columnTree': 0, 'parquet.manifestInputs': 0 })
    expect(findOne).toHaveBeenCalledWith({ _id: EXPORT }, { projection: EXPORT_REPRESENTATION_PROJECTION })
    expect(find).toHaveBeenCalledWith(expect.anything(), { projection: EXPORT_REPRESENTATION_PROJECTION })
  })
})

describe('deleting the objects of an export by its stored key', () => {
  it('deletes a parquet export’s own prefix, and the one object of a jsonl export', async () => {
    await deleteExportObjects({ _id: EXPORT, key: `exports/${SCAN}/${EXPORT}/` })
    await deleteExportObjects({ _id: EXPORT, key: `exports/${SCAN}/${EXPORT}.jsonl` })
    // a legacy key under the creator's id is still deleted by key, never by a prefix
    await deleteExportObjects({ _id: EXPORT, key: `exports/${ALICE}/${EXPORT}.csv` })
    expect(calls.effects).toEqual([`prefix:exports/${SCAN}/${EXPORT}/`, `object:exports/${SCAN}/${EXPORT}.jsonl`, `object:exports/${ALICE}/${EXPORT}.csv`])
  })

  it('refuses every prefix that is not exactly the export’s own', async () => {
    for (const key of [
      'exports/',
      `exports/${SCAN}/`,
      `exports/${SCAN}/${OTHER_EXPORT}/`,
      `exports/${SCAN}/${EXPORT}/tables/`,
      `files/${SCAN}/${EXPORT}/`,
      `exports/${SCAN}/../${EXPORT}/`,
      `exports/${SCAN}/${EXPORT.toUpperCase()}/`,
      `/exports/${SCAN}/${EXPORT}/`,
    ]) {
      await expect(deleteExportObjects({ _id: EXPORT, key }), key).rejects.toThrow(/refusing to delete prefix/)
    }
    expect(calls.effects).toEqual([])
  })

  it('counts an object that is already gone as deleted', async () => {
    calls.missing.add(`exports/${SCAN}/${EXPORT}.csv`)
    const debug = vi.fn()
    await deleteExportObjects({ _id: EXPORT, key: `exports/${SCAN}/${EXPORT}.csv` }, { debug } as never)
    expect(debug).toHaveBeenCalledWith('export objects already gone', { exportId: EXPORT })
  })

  it('deleteExport cancels the job, deletes the objects, then the document and its cached link decisions (404 when it is gone)', async () => {
    const doc = parquetDoc({ state: 'running' }, runningState())
    await store.exports.insertOne(doc)
    await deleteExport(doc, store.exports.asCollection())
    expect(calls.effects).toEqual([`cancel:${EXPORT}`, `prefix:exports/${SCAN}/${EXPORT}/`, `forget:${EXPORT}`])
    expect(store.exports.docs).toEqual([])
    await expect(deleteExport(doc, store.exports.asCollection())).rejects.toMatchObject({ code: 'notFound' })
  })

  it('deleteExport stops a running export’s writes before its prefix is listed, so no later commit can match', async () => {
    const doc = parquetDoc({ state: 'running' }, runningState())
    await store.exports.insertOne(doc)
    const seen: unknown[] = []
    vi.mocked(deletePrefix).mockImplementationOnce(async (prefix: string) => {
      calls.effects.push(`prefix:${prefix}`)
      seen.push(structuredClone(await store.exports.findOne({ _id: EXPORT })))
      return 0
    })
    await deleteExport(doc, store.exports.asCollection())
    expect(seen).toEqual([expect.objectContaining({ state: 'failed', error: EXPORT_DELETED, finishedAt: expect.any(Date) })])
    // a ready export keeps its state until its document goes
    await store.exports.insertOne(parquetDoc({ state: 'ready' }, runningState()))
    await stopExportWrites({ _id: EXPORT }, EXPORT_DELETED)
    expect((await store.exports.findOne({ _id: EXPORT }))?.state).toBe('ready')
  })

  it('stopExportWrites fails every queued or running export of the filter and cancels their jobs', async () => {
    await store.exports.insertOne(parquetDoc({ state: 'running' }))
    await store.exports.insertOne(exportDoc({ _id: OTHER_EXPORT, state: 'queued' }))
    await store.exports.insertOne(exportDoc({ _id: 'x-ready', state: 'ready' }))
    await store.exports.insertOne(exportDoc({ _id: 'x-other-scan', scanId: 'another-scan', state: 'running' }))
    const error = { code: 'scanUnavailable', message: 'the scan of this export was deleted' }
    expect((await stopExportWrites({ scanId: SCAN }, error)).sort()).toEqual([EXPORT, OTHER_EXPORT, 'x-ready'].sort())
    const states = Object.fromEntries(store.exports.docs.map((doc) => [doc._id, [doc.state, (doc.error as { code?: string } | null)?.code ?? null]]))
    expect(states).toEqual({
      [EXPORT]: ['failed', 'scanUnavailable'],
      [OTHER_EXPORT]: ['failed', 'scanUnavailable'],
      'x-ready': ['ready', null],
      'x-other-scan': ['running', null],
    })
    expect(calls.effects.sort()).toEqual([`cancel:${EXPORT}`, `cancel:${OTHER_EXPORT}`, 'cancel:x-ready'].sort())
    expect(await stopExportWrites({ scanId: 'no-such-scan' }, error)).toEqual([])
  })

  it('deleteExport keeps the document when the prefix guard refuses its key', async () => {
    const doc = parquetDoc({ key: `exports/${SCAN}/` })
    await store.exports.insertOne(doc)
    await expect(deleteExport(doc, store.exports.asCollection())).rejects.toThrow(/refusing to delete prefix/)
    expect(store.exports.docs).toHaveLength(1)
    expect(calls.effects, 'its cached link decisions stay').toEqual([`cancel:${EXPORT}`])
  })
})

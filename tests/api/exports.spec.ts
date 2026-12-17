import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { request as playwrightRequest } from '@playwright/test'
import Ajv2020 from 'ajv/dist/2020.js'
import type { Analysis } from '#shared/types/analyses'
import type { JobAccepted, Page } from '#shared/types/common'
import type { ExportLinks } from '#shared/types/export-links'
import type { Export } from '#shared/types/exports'
import type { Scan } from '#shared/types/scans'
import { EXPORT_LINK_TOKEN_PATTERN } from '#shared/utils/export-paths'
import { ok, type ApiClient } from '../helpers/api-client'
import { stackValue } from '../helpers/api-auth'
import { callLong, download, exportInline, finishScanDeletion, parseCsv, RESULT_SEQS, settledJob, settleScan, sha256 } from '../helpers/api-results'
import { stackEnv } from '../helpers/docker'
import { env } from '../helpers/env'
import {
  fetchExportObject,
  listedFileLines,
  parquetFooterOf,
  parquetSchemaOf,
  parseSha256List,
  presignedExportUrl,
  readParquet,
  readyParquetExport,
  type ParquetColumn,
  type ParquetRow,
} from '../helpers/parquet'
import { expect, test as fixturesTest } from '../fixtures'
import { apiResultsTest } from '../helpers/api-results-fixtures'

const test = apiResultsTest(fixturesTest)

// Exports (docs/api.md §4.15, §9, security.md DL-2): inline JSONL and CSV streams and background exports with presigned
// downloads, over one finished scan of the resultset task per worker (RESULT_ITEMS: 60 analyses, among them values
// that start with spreadsheet formula characters and one that needs RFC 4180 quoting). Parquet exports
// (docs/data-model.md §4.14) are read through the caller's export link with helpers/parquet.ts: the summary, the export
// manifest against schemas/export-manifest.schema.json, SHA256SUMS, the index lists and the parts of both tables, typed
// from the revision's schemas. SCANTOR_EXPORT_INLINE_MAX is 50 000, SCANTOR_EXPORT_RETENTION_DAYS 7 and the part bounds
// of parquet exports small (SCANTOR_EXPORT_PARQUET_PART_ROWS, …_PART_FILES) in the test stack, so the 60 analyses of
// the results scan fill several parts. The 410 answers of revoked and deleted links are security/export-links.spec.ts.

const EXPORT_INLINE_MAX = 50_000
const DEFAULT_CSV_HEADER = 'id,seq,status,attempt,round,error.type,error.message,timings.durationMs,config,result'
const DAY_MS = 86_400_000
const SHA256_HEX = /^[0-9a-f]{64}$/

type ErrorBody = {
  error: { code: string; message: string; details?: { path?: string; issues?: { path: string }[]; limit?: number; state?: string; format?: string } }
}

function inlineExport(api: ApiClient, scanId: string, query: Record<string, string | number> = {}) {
  return exportInline<ErrorBody>(api, scanId, query)
}

function jsonLines(text: string): Record<string, unknown>[] {
  expect(text.endsWith('\n')).toBe(true)
  return text
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function readyExport(api: ApiClient, scanId: string, body: Record<string, unknown>): Promise<Export> {
  const created = await callLong<Export>(api, 'exportScan', { path: { scanId }, body, query: { wait: 60 } }, 90_000)
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  if (created.body.state === 'ready') return created.body
  const settled = ok(await callLong<Export>(api, 'getExport', { path: { exportId: created.body.id }, query: { wait: 60 } }, 90_000), 'getExport')
  expect(settled.state, JSON.stringify(settled.error)).toBe('ready')
  return settled
}

/** Long-polls getExport until the export has ended (ready or failed); a parquet export waits for writer slots. */
async function settledExport(api: ApiClient, exportId: string, timeoutMs = 240_000): Promise<Export> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const current = ok(await callLong<Export>(api, 'getExport', { path: { exportId }, query: { wait: 60 } }, 90_000), 'getExport')
    if (current.state !== 'queued' && current.state !== 'running') return current
    if (Date.now() > deadline) throw new Error(`export ${exportId} is still ${current.state} after ${timeoutMs / 1000} s`)
  }
}

/** Every analysis of a scan in seq order. */
async function analysesOf(api: ApiClient, scanId: string): Promise<Analysis[]> {
  const items = ok(await api.call<{ items: Analysis[] }>('listAnalyses', { path: { scanId }, query: { limit: 1000 } }), 'listAnalyses').items
  return [...items].sort((a, b) => a.seq - b.seq)
}

// ── parquet exports ──────────────────────────────────────────────────────────────────────────────────

/** One part of a table in the export manifest. */
interface ManifestPart {
  part: number
  path: string
  rows: number
  bytes: number
  sha256: string
  firstSeq: number | null
  lastSeq: number | null
}

/** A node of the column trees of the export manifest (docs/data-model.md §4.14.2). */
interface ColumnNode {
  name: string
  type: string
  reason?: string
  fileRef?: true
  fields?: ColumnNode[]
}

/** The parts of the export manifest (schemas/export-manifest.schema.json) these tests read. */
interface ExportManifest {
  export: { id: string; untilSeq: number; complete: boolean; completeness: Record<string, unknown> }
  scan: { id: string }
  schemas: { source: 'revision' | 'none' }
  columns: {
    config: { mode: 'typed' | 'json'; jsonPaths: string[] }
    result: { mode: 'typed' | 'json'; jsonPaths: string[] }
    analyses: ColumnNode[]
    files: ColumnNode[]
  }
  tables: {
    analyses: { rows: number; nonconforming: { config: number; result: number }; parts: ManifestPart[] }
    files: { rows: number; parts: (ManifestPart & { listed: number; unlisted: number })[] }
  }
  statuses: Record<string, number>
  lists: { part: number; kind: 'txt' | 'aria2' | 'sha256'; path: string; lines: number; bytes: number; sha256: string }[]
}

/** A ready parquet export as read through the caller's export link (every object checked against SHA256SUMS). */
interface ParquetExportContent {
  links: ExportLinks
  manifestText: string
  manifest: ExportManifest
  /** SHA256SUMS: path → hash */
  sums: Map<string, string>
  index: string
  indexAria2: string
  /** the parts of each table in part order: the file and its rows */
  analyses: { bytes: Buffer; rows: ParquetRow[] }[]
  files: { bytes: Buffer; rows: ParquetRow[] }[]
  /** the download lists by path */
  lists: Map<string, string>
  /** the size of every own object of the export by path (the tables, the lists and the four final objects) */
  sizes: Map<string, number>
}

/**
 * Reads a ready parquet export through the caller's export link (getExportLinks) without any credential: SHA256SUMS
 * (its hash is the one getExportLinks names), the export manifest, every part of both tables and every download list
 * (each against SHA256SUMS), and the index lists.
 */
async function readParquetExport(api: ApiClient, exported: Export): Promise<ParquetExportContent> {
  const links = ok(await api.call<ExportLinks>('getExportLinks', { path: { exportId: exported.id } }), 'getExportLinks')
  const context = await playwrightRequest.newContext()
  try {
    const fetch = (path: string) => fetchExportObject(links, path, context)
    const sumsBody = await fetch('SHA256SUMS')
    expect(sha256(sumsBody), 'SHA256SUMS is the one getExportLinks names').toBe(links.sums.sha256)
    expect(sumsBody.length).toBe(links.sums.bytes)
    const sums = parseSha256List(sumsBody.toString('utf8'))
    const sizes = new Map<string, number>([['SHA256SUMS', sumsBody.length]])
    const verified = async (path: string): Promise<Buffer> => {
      const body = await fetch(path)
      expect(sums.get(path), `${path} against SHA256SUMS`).toBe(sha256(body))
      sizes.set(path, body.length)
      return body
    }
    const manifestText = (await verified('manifest.json')).toString('utf8')
    const manifest = JSON.parse(manifestText) as ExportManifest
    const table = async (parts: readonly ManifestPart[]) => {
      const read: { bytes: Buffer; rows: ParquetRow[] }[] = []
      for (const part of parts) {
        const bytes = await verified(part.path)
        expect([bytes.length, sha256(bytes)], part.path).toEqual([part.bytes, part.sha256])
        read.push({ bytes, rows: await readParquet(bytes) })
      }
      return read
    }
    const analyses = await table(manifest.tables.analyses.parts)
    const files = await table(manifest.tables.files.parts)
    const lists = new Map<string, string>()
    for (const list of manifest.lists) lists.set(list.path, (await verified(list.path)).toString('utf8'))
    const [index, indexAria2] = await Promise.all([fetch('index.txt'), fetch('index.aria2')])
    sizes.set('index.txt', index.length)
    sizes.set('index.aria2', indexAria2.length)
    return { links, manifestText, manifest, sums, index: index.toString('utf8'), indexAria2: indexAria2.toString('utf8'), analyses, files, lists, sizes }
  } finally {
    await context.dispose()
  }
}

let manifestValidator: ReturnType<Ajv2020['compile']> | undefined

/** The problems of an export manifest against schemas/export-manifest.schema.json (strict, like the orchestrator's tests). */
function manifestProblems(manifest: unknown): string[] {
  manifestValidator ??= new Ajv2020({ allErrors: true, strict: true }).compile(
    JSON.parse(readFileSync(join(env.paths.repo, 'schemas/export-manifest.schema.json'), 'utf8')) as object,
  )
  return manifestValidator(manifest) ? [] : (manifestValidator.errors ?? []).map((error) => `${error.instancePath} ${error.message}`)
}

/** A column of a Parquet schema (or of a group's children) by name. */
function columnOf(columns: readonly ParquetColumn[] | undefined, name: string): ParquetColumn {
  const column = columns?.find((candidate) => candidate.name === name)
  if (!column) throw new Error(`no column ${name} among ${(columns ?? []).map((candidate) => candidate.name).join(', ')}`)
  return column
}

const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0)

/**
 * The top-level columns of the analyses table in table order (docs/data-model.md §4.14.1): a typed config or result
 * root brings its overflow column configJson or resultJson, a JSON root has none.
 */
function analysesColumns(config: 'typed' | 'json', result: 'typed' | 'json'): string[] {
  return [
    ...['id', 'seq', 'scanId', 'status', 'round', 'attempt'],
    ...(config === 'typed' ? ['config', 'configJson'] : ['config']),
    ...(result === 'typed' ? ['result', 'resultJson'] : ['result']),
    ...['error', 'attempts', 'files', 'logTail', 'timings', 'workerId', 'nodeId', 'executionId', 'createdAt', 'updatedAt'],
  ]
}

/** The FileRef ids a result of the `files` example holds (tasks/files: data, image, notes, nested, gallery). */
function fileRefIds(result: Record<string, unknown>): string[] {
  const ref = (value: unknown) => (value as { id: string }).id
  const nested = result.nested as Record<string, unknown>
  return [ref(result.data), ref(result.image), ref(result.notes), ref(nested.data), ref(nested.image), ...(result.gallery as unknown[]).map(ref)]
}

test.describe('exports of a finished scan', () => {
  let scanId: string

  // The results scan belongs to the worker's resultset task (shared with the analyses spec of the same worker).
  test.beforeAll(({ resultsScan }) => {
    scanId = resultsScan.id
  })

  test('the inline export streams JSONL or CSV in seq order as an attachment', { tag: ['@RES-010'] }, async ({ api }) => {
    const jsonl = await inlineExport(api, scanId, { format: 'jsonl' })
    expect(jsonl.status).toBe(200)
    expect(jsonl.headers['content-type']).toMatch(/^application\/x-ndjson/)
    expect(jsonl.headers['content-disposition']).toMatch(new RegExp(`^attachment; filename="scantor-${scanId}\\.jsonl"`))
    expect(jsonLines(jsonl.raw.toString('utf8')).map((row) => row.seq)).toEqual(Array.from({ length: RESULT_SEQS.total }, (_, n) => n))
    // jsonl is the default format.
    expect((await inlineExport(api, scanId)).raw.equals(jsonl.raw)).toBe(true)

    const csv = await inlineExport(api, scanId, { format: 'csv' })
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toMatch(/^text\/csv/)
    expect(csv.headers['content-disposition']).toMatch(new RegExp(`^attachment; filename="scantor-${scanId}\\.csv"`))
    expect(
      parseCsv(csv.raw.toString('utf8'))
        .slice(1)
        .map((row) => Number(row[1])),
    ).toEqual(Array.from({ length: RESULT_SEQS.total }, (_, n) => n))

    const selections: [Record<string, string | number>, number[]][] = [
      [{ status: 'failed' }, [...RESULT_SEQS.failed]],
      [{ afterSeq: 55 }, [56, 57, 58, 59]],
      [{ filter: JSON.stringify({ 'result.value': '-1' }) }, [3]],
      [{ filter: JSON.stringify({ seq: { $gte: 50 } }), status: 'succeeded', afterSeq: 57 }, [58, 59]],
    ]
    for (const [query, expected] of selections) {
      const response = await inlineExport(api, scanId, { ...query, fields: 'seq' })
      expect(response.status, JSON.stringify(query)).toBe(200)
      expect(
        jsonLines(response.raw.toString('utf8')).map((row) => row.seq),
        JSON.stringify(query),
      ).toEqual(expected)
    }
    const empty = await inlineExport(api, scanId, { status: 'lost' })
    expect(empty.status).toBe(200)
    expect(empty.raw.length).toBe(0)

    for (const filter of ['not json', '[1]', '"text"', '42', 'null', '{"seq":']) {
      const response = await inlineExport(api, scanId, { filter })
      expect(response.status, filter).toBe(400)
      expect(response.body.error.code, filter).toBe('validationFailed')
      expect(
        response.body.error.details!.issues!.map((issue) => issue.path),
        filter,
      ).toEqual(['filter'])
    }
  })

  test(
    'a CSV export has the default header, JSON-encoded nested values, RFC 4180 quoting, CRLF and formula escaping',
    { tag: ['@RES-012'] },
    async ({ api }) => {
      const text = (await inlineExport(api, scanId, { format: 'csv' })).raw.toString('utf8')
      expect(text.startsWith(`${DEFAULT_CSV_HEADER}\r\n`)).toBe(true)
      const rows = parseCsv(text)
      expect(rows).toHaveLength(RESULT_SEQS.total + 1)
      const header = rows[0]!
      const cell = (seq: number, column: string) => rows[seq + 1]![header.indexOf(column)]!
      expect(cell(12, 'id')).toBe(`${scanId}-12`)
      expect(cell(12, 'status')).toBe('succeeded')
      expect(cell(12, 'round')).toBe('1')
      expect(JSON.parse(cell(12, 'config'))).toEqual({ item: 'ok-1', index: 12 })
      expect(JSON.parse(cell(12, 'result'))).toMatchObject({ item: 'ok-1', index: 12, nested: { upper: 'OK-1', index: 12 }, report: null })
      expect(cell(8, 'error.type')).toBe('fatal')
      expect(cell(8, 'error.message')).toBe('boom')
      expect(cell(8, 'result')).toBe('')

      const valued = await inlineExport(api, scanId, { format: 'csv', fields: 'seq,result.value', afterSeq: 0, filter: JSON.stringify({ seq: { $lte: 7 } }) })
      const valuedText = valued.raw.toString('utf8')
      expect(parseCsv(valuedText)).toEqual([
        ['seq', 'result.value'],
        ['1', "'=1+1"],
        ['2', "'+1"],
        ['3', "'-1"],
        ['4', "'@SUM(A1)"],
        ['5', "'\tx"],
        ['6', "'\rx"],
        ['7', 'a,b "q"\nline'],
      ])
      // Cells with a CR, a quote, a comma or a line break are quoted; quotes are doubled.
      expect(valuedText).toContain('\r\n6,"\'\rx"\r\n')
      expect(valuedText).toContain('\r\n7,"a,b ""q""\nline"\r\n')
      expect(valuedText).toContain("\r\n1,'=1+1\r\n")

      // The background export writes the same bytes.
      const background = await readyExport(api, scanId, { format: 'csv', fields: ['seq', 'result.value'], afterSeq: 0, filter: { seq: { $lte: 7 } } })
      expect((await download(background.download!.url)).body.toString('utf8')).toBe(valuedText)
    },
  )

  test('JSONL rows are whole masked analyses, or the fields projection', { tag: ['@RES-013'] }, async ({ api }) => {
    const rows = jsonLines((await inlineExport(api, scanId)).raw.toString('utf8'))
    for (const seq of [RESULT_SEQS.file, RESULT_SEQS.failed[0], RESULT_SEQS.flaky, 59]) {
      const analysis = ok(await api.call<Analysis>('getAnalysis', { path: { analysisId: `${scanId}-${seq}` } }), 'getAnalysis')
      expect(rows[seq], `seq ${seq}`).toEqual(analysis)
    }
    const projected = jsonLines((await inlineExport(api, scanId, { fields: 'status,result.value,error.type' })).raw.toString('utf8'))
    expect(projected[1]).toEqual({ status: 'succeeded', result: { value: '=1+1' } })
    expect(projected[8]).toEqual({ status: 'failed', error: { type: 'fatal' } })
    for (const row of projected) expect(Object.keys(row).every((key) => ['status', 'result', 'error'].includes(key))).toBe(true)
  })

  test('a background export becomes ready with a download equal to the inline export', { tag: ['@RES-014'] }, async ({ api }) => {
    const before = Date.now()
    const created = await api.call<Export>('exportScan', { path: { scanId }, body: { format: 'jsonl' } })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ scanId, format: 'jsonl', filter: {}, fields: null, afterSeq: null, error: null, jobId: expect.any(String) })
    expect(['queued', 'running', 'ready']).toContain(created.body.state)

    const held = await callLong<Export>(api, 'getExport', { path: { exportId: created.body.id }, query: { wait: 60 } }, 90_000)
    expect(held.status).toBe(200)
    expect(held.headers['scantor-wait']).toBe('settled')
    const ready = held.body
    const inline = (await inlineExport(api, scanId, { format: 'jsonl' })).raw
    expect(ready).toMatchObject({ state: 'ready', rows: RESULT_SEQS.total, bytes: inline.length, finishedAt: expect.any(String) })
    expect(Date.parse(ready.download!.expiresAt) - before).toBeGreaterThan(9 * 60_000)
    expect(Date.parse(ready.download!.expiresAt) - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 5000)

    const fetched = await download(ready.download!.url)
    expect(fetched.status).toBe(200)
    expect(fetched.headers['content-disposition']).toMatch(/^attachment; filename="scantor-/)
    expect(fetched.body.equals(inline)).toBe(true)

    // With a selection: the same rows as the inline export with the same parameters.
    const selected = await readyExport(api, scanId, { format: 'jsonl', filter: { status: 'succeeded' }, fields: ['seq', 'result.text'], afterSeq: 50 })
    expect(selected).toMatchObject({ filter: { status: 'succeeded' }, fields: ['seq', 'result.text'], afterSeq: 50, rows: 9 })
    const selectedInline = await inlineExport(api, scanId, { filter: JSON.stringify({ status: 'succeeded' }), fields: 'seq,result.text', afterSeq: 50 })
    expect((await download(selected.download!.url)).body.equals(selectedInline.raw)).toBe(true)

    for (const body of [{}, { format: 'xml' }, { format: 'csv', fields: [] }, { format: 'csv', fields: ['nosuch'] }]) {
      const response = await api.call<ErrorBody>('exportScan', { path: { scanId }, body })
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(response.body.error.code).toBe('validationFailed')
    }
  })

  test('listExports pages newest first; deleteExport removes the export and its objects; exports expire', { tag: ['@RES-016'] }, async ({ api, otherApi }) => {
    test.setTimeout(300_000)
    const first = await readyExport(api, scanId, { format: 'jsonl', fields: ['seq'] })
    const second = await readyExport(api, scanId, { format: 'csv', fields: ['seq'] })
    const third = await readyExport(api, scanId, { format: 'jsonl', fields: ['status'] })
    const retentionDays = Number(stackEnv().SCANTOR_EXPORT_RETENTION_DAYS ?? 7)
    for (const created of [first, second, third]) expect(Date.parse(created.expiresAt) - Date.parse(created.createdAt)).toBe(retentionDays * DAY_MS)

    const listed: Export[] = []
    let cursor: string | undefined
    do {
      const page = ok(await api.call<Page<Export>>('listExports', { query: { scanId, limit: 2, cursor } }), 'listExports')
      expect(page.items.length).toBeLessThanOrEqual(2)
      listed.push(...page.items)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    const mine = listed.map((item) => item.id).filter((id) => [first.id, second.id, third.id].includes(id))
    expect(mine).toEqual([third.id, second.id, first.id])
    expect(listed.every((item) => item.scanId === scanId)).toBe(true)
    expect(listed.find((item) => item.id === third.id)!.download).toEqual({ url: expect.any(String), expiresAt: expect.any(String) })
    const foreign = ok(await otherApi.call<Page<Export>>('listExports', { query: { scanId } }), 'listExports')
    expect(foreign.items).toEqual([])
    expect((await otherApi.call('getExport', { path: { exportId: first.id } })).status).toBe(404)
    expect((await otherApi.call('deleteExport', { path: { exportId: first.id } })).status).toBe(404)

    // A settled export returns at once with wait.
    const settled = await api.call<Export>('getExport', { path: { exportId: first.id }, query: { wait: 30 } })
    expect(settled.headers['scantor-wait']).toBe('settled')

    const url = first.download!.url
    expect((await download(url)).status).toBe(200)
    const deleted = await api.call('deleteExport', { path: { exportId: first.id } })
    expect(deleted.status).toBe(204)
    expect((await api.call('getExport', { path: { exportId: first.id } })).status).toBe(404)
    expect((await api.call('deleteExport', { path: { exportId: first.id } })).status).toBe(404)
    // The stored object is gone: the presigned URL of the old download no longer serves it.
    expect((await download(url)).status).toBe(404)

    // Deleting an export whose job has not finished cancels the job.
    const pending = ok(await api.call<Export>('exportScan', { path: { scanId }, body: { format: 'csv' } }), 'exportScan')
    expect((await api.call('deleteExport', { path: { exportId: pending.id } })).status).toBe(204)
    const job = await settledJob(api, pending.jobId)
    expect(['cancelled', 'succeeded']).toContain(job.state)
    expect((await api.call('getExport', { path: { exportId: pending.id } })).status).toBe(404)
    for (const created of [second, third]) ok(await api.call('deleteExport', { path: { exportId: created.id } }), 'deleteExport')

    // A parquet export's stored key is its prefix: deleteExport removes every object below it (the presigned URLs of
    // the export manifest, SHA256SUMS, the index and download lists and every table part, taken before, then answer
    // 404) and never the scan's file it lists, which stays where the scan stored it.
    const parquet = await readyParquetExport(api, scanId)
    const links = ok(await api.call<ExportLinks>('getExportLinks', { path: { exportId: parquet.id } }), 'getExportLinks')
    const objects = ['SHA256SUMS', 'index.txt', 'index.aria2', ...parseSha256List((await fetchExportObject(links, 'SHA256SUMS')).toString('utf8')).keys()]
    expect(
      objects.filter((path) => path.startsWith('tables/')),
      'both tables of every part',
    ).toHaveLength(2 * parquet.parquet!.parts)
    const stored = [parquet.parquet!.manifest!.download.url]
    for (const path of objects) stored.push(await presignedExportUrl(links, path))
    const lines = await listedFileLines(links)
    expect(lines.length, 'the results scan stores a file').toBeGreaterThan(0)
    const scanFile = await presignedExportUrl(links, lines[0]!)
    for (const url of [...stored, scanFile]) expect((await download(url)).status).toBe(200)
    expect((await api.call('deleteExport', { path: { exportId: parquet.id } })).status).toBe(204)
    expect((await api.call('getExport', { path: { exportId: parquet.id } })).status).toBe(404)
    for (const [index, url] of stored.entries()) {
      expect((await download(url)).status, `${index === 0 ? 'manifest.json' : objects[index - 1]} of the deleted parquet export`).toBe(404)
    }
    expect((await download(scanFile)).status, 'the scan file the deleted parquet export listed').toBe(200)
  })

  test(
    'a parquet export becomes ready with its summary, an export manifest, SHA256SUMS, index lists and seq-aligned parts of one schema',
    { tag: ['@RES-022'] },
    async ({ api }) => {
      test.setTimeout(300_000)
      const created = await api.call<Export>('exportScan', { path: { scanId }, body: { format: 'parquet' } })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      expect(created.body).toMatchObject({ scanId, format: 'parquet', filter: {}, fields: null, afterSeq: null, error: null, jobId: expect.any(String) })
      expect(created.body).not.toHaveProperty('download')
      const ready = await settledExport(api, created.body.id)
      expect(ready.state, JSON.stringify(ready.error)).toBe('ready')

      // The summary counts what the scan holds: 60 analyses in parts of SCANTOR_EXPORT_PARQUET_PART_ROWS (its one file
      // stays below the files bound), every file listed, and the export is complete (all of a completed scan, densely).
      const analyses = await analysesOf(api, scanId)
      expect(analyses.map((analysis) => analysis.seq)).toEqual(Array.from({ length: RESULT_SEQS.total }, (_, n) => n))
      const scanFiles = analyses.flatMap((analysis) => analysis.files)
      const partRows = Number(stackEnv().SCANTOR_EXPORT_PARQUET_PART_ROWS ?? 1_000_000)
      expect(ready).toMatchObject({ state: 'ready', rows: RESULT_SEQS.total, error: null, finishedAt: expect.any(String) })
      expect(ready).not.toHaveProperty('download')
      const summary = ready.parquet!
      expect(summary).toEqual({
        parts: Math.ceil(RESULT_SEQS.total / partRows),
        untilSeq: RESULT_SEQS.total - 1,
        progress: { done: RESULT_SEQS.total, total: RESULT_SEQS.total },
        tables: { analyses: { rows: RESULT_SEQS.total, bytes: expect.any(Number) }, files: { rows: scanFiles.length, bytes: expect.any(Number) } },
        files: {
          count: scanFiles.length,
          bytes: sum(scanFiles.map((file) => file.size)),
          listed: scanFiles.length,
          listedBytes: sum(scanFiles.map((file) => file.size)),
          unlisted: 0,
        },
        lists: { bytes: expect.any(Number) },
        schemaSource: 'revision',
        columns: { config: 'typed', result: 'typed' },
        complete: true,
        manifest: {
          bytes: expect.any(Number),
          sha256: expect.stringMatching(SHA256_HEX),
          download: { url: expect.any(String), expiresAt: expect.any(String) },
        },
      })
      expect(summary.parts).toBeGreaterThan(1)

      // The export manifest: getExport's presigned download is the object the link serves, valid against its schema.
      const content = await readParquetExport(api, ready)
      const { manifest, links } = content
      const presigned = await download(summary.manifest!.download.url)
      expect(presigned.status).toBe(200)
      expect(presigned.body.toString('utf8')).toBe(content.manifestText)
      expect([presigned.body.length, sha256(presigned.body)]).toEqual([summary.manifest!.bytes, summary.manifest!.sha256])
      expect(links.manifest).toEqual({ path: 'manifest.json', bytes: summary.manifest!.bytes, sha256: summary.manifest!.sha256 })
      expect(manifestProblems(manifest)).toEqual([])
      expect(manifest.export).toMatchObject({
        id: ready.id,
        untilSeq: RESULT_SEQS.total - 1,
        complete: true,
        completeness: { selection: 'all', scanTerminal: true, confirmed: RESULT_SEQS.total, rows: RESULT_SEQS.total, seqDense: true },
      })
      expect(manifest.scan.id).toBe(scanId)
      expect(manifest.tables.analyses.parts).toHaveLength(summary.parts)
      expect(manifest.tables.files.parts).toHaveLength(summary.parts)
      const statuses: Record<string, number> = {}
      for (const analysis of analyses) statuses[analysis.status] = (statuses[analysis.status] ?? 0) + 1
      expect(manifest.statuses).toEqual(statuses)

      // SHA256SUMS names the export manifest, every table part and every list, sorted by path; never itself or the index
      // lists. index.txt names manifest.json, SHA256SUMS, then per part both tables and the part's lists; index.aria2
      // the same entries with their local path and checksum.
      const partObjects = manifest.tables.analyses.parts.flatMap((part, n) => [
        part.path,
        manifest.tables.files.parts[n]!.path,
        ...(['txt', 'aria2', 'sha256'] as const).flatMap((kind) =>
          manifest.lists.filter((list) => list.part === n && list.kind === kind).map((list) => list.path),
        ),
      ])
      expect(partObjects).toHaveLength(2 * summary.parts + manifest.lists.length)
      expect([...content.sums.keys()]).toEqual(['manifest.json', ...partObjects].sort())
      const indexed = ['manifest.json', 'SHA256SUMS', ...partObjects]
      expect(content.index).toBe(indexed.map((path) => `o/${path}\n`).join(''))
      const hashOf = (path: string) => (path === 'SHA256SUMS' ? links.sums.sha256 : content.sums.get(path))
      expect(content.indexAria2).toBe(indexed.map((path) => `o/${path}\n  out=${path}\n  checksum=sha-256=${hashOf(path)}\n`).join(''))

      // Sizes: the export's bytes are those of its own objects, the summary's those of the tables and lists.
      expect(ready.bytes).toBe(sum(content.sizes.values()))
      expect(summary.tables.analyses.bytes).toBe(sum(manifest.tables.analyses.parts.map((part) => part.bytes)))
      expect(summary.tables.files.bytes).toBe(sum(manifest.tables.files.parts.map((part) => part.bytes)))
      expect(summary.lists.bytes).toBe(sum(manifest.lists.map((list) => list.bytes)))

      // Part n of both tables covers the same seq range, rows ascend by seq within and across parts, and every part of a
      // table has the same Parquet schema.
      const schemas = { analyses: parquetSchemaOf(content.analyses[0]!.bytes), files: parquetSchemaOf(content.files[0]!.bytes) }
      expect(schemas.analyses.map((column) => column.name)).toEqual(analysesColumns('typed', 'typed'))
      expect(schemas.files.map((column) => column.name)).toEqual(['seq', 'analysisId', 'fileId', 'name', 'size', 'sha256', 'contentType', 'path'])
      const seqs: number[] = []
      const fileRows: ParquetRow[] = []
      for (const [n, part] of manifest.tables.analyses.parts.entries()) {
        const filesPart = manifest.tables.files.parts[n]!
        expect([part.part, filesPart.part]).toEqual([n, n])
        expect([filesPart.firstSeq, filesPart.lastSeq], `files part ${n}`).toEqual([part.firstSeq, part.lastSeq])
        const partSeqs = content.analyses[n]!.rows.map((row) => row.seq as number)
        expect(partSeqs, `analyses part ${n}`).toHaveLength(part.rows)
        expect(partSeqs.length, `analyses part ${n}`).toBeLessThanOrEqual(partRows)
        expect(partSeqs, `analyses part ${n}`).toEqual([...partSeqs].sort((a, b) => a - b))
        expect([partSeqs[0], partSeqs.at(-1)], `analyses part ${n}`).toEqual([part.firstSeq, part.lastSeq])
        const files = content.files[n]!.rows
        expect(files, `files part ${n}`).toHaveLength(filesPart.rows)
        for (const row of files) expect(partSeqs, `files part ${n}`).toContain(row.seq)
        expect(parquetSchemaOf(content.analyses[n]!.bytes), `analyses part ${n}`).toEqual(schemas.analyses)
        expect(parquetSchemaOf(content.files[n]!.bytes), `files part ${n}`).toEqual(schemas.files)
        for (const [table, read] of [
          ['analyses', content.analyses[n]!],
          ['files', content.files[n]!],
        ] as const) {
          expect(JSON.parse(parquetFooterOf(read.bytes).keyValue['scantor.export'] ?? '{}'), `${table} part ${n}`).toMatchObject({
            formatVersion: 1,
            exportId: ready.id,
            scanId,
            table,
            part: n,
          })
        }
        seqs.push(...partSeqs)
        fileRows.push(...files)
      }
      expect(seqs).toEqual(analyses.map((analysis) => analysis.seq))
      expect(fileRows).toHaveLength(scanFiles.length)
      expect(manifest.tables.analyses.rows).toBe(RESULT_SEQS.total)
      expect(manifest.tables.files.rows).toBe(scanFiles.length)

      // The row of the analysis with a file: its envelope, typed config and result, and the file with its local path in
      // both tables, listed in its part's download lists and served through the link.
      const withFile = analyses[RESULT_SEQS.file]!
      const file = withFile.files[0]!
      const path = `files/${withFile.seq}/${file.id}/${file.name}`
      const row = content.analyses.flatMap((read) => read.rows).find((candidate) => candidate.seq === withFile.seq)!
      expect(row).toMatchObject({
        id: withFile.id,
        scanId,
        status: withFile.status,
        round: withFile.round,
        attempt: withFile.attempt,
        config: withFile.config,
        configJson: null,
        result: withFile.result,
        resultJson: null,
        createdAt: withFile.createdAt,
      })
      const listedFile = { id: file.id, name: file.name, size: file.size, sha256: file.sha256, contentType: file.contentType, path }
      expect(row.files).toEqual([listedFile])
      expect(fileRows).toEqual([
        {
          seq: withFile.seq,
          analysisId: withFile.id,
          fileId: file.id,
          name: file.name,
          size: file.size,
          sha256: file.sha256,
          contentType: file.contentType,
          path,
        },
      ])
      expect(manifest.lists.map((list) => list.part)).toEqual([0, 0, 0])
      const listOf = (kind: 'txt' | 'aria2' | 'sha256') => {
        const list = manifest.lists.find((candidate) => candidate.kind === kind)!
        expect(list.lines, kind).toBe(1)
        return content.lists.get(list.path)!
      }
      const line = listOf('txt')
      expect(line).toMatch(new RegExp(`^[A-Za-z0-9_-]{44}/${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\n$`))
      expect(listOf('aria2')).toBe(`${line}  out=${path}\n  checksum=sha-256=${file.sha256}\n`)
      expect(listOf('sha256')).toBe(`${file.sha256}  ${path}\n`)
      expect(sha256(await fetchExportObject(links, line.trimEnd()))).toBe(file.sha256)

      expect((await api.call('deleteExport', { path: { exportId: ready.id } })).status).toBe(204)
    },
  )

  test('parquet takes no fields and exists only as a background export', { tag: ['@RES-024'] }, async ({ api }) => {
    const refused = await api.call<ErrorBody>('exportScan', { path: { scanId }, body: { format: 'parquet', fields: ['seq'] } })
    expect(refused.status, JSON.stringify(refused.body)).toBe(400)
    expect(refused.body.error.code).toBe('validationFailed')
    expect(refused.body.error.details!.issues!.map((issue) => issue.path)).toEqual(['fields'])

    const inline = await inlineExport(api, scanId, { format: 'parquet' })
    expect(inline.status).toBe(400)
    expect(inline.body.error.code).toBe('validationFailed')
    expect(inline.body.error.details!.issues!.map((issue) => issue.path)).toEqual(['format'])
  })

  test(
    'getExportLinks returns the caller’s export links of a ready parquet export, 409 for a jsonl or unfinished one',
    { tag: ['@RES-025'] },
    async ({ api, otherApi }) => {
      test.setTimeout(300_000)
      const jsonl = await readyExport(api, scanId, { format: 'jsonl', fields: ['seq'] })
      const noLinks = await api.call<ErrorBody>('getExportLinks', { path: { exportId: jsonl.id } })
      expect(noLinks.status, JSON.stringify(noLinks.body)).toBe(409)
      expect(noLinks.body.error).toMatchObject({ code: 'invalidState', details: { format: 'jsonl', state: 'ready' } })
      const noRevoke = await api.call<ErrorBody>('revokeExportLinks', { path: { exportId: jsonl.id } })
      expect(noRevoke.status).toBe(409)
      expect(noRevoke.body.error.code).toBe('invalidState')

      // A parquet export of the 60 analyses writes a part after the other (a writer each): asked at once, it is unfinished.
      const created = ok(await api.call<Export>('exportScan', { path: { scanId }, body: { format: 'parquet' } }), 'exportScan')
      const early = await api.call<ErrorBody>('getExportLinks', { path: { exportId: created.id } })
      expect(early.status, JSON.stringify(early.body)).toBe(409)
      expect(early.body.error).toMatchObject({ code: 'invalidState', details: { format: 'parquet' } })
      expect(['queued', 'running']).toContain(early.body.error.details!.state)

      const ready = await settledExport(api, created.id)
      expect(ready.state, JSON.stringify(ready.error)).toBe('ready')
      const summary = ready.parquet!
      expect(summary.files.unlisted).toBe(0)
      const links = ok(await api.call<ExportLinks>('getExportLinks', { path: { exportId: ready.id } }), 'getExportLinks')
      const prefix = `${env.publicUrl}/dl/${ready.id}/`
      expect(links.base.startsWith(prefix) && links.base.endsWith('/'), links.base).toBe(true)
      expect(links.base.slice(prefix.length, -1)).toMatch(EXPORT_LINK_TOKEN_PATTERN)
      const b = links.base
      const d = `scantor-export-${ready.id.slice(0, 8)}`
      const wget = `wget -nv -c -x -nH --cut-dirs=4 -B '${b}'`
      expect(links).toEqual({
        exportId: ready.id,
        base: b,
        index: `${b}o/index.txt`,
        indexAria2: `${b}o/index.aria2`,
        manifest: { path: 'manifest.json', bytes: summary.manifest!.bytes, sha256: summary.manifest!.sha256 },
        sums: { path: 'SHA256SUMS', bytes: expect.any(Number), sha256: expect.stringMatching(SHA256_HEX) },
        expiresAt: ready.expiresAt,
        cutDirs: 4,
        directory: d,
        filesOrigin: new URL(stackValue('SCANTOR_S3_PUBLIC_URL')).origin,
        parts: summary.parts,
        files: { listed: summary.files.listed, bytes: summary.files.listedBytes },
        commands: {
          wgetTables: `(mkdir -p '${d}' && cd '${d}' && ${wget} -i '${b}o/index.txt')`,
          wget: expect.stringContaining(`${wget} -i '${b}o/index.txt' || exit 1;`),
          aria2c: expect.stringContaining(`curl -fsSL '${b}o/index.aria2' | sed 's|^[^[:space:]]|${b}&|' | aria2c -i - -d . -c`),
          cli: `scantor exports download ${ready.id} --files`,
          verify: `(cd '${d}' && sha256sum -c --quiet SHA256SUMS && cat lists/files-*.sha256 | sha256sum -c --quiet -)`,
          verifyTables: `(cd '${d}' && sha256sum -c --quiet SHA256SUMS)`,
          duckdb: `duckdb -c "SELECT status, count(*) AS analyses FROM '${d}/tables/analyses/*.parquet' GROUP BY ALL ORDER BY ALL"`,
        },
      })
      expect(links.commands.wget).toContain(`for l in lists/files-*.txt; do [ -e "$l" ] || continue; ${wget} -i "$l" || rc=1; done; exit $rc)`)

      // Links are minted per call, the same for the same user and link epoch; another user does not see the export.
      expect(ok(await api.call<ExportLinks>('getExportLinks', { path: { exportId: ready.id } }), 'getExportLinks')).toEqual(links)
      const foreign = await otherApi.call<ErrorBody>('getExportLinks', { path: { exportId: ready.id } })
      expect(foreign.status).toBe(404)
      expect(foreign.body.error.code).toBe('notFound')
      // The link serves the export manifest getExport names.
      expect(sha256(await fetchExportObject(links, 'manifest.json'))).toBe(summary.manifest!.sha256)

      for (const exported of [jsonl, ready]) expect((await api.call('deleteExport', { path: { exportId: exported.id } })).status).toBe(204)
    },
  )
})

// These tests export scans of their own, so they run in parallel with the tests of the shared results scan.
test.describe('exports of scans of their own', () => {
  test(
    'an inline export matching more than SCANTOR_EXPORT_INLINE_MAX analyses is 409 exportTooLarge',
    { tag: ['@RES-011'] },
    async ({ api, docker, resultset }) => {
      test.setTimeout(180_000)
      // White-box: running 50 001 real analyses would occupy the shared stack for minutes, so the analyses of a finished
      // one-item scan are seeded directly (seqs 1…50 000 next to the real seq 0); nothing else writes to the scan, and
      // its deletion removes them.
      const scan = await settleScan(api, (await resultset.start({ scanConfig: { items: ['seed'] } })).id)
      const inserted = await docker.mongosh(
        `const scanId = ${JSON.stringify(scan.id)}, userId = ${JSON.stringify(scan.userId)}, now = new Date(), docs = [];
       for (let seq = 1; seq <= ${EXPORT_INLINE_MAX}; seq++) docs.push({ _id: scanId + '-' + seq, scanId, userId, seq, round: 1, status: 'succeeded', attempt: 1, attempts: [], files: [], config: { item: 'seeded', index: seq }, result: { value: 'seeded' }, createdAt: now, updatedAt: now });
       print(Object.keys(db.analyses.insertMany(docs, { ordered: false }).insertedIds).length)`,
        { as: 'root' },
      )
      expect(Number(inserted)).toBe(EXPORT_INLINE_MAX)

      const tooLarge = await inlineExport(api, scan.id, { format: 'jsonl' })
      expect(tooLarge.status).toBe(409)
      expect(tooLarge.body.error).toMatchObject({ code: 'exportTooLarge', details: { limit: EXPORT_INLINE_MAX } })
      expect((await inlineExport(api, scan.id, { format: 'csv', status: 'succeeded' })).status).toBe(409)

      // Exactly the cap, or a narrower selection, streams.
      const atCap = await inlineExport(api, scan.id, { fields: 'seq', afterSeq: 0 })
      expect(atCap.status).toBe(200)
      expect(atCap.raw.toString('utf8').split('\n').filter(Boolean)).toHaveLength(EXPORT_INLINE_MAX)
      const narrow = await inlineExport(api, scan.id, { fields: 'seq', filter: JSON.stringify({ seq: { $lt: 3 } }) })
      expect(narrow.raw.toString('utf8')).toBe('{"seq":0}\n{"seq":1}\n{"seq":2}\n')
    },
  )

  test(
    'parquet columns of the files example are typed with FileRef structs, keep a nonconforming result whole, and are JSON once the revision is gone',
    { tag: ['@RES-023'] },
    async ({ api, docker, tasks, scans }) => {
      test.setTimeout(600_000)
      const { task, revision } = await tasks.example('files')
      // Three analyses of seven files each: with the stack's part bounds (8 listed files) the export has two parts.
      const scan = await scans.start({ revision: revision.ref, taskConfig: { copies: 2 }, scanConfig: { items: ['alpha', 'beta', 'gamma'] } })
      await scans.wait(scan.id)
      // White-box: the result of seq 1 no longer fits the revision's result schema (a string length, an unknown key), as
      // a result stored before a schema change would; the API returns it as stored.
      const changed = await docker.mongosh(
        `print(db.analyses.updateOne({ _id: ${JSON.stringify(`${scan.id}-1`)} }, { $set: { 'result.length': 'twelve', 'result.extra': 1 } }).modifiedCount)`,
        { as: 'root' },
      )
      expect(changed.trim()).toBe('1')
      const analyses = await analysesOf(api, scan.id)
      expect(analyses.map((analysis) => [analysis.seq, analysis.status, analysis.files.length])).toEqual([
        [0, 'succeeded', 7],
        [1, 'succeeded', 7],
        [2, 'succeeded', 7],
      ])
      expect(analyses[1]!.result).toMatchObject({ item: 'beta', length: 'twelve', extra: 1 })

      // Typed: config {item, index} of the list template, the result's FileRef structs in schema order, and overflow
      // columns that hold only the nonconforming result, whole.
      const typed = await readyParquetExport(api, scan.id)
      expect(typed.parquet).toMatchObject({ schemaSource: 'revision', columns: { config: 'typed', result: 'typed' }, files: { count: 21, listed: 21 } })
      const content = await readParquetExport(api, typed)
      expect(manifestProblems(content.manifest)).toEqual([])
      expect(content.manifest.schemas.source).toBe('revision')
      expect(content.manifest.columns.config).toEqual({ mode: 'typed', jsonPaths: [] })
      expect(content.manifest.columns.result).toEqual({ mode: 'typed', jsonPaths: [] })
      expect(content.manifest.tables.analyses.nonconforming).toEqual({ config: 0, result: 1 })
      const schema = parquetSchemaOf(content.analyses[0]!.bytes)
      expect(schema.map((column) => column.name)).toEqual(analysesColumns('typed', 'typed'))
      const result = columnOf(schema, 'result')
      expect(result.children?.map((column) => column.name)).toEqual(['item', 'length', 'data', 'image', 'notes', 'nested', 'gallery'])
      expect(columnOf(result.children, 'data').children?.map((column) => column.name)).toEqual(['id', 'name', 'size', 'sha256', 'contentType'])
      const gallery = columnOf(result.children, 'gallery')
      expect(gallery.logicalType?.type ?? gallery.convertedType).toBe('LIST')
      expect(columnOf(schema, 'resultJson').logicalType).toMatchObject({ type: 'JSON' })
      const fileRef = content.manifest.columns.analyses.find((node) => node.name === 'result')?.fields?.find((node) => node.name === 'data')
      expect(fileRef).toMatchObject({ type: 'struct', fileRef: true })

      const rows = content.analyses.flatMap((read) => read.rows)
      const fileRows = content.files.flatMap((read) => read.rows)
      expect(rows.map((row) => row.seq)).toEqual([0, 1, 2])
      expect(fileRows).toHaveLength(21)
      for (const analysis of analyses) {
        const row = rows.find((candidate) => candidate.seq === analysis.seq)!
        expect(row.config, `seq ${analysis.seq}`).toEqual(analysis.config)
        expect(row.configJson, `seq ${analysis.seq}`).toBeNull()
        const typedResult = row.result as Record<string, unknown>
        if (analysis.seq === 1) {
          // The typed columns keep what fits (the length does not, the unknown key is dropped); resultJson the whole value.
          const { length: _length, extra: _extra, ...fitting } = analysis.result!
          expect(typedResult).toEqual({ ...fitting, length: null })
          expect(row.resultJson).toEqual(analysis.result)
        } else {
          expect(typedResult, `seq ${analysis.seq}`).toEqual(analysis.result)
          expect(row.resultJson, `seq ${analysis.seq}`).toBeNull()
        }
        // Every FileRef of the result joins a files row of the same analysis by fileId, and every file of the analysis is
        // in the files table with its local path.
        const own = fileRows.filter((candidate) => candidate.seq === analysis.seq)
        expect([...fileRefIds(typedResult)].sort()).toEqual(own.map((candidate) => candidate.fileId).sort())
        for (const file of analysis.files) {
          expect(own.find((candidate) => candidate.fileId === file.id)).toEqual({
            seq: analysis.seq,
            analysisId: analysis.id,
            fileId: file.id,
            name: file.name,
            size: file.size,
            sha256: file.sha256,
            contentType: file.contentType,
            path: `files/${analysis.seq}/${file.id}/${file.name}`,
          })
        }
      }

      // Without the revision (the task deleted after the scan, before the export's first start), config and result are
      // one JSON column each, without overflow columns, holding the whole values.
      const deleted = ok(await api.deleteTask(task.id), 'deleteTask')
      expect((await settledJob(api, deleted.job.id, 240_000)).state).toBe('succeeded')
      const untyped = await readyParquetExport(api, scan.id)
      expect(untyped.parquet).toMatchObject({ schemaSource: 'none', columns: { config: 'json', result: 'json' } })
      const without = await readParquetExport(api, untyped)
      expect(manifestProblems(without.manifest)).toEqual([])
      expect(without.manifest.schemas.source).toBe('none')
      expect(without.manifest.columns.config).toEqual({ mode: 'json', jsonPaths: [] })
      expect(without.manifest.columns.result).toEqual({ mode: 'json', jsonPaths: [] })
      expect(without.manifest.tables.analyses.nonconforming).toEqual({ config: 0, result: 0 })
      const jsonSchema = parquetSchemaOf(without.analyses[0]!.bytes)
      expect(jsonSchema.map((column) => column.name)).toEqual(analysesColumns('json', 'json'))
      for (const name of ['config', 'result']) expect(columnOf(jsonSchema, name), name).toMatchObject({ type: 'BYTE_ARRAY', logicalType: { type: 'JSON' } })
      for (const [n, read] of without.analyses.entries()) expect(parquetSchemaOf(read.bytes), `part ${n}`).toEqual(jsonSchema)
      const jsonRows = without.analyses.flatMap((read) => read.rows)
      for (const analysis of analyses) {
        const row = jsonRows.find((candidate) => candidate.seq === analysis.seq)!
        expect([row.config, row.result], `seq ${analysis.seq}`).toEqual([analysis.config, analysis.result])
      }
      // The files table does not depend on the schemas.
      expect(without.files.flatMap((read) => read.rows)).toEqual(fileRows)
    },
  )

  test('parquet columns of schema-zoo are JSON at the jsonPaths of the export manifest', { tag: ['@RES-023'] }, async ({ api, tasks, scans }) => {
    test.setTimeout(600_000)
    const { revision } = await tasks.fixture('schema-zoo')
    const scan = await scans.start({ revision: revision.ref, taskConfig: { text: 'columns', weights: { a: 1 } } })
    await scans.wait(scan.id)
    const [analysis] = await analysesOf(api, scan.id)

    const exported = await readyParquetExport(api, scan.id)
    // The analysis config is the empty object of `scantor.Empty` (one JSON column); the result is typed except its open
    // `config` object (`dict[str, object]`), which is JSON.
    expect(exported.parquet).toMatchObject({ schemaSource: 'revision', columns: { config: 'json', result: 'typed' } })
    const content = await readParquetExport(api, exported)
    expect(manifestProblems(content.manifest)).toEqual([])
    expect(content.manifest.columns.config).toEqual({ mode: 'json', jsonPaths: [] })
    expect(content.manifest.columns.result).toEqual({ mode: 'typed', jsonPaths: ['/config'] })
    const resultNode = content.manifest.columns.analyses.find((node) => node.name === 'result')!
    expect(resultNode.fields?.find((node) => node.name === 'config')).toMatchObject({ type: 'json', reason: 'openObject' })

    const schema = parquetSchemaOf(content.analyses[0]!.bytes)
    expect(schema.map((column) => column.name)).toEqual(analysesColumns('json', 'typed'))
    const result = columnOf(schema, 'result')
    expect(result.children?.map((column) => column.name)).toEqual(['config', 'api_token_sha256', 'report'])
    expect(columnOf(result.children, 'config')).toMatchObject({ type: 'BYTE_ARRAY', logicalType: { type: 'JSON' } })

    const [row] = content.analyses.flatMap((read) => read.rows)
    expect(row).toMatchObject({ seq: 0, resultJson: null })
    expect(row).not.toHaveProperty('configJson')
    expect(row!.config).toEqual(analysis!.config ?? null)
    expect(row!.result).toEqual(analysis!.result)
    expect((row!.result as { config: Record<string, unknown> }).config).toMatchObject({ text: 'columns', weights: { a: 1 } })
  })

  test('exporting a deleting or deleted scan is 409 invalidState', { tag: ['@RES-015'] }, async ({ api, resultset }) => {
    const scan: Scan = await settleScan(api, (await resultset.start({ scanConfig: { items: ['gone'] } })).id)
    const deleted = ok(await api.call<JobAccepted & { scan: Scan }>('deleteScan', { path: { scanId: scan.id } }), 'deleteScan')
    expect(deleted.scan.state).toBe('deleting')

    const inline = await inlineExport(api, scan.id)
    const background = await api.call<ErrorBody>('exportScan', { path: { scanId: scan.id }, body: { format: 'jsonl' } })
    for (const response of [inline, background]) {
      expect(response.status).toBe(409)
      expect(response.body.error).toMatchObject({ code: 'invalidState', details: { state: 'deleting' } })
    }

    // The deleted tombstone (the delete job's final step is applied directly, see finishScanDeletion).
    await finishScanDeletion(scan.id)
    expect(ok(await api.getScan(scan.id), 'getScan').state).toBe('deleted')
    for (const response of [
      await inlineExport(api, scan.id, { format: 'csv' }),
      await api.call<ErrorBody>('exportScan', { path: { scanId: scan.id }, body: { format: 'csv' } }),
    ]) {
      expect(response.status).toBe(409)
      expect(response.body.error).toMatchObject({ code: 'invalidState', details: { state: 'deleted' } })
    }
  })
})

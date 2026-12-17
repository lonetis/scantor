import { zstdDecompressSync } from 'node:zlib'
import { expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { parquetMetadata, parquetReadObjects, parquetSchema, type Compressors, type FileMetaData, type LogicalType, type SchemaTree } from 'hyparquet'
import type { ExportLinks } from '#shared/types/export-links'
import type { Export } from '#shared/types/exports'
import { EXPORT_OBJECT_PATH, parseExportListLine } from '#shared/utils/export-paths'
import { ok, type ApiClient } from './api-client'
import { rawRequest, type RawRequestOptions, type RawResponse } from './api-auth'

// Parquet exports in the suite (docs/testing.md §7, docs/data-model.md §4.14): creating one and waiting until it is
// ready, reading the export tables through hyparquet, which decodes only SNAPPY itself, so their ZSTD pages go through
// node:zlib (Node ≥ 23.8; the runner's Playwright image has it), and fetching the objects and files of an export
// through its export link, without any credential, following the one redirect of /dl to the presigned S3 URL.

/**
 * Creates a parquet export of a scan (`body` adds `filter`, `afterSeq`, …) and long-polls it until it has ended; fails
 * unless it is ready. Its job waits for a free writer slot before each part, so this can take longer than one `wait`.
 */
export async function readyParquetExport(api: ApiClient, scanId: string, body: Record<string, unknown> = {}, timeoutMs = 180_000): Promise<Export> {
  const deadline = Date.now() + timeoutMs
  let exported = ok(await api.call<Export>('exportScan', { path: { scanId }, body: { ...body, format: 'parquet' }, query: { wait: 60 } }), 'exportScan')
  while (exported.state === 'queued' || exported.state === 'running') {
    if (Date.now() > deadline) throw new Error(`parquet export ${exported.id} is still ${exported.state} after ${timeoutMs / 1000} s`)
    exported = ok(await api.call<Export>('getExport', { path: { exportId: exported.id }, query: { wait: 60 } }), 'getExport')
  }
  expect(exported.state, `parquet export ${exported.id}: ${JSON.stringify(exported.error)}`).toBe('ready')
  expect(exported.parquet?.manifest, 'a ready parquet export has its export manifest').toBeTruthy()
  return exported
}

/** The codecs the export writer uses beyond hyparquet's own (it writes ZSTD only). */
const COMPRESSORS: Compressors = { ZSTD: (input) => zstdDecompressSync(input) }

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true })

/** A row of an export table as JSON: INT64 as a number (a decimal string beyond 2^53), TIMESTAMP as an ISO string. */
export type ParquetRow = Record<string, unknown>

export interface ReadParquetOptions {
  /** only these top-level columns */
  columns?: string[]
  /** JSON columns (`configJson`, `resultJson`, fallback columns) as parsed values (default) or as their exact text */
  json?: 'parse' | 'text'
}

/** The file as hyparquet's AsyncBuffer: a copy of exactly its bytes (a Node Buffer may be a view into a shared pool). */
function arrayBufferOf(buffer: Buffer | Uint8Array): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer
}

/** hyparquet's values as JSON: bigint, Date and typed arrays converted, absent values as null. */
function jsonValue(value: unknown): unknown {
  if (value === undefined || value === null) return null
  if (typeof value === 'bigint') return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString()
  if (value instanceof Date) return value.toISOString()
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return Array.from(value as unknown as ArrayLike<unknown>, jsonValue)
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item)]))
  return value
}

/** Every row of a Parquet file, in file order, as JSON values. */
export async function readParquet(buffer: Buffer | Uint8Array, options: ReadParquetOptions = {}): Promise<ParquetRow[]> {
  const rows = await parquetReadObjects({
    file: arrayBufferOf(buffer),
    columns: options.columns,
    compressors: COMPRESSORS,
    parsers: options.json === 'text' ? { jsonFromBytes: (bytes: Uint8Array) => bytes && utf8.decode(bytes) } : undefined,
  })
  return rows.map((row) => jsonValue(row) as ParquetRow)
}

/** One column of a Parquet schema: a leaf with its physical type, or a group (struct, LIST, MAP) with its children. */
export interface ParquetColumn {
  name: string
  repetition: 'REQUIRED' | 'OPTIONAL' | 'REPEATED'
  /** the physical type of a leaf (`INT64`, `BYTE_ARRAY`, …); absent on a group */
  type?: string
  /** the logical type (`{type: 'STRING'}`, `{type: 'TIMESTAMP', unit: 'MILLIS', isAdjustedToUTC: true}`, `{type: 'LIST'}`, …) */
  logicalType?: LogicalType
  /** the legacy converted type, when the writer set one */
  convertedType?: string
  children?: ParquetColumn[]
}

function columnOf(node: SchemaTree): ParquetColumn {
  const { element } = node
  const column: ParquetColumn = { name: element.name, repetition: element.repetition_type ?? 'REQUIRED' }
  if (element.type !== undefined) column.type = element.type
  if (element.logical_type !== undefined) column.logicalType = element.logical_type
  if (element.converted_type !== undefined) column.convertedType = element.converted_type
  if (node.children.length > 0) column.children = node.children.map(columnOf)
  return column
}

/**
 * The schema of a Parquet file as a tree of its top-level columns, in file order: equal for two parts exactly when their
 * Parquet schemas are (names, order, nesting, repetition, physical, logical and converted types).
 */
export function parquetSchemaOf(buffer: Buffer | Uint8Array): ParquetColumn[] {
  return parquetSchema(parquetMetadata(arrayBufferOf(buffer))).children.map(columnOf)
}

/** The footer facts of a Parquet file beyond its schema. */
export interface ParquetFooter {
  rows: number
  /** the rows of each row group */
  rowGroups: number[]
  /** the key-value metadata (`scantor.export`, `scantor.columns`) */
  keyValue: Record<string, string>
  /** the codecs of all column chunks */
  codecs: string[]
  /** `sorting_columns` of each row group: column index and direction */
  sortingColumns: { column: number; descending: boolean }[][]
  createdBy: string | null
}

/** The footer of a Parquet file: row counts, row groups, key-value metadata, codecs and sorting columns. */
export function parquetFooterOf(buffer: Buffer | Uint8Array): ParquetFooter {
  const metadata: FileMetaData = parquetMetadata(arrayBufferOf(buffer))
  return {
    rows: Number(metadata.num_rows),
    rowGroups: metadata.row_groups.map((group) => Number(group.num_rows)),
    keyValue: Object.fromEntries((metadata.key_value_metadata ?? []).map((entry) => [entry.key, entry.value ?? ''])),
    codecs: [...new Set(metadata.row_groups.flatMap((group) => group.columns.map((chunk) => chunk.meta_data?.codec ?? 'UNKNOWN')))].sort(),
    sortingColumns: metadata.row_groups.map((group) =>
      (group.sorting_columns ?? []).map((sorting) => ({ column: sorting.column_idx, descending: sorting.descending })),
    ),
    createdBy: metadata.created_by ?? null,
  }
}

/**
 * `SHA256SUMS` or a `.sha256` download list (GNU `sha256sum` text format, `<sha256>  <path>`) as a map from path to hash;
 * throws on a malformed line.
 */
export function parseSha256List(text: string): Map<string, string> {
  const sums = new Map<string, string>()
  if (text === '') return sums
  if (!text.endsWith('\n')) throw new Error('a checksum list ends with a newline')
  for (const line of text.slice(0, -1).split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line)
    if (!match) throw new Error(`not a sha256sum line: ${JSON.stringify(line)}`)
    sums.set(match[2]!, match[1]!)
  }
  return sums
}

/**
 * GETs one object of a ready parquet export through its export link, without any credential: `path` is an object path
 * below the export (`manifest.json`, `SHA256SUMS`, `tables/analyses/part-00000-<writeId>.parquet`, …) or a line of a
 * `.txt` download list (`<fileSeal>/files/<seq>/<fileId>/<safeName>`). /dl must answer 302 to a presigned URL on the
 * export's `filesOrigin`, which must answer 200; anything else throws with the status and the start of the body. A 429
 * of the /dl failure limit, which every spec's client network shares, is waited out once (as in dlRequest). The test
 * CA is trusted through NODE_EXTRA_CA_CERTS; pass `context` to reuse one (it must carry no cookie).
 */
export async function fetchExportObject(links: ExportLinks, path: string, context?: APIRequestContext): Promise<Buffer> {
  const line = EXPORT_OBJECT_PATH.test(path) ? `o/${path}` : path
  if (!parseExportListLine(line)) throw new Error(`not an object path or a download list line: ${JSON.stringify(path)}`)
  const own = context ?? (await playwrightRequest.newContext())
  try {
    let redirect = await own.get(`${links.base}${line}`, { maxRedirects: 0 })
    if (redirect.status() === 429) {
      await new Promise((resolve) => setTimeout(resolve, (Number(redirect.headers()['retry-after']) || 60) * 1000 + 1000))
      redirect = await own.get(`${links.base}${line}`, { maxRedirects: 0 })
    }
    const location = redirect.headers()['location']
    if (redirect.status() !== 302 || !location) {
      throw new Error(`/dl answered ${redirect.status()} for ${line}: ${(await redirect.text()).slice(0, 300)}`)
    }
    if (new URL(location).origin !== links.filesOrigin) throw new Error(`/dl redirected ${line} to ${new URL(location).origin}, not ${links.filesOrigin}`)
    const object = await own.get(location, { maxRedirects: 0 })
    if (object.status() !== 200) throw new Error(`the presigned URL of ${line} answered ${object.status()}: ${(await object.text()).slice(0, 300)}`)
    return await object.body()
  } finally {
    if (!context) await own.dispose()
  }
}

/**
 * The presigned URL (valid 10 minutes) that `/dl` redirects one object path or download list line of a ready parquet
 * export to, read through the export link without any credential: it reaches the stored object directly, also after
 * the export and its links are gone. `/dl` must answer 302 to the export's `filesOrigin`; a 429 of its failure limit
 * is waited out once (dlRequest).
 */
export async function presignedExportUrl(links: ExportLinks, path: string): Promise<string> {
  const line = EXPORT_OBJECT_PATH.test(path) ? `o/${path}` : path
  if (!parseExportListLine(line)) throw new Error(`not an object path or a download list line: ${JSON.stringify(path)}`)
  const redirect = await dlRequest(`${links.base}${line}`)
  const location = redirect.headers['location']
  if (redirect.status !== 302 || typeof location !== 'string') throw new Error(`/dl answered ${redirect.status} for ${line}: ${redirect.text().slice(0, 300)}`)
  if (new URL(location).origin !== links.filesOrigin) throw new Error(`/dl redirected ${line} to ${new URL(location).origin}, not ${links.filesOrigin}`)
  return location
}

/**
 * The lines of every `.txt` download list of a ready parquet export (`<fileSeal>/files/<seq>/<fileId>/<safeName>`), in
 * the order of the export manifest's lists, read through the export link; `lists` (the manifest's) saves reading the
 * export manifest again.
 */
export async function listedFileLines(links: ExportLinks, lists?: readonly { kind: string; path: string }[]): Promise<string[]> {
  const ofManifest =
    lists ?? (JSON.parse((await fetchExportObject(links, 'manifest.json')).toString('utf8')) as { lists: { kind: string; path: string }[] }).lists
  const lines: string[] = []
  for (const list of ofManifest.filter((candidate) => candidate.kind === 'txt')) {
    lines.push(...(await fetchExportObject(links, list.path)).toString('utf8').split('\n').filter(Boolean))
  }
  return lines
}

/**
 * One request to an export link (/dl) without any cookie, credential or Origin: `rawRequest` (helpers/api-auth.ts) with
 * exactly the given headers and no redirect followed. /dl limits the failed requests (404, 410) of a client network,
 * which every spec shares: a 429 is waited out once (its Retry-After) and the request repeated.
 */
export async function dlRequest(url: string, options: RawRequestOptions = {}): Promise<RawResponse> {
  const first = await rawRequest(url, options)
  if (first.status !== 429) return first
  await new Promise((resolve) => setTimeout(resolve, (Number(first.headers['retry-after']) || 60) * 1000 + 1000))
  return rawRequest(url, options)
}

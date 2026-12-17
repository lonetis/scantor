import { createHash, type Hash } from 'node:crypto'
import { EXPORT_OBJECT_SEAL, exportPartName, parseExportListLine } from '#shared/utils/export-paths'
import type { ExportPartDoc, ObjectRefDoc } from '../../types/documents'
import type { ListedFile } from './parquet-rows'

// The objects of a parquet export besides its tables (docs/data-model.md §4.14.3, security.md DL-14), byte for byte:
// ASCII, LF line endings and a final newline, served as `text/plain; charset=utf-8` without Content-Encoding.
//
//   lists/files-<n5>-<w>.txt     one `<seal>/<path>` line per listed file of part n (wget `-i`)
//   lists/files-<n5>-<w>.aria2   the same line, then `  out=<path>` and `  checksum=sha-256=<sha256>` (aria2c `-i`)
//   lists/files-<n5>-<w>.sha256  `<sha256>  <path>` per verifiable listed file (`sha256sum -c`)
//   index.txt, index.aria2       every own object as `o/<path>`: manifest.json, SHA256SUMS, then per part both tables
//                                and its lists (index.aria2 with `out=` and the checksum of each)
//   SHA256SUMS                   `<sha256>  <path>` of manifest.json, every table part and every list, sorted by path
//
// Lines are relative to an export link and carry no secret, so a downloaded or republished tree never holds a working
// link. Every line is checked against the grammar of shared/utils/export-paths.ts before it is written, so no list can
// carry a URL, an option or a dot segment. `lines` of a list counts the files it names: one per listed file in the
// `.txt` and `.aria2` lists, one per verifiable listed file in the `.sha256` list.
//
// A part's lists are built while its rows are fed to the writer. They grow as bytes in chunks and are hashed as they
// grow, so a part holds each list byte once (at most about 1 KiB per listed file for all three lists, a few hundred
// bytes for typical names; SCANTOR_EXPORT_PARQUET_PART_FILES bounds them) and never as strings or a joined copy.

export const PARQUET_CONTENT_TYPE = 'application/vnd.apache.parquet'
export const JSON_CONTENT_TYPE = 'application/json'
export const LIST_CONTENT_TYPE = 'text/plain; charset=utf-8'

export const MANIFEST_PATH = 'manifest.json'
export const SUMS_PATH = 'SHA256SUMS'
export const INDEX_PATH = 'index.txt'
export const INDEX_ARIA2_PATH = 'index.aria2'

/** The schema snapshot of a parquet export written by `writeId` (internal; EXPORT_OBJECT_PATH never serves it). */
export function sourcePath(writeId: string): string {
  return `source-${writeId}.json`
}

/** A SHA-256 in lowercase hex: a listed file with any other stored `sha256` is unverifiable. */
export const SHA256_HEX = /^[0-9a-f]{64}$/

/** The object paths of part `n` written by `writeId`, relative to the export's prefix. */
export function partPaths(n: number, writeId: string): { analyses: string; files: string; txt: string; aria2: string; sha256: string } {
  const name = exportPartName(n, writeId)
  const lists = `lists/files-${name.slice('part-'.length)}`
  return {
    analyses: `tables/analyses/${name}.parquet`,
    files: `tables/files/${name}.parquet`,
    txt: `${lists}.txt`,
    aria2: `${lists}.aria2`,
    sha256: `${lists}.sha256`,
  }
}

/** The reference (size and SHA-256) of an object written from `body`. */
export function objectRef(path: string, body: Buffer): ObjectRefDoc {
  return { path, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }
}

/** One line of a list, refused when it breaks the grammar (a bug: every component comes from checked data). */
function checkedLine(seal: string, path: string): string {
  const line = `${seal}/${path}`
  if (!parseExportListLine(line)) throw new Error(`refusing to write a download list line outside the grammar: ${JSON.stringify(line)}`)
  return line
}

/** The bytes of one built list: its chunks in order, their total size and SHA-256. */
export interface BuiltList {
  chunks: Buffer[]
  bytes: number
  sha256: string
  /** the files it names */
  lines: number
}

export interface PartLists {
  txt: BuiltList
  aria2: BuiltList
  sha256: BuiltList
}

/** The size of a list's chunks: a list holds at most one partly filled chunk beyond its bytes. */
export const LIST_CHUNK_BYTES = 256 * 1024

/** One list growing line by line: bytes appended to chunks and hashed as they come. */
class ListBuffer {
  private readonly chunks: Buffer[] = []
  private chunk: Buffer | null = null
  private used = 0
  private readonly hash: Hash = createHash('sha256')
  private bytes = 0
  private lines = 0

  append(text: string): void {
    const length = Buffer.byteLength(text, 'utf8')
    if (!this.chunk || this.used + length > this.chunk.length) {
      this.seal()
      this.chunk = Buffer.allocUnsafe(Math.max(LIST_CHUNK_BYTES, length))
      this.used = 0
    }
    this.chunk.write(text, this.used, 'utf8')
    this.hash.update(this.chunk.subarray(this.used, this.used + length))
    this.used += length
    this.bytes += length
    this.lines += 1
  }

  build(): BuiltList {
    this.seal()
    return { chunks: this.chunks, bytes: this.bytes, sha256: this.hash.digest('hex'), lines: this.lines }
  }

  private seal(): void {
    if (this.chunk && this.used > 0) this.chunks.push(this.chunk.subarray(0, this.used))
    this.chunk = null
    this.used = 0
  }
}

/** The three download lists of one part, built while its rows are fed to the writer (in files-table order); build once. */
export class PartListBuilder {
  private readonly txt = new ListBuffer()
  private readonly aria2 = new ListBuffer()
  private readonly sha256 = new ListBuffer()
  private count = 0

  /** listed files added so far */
  get listed(): number {
    return this.count
  }

  add(file: Pick<ListedFile, 'seal' | 'path' | 'sha256'>): void {
    const line = checkedLine(file.seal, file.path)
    if (file.sha256 !== null && !SHA256_HEX.test(file.sha256)) throw new Error('refusing to write a checksum that is not a lowercase SHA-256')
    this.txt.append(`${line}\n`)
    this.aria2.append(`${line}\n  out=${file.path}\n${file.sha256 === null ? '' : `  checksum=sha-256=${file.sha256}\n`}`)
    if (file.sha256 !== null) this.sha256.append(`${file.sha256}  ${file.path}\n`)
    this.count += 1
  }

  build(): PartLists {
    return { txt: this.txt.build(), aria2: this.aria2.build(), sha256: this.sha256.build() }
  }
}

/** The own objects of one committed part in index order: both tables, then its lists. */
export function partObjects(part: Pick<ExportPartDoc, 'analyses' | 'files' | 'lists'>): ObjectRefDoc[] {
  const tables = [part.analyses, part.files].map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))
  if (!part.lists) return tables
  return [...tables, ...[part.lists.txt, part.lists.aria2, part.lists.sha256].map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))]
}

/** SHA256SUMS: the export manifest, every table part and every list (never itself or the index lists), sorted by path. */
export function sha256Sums(manifest: ObjectRefDoc, parts: readonly Pick<ExportPartDoc, 'analyses' | 'files' | 'lists'>[]): Buffer {
  const objects = [manifest, ...parts.flatMap(partObjects)].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return Buffer.from(objects.map(({ path, sha256 }) => `${sha256}  ${path}\n`).join(''), 'utf8')
}

/** The entries of the index lists: manifest.json, SHA256SUMS, then per part both tables and its lists. */
export function indexEntries(
  manifest: ObjectRefDoc,
  sums: ObjectRefDoc,
  parts: readonly Pick<ExportPartDoc, 'analyses' | 'files' | 'lists'>[],
): ObjectRefDoc[] {
  return [manifest, sums, ...parts.flatMap(partObjects)]
}

/** index.txt: `o/<path>` per entry (wget `-i`). */
export function indexText(entries: readonly ObjectRefDoc[]): Buffer {
  return Buffer.from(entries.map(({ path }) => `${checkedLine(EXPORT_OBJECT_SEAL, path)}\n`).join(''), 'utf8')
}

/** index.aria2: `o/<path>` per entry with its `out=` and checksum (aria2c `-i`; every entry has a known hash). */
export function indexAria2Text(entries: readonly ObjectRefDoc[]): Buffer {
  return Buffer.from(
    entries.map(({ path, sha256 }) => `${checkedLine(EXPORT_OBJECT_SEAL, path)}\n  out=${path}\n  checksum=sha-256=${sha256}\n`).join(''),
    'utf8',
  )
}

import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { parseExportListLine } from '#shared/utils/export-paths'
import type { AnalysisDoc, FileRefDoc } from '../../../server/types/documents'
import type { BuiltList } from '../../../server/services/exports/lists'

// The rows of a parquet export (docs/data-model.md §4.14.1, security.md SEC-2, DL-14): masked before the writer types
// them (wildcards, the whole root), without `userId`, files with their paths; the listing rule (stored key, lowercase
// execution id, uuid v4 file id, first occurrence) and the exact bytes and grammar of the download lists.

vi.mock('../../../server/utils/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/utils/keys')>()
  const keys = actual.createKeyring('parquet rows test secret')
  return { ...actual, useKeys: () => keys }
})

const { listFiles, parquetRow } = await import('../../../server/services/exports/parquet-rows')
const { LIST_CHUNK_BYTES, PartListBuilder } = await import('../../../server/services/exports/lists')
const { analysisFileKey } = await import('../../../server/services/runtime/uploads')
const { analysisMaskPatterns } = await import('../../../server/services/analyses/masking')
const { verifyFileSeal } = await import('../../../server/utils/export-links')

const SCAN_ID = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'
const EXPORT_ID = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const EXECUTION_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const OWNER = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const SHA = 'ab'.repeat(32)

function fileId(index: number): string {
  return `1111111${index}-2222-4333-8444-55555555555${index}`
}

function file(index: number, overrides: Partial<FileRefDoc> = {}, seq = 7): FileRefDoc {
  const name = overrides.name ?? `report ${index}.txt`
  const id = overrides.id ?? fileId(index)
  return { id, name, size: 100 + index, sha256: SHA, contentType: 'text/plain', key: analysisFileKey(SCAN_ID, seq, EXECUTION_ID, id, name), ...overrides }
}

function analysisDoc(overrides: Partial<AnalysisDoc> = {}): AnalysisDoc {
  const at = new Date('2026-12-17T10:00:00.000Z')
  return {
    _id: `${SCAN_ID}-7`,
    scanId: SCAN_ID,
    userId: OWNER,
    seq: 7,
    round: 1,
    status: 'succeeded',
    attempt: 1,
    config: {
      url: 'https://example.com',
      token: 'secret',
      items: [
        { key: 'k1', value: 1 },
        { key: 'k2', value: 2 },
      ],
    },
    result: { title: 'home', password: 'hunter2' },
    attempts: [],
    files: [],
    executionId: EXECUTION_ID,
    workerId: 'worker-1',
    nodeId: 'builtin',
    createdAt: at,
    updatedAt: at,
    ...overrides,
  }
}

describe('parquetRow', () => {
  it('masks before typing, with wildcards and whole roots, and drops userId', () => {
    const patterns = analysisMaskPatterns({ analysisConfig: ['/token', '/items/*/key'], result: [''] })
    const row = parquetRow(analysisDoc(), patterns, [])
    expect(row).not.toHaveProperty('userId')
    expect(row.config).toEqual({
      url: 'https://example.com',
      token: '***',
      items: [
        { key: '***', value: 1 },
        { key: '***', value: 2 },
      ],
    })
    expect(row.result).toBe('***')
    expect(row).toMatchObject({
      id: `${SCAN_ID}-7`,
      scanId: SCAN_ID,
      seq: 7,
      status: 'succeeded',
      executionId: EXECUTION_ID,
      workerId: 'worker-1',
      nodeId: 'builtin',
    })
    expect(row.createdAt).toBe('2026-12-17T10:00:00.000Z')
    // The masked secret never reaches the line the writer reads.
    expect(JSON.stringify(row)).not.toMatch(/secret|hunter2|k1/)
  })

  it('gives listed files their path and unlisted ones null, never the stored key', () => {
    const doc = analysisDoc({ files: [file(0), file(1, { key: 'files/other/key' })] })
    const row = parquetRow(doc, [], listFiles(doc, SCAN_ID, EXPORT_ID))
    expect(row.files).toEqual([
      { id: fileId(0), name: 'report 0.txt', size: 100, sha256: SHA, contentType: 'text/plain', path: `files/7/${fileId(0)}/report_0.txt` },
      { id: fileId(1), name: 'report 1.txt', size: 101, sha256: SHA, contentType: 'text/plain', path: null },
    ])
    expect(row.files.every((entry) => !('key' in entry))).toBe(true)
    expect(JSON.stringify(row)).not.toContain(`files/${SCAN_ID}/`)
  })
})

describe('listFiles', () => {
  it('lists files whose stored key is the derived one, with a seal that verifies', () => {
    const listed = listFiles(analysisDoc({ files: [file(0, { name: '../../etc/passwd' })] }), SCAN_ID, EXPORT_ID)
    expect(listed).toHaveLength(1)
    const [entry] = listed
    expect(entry).toMatchObject({
      index: 0,
      seq: 7,
      fileId: fileId(0),
      safeName: '.._.._etc_passwd',
      path: `files/7/${fileId(0)}/.._.._etc_passwd`,
      size: 100,
      sha256: SHA,
    })
    expect(verifyFileSeal(EXPORT_ID, entry!.seal, 7, fileId(0), '.._.._etc_passwd')).toEqual({ executionId: EXECUTION_ID })
    // Seals are bound to the export.
    expect(verifyFileSeal('1f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b', entry!.seal, 7, fileId(0), '.._.._etc_passwd')).toBeNull()
  })

  it('leaves forged, foreign, non-v4 and duplicate entries unlisted', () => {
    const doc = analysisDoc({
      files: [
        file(0),
        // a FileRef whose key is not the derived one (another scan, another execution, a forged key, none)
        file(1, { key: analysisFileKey('6e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f', 7, EXECUTION_ID, fileId(1), 'report 1.txt') }),
        file(2, { key: analysisFileKey(SCAN_ID, 7, 'aa8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', fileId(2), 'report 2.txt') }),
        file(3, { key: undefined }),
        // not a uuid v4, an uppercase id
        file(4, { id: '11111114-2222-1333-8444-555555555554' }),
        file(5, { id: 'abcdef15-2222-4333-8444-5555555555ab'.toUpperCase() }),
        // the first occurrence of an id is listed, a later one is not
        file(6, { name: 'first.txt' }),
        file(6, { name: 'second.txt' }),
      ],
    })
    expect(listFiles(doc, SCAN_ID, EXPORT_ID).map((entry) => [entry.index, entry.safeName])).toEqual([
      [0, 'report_0.txt'],
      [6, 'first.txt'],
    ])
  })

  it('lists nothing without a lowercase execution id', () => {
    const files = [file(0)]
    expect(listFiles(analysisDoc({ files, executionId: undefined }), SCAN_ID, EXPORT_ID)).toEqual([])
    const upper = EXECUTION_ID.toUpperCase()
    const id = fileId(0)
    const doc = analysisDoc({ executionId: upper, files: [{ ...files[0]!, key: analysisFileKey(SCAN_ID, 7, upper, id, 'report 0.txt') }] })
    expect(listFiles(doc, SCAN_ID, EXPORT_ID)).toEqual([])
  })

  it('lists a file without a lowercase SHA-256 as unverifiable', () => {
    const listed = listFiles(analysisDoc({ files: [file(0, { sha256: SHA.toUpperCase() }), file(1, { sha256: 'not-a-hash' })] }), SCAN_ID, EXPORT_ID)
    expect(listed.map((entry) => entry.sha256)).toEqual([null, null])
  })
})

describe('PartListBuilder', () => {
  it('writes the three download lists byte for byte, every line in the grammar', () => {
    const doc = analysisDoc({ files: [file(0), file(1, { sha256: 'bad' })] })
    const listed = listFiles(doc, SCAN_ID, EXPORT_ID)
    const builder = new PartListBuilder()
    for (const entry of listed) builder.add(entry)
    const lists = builder.build()
    const text = (list: BuiltList) => Buffer.concat(list.chunks).toString()
    const [first, second] = listed as [(typeof listed)[0], (typeof listed)[0]]
    expect(text(lists.txt)).toBe(`${first.seal}/${first.path}\n${second.seal}/${second.path}\n`)
    expect(text(lists.aria2)).toBe(
      `${first.seal}/${first.path}\n  out=${first.path}\n  checksum=sha-256=${SHA}\n${second.seal}/${second.path}\n  out=${second.path}\n`,
    )
    expect(text(lists.sha256)).toBe(`${SHA}  ${first.path}\n`)
    expect([lists.txt.lines, lists.aria2.lines, lists.sha256.lines]).toEqual([2, 2, 1])
    for (const list of [lists.txt, lists.aria2, lists.sha256]) {
      expect(list.bytes).toBe(Buffer.byteLength(text(list)))
      expect(list.sha256).toBe(createHash('sha256').update(text(list)).digest('hex'))
    }
    expect(builder.listed).toBe(2)
    for (const line of text(lists.txt).trimEnd().split('\n')) expect(parseExportListLine(line)).not.toBeNull()
    for (const list of [lists.txt, lists.aria2, lists.sha256]) expect(text(list)).toMatch(/^[A-Za-z0-9._/\-=: \n]*$/)
  })

  it('holds a list as bytes in chunks across chunk boundaries, hashed as it grows', () => {
    const files = Array.from({ length: 4000 }, (_, index) =>
      file(0, { id: `${index.toString(16).padStart(8, '0')}-2222-4333-8444-555555555555`, name: `r${index}.txt` }),
    )
    const listed = listFiles(analysisDoc({ files }), SCAN_ID, EXPORT_ID)
    expect(listed).toHaveLength(4000)
    const builder = new PartListBuilder()
    for (const entry of listed) builder.add(entry)
    const { aria2 } = builder.build()
    const expected = listed.map((entry) => `${entry.seal}/${entry.path}\n  out=${entry.path}\n  checksum=sha-256=${SHA}\n`).join('')
    expect(aria2.chunks.length).toBeGreaterThan(1)
    expect(aria2.chunks.every((chunk) => chunk.length <= LIST_CHUNK_BYTES)).toBe(true)
    expect(Buffer.concat(aria2.chunks).toString()).toBe(expected)
    expect(aria2).toMatchObject({ bytes: Buffer.byteLength(expected), sha256: createHash('sha256').update(expected).digest('hex'), lines: 4000 })
  })

  it('refuses lines and checksums outside the grammar', () => {
    const builder = new PartListBuilder()
    const seal = 'A'.repeat(44)
    expect(() => builder.add({ seal, path: `files/7/${fileId(0)}/..`, sha256: null })).toThrow(/grammar/)
    expect(() => builder.add({ seal, path: 'files/7/x/y', sha256: null })).toThrow(/grammar/)
    expect(() => builder.add({ seal: 'o', path: `files/7/${fileId(0)}/a`, sha256: null })).toThrow(/grammar/)
    expect(() => builder.add({ seal, path: `files/7/${fileId(0)}/a`, sha256: 'X'.repeat(64) })).toThrow(/SHA-256/)
    expect(builder.listed).toBe(0)
  })
})

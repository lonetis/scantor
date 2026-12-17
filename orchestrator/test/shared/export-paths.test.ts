import { describe, expect, it } from 'vitest'
import {
  EXPORT_MAX_PARTS,
  EXPORT_OBJECT_PATH,
  exportFilePath,
  exportPartName,
  isExportFileId,
  isExportFilePath,
  parseExportFilePath,
  parseExportListLine,
} from '#shared/utils/export-paths'
import { readRepoFile } from '../helpers/repo'

// The path grammar of parquet exports and export links (docs/data-model.md §4.14.3, docs/api.md §9) against the drift
// corpus tests/corpora/export-paths.json, which Go internal/exporttables/paths.go reads too.

interface Section {
  valid: string[]
  invalid: string[]
}

const corpus = JSON.parse(readRepoFile('tests/corpora/export-paths.json')) as { version: number; objects: Section; files: Section; listLines: Section }

describe('tests/corpora/export-paths.json', () => {
  it('is well-formed', () => {
    expect(corpus.version).toBe(1)
    for (const section of [corpus.objects, corpus.files, corpus.listLines]) {
      expect(section.valid.length).toBeGreaterThan(0)
      expect(section.invalid.length).toBeGreaterThan(0)
      expect(new Set([...section.valid, ...section.invalid]).size).toBe(section.valid.length + section.invalid.length)
    }
  })

  it('matches the object paths an `o` seal serves', () => {
    for (const path of corpus.objects.valid) expect(EXPORT_OBJECT_PATH.test(path), JSON.stringify(path)).toBe(true)
    for (const path of corpus.objects.invalid) expect(EXPORT_OBJECT_PATH.test(path), JSON.stringify(path)).toBe(false)
  })

  it('matches the file paths and round-trips the valid ones', () => {
    for (const path of corpus.files.valid) {
      const parsed = parseExportFilePath(path)
      expect(parsed, JSON.stringify(path)).not.toBeNull()
      expect(exportFilePath(parsed!.seq, parsed!.fileId, parsed!.safeName)).toBe(path)
    }
    for (const path of corpus.files.invalid) expect(isExportFilePath(path), JSON.stringify(path)).toBe(false)
  })

  it('matches the lines of download and index lists', () => {
    for (const line of corpus.listLines.valid) {
      const parsed = parseExportListLine(line)
      expect(parsed, JSON.stringify(line)).not.toBeNull()
      expect(`${parsed!.seal}/${parsed!.path}`).toBe(line)
      expect(line).toMatch(/^[A-Za-z0-9._/-]+$/)
    }
    for (const line of corpus.listLines.invalid) expect(parseExportListLine(line), JSON.stringify(line)).toBeNull()
  })
})

describe('export path helpers', () => {
  it('names parts with five digits and the write id', () => {
    expect(exportPartName(0, '3f2a9c1e')).toBe('part-00000-3f2a9c1e')
    expect(exportPartName(EXPORT_MAX_PARTS - 1, '00000000')).toBe('part-09999-00000000')
    expect(EXPORT_OBJECT_PATH.test(`tables/analyses/${exportPartName(EXPORT_MAX_PARTS - 1, 'ffffffff')}.parquet`)).toBe(true)
    for (const n of [-1, 1.5, 100_000]) expect(() => exportPartName(n, '3f2a9c1e')).toThrow(/part number/)
    for (const writeId of ['', '3F2A9C1E', '3f2a9c1', '3f2a9c1e0']) expect(() => exportPartName(0, writeId)).toThrow(/write id/)
  })

  it('accepts only lowercase uuid v4 file ids', () => {
    expect(isExportFileId('e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a')).toBe(true)
    expect(isExportFileId('E0C4B2A1-9F8E-4D7C-8B6A-5F4E3D2C1B0A')).toBe(false)
    expect(isExportFileId('e0c4b2a1-9f8e-1d7c-8b6a-5f4e3d2c1b0a')).toBe(false)
    expect(isExportFileId('e0c4b2a1-9f8e-4d7c-cb6a-5f4e3d2c1b0a')).toBe(false)
  })

  it('refuses to build a path the grammar rejects', () => {
    expect(() => exportFilePath(-1, 'e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a', 'a')).toThrow()
    expect(() => exportFilePath(0, 'e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a', '..')).toThrow()
    expect(() => exportFilePath(0, 'not-a-uuid', 'a')).toThrow()
  })
})

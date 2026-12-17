import { Ajv2020 } from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import type { ExportParquetDoc, ExportPartDoc } from '../../../server/types/documents'
import {
  buildExportManifest,
  exportCompleteness,
  type ManifestInput,
  manifestBytes,
  manifestInputsOf,
  storedManifestInputs,
} from '../../../server/services/exports/manifest'
import { parseConfig } from '../../../server/utils/config'
import { readRepoFile } from '../../helpers/repo'
import { scanDoc } from '../scans/fixtures'

// The export manifest (docs/data-model.md §4.14.3): valid against schemas/export-manifest.schema.json, deterministic for
// a given export document (what it takes from the scan, the build and the configuration is frozen into the document
// first), free of URLs other than the files origin, links and seals; `complete` only for every analysis of a terminal
// scan, densely from seq 0. The schema shares its $defs with the writer schema byte for byte.

const manifestSchema = JSON.parse(readRepoFile('schemas/export-manifest.schema.json')) as { $defs: Record<string, unknown> }
const writerSchema = JSON.parse(readRepoFile('schemas/export-writer.schema.json')) as { $defs: Record<string, unknown> }
const validate = new Ajv2020({ allErrors: true, strict: true }).compile(manifestSchema)

const EXPORT_ID = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const SCAN_ID = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'
const OWNER = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const TASK_ID = '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c'
const REVISION_ID = 'c2a9e4b1-7d3f-4e5a-9b8c-1d2e3f4a5b6c'
const T0 = new Date('2026-12-17T10:00:00.000Z')
const config = { ...parseConfig({}).config, s3PublicUrl: 'https://s3.example.org' }

const hex = (seed: string) => seed.repeat(64).slice(0, 64)

function part(n: number, firstSeq: number | null, lastSeq: number | null, listed: number): ExportPartDoc {
  const name = `${String(n).padStart(5, '0')}-${String(n).repeat(8)}`
  const rows = firstSeq === null || lastSeq === null ? 0 : lastSeq - firstSeq + 1
  const list = (kind: 'txt' | 'aria2' | 'sha256', lines: number) => ({
    path: `lists/files-${name}.${kind}`,
    bytes: 100 + lines,
    sha256: hex({ txt: 'b', aria2: 'c', sha256: 'd' }[kind]),
    lines,
  })
  return {
    n,
    writeId: String(n).repeat(8),
    firstSeq,
    lastSeq,
    rows,
    inputBytes: rows * 100,
    statuses: rows ? { succeeded: rows - 1, failed: 1 } : {},
    nonconforming: { config: 0, result: rows ? 1 : 0 },
    analyses: { path: `tables/analyses/part-${name}.parquet`, bytes: 1000 + n, sha256: hex(String(n)) },
    files: {
      path: `tables/files/part-${name}.parquet`,
      bytes: 500 + n,
      sha256: hex('f'),
      rows: listed + 1,
      fileBytes: (listed + 1) * 10,
      listed,
      listedBytes: listed * 10,
      unlisted: 1,
      unverifiable: 0,
    },
    lists: listed > 0 ? { txt: list('txt', listed), aria2: list('aria2', listed), sha256: list('sha256', listed) } : null,
    writtenAt: T0,
  }
}

function parquetState(parts: ExportPartDoc[]): ExportParquetDoc {
  return {
    source: { path: 'source.json', bytes: 10, sha256: hex('a') },
    snapshotAt: T0,
    scanStateAtStart: 'completed',
    untilSeq: parts.at(-1)?.lastSeq ?? -1,
    schemaSource: 'revision',
    columns: { config: 'typed', result: 'typed', configJsonPaths: [], resultJsonPaths: ['/details'] },
    columnTree: {
      structFieldOrder: 'schema',
      analyses: [
        { name: 'id', type: 'string', nullable: false, source: 'envelope' },
        {
          name: 'result',
          type: 'struct',
          nullable: true,
          source: 'schema',
          pointer: '',
          fields: [{ name: 'details', type: 'json', nullable: true, source: 'schema', pointer: '/details', reason: 'openObject' }],
        },
      ],
      files: [{ name: 'seq', type: 'int64', nullable: false, source: 'envelope' }],
    },
    partCount: parts.length,
    lastSeq: parts.at(-1)?.lastSeq ?? null,
    parts,
    totals: {
      analysesBytes: 0,
      filesTableBytes: 0,
      listsBytes: 0,
      filesRows: 0,
      fileCount: 0,
      fileBytes: 0,
      listed: 0,
      listedBytes: 0,
      unlisted: 0,
      unverifiable: 0,
      nonconformingConfig: 0,
      nonconformingResult: 0,
      statuses: {},
    },
    manifestInputs: null,
    final: null,
    complete: null,
  }
}

function scanOf(rows: number, confirmed?: number) {
  return scanDoc({
    _id: SCAN_ID,
    userId: OWNER,
    name: 'login monitor',
    state: 'completed',
    task: { id: TASK_ID, name: 'login-monitor' },
    revision: { ...scanDoc().revision, id: REVISION_ID, number: 3, language: 'typescript' },
    scanConfig: { list: ['a'], token: '***' },
    completedAt: T0,
    stats: { pending: 0, retrying: 0, succeeded: rows, failed: 0, lost: 0, cancelled: 0, expectedTotal: null, ratePerMin: 0, recountedAt: T0 },
    scheduling: {
      confirmed: confirmed ?? rows,
      resolved: { 'call:0': { template: 'list', scanConfig: { list: ['a'] }, provenance: { source: 'inline' }, expectedTotal: 1, at: T0 } },
    },
    nodeAllocations: [{ nodeId: 'n1', workers: 2, maxWorkers: null }],
  })
}

function input(parts: ExportPartDoc[], overrides: { filter?: Record<string, unknown>; afterSeq?: number | null; confirmed?: number } = {}): ManifestInput {
  const rows = parts.reduce((total, entry) => total + entry.rows, 0)
  return {
    doc: {
      _id: EXPORT_ID,
      filter: overrides.filter ?? {},
      afterSeq: overrides.afterSeq ?? null,
      createdAt: T0,
      expiresAt: new Date(T0.getTime() + 7 * 86_400_000),
      parquet: parquetState(parts),
    },
    source: {
      formatVersion: 1,
      schemaSource: 'revision',
      revision: { id: REVISION_ID, number: 3 },
      capturedAt: T0.toISOString(),
      schemas: { analysisConfig: { type: 'object' }, result: { type: 'object', properties: { details: { type: 'object' } } } },
      secretPaths: { analysisConfig: ['/token'], result: [] },
      fileRefPaths: ['/image'],
    },
    inputs: storedManifestInputs(manifestInputsOf({ scan: scanOf(rows, overrides.confirmed), config, scantorVersion: '1.9.0' })),
  }
}

describe('buildExportManifest', () => {
  it('builds a manifest valid against schemas/export-manifest.schema.json', () => {
    const manifest = buildExportManifest(input([part(0, 0, 4, 3), part(1, 5, 9, 0)]))
    expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true)
    expect(manifest).toMatchObject({
      formatVersion: 1,
      kind: 'scantor-parquet-export',
      scantorVersion: '1.9.0',
      export: { id: EXPORT_ID, untilSeq: 9, complete: true, completeness: { selection: 'all', scanTerminal: true, confirmed: 10, rows: 10, seqDense: true } },
      scan: { revision: { id: REVISION_ID, number: 3, ref: 'login-monitor@3', language: 'typescript' }, scanConfig: { token: '***' } },
      layout: { part: { maxRows: config.exportParquetPartRows, maxFiles: config.exportParquetPartFiles, maxInputBytes: 1024 ** 3 } },
      columns: { config: { mode: 'typed', jsonPaths: [] }, result: { mode: 'typed', jsonPaths: ['/details'] } },
      statuses: { succeeded: 8, failed: 2 },
      files: { count: 5, bytes: 50, listed: 3, listedBytes: 30, unlisted: 2, unverifiable: 0 },
      downloads: { filesOrigin: 'https://s3.example.org', cutDirs: 4, index: 'index.txt', indexAria2: 'index.aria2' },
    })
    expect(manifest.tables.analyses.parts.map((entry) => [entry.part, entry.firstSeq, entry.lastSeq])).toEqual([
      [0, 0, 4],
      [1, 5, 9],
    ])
    // Only parts with listed files have lists.
    expect(manifest.lists.map((list) => [list.part, list.kind])).toEqual([
      [0, 'txt'],
      [0, 'aria2'],
      [0, 'sha256'],
    ])
    // Neither node data, space nor creator.
    expect(Object.keys(manifest.scan)).not.toContain('nodeAllocations')
    expect(Object.keys(manifest.scan)).not.toContain('userId')
    expect(Object.keys(manifest.scan.settings)).not.toContain('nodeSelector')
  })

  it('is deterministic and names no URL but the files origin, no link and no seal', () => {
    const parts = [part(0, 0, 4, 3)]
    const first = manifestBytes(buildExportManifest(input(parts)))
    expect(manifestBytes(buildExportManifest(input(parts)))).toEqual(first)
    const text = first.toString('utf8')
    expect(text).not.toContain('sdl_')
    expect(text).not.toContain('/dl/')
    expect(text.match(/https?:\/\/[^"]*/g)).toEqual(['https://s3.example.org'])
    expect(text.endsWith('}\n')).toBe(true)
  })

  it('is built from the document and its frozen inputs alone', () => {
    const parts = [part(0, 0, 4, 3)]
    const frozen = input(parts)
    const before = manifestBytes(buildExportManifest(frozen))
    // What changes after the inputs were frozen (the scan, the configuration, the build) never reaches the manifest.
    const later = manifestInputsOf({
      scan: { ...scanOf(5), name: 'renamed', state: 'running' },
      config: { ...config, exportParquetPartRows: 3, s3PublicUrl: 'https://elsewhere.example.org' },
      scantorVersion: '2.0.0',
    })
    expect(later.scan.name).toBe('renamed')
    expect(manifestBytes(buildExportManifest(structuredClone(frozen)))).toEqual(before)
    expect(JSON.parse(before.toString('utf8'))).toMatchObject({ scantorVersion: '1.9.0', scan: { name: 'login monitor' } })
    // The frozen inputs survive a round trip through the document unchanged.
    expect(manifestBytes(buildExportManifest({ ...frozen, inputs: JSON.parse(JSON.stringify(frozen.inputs)) }))).toEqual(before)
  })

  it('validates an empty export with an empty part 0', () => {
    const manifest = buildExportManifest(input([part(0, null, null, 0)]))
    expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true)
    expect(manifest.export).toMatchObject({ untilSeq: -1, complete: true, completeness: { rows: 0, seqDense: true } })
    expect(manifest.lists).toEqual([])
  })

  it('refuses an export without a snapshot or parts', () => {
    const empty = input([])
    expect(() => buildExportManifest(empty)).toThrow(/at least part 0/)
  })
})

describe('exportCompleteness', () => {
  const parts = [part(0, 0, 4, 0), part(1, 5, 9, 0)]
  const base = { filter: {}, afterSeq: null, scanStateAtStart: 'completed' as const, confirmed: 10, parts }

  it('is complete for every analysis of a terminal scan, densely from seq 0', () => {
    expect(exportCompleteness(base)).toEqual({
      selection: 'all',
      scanStateAtStart: 'completed',
      scanTerminal: true,
      confirmed: 10,
      rows: 10,
      seqDense: true,
      complete: true,
    })
    expect(exportCompleteness({ ...base, scanStateAtStart: 'cancelled' }).complete).toBe(true)
    expect(exportCompleteness({ ...base, parts: [part(0, null, null, 0)], confirmed: 0 }).complete).toBe(true)
  })

  it('is incomplete for a filtered selection, a scan that was not terminal, missing rows or seq gaps', () => {
    expect(exportCompleteness({ ...base, filter: { status: 'failed' } })).toMatchObject({ selection: 'filtered', complete: false })
    expect(exportCompleteness({ ...base, afterSeq: 4 })).toMatchObject({ selection: 'filtered', complete: false })
    expect(exportCompleteness({ ...base, scanStateAtStart: 'running' })).toMatchObject({ scanTerminal: false, complete: false })
    expect(exportCompleteness({ ...base, confirmed: 11 })).toMatchObject({ complete: false })
    // Ten rows from seq 1 to 11 with a gap: not dense.
    const gappy = [part(0, 1, 5, 0), { ...part(1, 7, 11, 0) }]
    expect(exportCompleteness({ ...base, parts: gappy })).toMatchObject({ rows: 10, seqDense: false, complete: false })
  })
})

describe('the export schemas', () => {
  it('share their $defs byte for byte', () => {
    const shared = Object.keys(writerSchema.$defs).filter((name) => name in manifestSchema.$defs)
    expect(shared.length).toBeGreaterThanOrEqual(12)
    for (const name of shared) expect(manifestSchema.$defs[name], name).toEqual(writerSchema.$defs[name])
  })
})

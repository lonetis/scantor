import { describe, expect, it } from 'vitest'
import { exportInlineQuery, exportScanBody } from '../../shared/schemas/analyses'
import { EXPORT_FORMATS, EXPORT_JSON_REASONS, INLINE_EXPORT_FORMATS } from '../../shared/utils/enums'
import { readRepoFile } from '../helpers/repo'

// Request schemas of exports (docs/api.md §4.15): `parquet` only in the background (exportScan) and without `fields`,
// which select JSONL keys and CSV columns; the inline export stays jsonl and csv.

describe('export formats', () => {
  it('keeps the inline formats a subset of the export formats', () => {
    expect(EXPORT_FORMATS).toEqual(['jsonl', 'csv', 'parquet'])
    expect(INLINE_EXPORT_FORMATS).toEqual(['jsonl', 'csv'])
  })
})

describe('JSON reasons of the export columns', () => {
  it('are the reasons of the export writer schema and of the export manifest schema', () => {
    for (const file of ['schemas/export-writer.schema.json', 'schemas/export-manifest.schema.json']) {
      const schema = JSON.parse(readRepoFile(file)) as { $defs: { jsonReason: { enum: string[] } } }
      expect(schema.$defs.jsonReason.enum, file).toEqual([...EXPORT_JSON_REASONS])
    }
  })
})

describe('exportScanBody', () => {
  it('accepts a parquet export with a filter and afterSeq', () => {
    expect(exportScanBody.parse({ format: 'parquet', filter: { status: 'succeeded' }, afterSeq: 10 })).toEqual({
      format: 'parquet',
      filter: { status: 'succeeded' },
      afterSeq: 10,
    })
  })

  it('refuses fields for a parquet export at the path fields', () => {
    const parsed = exportScanBody.safeParse({ format: 'parquet', fields: ['id'] })
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues).toEqual([expect.objectContaining({ path: ['fields'], message: 'fields applies to jsonl and csv exports' })])
  })

  it('keeps fields for jsonl and csv and refuses unknown formats and keys', () => {
    for (const format of ['jsonl', 'csv'])
      expect(exportScanBody.parse({ format, fields: ['id', 'result.title'] })).toEqual({ format, fields: ['id', 'result.title'] })
    expect(exportScanBody.safeParse({ format: 'xml' }).success).toBe(false)
    expect(exportScanBody.safeParse({ format: 'parquet', extra: true }).success).toBe(false)
  })
})

describe('exportInlineQuery', () => {
  it('serves jsonl and csv inline and refuses parquet', () => {
    expect(exportInlineQuery.parse({})).toMatchObject({ format: 'jsonl' })
    expect(exportInlineQuery.parse({ format: 'csv' })).toMatchObject({ format: 'csv' })
    const parsed = exportInlineQuery.safeParse({ format: 'parquet' })
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues[0]?.path).toEqual(['format'])
  })
})

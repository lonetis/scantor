import type { Collection, Document } from 'mongodb'
import { describe, expect, it } from 'vitest'
import { createRowFormatter, EXPORT_CONTENT_TYPES, EXPORT_SEQ_RANGE, exportDocuments, type ExportProgress } from '../../../server/services/exports/rows'
import { apiError } from '../../../server/utils/errors'
import { analysis, scan, streamableAnalyses } from '../script-runtime/helpers'

// exportDocuments (docs/api.md §4.15, docs/scripts.md): seq windows of EXPORT_SEQ_RANGE between afterSeq and the newest
// analysis, clamped to untilSeq when given (script analysis streams), with onRange after every window. Parquet exports
// pass a smaller range that shrinks after a query timeout (shrinkOnTimeout).

async function run(afterSeq: number | null, untilSeq?: number | null) {
  const analyses = streamableAnalyses()
  for (const seq of [0, 3, EXPORT_SEQ_RANGE + 2, 2 * EXPORT_SEQ_RANGE + 7]) await analyses.fake.insertOne(analysis(seq))
  const ranges: ExportProgress[] = []
  const seqs: number[] = []
  const selection = { scan: scan(), filter: {}, afterSeq, untilSeq, fields: ['seq'] }
  for await (const doc of exportDocuments(selection, 'jsonl', analyses.collection, { queryMaxTimeMs: 1000, queryMaxDocs: 10 }, (range) => {
    ranges.push(range)
  })) {
    seqs.push(doc.seq as number)
  }
  return { seqs, ranges, finds: analyses.finds.length, closed: analyses.closed }
}

describe('exportDocuments', () => {
  it('reads every analysis after afterSeq in windows up to the newest seq', async () => {
    const all = await run(null)
    expect(all.seqs).toEqual([0, 3, EXPORT_SEQ_RANGE + 2, 2 * EXPORT_SEQ_RANGE + 7])
    expect(all.ranges.map((range) => range.afterSeq)).toEqual([EXPORT_SEQ_RANGE - 1, 2 * EXPORT_SEQ_RANGE - 1, 2 * EXPORT_SEQ_RANGE + 7])
    expect(all.closed).toBe(all.finds)
    expect((await run(3)).seqs).toEqual([EXPORT_SEQ_RANGE + 2, 2 * EXPORT_SEQ_RANGE + 7])
  })

  it('ends with untilSeq when it lies before the newest seq', async () => {
    const until = await run(0, EXPORT_SEQ_RANGE + 2)
    expect(until.seqs).toEqual([3, EXPORT_SEQ_RANGE + 2])
    expect(until.ranges.map((range) => range).at(-1)).toEqual({ afterSeq: EXPORT_SEQ_RANGE + 2, maxSeq: EXPORT_SEQ_RANGE + 2 })
    expect((await run(null, 10 * EXPORT_SEQ_RANGE)).seqs).toHaveLength(4)
    expect((await run(5, 5)).seqs).toEqual([])
  })
})

/** The seq bounds `($gt, $lte]` of a window query of exportDocuments. */
function windowOf(filter: Document): [number, number] {
  const clause = (filter.$and as Document[]).find((entry) => entry.seq) as { seq: { $gt: number; $lte: number } }
  return [clause.seq.$gt, clause.seq.$lte]
}

/**
 * Analyses 0…`count - 1` behind a collection whose `timeouts` say, per find (0-based), after how many documents of
 * the window it fails with queryTimeout (as mapQueryError reports MaxTimeMSExpired).
 */
function timingOut(count: number, timeouts: Record<number, number>) {
  const windows: [number, number][] = []
  const collection = {
    findOne: async () => ({ seq: count - 1 }),
    find: (filter: Document) => {
      const index = windows.length
      const [after, upper] = windowOf(filter)
      windows.push([after, upper])
      return {
        async *[Symbol.asyncIterator]() {
          let yielded = 0
          for (let seq = after + 1; seq <= Math.min(upper, count - 1); seq++) {
            if (timeouts[index] === yielded) throw apiError('queryTimeout', 'the query exceeded SCANTOR_QUERY_MAX_TIME')
            yielded += 1
            yield { seq }
          }
          if (timeouts[index] === yielded) throw apiError('queryTimeout', 'the query exceeded SCANTOR_QUERY_MAX_TIME')
        },
        close: async () => undefined,
      }
    },
  }
  return { windows, collection: collection as unknown as Collection<Document> }
}

async function read(collection: Collection<Document>, options: { rangeSize?: number; shrinkOnTimeout?: boolean }): Promise<number[]> {
  const seqs: number[] = []
  const selection = { scan: scan(), filter: {}, afterSeq: null, fields: null }
  for await (const doc of exportDocuments(selection, 'parquet', collection, { queryMaxTimeMs: 1000, queryMaxDocs: 10 }, undefined, options)) {
    seqs.push(doc.seq as number)
  }
  return seqs
}

describe('exportDocuments with shrinkOnTimeout', () => {
  it('restarts a timed-out window after the last yielded seq with half the range, then grows it again', async () => {
    // The first window times out after three documents, the retry of it after one.
    const source = timingOut(20, { 0: 3, 1: 1 })
    expect(await read(source.collection, { rangeSize: 8, shrinkOnTimeout: true })).toEqual([...Array(20).keys()])
    expect(source.windows).toEqual([
      [-1, 7],
      [2, 6],
      [3, 5],
      [5, 9],
      [9, 17],
      [17, 19],
    ])
  })

  it('rethrows a timeout at a range of 1', async () => {
    const source = timingOut(20, { 0: 0, 1: 0, 2: 0, 3: 0 })
    await expect(read(source.collection, { rangeSize: 8, shrinkOnTimeout: true })).rejects.toMatchObject({ code: 'queryTimeout' })
    expect(source.windows).toEqual([
      [-1, 7],
      [-1, 3],
      [-1, 1],
      [-1, 0],
    ])
  })

  it('rethrows the first timeout without it (JSONL, CSV and script streams)', async () => {
    const source = timingOut(20, { 0: 3 })
    await expect(read(source.collection, { rangeSize: 8 })).rejects.toMatchObject({ code: 'queryTimeout' })
    expect(source.windows).toHaveLength(1)
  })
})

describe('createRowFormatter', () => {
  it('formats JSONL and CSV only: a parquet export writes rows of its own', () => {
    expect(createRowFormatter('jsonl', null, scan()).header()).toBeNull()
    expect(createRowFormatter('csv', ['seq'], scan()).header()).toBe('seq\r\n')
    expect(() => createRowFormatter('parquet' as never, null, scan())).toThrow(/no row formatter/)
    expect(Object.keys(EXPORT_CONTENT_TYPES).sort()).toEqual(['csv', 'jsonl'])
  })
})

import { describe, expect, it } from 'vitest'
import {
  NODE_CANVAS_LIMITS,
  UI_PREFS_LIMITS,
  emptyUiPrefs,
  sanitizeCanvasPositions,
  sanitizeCanvasViewport,
  sanitizeUiPrefs,
  stripPaths,
  touchLru,
} from '../../app/utils/ui-prefs'

describe('sanitizeUiPrefs (docs/ui.md §14)', () => {
  it('discards unknown versions and garbage', () => {
    expect(sanitizeUiPrefs({ v: 2, filters: { scans: {} } })).toEqual(emptyUiPrefs())
    expect(sanitizeUiPrefs('nope')).toEqual(emptyUiPrefs())
    expect(sanitizeUiPrefs(null)).toEqual(emptyUiPrefs())
  })

  it('keeps valid entries and drops malformed ones', () => {
    const prefs = sanitizeUiPrefs({
      v: 1,
      tables: { scans: { pageSize: 50 } },
      resultColumns: { t1: { at: 2, value: ['a', 'b'] }, t2: { at: 1, value: [1] } },
      queries: { s1: { at: 1, value: [{ filter: {} }] } },
      testRunDrafts: { t1: { at: 1, value: { limit: 5 } }, t2: { at: 1, value: 'x' } },
      filters: { scans: { state: ['running'] }, bad: 3, ['__proto__']: { state: [] } },
    })
    // Keys the store no longer knows (table preferences of earlier builds) are dropped.
    expect(prefs).not.toHaveProperty('tables')
    expect(Object.keys(prefs.resultColumns)).toEqual(['t1'])
    expect(prefs.queries.s1!.value).toEqual([{ filter: {} }])
    expect(Object.keys(prefs.testRunDrafts)).toEqual(['t1'])
    expect(prefs.filters).toEqual({ scans: { state: ['running'] } })
  })

  it('enforces the LRU bounds when reading', () => {
    const resultColumns = Object.fromEntries(Array.from({ length: UI_PREFS_LIMITS.resultColumnTasks + 5 }, (_, index) => [`t${index}`, { at: index, value: ['a'] }]))
    const prefs = sanitizeUiPrefs({ v: 1, resultColumns })
    expect(Object.keys(prefs.resultColumns)).toHaveLength(UI_PREFS_LIMITS.resultColumnTasks)
    expect(prefs.resultColumns.t0).toBeUndefined()
  })
})

describe('nodeCanvas (docs/ui.md §14)', () => {
  const ID = '00000000-0000-4000-8000-0000000000a1'

  it('keeps valid positions rounded to pixels and a valid viewport', () => {
    const prefs = sanitizeUiPrefs({
      v: 1,
      nodeCanvas: { positions: { master: { x: 0, y: 0 }, [ID]: { x: 10.4, y: -20.6 } }, viewport: { x: 1.26, y: 2, zoom: 0.75 } },
    })
    expect(prefs.nodeCanvas).toEqual({ positions: { master: { x: 0, y: 0 }, [ID]: { x: 10, y: -21 } }, viewport: { x: 1.3, y: 2, zoom: 0.75 } })
  })

  it('drops malformed and out-of-bound entries and unsafe keys', () => {
    const big = NODE_CANVAS_LIMITS.coordinate + 1
    const positions = sanitizeCanvasPositions({
      a: { x: 1, y: 'two' },
      b: { x: big, y: 0 },
      c: { x: Number.NaN, y: 0 },
      d: [1, 2],
      'bad key!': { x: 1, y: 1 },
      ['__proto__']: { x: 1, y: 1 },
      e: { x: 5, y: 6 },
    })
    expect(positions).toEqual({ e: { x: 5, y: 6 } })
    expect(sanitizeCanvasViewport({ x: 0, y: 0, zoom: NODE_CANVAS_LIMITS.maxZoom + 1 })).toBeNull()
    expect(sanitizeCanvasViewport({ x: 0, y: 0, zoom: 0 })).toBeNull()
    expect(sanitizeCanvasViewport({ x: 0, y: big, zoom: 1 })).toBeNull()
    expect(sanitizeCanvasViewport('far away')).toBeNull()
    expect(sanitizeUiPrefs({ v: 1, nodeCanvas: 'x' }).nodeCanvas).toEqual({ positions: {}, viewport: null })
    expect(sanitizeUiPrefs({ v: 1 }).nodeCanvas).toEqual(emptyUiPrefs().nodeCanvas)
  })

  it('bounds the number of stored positions', () => {
    const positions = Object.fromEntries(Array.from({ length: UI_PREFS_LIMITS.nodeCanvasPositions + 10 }, (_, index) => [`n${index}`, { x: index, y: 0 }]))
    expect(Object.keys(sanitizeCanvasPositions(positions))).toHaveLength(UI_PREFS_LIMITS.nodeCanvasPositions)
  })
})

describe('touchLru', () => {
  it('evicts the least recently used entries above the limit', () => {
    let map = {}
    map = touchLru(map, 'a', 1, 2, 1)
    map = touchLru(map, 'b', 2, 2, 2)
    map = touchLru(map, 'a', 3, 2, 3)
    map = touchLru(map, 'c', 4, 2, 4)
    expect(Object.keys(map).sort()).toEqual(['a', 'c'])
  })
})

describe('stripPaths', () => {
  it('removes writeOnly values before drafts are stored', () => {
    const draft = { taskConfig: { apiKey: 's3cret', greeting: 'hi', auth: [{ token: 't', user: 'u' }] }, limit: 5 }
    expect(stripPaths(draft, ['/taskConfig/apiKey', '/taskConfig/auth/*/token'])).toEqual({ taskConfig: { greeting: 'hi', auth: [{ user: 'u' }] }, limit: 5 })
    expect(draft.taskConfig.apiKey).toBe('s3cret')
  })
})

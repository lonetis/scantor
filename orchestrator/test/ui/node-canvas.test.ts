import { describe, expect, it } from 'vitest'
import type { NodeMetrics, NodeMetricsPoint, NodeOverview, NodeOverviewNode, NodeOverviewScan, NodeOverviewWorker, ScantorNode } from '../../shared/types/nodes'
import {
  CANVAS_EDGE_LABELS_UP_TO,
  CANVAS_GEOMETRY,
  MASTER_CANVAS_ID,
  SPARKLINE_HEIGHT,
  SPARKLINE_WIDTH,
  builtInCardPosition,
  canvasAllocationText,
  canvasEdgeAriaLabel,
  canvasEdgeCss,
  canvasEdgeLabel,
  canvasEdgeStyle,
  canvasEdges,
  canvasLayout,
  canvasNodeLabel,
  canvasScanName,
  canvasWorkerGroups,
  masterCanvasLabel,
  masterCardWidth,
  masterServiceState,
  mergeCanvasPositions,
  metricsHelperHint,
  nodeMetricTiles,
  pendingScanRows,
  placeCanvasCards,
  sparklineMax,
  sparklineShape,
  statusIntervalText,
  usageLevel,
  workerUsageText,
} from '../../app/utils/node-canvas'

// The pure helpers of the node canvas (docs/ui.md §5.15): layout, edges, positions, worker chips, metric tiles,
// sparklines and the master card's texts.

const B = '00000000-0000-4000-8000-0000000000b0'
const R1 = '00000000-0000-4000-8000-0000000000a1'
const R2 = '00000000-0000-4000-8000-0000000000a2'
const R3 = '00000000-0000-4000-8000-0000000000a3'
const S1 = '00000000-0000-4000-8000-00000000c001'
const S2 = '00000000-0000-4000-8000-00000000c002'
const AT = '2026-12-14T10:00:00.000Z'

function node(id: string, name: string, overrides: Partial<ScantorNode> = {}): ScantorNode {
  return {
    id,
    name,
    builtIn: false,
    state: 'online',
    pool: 'shared',
    labels: {},
    maxWorkers: null,
    cordoned: false,
    info: { maxWorkers: 8 },
    activeWorkers: 0,
    metrics: null,
    ...overrides,
  } as ScantorNode
}

function worker(id: string, scanId: string, overrides: Partial<NodeOverviewWorker> = {}): NodeOverviewWorker {
  return {
    id,
    scanId,
    role: 'runner',
    state: 'running',
    processes: { desired: 4, assigned: 4, running: 4 },
    startedAt: AT,
    metrics: null,
    ...overrides,
  }
}

function scan(id: string, name: string | null, overrides: Partial<NodeOverviewScan> = {}): NodeOverviewScan {
  return { id, name, state: 'running', workers: 4, runners: 0, schedulers: 0, allocation: null, ...overrides }
}

function entry(n: ScantorNode, overrides: Partial<NodeOverviewNode> = {}): NodeOverviewNode {
  return { node: n, history: [], workers: [], workersOmitted: 0, scans: [], ...overrides }
}

function point(overrides: Partial<NodeMetricsPoint> = {}): NodeMetricsPoint {
  return {
    at: AT,
    cpuUsage: null,
    load1: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    diskUsedBytes: null,
    diskTotalBytes: null,
    rxBytesPerSec: null,
    txBytesPerSec: null,
    workersCpuCores: null,
    workersMemoryBytes: null,
    activeWorkers: null,
    ...overrides,
  }
}

const GIB = 1024 ** 3
const MIB = 1024 ** 2

const METRICS: NodeMetrics = {
  at: AT,
  receivedAt: AT,
  windowMs: 10_000,
  cpu: { cores: 8, usage: 0.42 },
  load: { load1: 1.234 },
  memory: { totalBytes: 16 * GIB, availableBytes: 4 * GIB, usedBytes: 12 * GIB },
  disk: { totalBytes: 100 * GIB, freeBytes: 5 * GIB, availBytes: 4 * GIB },
  network: { rxBytesPerSec: 1.5 * MIB, txBytesPerSec: 200 * 1024, interfaces: [{ name: 'eth0', default: true }] },
  workers: { count: 2, cpuCores: 1.5, memoryBytes: 2 * GIB },
  helper: { state: 'ready' },
}

describe('canvasLayout', () => {
  const g = CANVAS_GEOMETRY

  it('puts the master at the origin, sized to hold the built-in node card', () => {
    const layout = canvasLayout({ builtInId: B, remoteIds: [] })
    expect(layout.positions).toEqual({ [MASTER_CANVAS_ID]: { x: 0, y: 0 } })
    expect(layout.masterWidth).toBe(g.masterPadding * 2 + g.masterInfoWidth + g.masterGap + g.cardWidth)
    expect(layout.builtIn).toEqual(builtInCardPosition())
    expect(layout.builtIn).toEqual({ x: g.masterPadding + g.masterInfoWidth + g.masterGap, y: g.masterHeaderHeight + g.masterPadding })
  })

  it('keeps the master narrow without a built-in node', () => {
    const layout = canvasLayout({ builtInId: null, remoteIds: [R1] })
    expect(layout.builtIn).toBeNull()
    expect(layout.masterWidth).toBe(masterCardWidth(false))
    expect(layout.positions[R1]!.x).toBe(masterCardWidth(false) + g.gridOffset)
  })

  it('lays the remote nodes out in a grid of ⌈√n⌉ columns to the right of the master', () => {
    const sizes = {
      [MASTER_CANVAS_ID]: { width: 700, height: 2000 },
      [R1]: { width: 344, height: 300 },
      [R2]: { width: 344, height: 500 },
      [R3]: { width: 344, height: 400 },
    }
    const layout = canvasLayout({ builtInId: B, remoteIds: [R1, R2, R3], sizes })
    const x0 = layout.masterWidth + g.gridOffset
    const x1 = x0 + g.cardWidth + g.columnGap
    // Two rows: the first as high as its tallest card (500), centred on the master's 2000 px.
    const gridHeight = 500 + g.rowGap + 400
    const y0 = Math.round((2000 - gridHeight) / 2)
    expect(layout.positions[R1]).toEqual({ x: x0, y: y0 })
    expect(layout.positions[R2]).toEqual({ x: x1, y: y0 })
    expect(layout.positions[R3]).toEqual({ x: x0, y: y0 + 500 + g.rowGap })
  })

  it('starts the grid at the top when it is higher than the master and caps the columns', () => {
    const ids = Array.from({ length: 30 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
    const layout = canvasLayout({ builtInId: null, remoteIds: ids })
    const xs = new Set(ids.map((id) => layout.positions[id]!.x))
    expect(xs.size).toBe(g.maxColumns)
    expect(layout.positions[ids[0]!]!.y).toBe(0)
    expect(layout.positions[ids[g.maxColumns]!]!.y).toBe(g.estimatedCardHeight + g.rowGap)
  })

  it('estimates the sizes vue-flow has not measured yet', () => {
    const layout = canvasLayout({ builtInId: B, remoteIds: [R1] })
    const masterHeight = g.masterHeaderHeight + g.masterPadding * 2 + Math.max(g.estimatedMasterInfoHeight, g.estimatedCardHeight)
    expect(layout.positions[R1]!.y).toBe(Math.round((masterHeight - g.estimatedCardHeight) / 2))
  })
})

describe('placeCanvasCards', () => {
  const g = CANVAS_GEOMETRY
  const N = Array.from({ length: 4 }, (_, index) => `00000000-0000-4000-8000-00000000000${index + 1}`)
  /** A canvas of four remote nodes at their auto positions (a 2 × 2 grid), as a first visit stores them. */
  const four = canvasLayout({ builtInId: B, remoteIds: N }).positions
  const x0 = masterCardWidth(true) + g.gridOffset
  const pitchX = g.cardWidth + g.columnGap

  /** The rectangles of the cards (estimated sizes) overlap pairwise nowhere. */
  function expectNoOverlap(positions: Record<string, { x: number; y: number }>): void {
    const rects = Object.entries(positions).map(([id, at]) => ({
      id,
      ...at,
      width: id === MASTER_CANVAS_ID ? masterCardWidth(true) : g.cardWidth,
      height: id === MASTER_CANVAS_ID ? g.masterHeaderHeight + g.masterPadding * 2 + g.estimatedCardHeight : g.estimatedCardHeight,
    }))
    for (const a of rects) {
      for (const b of rects) {
        if (a.id >= b.id) continue
        const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
        expect(overlap, `${a.id} and ${b.id} overlap`).toBe(false)
      }
    }
  }

  it('gives cards on an empty canvas their auto layout positions', () => {
    const ids = [MASTER_CANVAS_ID, ...N]
    expect(placeCanvasCards({ builtInId: B, remoteIds: N, missing: ids, positioned: {} })).toEqual(four)
  })

  it('places an appended node in a free slot of the grid, not on the card that holds its auto slot', () => {
    const added = '00000000-0000-4000-8000-0000000000ff'
    const remoteIds = [...N, added]
    // Its auto slot among five cards (three columns) is the fourth node's position among four.
    expect(canvasLayout({ builtInId: B, remoteIds }).positions[added]).toEqual(four[N[3]!])
    const placed = placeCanvasCards({ builtInId: B, remoteIds, missing: [added], positioned: four })
    // The first free slot, row by row: the third column of the first row.
    expect(placed).toEqual({ [added]: { x: x0 + 2 * pitchX, y: 0 } })
    expectNoOverlap({ ...four, ...placed })
  })

  it('places a node that sorts first in a free slot, not on the first card', () => {
    const first = '00000000-0000-4000-8000-000000000000'
    const remoteIds = [first, ...N]
    expect(canvasLayout({ builtInId: B, remoteIds }).positions[first]).toEqual(four[N[0]!])
    const placed = placeCanvasCards({ builtInId: B, remoteIds, missing: [first], positioned: four })
    expect(placed).toEqual({ [first]: { x: x0 + 2 * pitchX, y: 0 } })
    expectNoOverlap({ ...four, ...placed })
  })

  it('keeps a free auto slot, and never places two new cards on each other', () => {
    const a = '00000000-0000-4000-8000-0000000000fa'
    const b = '00000000-0000-4000-8000-0000000000fb'
    const remoteIds = [...N, a, b]
    const auto = canvasLayout({ builtInId: B, remoteIds }).positions
    const placed = placeCanvasCards({ builtInId: B, remoteIds, missing: [a, b], positioned: four })
    expect(Object.keys(placed)).toEqual([a, b])
    expectNoOverlap({ ...four, ...placed })
    // Three columns among six cards: the auto slots of both lie in the second row, the first of them on a card.
    expect(auto[a]).toEqual(four[N[3]!])
    expect(placed[b]).toEqual(auto[b])
  })

  it('continues below the last row when the grid is full, and avoids a dragged master', () => {
    const added = '00000000-0000-4000-8000-0000000000ff'
    const remoteIds = [...N, added]
    // The master was dragged onto the first free slot of the grid's first row.
    const positioned = { ...four, [MASTER_CANVAS_ID]: { x: x0 + 2 * pitchX, y: 0 } }
    const placed = placeCanvasCards({ builtInId: B, remoteIds, missing: [added], positioned })
    expectNoOverlap({ ...positioned, ...placed })
    // Both rows of three columns are taken (the master covers the third column of both): the first column below them.
    expect(placed).toEqual({ [added]: { x: x0, y: 2 * (g.estimatedCardHeight + g.rowGap) } })
  })

  it('uses the measured sizes of the positioned cards', () => {
    const added = '00000000-0000-4000-8000-0000000000ff'
    // The first node, dragged down a little, is measured 3000 px high: it covers its column's second row, the auto slot
    // of the added node (with the estimated height it would not).
    const sizes = { [N[0]!]: { width: g.cardWidth, height: 3000 } }
    const positioned = { [MASTER_CANVAS_ID]: { x: 0, y: 0 }, [N[0]!]: { x: x0, y: 600 }, [N[1]!]: { x: x0 + pitchX, y: 0 } }
    const remoteIds = [N[0]!, N[1]!, added]
    expect(canvasLayout({ builtInId: B, remoteIds, sizes }).positions[added]).toEqual({ x: x0, y: 3000 + g.rowGap })
    const placed = placeCanvasCards({ builtInId: B, remoteIds, missing: [added], positioned, sizes })
    // The first column's first row is free above it.
    expect(placed).toEqual({ [added]: { x: x0, y: 0 } })
  })
})

describe('mergeCanvasPositions', () => {
  it('prefers stored positions, falls back to the auto layout and drops unknown ids', () => {
    const stored = { [R1]: { x: 10, y: 20 }, gone: { x: 1, y: 1 } }
    const auto = { [MASTER_CANVAS_ID]: { x: 0, y: 0 }, [R1]: { x: 500, y: 0 }, [R2]: { x: 900, y: 0 } }
    expect(mergeCanvasPositions([MASTER_CANVAS_ID, R1, R2, R3], stored, auto)).toEqual({
      [MASTER_CANVAS_ID]: { x: 0, y: 0 },
      [R1]: { x: 10, y: 20 },
      [R2]: { x: 900, y: 0 },
    })
  })

  it('ignores inherited keys of the stored map', () => {
    expect(mergeCanvasPositions(['toString'], {}, {})).toEqual({})
  })
})

describe('edges', () => {
  it('styles an edge by the node state: solid online, dashed offline, muted pending and revoked', () => {
    expect(canvasEdgeStyle('online', true)).toEqual({ color: 'success', dashed: false, animated: true, muted: false })
    expect(canvasEdgeStyle('online', false)).toEqual({ color: 'success', dashed: false, animated: false, muted: false })
    expect(canvasEdgeStyle('offline', true)).toEqual({ color: 'error', dashed: true, animated: false, muted: false })
    expect(canvasEdgeStyle('pending', false)).toEqual({ color: 'neutral', dashed: true, animated: false, muted: true })
    expect(canvasEdgeStyle('revoked', false)).toEqual({ color: 'neutral', dashed: true, animated: false, muted: true })
  })

  it('draws the style with the status color tokens', () => {
    expect(canvasEdgeCss(canvasEdgeStyle('online', false))).toEqual({ stroke: 'var(--ui-success)', strokeWidth: 1.5 })
    expect(canvasEdgeCss(canvasEdgeStyle('offline', false))).toEqual({ stroke: 'var(--ui-error)', strokeWidth: 1.5, strokeDasharray: '6 5' })
    expect(canvasEdgeCss(canvasEdgeStyle('revoked', false))).toEqual({
      stroke: 'var(--ui-border-accented)',
      strokeWidth: 1,
      strokeDasharray: '6 5',
      opacity: 0.6,
    })
  })

  it('labels an online node with its network rate', () => {
    expect(canvasEdgeLabel(node(R1, 'r1', { metrics: METRICS }))).toBe('↓ 1.5 MiB/s · ↑ 200 KiB/s')
    expect(canvasEdgeLabel(node(R1, 'r1', { metrics: { ...METRICS, network: { txBytesPerSec: 1024, interfaces: [] } } }))).toBe('↓ – · ↑ 1 KiB/s')
    expect(canvasEdgeLabel(node(R1, 'r1', { state: 'offline', metrics: METRICS }))).toBeNull()
    expect(canvasEdgeLabel(node(R1, 'r1', { metrics: { ...METRICS, network: undefined } }))).toBeNull()
    expect(canvasEdgeLabel(node(R1, 'r1', { metrics: { ...METRICS, network: { interfaces: [] } } }))).toBeNull()
    expect(canvasEdgeLabel(node(R1, 'r1'))).toBeNull()
  })

  it('names an edge by its node, state and rate', () => {
    expect(canvasEdgeAriaLabel(node(R1, 'remote-1', { metrics: METRICS }))).toBe('Master to node remote-1: online, receives 1.5 MiB/s, sends 200 KiB/s')
    expect(canvasEdgeAriaLabel(node(R1, 'remote-\u001b[31m1', { state: 'offline', metrics: METRICS }))).toBe('Master to node remote-1: offline')
  })

  it('connects the master to every remote node but not to the built-in node', () => {
    const edges = canvasEdges([
      entry(node(B, 'builtin', { builtIn: true })),
      entry(node(R1, 'r1'), { workers: [worker('w1', S1)] }),
      entry(node(R2, 'r2', { state: 'offline' })),
    ])
    expect(edges.map((edge) => [edge.id, edge.source, edge.target, edge.animated])).toEqual([
      [`edge-${R1}`, MASTER_CANVAS_ID, R1, true],
      [`edge-${R2}`, MASTER_CANVAS_ID, R2, false],
    ])
    expect(edges[0]!.label).toBeUndefined()
    expect(edges[1]!.style.strokeDasharray).toBe('6 5')
  })

  it('labels the edges with the network rate only while there are few remote nodes', () => {
    const remote = (count: number) =>
      Array.from({ length: count }, (_, index) => entry(node(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, `n${index}`, { metrics: METRICS })))
    expect(canvasEdges(remote(CANVAS_EDGE_LABELS_UP_TO)).every((edge) => edge.label === '↓ 1.5 MiB/s · ↑ 200 KiB/s')).toBe(true)
    const crowded = canvasEdges(remote(CANVAS_EDGE_LABELS_UP_TO + 1))
    expect(crowded.every((edge) => edge.label === undefined)).toBe(true)
    expect(crowded[0]!.ariaLabel).toBe('Master to node n0: online, receives 1.5 MiB/s, sends 200 KiB/s')
  })

  it('animates an online edge only while a worker runs', () => {
    const [edge] = canvasEdges([entry(node(R1, 'r1'), { workers: [worker('w1', S1, { state: 'pulling' })] })])
    expect(edge!.animated).toBe(false)
  })
})

describe('labels', () => {
  it('names a node card by its name, state, cordon and workers', () => {
    expect(canvasNodeLabel(node(R1, 'remote-1', { activeWorkers: 3, maxWorkers: 5 }))).toBe('Node remote-1: online, 3 of 5 workers')
    expect(canvasNodeLabel(node(B, 'builtin', { builtIn: true, cordoned: true, state: 'offline', info: null }))).toBe(
      'Node builtin (built-in): offline, cordoned, 0 of unknown workers',
    )
  })

  it('names the master card by its health and version', () => {
    const master = { version: '1.4.0', health: { status: 'degraded' }, services: null, builtInNodeId: null } as unknown as NodeOverview['master']
    expect(masterCanvasLabel(master)).toBe('Master: health degraded, version 1.4.0')
  })

  it('names a scan without a name by its short id', () => {
    expect(canvasScanName(S1, null)).toBe('00000000')
    expect(canvasScanName(S1, 'tranco\u001b[0m')).toBe('tranco')
  })
})

describe('canvasWorkerGroups', () => {
  it('groups the workers by scan in scan name order, the schedulers with their scan', () => {
    const groups = canvasWorkerGroups({
      scans: [scan(S1, 'zeta', { runners: 2, schedulers: 1 }), scan(S2, 'alpha', { runners: 1 })],
      workers: [worker('w1', S1, { role: 'scheduler' }), worker('w2', S1), worker('w3', S1, { state: 'backoff' }), worker('w4', S2, { state: 'starting' })],
      workersOmitted: 0,
    })
    expect(groups.groups.map((group) => [group.scanName, group.chips.map((chip) => chip.id), group.summary])).toEqual([
      ['alpha', ['w4'], '1 runner'],
      ['zeta', ['w1', 'w2', 'w3'], '2 runners + scheduler'],
    ])
    expect(groups.groups[1]!.chips.map((chip) => [chip.role, chip.color])).toEqual([
      ['scheduler', 'success'],
      ['runner', 'success'],
      ['runner', 'error'],
    ])
    expect(groups.more).toBe(0)
  })

  it('keeps a scan that only has a node allocation on the node and shows the allocation', () => {
    const groups = canvasWorkerGroups({ scans: [scan(S1, 'pinned', { allocation: { workers: 3, maxWorkers: 4 } })], workers: [], workersOmitted: 0 })
    expect(groups.groups).toHaveLength(1)
    expect(groups.groups[0]).toMatchObject({ scanName: 'pinned', chips: [], hidden: 0, summary: '0 runners', allocation: 'allocated 3 · limit 4' })
  })

  it('caps the chips over all groups and counts the rest, with the workers the overview did not list', () => {
    const workers = [...Array.from({ length: 3 }, (_, i) => worker(`a${i}`, S1)), ...Array.from({ length: 4 }, (_, i) => worker(`b${i}`, S2))]
    const groups = canvasWorkerGroups({ scans: [scan(S1, 'a'), scan(S2, 'b')], workers, workersOmitted: 5 }, 4)
    expect(groups.groups.map((group) => [group.chips.length, group.hidden])).toEqual([
      [3, 0],
      [1, 3],
    ])
    expect(groups.more).toBe(3 + 5)
  })

  it('puts workers of a scan the overview does not list into a group of their own', () => {
    const groups = canvasWorkerGroups({ scans: [], workers: [worker('w1', S1, { role: 'scheduler' })], workersOmitted: 0 })
    expect(groups.groups[0]).toMatchObject({ scanId: S1, scanName: '00000000', scan: null, summary: '0 runners + scheduler' })
  })

  it('describes a worker in its tooltip and accessible name', () => {
    const [group] = canvasWorkerGroups({
      scans: [scan(S1, 'tranco')],
      workers: [
        worker('11111111-2222-4333-8444-555555555555', S1, {
          processes: { desired: 4, assigned: 4, running: 3 },
          metrics: { at: AT, cpuCores: 0.523, memoryBytes: 128 * MIB, memoryLimitBytes: 512 * MIB },
        }),
      ],
      workersOmitted: 0,
    }).groups
    const chip = group!.chips[0]!
    expect(chip.lines).toEqual(['Scan tranco', 'runner · running', '3 of 4 processes running', 'CPU 0.52 cores', 'Memory 128 MiB of 512 MiB'])
    expect(chip.label).toBe('Worker 11111111 of scan tranco: runner, running, 3 of 4 processes running, CPU 0.52 cores, memory 128 MiB of 512 MiB')
  })

  it('writes allocation texts for allocations, limits and both', () => {
    expect(canvasAllocationText(null)).toBeNull()
    expect(canvasAllocationText({ workers: 2, maxWorkers: null })).toBe('allocated 2')
    expect(canvasAllocationText({ workers: null, maxWorkers: 0 })).toBe('limit 0')
    expect(canvasAllocationText({ workers: null, maxWorkers: null })).toBeNull()
  })
})

describe('metrics', () => {
  it('rates usage as normal, high from 75 % and critical from 90 %', () => {
    expect([null, Number.NaN, 0, 0.74, 0.75, 0.89, 0.9, 1].map((ratio) => usageLevel(ratio))).toEqual([
      null,
      null,
      'normal',
      'normal',
      'high',
      'high',
      'critical',
      'critical',
    ])
  })

  it('builds the CPU, memory, disk and network tiles from the latest metrics and the history', () => {
    const history = [
      point({
        cpuUsage: 0.2,
        memoryUsedBytes: 8 * GIB,
        memoryTotalBytes: 16 * GIB,
        diskUsedBytes: 50 * GIB,
        diskTotalBytes: 100 * GIB,
        rxBytesPerSec: 10,
        txBytesPerSec: 5,
      }),
      point(),
    ]
    const tiles = nodeMetricTiles(METRICS, history)
    expect(tiles.map((tile) => [tile.key, tile.value, tile.detail, tile.level])).toEqual([
      ['cpu', '42.0 %', '8 cores · load 1.23', 'normal'],
      ['memory', '75.0 %', '12 GiB of 16 GiB', 'high'],
      ['disk', '95.0 %', '4 GiB free of 100 GiB', 'critical'],
      ['network', '↓ 1.5 MiB/s', '↑ 200 KiB/s', null],
    ])
    expect(tiles[0]!.series).toEqual([{ values: [0.2, null], tone: 'primary', area: true }])
    expect(tiles[1]!.series[0]!.values).toEqual([0.5, null])
    expect(tiles[1]!.series[0]!.tone).toBe('warning')
    expect(tiles[2]!.series[0]!.tone).toBe('error')
    expect(tiles[3]!.series.map((series) => [series.values, series.tone, series.area])).toEqual([
      [[10, null], 'primary', true],
      [[5, null], 'info', false],
    ])
    expect(tiles.map((tile) => tile.max)).toEqual([1, 1, 1, null])
    expect(tiles[0]!.ariaLabel).toBe('CPU usage over the last 15 minutes, now 42.0 %')
    expect(tiles[3]!.ariaLabel).toBe('Network traffic over the last 15 minutes, now receiving 1.5 MiB/s and sending 200 KiB/s')
  })

  it('derives the used memory from the available memory and shows unknown values as dashes', () => {
    const tiles = nodeMetricTiles({ at: AT, receivedAt: AT, memory: { totalBytes: 4 * GIB, availableBytes: 3 * GIB } }, [])
    expect(tiles.map((tile) => [tile.key, tile.value, tile.detail, tile.ratio])).toEqual([
      ['cpu', '–', null, null],
      ['memory', '25.0 %', '1 GiB of 4 GiB', 0.25],
      ['disk', '–', null, null],
      ['network', '–', 'not measured', null],
    ])
    expect(tiles[3]!.series).toEqual([])
    expect(tiles[3]!.ariaLabel).toBe('Network traffic not measured')
  })

  it('has no tiles without metrics', () => {
    expect(nodeMetricTiles(null, [point({ cpuUsage: 0.5 })])).toEqual([])
  })

  it('sums up what the workers use', () => {
    expect(workerUsageText(METRICS)).toBe('Workers use 1.5 cores · 2 GiB')
    expect(workerUsageText({ ...METRICS, workers: { count: 0 } })).toBeNull()
    expect(workerUsageText(null)).toBeNull()
  })

  it('explains a metrics helper that is not ready', () => {
    const helper = (state: string, error?: string) => metricsHelperHint({ ...METRICS, helper: { state, error } as NodeMetrics['helper'] })
    expect(helper('ready')).toBeNull()
    expect(metricsHelperHint(null)).toBeNull()
    expect(metricsHelperHint({ ...METRICS, helper: undefined })).toBeNull()
    expect(helper('starting')).toEqual({ state: 'starting', text: 'Metrics helper starting: network metrics follow shortly' })
    expect(helper('disabled')!.text).toBe('Metrics helper disabled (SCANTOR_NODE_METRICS_HELPER): no network metrics')
    expect(helper('failed', 'exited')!.text).toBe('Metrics helper failed: it exited')
    expect(helper('failed', 'noImage')!.text).toBe('Metrics helper failed: the daemon could not find its own image to run it')
    expect(helper('failed', 'newCode\u001b[1m')!.text).toBe('Metrics helper failed: newCode')
    expect(helper('failed')!.text).toBe('Metrics helper failed: no network metrics')
  })
})

describe('sparklines', () => {
  it('spreads the values over the width from the bottom (0) to the top (max)', () => {
    const shape = sparklineShape([0, 0.5, 1], 1, 100, 20)
    expect(shape.lines).toEqual(['0,18.5 50,10 100,1.5'])
    expect(shape.areas).toEqual(['0,18.5 50,10 100,1.5 100,20 0,20'])
  })

  it('breaks the line at missing values and draws a lone point as a short dash', () => {
    const shape = sparklineShape([1, null, 1, 1, Number.NaN, 0], 1, 50, 20)
    expect(shape.lines).toEqual(['0,1.5 1,1.5', '20,1.5 30,1.5', '49,18.5 50,18.5'])
  })

  it('clamps values to the scale and centres a single value', () => {
    expect(sparklineShape([2], 1, 100, 20).lines).toEqual(['49,1.5 51,1.5'])
    expect(sparklineShape([-1, 0], 1, 100, 20).lines).toEqual(['0,18.5 100,18.5'])
    expect(sparklineShape([], 1).lines).toEqual([])
  })

  it('scales several series to their largest value', () => {
    expect(sparklineMax([[1, null, 3], [2]])).toBe(3)
    expect(sparklineMax([[0, null], []])).toBe(1)
  })

  it('uses the default drawing box', () => {
    expect(sparklineShape([0, 0], 1).lines).toEqual([`0,${SPARKLINE_HEIGHT - 1.5} ${SPARKLINE_WIDTH},${SPARKLINE_HEIGHT - 1.5}`])
  })
})

describe('master', () => {
  it('names the status interval in seconds', () => {
    expect(statusIntervalText(2000)).toBe('Nodes report every 2s')
    expect(statusIntervalText(1500)).toBe('Nodes report every 1.5s')
    expect(statusIntervalText(10_000)).toBe('Nodes report every 10s')
  })

  it('shows a running service by its health and every other one by its state', () => {
    expect(masterServiceState({ state: 'running', health: 'healthy' })).toBe('healthy')
    expect(masterServiceState({ state: 'running', health: null })).toBe('running')
    expect(masterServiceState({ state: 'exited', health: 'unhealthy' })).toBe('exited')
  })

  it('lists the scans waiting for placement, most waiting workers first, their reasons by count', () => {
    const rows = pendingScanRows({
      workers: 7,
      scans: [
        { id: S1, name: 'small', workers: 2, reasons: { noNodes: 2 } },
        { id: S2, name: null, workers: 5, reasons: { insufficientCapacity: 1, nodeAllocation: 4, diskLow: 0 } },
      ],
    })
    expect(rows.map((row) => [row.name, row.workers, row.reasons.map((reason) => [reason.reason, reason.count])])).toEqual([
      [
        '00000000',
        5,
        [
          ['nodeAllocation', 4],
          ['insufficientCapacity', 1],
        ],
      ],
      ['small', 2, [['noNodes', 2]]],
    ])
    expect(rows[0]!.reasons[0]!.label).toBe('The nodes the runners are allocated to cannot take them now')
  })
})

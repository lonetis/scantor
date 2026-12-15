import { describe, expect, it } from 'vitest'
import type { NodeMetrics, NodeMetricsPoint } from '../../shared/types/nodes'
import {
  NODE_METRICS_POLL_MS,
  NODE_METRICS_WINDOW_ITEMS,
  NODE_METRICS_WINDOW_MS,
  alignMetricsHistory,
  interfaceRows,
  metricsResolutionText,
  metricsWindowStart,
  metricsWindowText,
  nodeMetricCharts,
  nodeUsage,
  usageTextClass,
} from '../../app/utils/node-metrics'
import { NODE_METRICS_WINDOWS } from '../../shared/schemas/nodes'

// The node metrics of the nodes table and the node page (docs/ui.md §5.15): usage columns, the window's time grid and
// the charts of the "Node metrics" card.

const GIB = 1024 ** 3
const AT = '2026-12-15T10:00:00.000Z'

function metrics(overrides: Partial<NodeMetrics> = {}): NodeMetrics {
  return {
    at: AT,
    receivedAt: AT,
    windowMs: 10_000,
    cpu: { cores: 8, usage: 0.25, user: 0.18, system: 0.05, iowait: 0.02, steal: 0 },
    load: { load1: 1.5, load5: 1.25, load15: 1 },
    memory: { totalBytes: 16 * GIB, availableBytes: 12 * GIB, usedBytes: 4 * GIB, swapTotalBytes: 2 * GIB, swapUsedBytes: 0 },
    disk: { totalBytes: 200 * GIB, freeBytes: 120 * GIB, availBytes: 110 * GIB },
    network: { rxBytesPerSec: 125_000, txBytesPerSec: 62_500, interfaces: [{ name: 'eth0', default: true, rxBytesPerSec: 125_000, txBytesPerSec: 62_500 }] },
    workers: { count: 2, cpuCores: 1.5, memoryBytes: 2 * GIB, rxBytesPerSec: 2048, txBytesPerSec: 1024 },
    helper: { state: 'ready' },
    ...overrides,
  }
}

function point(at: string, fields: Partial<NodeMetricsPoint> = {}): NodeMetricsPoint {
  return {
    at,
    cpuUsage: 0.5,
    load1: 2,
    memoryUsedBytes: 8 * GIB,
    memoryTotalBytes: 16 * GIB,
    diskUsedBytes: 50 * GIB,
    diskTotalBytes: 200 * GIB,
    rxBytesPerSec: 1000,
    txBytesPerSec: 500,
    workersCpuCores: 1,
    workersMemoryBytes: GIB,
    activeWorkers: 2,
    ...fields,
  }
}

describe('windows', () => {
  it('cover every window of getNodeMetrics with a label, a length and a poll interval', () => {
    expect(NODE_METRICS_WINDOW_ITEMS.map((item) => item.value)).toEqual([...NODE_METRICS_WINDOWS])
    for (const window of NODE_METRICS_WINDOWS) {
      expect(NODE_METRICS_WINDOW_MS[window]).toBeGreaterThan(0)
      expect(NODE_METRICS_POLL_MS[window]).toBeGreaterThanOrEqual(10_000)
    }
    expect(metricsWindowText('1h')).toBe('the last hour')
    expect(metricsWindowStart('15m')).toBe('−15 min')
    expect(metricsWindowStart('24h')).toBe('−24 h')
  })
})

describe('alignMetricsHistory', () => {
  const now = Date.parse('2026-12-15T10:00:07.000Z')

  it('puts every point on its step of the window and leaves the steps without a sample empty', () => {
    const slots = alignMetricsHistory(
      {
        window: '15m',
        stepMs: 5000,
        items: [point('2026-12-15T09:59:55.000Z', { cpuUsage: 0.1 }), point('2026-12-15T10:00:05.000Z', { cpuUsage: 0.3 })],
      },
      now,
    )
    expect(slots).toHaveLength(180)
    expect(slots.at(-1)?.cpuUsage).toBe(0.3)
    expect(slots.at(-2)).toBeNull()
    expect(slots.at(-3)?.cpuUsage).toBe(0.1)
    expect(slots.filter((slot) => slot !== null)).toHaveLength(2)
  })

  it('drops points outside the window and unreadable times', () => {
    const slots = alignMetricsHistory(
      { window: '15m', stepMs: 5000, items: [point('2026-12-15T08:00:00.000Z'), point('2026-12-15T10:05:00.000Z'), point('not a time')] },
      now,
    )
    expect(slots.every((slot) => slot === null)).toBe(true)
  })
})

describe('nodeUsage', () => {
  it('gives the CPU and memory usage with their facts and levels', () => {
    expect(nodeUsage(metrics())).toEqual({
      cpu: { text: '25.0 %', level: 'normal', title: '8 cores · load 1.50' },
      memory: { text: '25.0 %', level: 'normal', title: '4 GiB of 16 GiB' },
    })
    const busy = nodeUsage(metrics({ cpu: { usage: 0.95 }, memory: { totalBytes: 10 * GIB, availableBytes: 2 * GIB } }))
    expect(busy.cpu).toEqual({ text: '95.0 %', level: 'critical', title: 'load 1.50' })
    expect(busy.memory).toEqual({ text: '80.0 %', level: 'high', title: '8 GiB of 10 GiB' })
  })

  it('shows a dash without node metrics', () => {
    expect(nodeUsage(null)).toEqual({ cpu: { text: '–', level: null, title: null }, memory: { text: '–', level: null, title: null } })
  })

  it('colors only high and critical usage', () => {
    expect(usageTextClass(null)).toBe('')
    expect(usageTextClass('normal')).toBe('')
    expect(usageTextClass('high')).toBe('text-warning')
    expect(usageTextClass('critical')).toBe('text-error')
  })
})

describe('nodeMetricCharts', () => {
  const slots = [point('2026-12-15T09:59:00.000Z', { cpuUsage: 0.8, rxBytesPerSec: 4096 }), null, point('2026-12-15T10:00:00.000Z', { cpuUsage: 0.2 })]

  it('has a chart per metric with the current value, its facts, the peak and the history', () => {
    const charts = nodeMetricCharts(metrics(), slots, '1h', { active: 3, capacity: 8 })
    expect(charts.map((chart) => chart.key)).toEqual(['cpu', 'load', 'memory', 'disk', 'network', 'activeWorkers', 'workersCpu', 'workersMemory'])
    const byKey = Object.fromEntries(charts.map((chart) => [chart.key, chart]))
    expect(byKey.cpu).toMatchObject({
      value: '25.0 %',
      detail: '8 cores · user 18.0 % · system 5.0 % · iowait 2.0 %',
      peak: 'peak 80.0 %',
      max: 1,
      ariaLabel: 'CPU usage over the last hour, now 25.0 %',
    })
    expect(byKey.cpu!.series[0]!.values).toEqual([0.8, null, 0.2])
    expect(byKey.load).toMatchObject({ value: '1.50', detail: '5 min 1.25 · 15 min 1.00 · on 8 cores', peak: 'peak 2.00', max: 8 })
    expect(byKey.memory).toMatchObject({ value: '25.0 %', detail: '4 GiB of 16 GiB · swap 0 B of 2 GiB', peak: 'peak 50.0 %' })
    expect(byKey.memory!.series[0]!.values).toEqual([0.5, null, 0.5])
    expect(byKey.disk).toMatchObject({ value: '40.0 %', detail: '110 GiB free of 200 GiB', peak: 'peak 25.0 %' })
    expect(byKey.network).toMatchObject({
      value: '↓ 122 KiB/s',
      detail: '↑ 61 KiB/s',
      peak: 'peak ↓ 4 KiB/s · ↑ 500 B/s',
      ariaLabel: 'Network traffic over the last hour, now receiving 122 KiB/s and sending 61 KiB/s',
    })
    expect(byKey.network!.series).toHaveLength(2)
    expect(byKey.network!.legend).toEqual([
      { tone: 'primary', label: 'received' },
      { tone: 'info', label: 'sent' },
    ])
    expect(byKey.activeWorkers).toMatchObject({
      value: '3',
      detail: 'of 8 capacity',
      peak: 'peak 2',
      max: 8,
      legend: [],
      ariaLabel: 'Active workers over the last hour, now 3',
    })
    expect(byKey.workersCpu).toMatchObject({ value: '1.5 cores', detail: '2 running workers sampled · of 8 cores', max: 8 })
    expect(byKey.workersMemory).toMatchObject({ value: '2 GiB', detail: 'of 16 GiB · ↓ 2 KiB/s · ↑ 1 KiB/s', max: 16 * GIB })
  })

  it('marks high usage and keeps a load above the cores on the scale', () => {
    const charts = nodeMetricCharts(metrics({ cpu: { cores: 2, usage: 0.92 }, load: { load1: 3 } }), [point(AT, { load1: 5 })], '15m')
    expect(charts[0]).toMatchObject({ level: 'critical', series: [{ tone: 'error' }] })
    expect(charts[1]).toMatchObject({ level: 'critical', max: 5, ariaLabel: 'Load average of 1 minute over the last 15 minutes, now 3.00' })
  })

  it('shows unmeasured sections as dashes and has no charts without node metrics', () => {
    const charts = nodeMetricCharts(metrics({ network: undefined, workers: undefined, load: undefined }), [], '6h')
    const byKey = Object.fromEntries(charts.map((chart) => [chart.key, chart]))
    expect(byKey.activeWorkers).toBeUndefined()
    expect(byKey.network).toMatchObject({ value: '–', detail: 'not measured', peak: null })
    expect(byKey.load).toMatchObject({ value: '–', detail: 'on 8 cores', peak: null })
    expect(byKey.workersCpu).toMatchObject({ value: '–', detail: null })
    expect(nodeMetricCharts(null, [], '1h')).toEqual([])
  })
})

describe('interfaces and resolution', () => {
  it('lists the interfaces with their rates', () => {
    expect(interfaceRows(metrics())).toEqual([{ name: 'eth0', default: true, rx: '122 KiB/s', tx: '61 KiB/s' }])
    expect(interfaceRows(null)).toEqual([])
  })

  it('names the points and the step of a window', () => {
    expect(metricsResolutionText({ stepMs: 20_000, items: [point(AT), point(AT)] })).toBe('2 points, one per 20 s')
    expect(metricsResolutionText({ stepMs: 480_000, items: [point(AT)] })).toBe('1 point, one per 8 min')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeMetricsDoc, NodeMetricsSampleDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { at, NODE_ID, recordingLogger, T0 } from './helpers'

// The node metrics history (docs/nodes.md §7.2, docs/data-model.md §4.25) and the live interval: one history sample per
// new sample of a node on the master's clock, reads averaged per time step in MongoDB with at most 180 (getNodeMetrics)
// or 90 (getNodeOverview) points, and a status interval that drops to the live interval for a minute after a read.

const nodeMetrics = new FakeCollection<NodeMetricsSampleDoc>('nodeMetrics')
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => ({ nodeMetrics: nodeMetrics.asCollection() }) }))

const {
  deleteNodeMetricsHistory,
  historyPipeline,
  historyRange,
  historySample,
  isNewSample,
  loadMetricsHistory,
  NODE_METRICS_MAX_POINTS,
  NODE_METRICS_WINDOW_MS,
  nodeMetricsHistory,
  recordMetricsHistory,
  toMetricsPoint,
} = await import('../../../server/services/nodes/metrics')
const { LIVE_WATCH_MS, markNodeMetricsWatched, resetNodeMetricsWatch, statusIntervalInUse } = await import('../../../server/services/nodes/live')

const OTHER_NODE = '9c8b7a6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d'
const GiB = 1024 ** 3

function metricsDoc(overrides: Partial<NodeMetricsDoc> = {}): NodeMetricsDoc {
  return {
    at: at(-2),
    receivedAt: T0,
    windowMs: 10_000,
    cpu: { cores: 16, usage: 0.42 },
    load: { load1: 1.2 },
    memory: { totalBytes: 64 * GiB, availableBytes: 48 * GiB },
    disk: { totalBytes: 1000 * GiB, freeBytes: 400 * GiB },
    network: { rxBytesPerSec: 125_000, txBytesPerSec: 64_000, interfaces: [] },
    workers: { count: 2, cpuCores: 1.5, memoryBytes: 2 * GiB },
    ...overrides,
  }
}

function sample(nodeId: string, seconds: number, values: Partial<NodeMetricsSampleDoc> = {}): NodeMetricsSampleDoc {
  return {
    _id: `${nodeId}-${seconds}`,
    nodeId,
    at: at(seconds),
    cpuUsage: null,
    load1: null,
    memoryTotalBytes: null,
    memoryUsedBytes: null,
    diskTotalBytes: null,
    diskUsedBytes: null,
    rxBytesPerSec: null,
    txBytesPerSec: null,
    workersCpuCores: null,
    workersMemoryBytes: null,
    activeWorkers: null,
    ...values,
  }
}

beforeEach(() => {
  nodeMetrics.docs.length = 0
  nodeMetrics.filters.length = 0
  resetNodeMetricsWatch()
})

describe('historySample', () => {
  it('keeps the charted numbers; used memory is total − available without usedBytes, used disk total − free', () => {
    const doc = historySample(NODE_ID, metricsDoc(), 3, 0)
    expect(doc).toEqual({
      _id: expect.any(String),
      nodeId: NODE_ID,
      at: at(-2),
      cpuUsage: 0.42,
      load1: 1.2,
      memoryTotalBytes: 64 * GiB,
      memoryUsedBytes: 16 * GiB,
      diskTotalBytes: 1000 * GiB,
      diskUsedBytes: 600 * GiB,
      rxBytesPerSec: 125_000,
      txBytesPerSec: 64_000,
      workersCpuCores: 1.5,
      workersMemoryBytes: 2 * GiB,
      activeWorkers: 3,
    })
    expect(historySample(NODE_ID, metricsDoc({ memory: { totalBytes: 8 * GiB, usedBytes: 3 * GiB, availableBytes: 1 } }), 0, 0).memoryUsedBytes).toBe(3 * GiB)
  })

  it('stores null for what the daemon did not measure', () => {
    const doc = historySample(NODE_ID, { at: T0, receivedAt: T0 }, 0, 0)
    expect(doc).toMatchObject({
      cpuUsage: null,
      load1: null,
      memoryUsedBytes: null,
      diskUsedBytes: null,
      rxBytesPerSec: null,
      workersCpuCores: null,
      activeWorkers: 0,
    })
  })

  it('moves the sample time to the master clock, never past its arrival', () => {
    expect(historySample(NODE_ID, metricsDoc({ at: at(-2) }), 0, 1500).at).toEqual(new Date(at(-2).getTime() + 1500))
    expect(historySample(NODE_ID, metricsDoc({ at: at(-2) }), 0, -3000).at).toEqual(at(-5))
    expect(historySample(NODE_ID, metricsDoc({ at: at(-2) }), 0, 60_000).at).toEqual(T0)
  })

  it('keeps the arrival of a sample without a daemon time, which is on the master clock already', () => {
    // toMetricsDoc sets `at` to the receive time when the daemon sent none.
    expect(historySample(NODE_ID, metricsDoc({ at: T0, receivedAt: T0 }), 0, -3000).at).toEqual(T0)
    expect(historySample(NODE_ID, metricsDoc({ at: T0, receivedAt: T0 }), 0, 1500).at).toEqual(T0)
  })
})

describe('isNewSample', () => {
  it('is true for the first sample and for a later one only', () => {
    expect(isNewSample(undefined, T0)).toBe(true)
    expect(isNewSample(null, T0)).toBe(true)
    expect(isNewSample(at(-10), T0)).toBe(true)
    expect(isNewSample(T0, T0)).toBe(false)
    expect(isNewSample(at(10), T0)).toBe(false)
  })
})

describe('recordMetricsHistory', () => {
  it('logs a failed insert instead of failing the status', async () => {
    const log = recordingLogger()
    vi.spyOn(nodeMetrics, 'insertOne').mockRejectedValueOnce(new Error('not primary'))
    await expect(recordMetricsHistory(sample(NODE_ID, 0), log)).resolves.toBeUndefined()
    expect(log.records).toEqual([expect.objectContaining({ level: 'warn', msg: 'cannot store a node metrics sample' })])
    await recordMetricsHistory(sample(NODE_ID, 0), log)
    expect(nodeMetrics.docs).toHaveLength(1)
  })
})

describe('history reads', () => {
  it('splits every window into at most 180 steps of whole seconds, the last one current', () => {
    const now = T0.getTime() + 7_300
    for (const [window, stepMs] of [
      ['15m', 5000],
      ['1h', 20_000],
      ['6h', 120_000],
      ['24h', 480_000],
    ] as const) {
      const range = historyRange(NODE_METRICS_WINDOW_MS[window], NODE_METRICS_MAX_POINTS, now)
      expect(range.stepMs, window).toBe(stepMs)
      expect(range.from.getTime() % stepMs).toBe(0)
      // from the first step to the current one: exactly 180 steps
      expect((Math.floor(now / stepMs) * stepMs - range.from.getTime()) / stepMs + 1).toBe(180)
      expect(range.from.getTime()).toBeGreaterThanOrEqual(now - NODE_METRICS_WINDOW_MS[window])
    }
    expect(historyRange(15 * 60_000, 90, now).stepMs).toBe(10_000)
  })

  it('averages per node and step in MongoDB', () => {
    expect(historyPipeline([NODE_ID], T0, 5000)).toEqual([
      { $match: { nodeId: { $in: [NODE_ID] }, at: { $gte: T0 } } },
      {
        $group: expect.objectContaining({
          _id: { nodeId: '$nodeId', step: { $floor: { $divide: [{ $toLong: '$at' }, 5000] } } },
          cpuUsage: { $avg: '$cpuUsage' },
          activeWorkers: { $avg: '$activeWorkers' },
        }),
      },
      { $sort: { '_id.nodeId': 1, '_id.step': 1 } },
    ])
  })

  it('rounds averages: whole bytes and rates, a few decimals of ratios and cores, null for no value', () => {
    const point = toMetricsPoint(
      {
        _id: { nodeId: NODE_ID, step: T0.getTime() / 5000 },
        cpuUsage: 0.123456,
        load1: 1.23456,
        memoryUsedBytes: 10.6,
        rxBytesPerSec: null,
        workersCpuCores: 0.33333,
        activeWorkers: 2.5,
      },
      5000,
    )
    expect(point).toEqual({
      at: T0.toISOString(),
      cpuUsage: 0.1235,
      load1: 1.23,
      memoryUsedBytes: 11,
      memoryTotalBytes: null,
      diskUsedBytes: null,
      diskTotalBytes: null,
      rxBytesPerSec: null,
      txBytesPerSec: null,
      workersCpuCores: 0.333,
      workersMemoryBytes: null,
      activeWorkers: 2.5,
    })
  })

  it('returns the averaged points of each node oldest first, without the samples before the window', async () => {
    const now = T0.getTime() + 20_000
    await nodeMetrics.insertMany([
      sample(NODE_ID, 12, { cpuUsage: 0.6, activeWorkers: 4 }),
      sample(NODE_ID, 1, { cpuUsage: 0.2, activeWorkers: 2 }),
      sample(NODE_ID, 6, { cpuUsage: 0.4, activeWorkers: null }),
      sample(NODE_ID, -900, { cpuUsage: 1 }),
      sample(OTHER_NODE, 3, { rxBytesPerSec: 1000 }),
      sample('5a5a5a5a-5e4f-4a3b-9c2d-1e0f9a8b7c6d', 3, { cpuUsage: 0.9 }),
    ])
    const { stepMs, byNode } = await loadMetricsHistory([NODE_ID, OTHER_NODE], 15 * 60_000, 90, now)
    expect(stepMs).toBe(10_000)
    expect(byNode.get(NODE_ID)).toEqual([
      expect.objectContaining({ at: T0.toISOString(), cpuUsage: 0.3, activeWorkers: 2 }),
      expect.objectContaining({ at: at(10).toISOString(), cpuUsage: 0.6, activeWorkers: 4 }),
    ])
    expect(byNode.get(OTHER_NODE)).toEqual([expect.objectContaining({ at: T0.toISOString(), rxBytesPerSec: 1000, cpuUsage: null })])
    expect(nodeMetrics.filters[0]).toEqual({ nodeId: { $in: [NODE_ID, OTHER_NODE] }, at: { $gte: new Date(now - (now % 10_000) - 89 * 10_000) } })
  })

  it('answers getNodeMetrics with the window and turns the live interval on', async () => {
    const now = T0.getTime() + 20_000
    await nodeMetrics.insertOne(sample(NODE_ID, 1, { cpuUsage: 0.2 }))
    const settings = { nodeStatusIntervalMs: 10_000, nodeLiveStatusIntervalMs: 2000 }
    expect(statusIntervalInUse(settings, now)).toBe(10_000)
    const history = await nodeMetricsHistory(NODE_ID, '1h', now)
    expect(history).toEqual({ nodeId: NODE_ID, window: '1h', stepMs: 20_000, items: [expect.objectContaining({ at: T0.toISOString(), cpuUsage: 0.2 })] })
    expect(statusIntervalInUse(settings, now)).toBe(2000)
  })

  it('deletes the history of a node', async () => {
    await nodeMetrics.insertMany([sample(NODE_ID, 1), sample(NODE_ID, 2), sample(OTHER_NODE, 1)])
    expect(await deleteNodeMetricsHistory(NODE_ID)).toBe(2)
    expect(nodeMetrics.docs.map((doc) => doc.nodeId)).toEqual([OTHER_NODE])
  })
})

describe('the live interval', () => {
  const settings = { nodeStatusIntervalMs: 10_000, nodeLiveStatusIntervalMs: 2000 }
  const now = T0.getTime()

  it('applies for a minute after the last read of node metrics', () => {
    expect(statusIntervalInUse(settings, now)).toBe(10_000)
    markNodeMetricsWatched(now)
    expect(statusIntervalInUse(settings, now + LIVE_WATCH_MS - 1)).toBe(2000)
    expect(statusIntervalInUse(settings, now + LIVE_WATCH_MS)).toBe(10_000)
    markNodeMetricsWatched(now + 30_000)
    expect(statusIntervalInUse(settings, now + LIVE_WATCH_MS + 1000)).toBe(2000)
  })

  it('never lengthens the status interval and is off at 0', () => {
    markNodeMetricsWatched(now)
    expect(statusIntervalInUse({ nodeStatusIntervalMs: 1000, nodeLiveStatusIntervalMs: 2000 }, now)).toBe(1000)
    expect(statusIntervalInUse({ nodeStatusIntervalMs: 10_000, nodeLiveStatusIntervalMs: 0 }, now)).toBe(10_000)
    expect(statusIntervalInUse({ nodeStatusIntervalMs: 10_000 }, now)).toBe(10_000)
  })
})

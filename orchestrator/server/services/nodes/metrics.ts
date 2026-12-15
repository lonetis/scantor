import { randomUUID } from 'node:crypto'
import type { NodeMetricsWindow } from '#shared/schemas/nodes'
import type { NodeMetricsHistory, NodeMetricsPoint } from '#shared/types/nodes'
import type { NodeMetricsDoc, NodeMetricsSampleDoc } from '../../types/documents'
import type { Logger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { markNodeMetricsWatched } from './live'

// The node metrics history (docs/nodes.md §7.2, docs/data-model.md §4.25): every new sample a node sends with its
// status becomes one `nodeMetrics` document of the numbers the canvas and the metrics card chart, expired by a TTL
// index after SCANTOR_NODE_METRICS_RETENTION (0 keeps no history). Reads average the samples per time step in MongoDB,
// so a window returns a bounded number of points whatever the status interval was.

export const NODE_METRICS_WINDOW_MS: Record<NodeMetricsWindow, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
}
/** The most points getNodeMetrics returns per window. */
export const NODE_METRICS_MAX_POINTS = 180
/** The history of each node in getNodeOverview: the last 15 minutes in at most 90 points. */
export const OVERVIEW_HISTORY_WINDOW_MS = 15 * 60_000
export const OVERVIEW_HISTORY_POINTS = 90

/** The numbers of a history sample and of a point, in the order of NodeMetricsPoint. */
export const HISTORY_FIELDS = [
  'cpuUsage',
  'load1',
  'memoryUsedBytes',
  'memoryTotalBytes',
  'diskUsedBytes',
  'diskTotalBytes',
  'rxBytesPerSec',
  'txBytesPerSec',
  'workersCpuCores',
  'workersMemoryBytes',
  'activeWorkers',
] as const satisfies readonly (keyof NodeMetricsSampleDoc & keyof NodeMetricsPoint)[]
type HistoryField = (typeof HISTORY_FIELDS)[number]

/** Decimals a point keeps of an average (bytes and rates are whole numbers). */
const DECIMALS: Record<HistoryField, number> = {
  cpuUsage: 4,
  load1: 2,
  memoryUsedBytes: 0,
  memoryTotalBytes: 0,
  diskUsedBytes: 0,
  diskTotalBytes: 0,
  rxBytesPerSec: 0,
  txBytesPerSec: 0,
  workersCpuCores: 3,
  workersMemoryBytes: 0,
  activeWorkers: 2,
}

function difference(total: number | undefined, part: number | undefined): number | null {
  return total === undefined || part === undefined ? null : Math.max(0, total - part)
}

/**
 * The history document of one sample. Its time is the sample time on the master's clock (the daemon's time plus the
 * node's clock offset, never later than its arrival; the arrival when the daemon sent no time, as `at` then equals
 * `receivedAt` and is on the master's clock already), so windows and the TTL line up with the master; used memory is
 * total − available when the daemon did not send it, used disk is total − free.
 */
export function historySample(nodeId: string, metrics: NodeMetricsDoc, activeWorkers: number, clockOffsetMs: number): NodeMetricsSampleDoc {
  const receivedMs = metrics.receivedAt.getTime()
  const sampledMs = metrics.at.getTime()
  const at = new Date(sampledMs === receivedMs ? receivedMs : Math.min(receivedMs, sampledMs + clockOffsetMs))
  return {
    _id: randomUUID(),
    nodeId,
    at,
    cpuUsage: metrics.cpu?.usage ?? null,
    load1: metrics.load?.load1 ?? null,
    memoryTotalBytes: metrics.memory?.totalBytes ?? null,
    memoryUsedBytes: metrics.memory?.usedBytes ?? difference(metrics.memory?.totalBytes, metrics.memory?.availableBytes),
    diskTotalBytes: metrics.disk?.totalBytes ?? null,
    diskUsedBytes: difference(metrics.disk?.totalBytes, metrics.disk?.freeBytes),
    rxBytesPerSec: metrics.network?.rxBytesPerSec ?? null,
    txBytesPerSec: metrics.network?.txBytesPerSec ?? null,
    workersCpuCores: metrics.workers?.cpuCores ?? null,
    workersMemoryBytes: metrics.workers?.memoryBytes ?? null,
    activeWorkers,
  }
}

/** Whether a report carries a sample the node has not sent before (a status can repeat the latest one). */
export function isNewSample(previousAt: Date | null | undefined, at: Date): boolean {
  return !(previousAt instanceof Date) || at.getTime() > previousAt.getTime()
}

/** Stores one history sample; a failed insert is logged and never fails the status. */
export async function recordMetricsHistory(sample: NodeMetricsSampleDoc, log: Logger): Promise<void> {
  try {
    await useCollections().nodeMetrics.insertOne(sample)
  } catch (error) {
    log.warn('cannot store a node metrics sample', { nodeId: sample.nodeId, err: error })
  }
}

/** The time steps of a window: `stepMs` (whole seconds) and the start of the first of at most `maxPoints` steps. */
export function historyRange(windowMs: number, maxPoints: number, now: number): { from: Date; stepMs: number } {
  const stepMs = Math.max(1000, Math.ceil(windowMs / maxPoints / 1000) * 1000)
  const current = Math.floor(now / stepMs) * stepMs
  return { from: new Date(current - (maxPoints - 1) * stepMs), stepMs }
}

/** The aggregation of the history of some nodes since `from`: the average of every number per node and step. */
export function historyPipeline(nodeIds: string[], from: Date, stepMs: number): Record<string, unknown>[] {
  const averages = Object.fromEntries(HISTORY_FIELDS.map((field) => [field, { $avg: `$${field}` }]))
  return [
    { $match: { nodeId: { $in: nodeIds }, at: { $gte: from } } },
    { $group: { _id: { nodeId: '$nodeId', step: { $floor: { $divide: [{ $toLong: '$at' }, stepMs] } } }, ...averages } },
    { $sort: { '_id.nodeId': 1, '_id.step': 1 } },
  ]
}

export type HistoryRow = { _id: { nodeId: string; step: number } } & Partial<Record<HistoryField, number | null>>

function rounded(value: number | null | undefined, decimals: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

export function toMetricsPoint(row: HistoryRow, stepMs: number): NodeMetricsPoint {
  const point = { at: new Date(row._id.step * stepMs).toISOString() } as NodeMetricsPoint
  for (const field of HISTORY_FIELDS) point[field] = rounded(row[field], DECIMALS[field])
  return point
}

/** The history of every node of `nodeIds` over a window, oldest first, at most `maxPoints` points per node. */
export async function loadMetricsHistory(
  nodeIds: string[],
  windowMs: number,
  maxPoints: number,
  now = Date.now(),
): Promise<{ stepMs: number; byNode: Map<string, NodeMetricsPoint[]> }> {
  const { from, stepMs } = historyRange(windowMs, maxPoints, now)
  const byNode = new Map<string, NodeMetricsPoint[]>(nodeIds.map((id) => [id, []]))
  if (nodeIds.length === 0) return { stepMs, byNode }
  const rows = await useCollections()
    .nodeMetrics.aggregate<HistoryRow>(historyPipeline(nodeIds, from, stepMs))
    .toArray()
  for (const row of rows) byNode.get(row._id.nodeId)?.push(toMetricsPoint(row, stepMs))
  for (const points of byNode.values()) points.sort((a, b) => a.at.localeCompare(b.at))
  return { stepMs, byNode }
}

/** getNodeMetrics (docs/api.md §4.17): the history of one node; the read turns the live interval on. */
export async function nodeMetricsHistory(nodeId: string, window: NodeMetricsWindow, now = Date.now()): Promise<NodeMetricsHistory> {
  markNodeMetricsWatched(now)
  const { stepMs, byNode } = await loadMetricsHistory([nodeId], NODE_METRICS_WINDOW_MS[window], NODE_METRICS_MAX_POINTS, now)
  return { nodeId, window, stepMs, items: byNode.get(nodeId) ?? [] }
}

/** deleteNode: the node's history goes with it. */
export async function deleteNodeMetricsHistory(nodeId: string): Promise<number> {
  const result = await useCollections().nodeMetrics.deleteMany({ nodeId })
  return result.deletedCount
}

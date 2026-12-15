import type { NodeMetricsWindow } from '#shared/schemas/nodes'
import type { NodeMetrics, NodeMetricsHistory, NodeMetricsPoint } from '#shared/types/nodes'
import { stripEscapes } from './ansi'
import { formatByteRate, formatBytes, formatCores, formatCount, formatUsage, plural } from './format'
import {
  type MetricSeries,
  type UsageLevel,
  STATUS_TEXT_CLASS,
  diskUsedBytes,
  levelTone,
  memoryUsedBytes,
  ratioOf,
  sparklineMax,
  usageLevel,
} from './node-canvas'
import { type StatusColor, statusMeta } from './status'

// Node metrics outside the node canvas (docs/ui.md §5.15): the CPU and memory usage columns of the nodes table and the
// "Node metrics" card of the node page (a window of getNodeMetrics on a time grid, one chart per metric with its
// current value, its peak and an accessible name). Pure functions; the sparklines are drawn by MetricSparkline.vue.

/** The windows of the node page's metrics card, in the order of the select. */
export const NODE_METRICS_WINDOW_ITEMS: readonly { label: string; value: NodeMetricsWindow }[] = [
  { label: 'Last 15 minutes', value: '15m' },
  { label: 'Last hour', value: '1h' },
  { label: 'Last 6 hours', value: '6h' },
  { label: 'Last 24 hours', value: '24h' },
]

/** The window the node page opens with (getNodeMetrics' default). */
export const NODE_METRICS_DEFAULT_WINDOW: NodeMetricsWindow = '1h'

/** The length of each window (getNodeMetrics, docs/api.md §4.17). */
export const NODE_METRICS_WINDOW_MS: Readonly<Record<NodeMetricsWindow, number>> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
}

/** How often the node page reads a window (docs/ui.md §9): the short windows move quickly, the long ones slowly. */
export const NODE_METRICS_POLL_MS: Readonly<Record<NodeMetricsWindow, number>> = {
  '15m': 10_000,
  '1h': 10_000,
  '6h': 60_000,
  '24h': 60_000,
}

/** "the last hour": the window in the charts' accessible names. */
export function metricsWindowText(window: NodeMetricsWindow): string {
  return `the ${NODE_METRICS_WINDOW_ITEMS.find((item) => item.value === window)!.label.toLowerCase()}`
}

/** "−1 h": the left end of a chart's time axis. */
export function metricsWindowStart(window: NodeMetricsWindow): string {
  const minutes = NODE_METRICS_WINDOW_MS[window] / 60_000
  return minutes < 60 ? `−${minutes} min` : `−${minutes / 60} h`
}

/**
 * The points of a history on its time grid, oldest first: one slot per step of the window ending with the step of
 * `now`, null where the node sent no sample (getNodeMetrics leaves those steps out), so gaps stay gaps and the x axis is
 * time. Points outside the window are dropped.
 */
export function alignMetricsHistory(history: Pick<NodeMetricsHistory, 'window' | 'stepMs' | 'items'>, now: number): (NodeMetricsPoint | null)[] {
  const step = Math.max(1000, history.stepMs)
  const slots = Math.max(1, Math.ceil(NODE_METRICS_WINDOW_MS[history.window] / step))
  const first = Math.floor(now / step) * step - (slots - 1) * step
  const aligned: (NodeMetricsPoint | null)[] = new Array<NodeMetricsPoint | null>(slots).fill(null)
  for (const point of history.items) {
    const at = Date.parse(point.at)
    if (!Number.isFinite(at)) continue
    const index = Math.round((at - first) / step)
    if (index >= 0 && index < slots) aligned[index] = point
  }
  return aligned
}

// ── the nodes table ──────────────────────────────────────────────────────────

export interface UsageValue {
  /** "42.0 %", "–" without a value */
  text: string
  level: UsageLevel | null
  /** the facts behind the value (the cell's title), null without any */
  title: string | null
}

/** The CPU and memory usage of a node's latest node metrics (the table's columns). */
export function nodeUsage(metrics: NodeMetrics | null): { cpu: UsageValue; memory: UsageValue } {
  const cpu = metrics?.cpu?.usage ?? null
  const cpuFacts = [
    ...(metrics?.cpu?.cores !== undefined ? [formatCores(metrics.cpu.cores)] : []),
    ...(metrics?.load?.load1 !== undefined ? [`load ${metrics.load.load1.toFixed(2)}`] : []),
  ]
  const total = metrics?.memory?.totalBytes
  const used = memoryUsedBytes(metrics)
  const memory = ratioOf(used, total)
  return {
    cpu: { text: formatUsage(cpu), level: usageLevel(cpu), title: cpuFacts.length > 0 ? cpuFacts.join(' · ') : null },
    memory: {
      text: formatUsage(memory),
      level: usageLevel(memory),
      title: used !== null && total !== undefined ? `${formatBytes(used)} of ${formatBytes(total)}` : null,
    },
  }
}

/** The text class of a usage value: the level's color from high on (status kind `usage`), else the default. */
export function usageTextClass(level: UsageLevel | null): string {
  return level === 'high' || level === 'critical' ? STATUS_TEXT_CLASS[statusMeta('usage', level).color] : ''
}

// ── the node page ────────────────────────────────────────────────────────────

export type MetricChartKey = 'cpu' | 'load' | 'memory' | 'disk' | 'network' | 'activeWorkers' | 'workersCpu' | 'workersMemory'

export interface MetricChart {
  key: MetricChartKey
  label: string
  /** the current value, "–" when not measured */
  value: string
  level: UsageLevel | null
  /** the facts behind the value, null without any */
  detail: string | null
  /** the largest value of the window, null without any */
  peak: string | null
  series: MetricSeries[]
  /** what the lines of a chart with several mean, by their tone; empty with one line */
  legend: { tone: StatusColor; label: string }[]
  /** the top of the scale; null scales to the data */
  max: number | null
  /** the chart's accessible name, carrying the window and the current value */
  ariaLabel: string
}

/** The node's workers next to its node metrics: the active ones and its capacity (`nodeCapacity`). */
export interface ActiveWorkers {
  active: number
  capacity: number | null
}

type Slots = readonly (NodeMetricsPoint | null)[]

function valuesOf(slots: Slots, value: (point: NodeMetricsPoint) => number | null): (number | null)[] {
  return slots.map((point) => (point ? value(point) : null))
}

function largest(values: readonly (number | null)[]): number | null {
  let max: number | null = null
  for (const value of values) if (value !== null && Number.isFinite(value) && (max === null || value > max)) max = value
  return max
}

function peakText(values: readonly (number | null)[], format: (value: number) => string): string | null {
  const max = largest(values)
  return max === null ? null : `peak ${format(max)}`
}

function facts(parts: readonly (string | null | undefined | false)[]): string | null {
  const present = parts.filter((part): part is string => typeof part === 'string' && part !== '')
  return present.length > 0 ? present.join(' · ') : null
}

function share(label: string, ratio: number | undefined): string | null {
  return ratio === undefined ? null : `${label} ${formatUsage(ratio)}`
}

/**
 * The charts of the node page's "Node metrics" card: CPU, load, memory, disk, network, the active workers (with
 * `workers`), and the CPU and memory of the node's workers, each with its current value from the latest node metrics,
 * the facts behind it and the window's history (`slots` from alignMetricsHistory). None without node metrics.
 */
export function nodeMetricCharts(metrics: NodeMetrics | null, slots: Slots, window: NodeMetricsWindow, workers?: ActiveWorkers): MetricChart[] {
  if (!metrics) return []
  const over = `over ${metricsWindowText(window)}`
  const cores = metrics.cpu?.cores
  const charts: MetricChart[] = []

  const cpu = metrics.cpu?.usage ?? null
  const cpuLevel = usageLevel(cpu)
  const cpuValues = valuesOf(slots, (point) => point.cpuUsage)
  charts.push({
    key: 'cpu',
    label: 'CPU',
    value: formatUsage(cpu),
    level: cpuLevel,
    detail: facts([
      cores !== undefined && formatCores(cores),
      share('user', metrics.cpu?.user),
      share('system', metrics.cpu?.system),
      share('iowait', metrics.cpu?.iowait),
      metrics.cpu?.steal ? share('steal', metrics.cpu.steal) : null,
    ]),
    peak: peakText(cpuValues, formatUsage),
    series: [{ values: cpuValues, tone: levelTone(cpuLevel), area: true }],
    legend: [],
    max: 1,
    ariaLabel: `CPU usage ${over}, now ${formatUsage(cpu)}`,
  })

  const load1 = metrics.load?.load1
  const loadLevel = load1 !== undefined && cores ? usageLevel(load1 / cores) : null
  const loadValues = valuesOf(slots, (point) => point.load1)
  const loadText = load1 === undefined ? '–' : load1.toFixed(2)
  charts.push({
    key: 'load',
    label: 'Load',
    value: loadText,
    level: loadLevel,
    detail: facts([
      metrics.load?.load5 !== undefined && `5 min ${metrics.load.load5.toFixed(2)}`,
      metrics.load?.load15 !== undefined && `15 min ${metrics.load.load15.toFixed(2)}`,
      cores !== undefined && `on ${formatCores(cores)}`,
    ]),
    peak: peakText(loadValues, (value) => value.toFixed(2)),
    series: [{ values: loadValues, tone: levelTone(loadLevel), area: true }],
    legend: [],
    // The cores are the top of the scale, unless the load rose above them.
    max: cores ? Math.max(cores, sparklineMax([loadValues])) : null,
    ariaLabel: `Load average of 1 minute ${over}, now ${loadText}`,
  })

  const memoryTotal = metrics.memory?.totalBytes
  const memoryUsed = memoryUsedBytes(metrics)
  const memory = ratioOf(memoryUsed, memoryTotal)
  const memoryLevel = usageLevel(memory)
  const memoryValues = valuesOf(slots, (point) => ratioOf(point.memoryUsedBytes, point.memoryTotalBytes))
  const swapTotal = metrics.memory?.swapTotalBytes
  charts.push({
    key: 'memory',
    label: 'Memory',
    value: formatUsage(memory),
    level: memoryLevel,
    detail: facts([
      memoryUsed !== null && memoryTotal !== undefined && `${formatBytes(memoryUsed)} of ${formatBytes(memoryTotal)}`,
      swapTotal ? `swap ${formatBytes(metrics.memory?.swapUsedBytes ?? 0)} of ${formatBytes(swapTotal)}` : null,
    ]),
    peak: peakText(memoryValues, formatUsage),
    series: [{ values: memoryValues, tone: levelTone(memoryLevel), area: true }],
    legend: [],
    max: 1,
    ariaLabel: `Memory usage ${over}, now ${formatUsage(memory)}`,
  })

  const diskTotal = metrics.disk?.totalBytes
  const disk = ratioOf(diskUsedBytes(metrics), diskTotal)
  const diskLevel = usageLevel(disk)
  const diskValues = valuesOf(slots, (point) => ratioOf(point.diskUsedBytes, point.diskTotalBytes))
  const diskFree = metrics.disk?.availBytes ?? metrics.disk?.freeBytes
  charts.push({
    key: 'disk',
    label: 'Disk',
    value: formatUsage(disk),
    level: diskLevel,
    detail: facts([diskFree !== undefined && diskTotal !== undefined && `${formatBytes(diskFree)} free of ${formatBytes(diskTotal)}`]),
    peak: peakText(diskValues, formatUsage),
    series: [{ values: diskValues, tone: levelTone(diskLevel), area: true }],
    legend: [],
    max: 1,
    ariaLabel: `Disk usage ${over}, now ${formatUsage(disk)}`,
  })

  const network = metrics.network
  const rxValues = valuesOf(slots, (point) => point.rxBytesPerSec)
  const txValues = valuesOf(slots, (point) => point.txBytesPerSec)
  const rxPeak = largest(rxValues)
  const txPeak = largest(txValues)
  charts.push({
    key: 'network',
    label: 'Network',
    value: network ? `↓ ${formatByteRate(network.rxBytesPerSec)}` : '–',
    level: null,
    detail: network ? `↑ ${formatByteRate(network.txBytesPerSec)}` : 'not measured',
    peak: rxPeak === null && txPeak === null ? null : `peak ↓ ${formatByteRate(rxPeak)} · ↑ ${formatByteRate(txPeak)}`,
    series: [
      { values: rxValues, tone: 'primary', area: true },
      { values: txValues, tone: 'info', area: false },
    ],
    legend: [
      { tone: 'primary', label: 'received' },
      { tone: 'info', label: 'sent' },
    ],
    max: null,
    ariaLabel: network
      ? `Network traffic ${over}, now receiving ${formatByteRate(network.rxBytesPerSec)} and sending ${formatByteRate(network.txBytesPerSec)}`
      : `Network traffic ${over}, not measured now`,
  })

  if (workers) {
    const activeValues = valuesOf(slots, (point) => point.activeWorkers)
    charts.push({
      key: 'activeWorkers',
      label: 'Active workers',
      value: formatCount(workers.active),
      level: null,
      detail: workers.capacity === null ? null : `of ${formatCount(workers.capacity)} capacity`,
      peak: peakText(activeValues, (value) => formatCount(Math.round(value))),
      series: [{ values: activeValues, tone: 'primary', area: true }],
      legend: [],
      max: workers.capacity ? Math.max(workers.capacity, sparklineMax([activeValues])) : null,
      ariaLabel: `Active workers ${over}, now ${formatCount(workers.active)}`,
    })
  }

  const sampled = metrics.workers
  const workerCount = sampled?.count
  const workersCpuValues = valuesOf(slots, (point) => point.workersCpuCores)
  const workersCpu = sampled?.cpuCores
  charts.push({
    key: 'workersCpu',
    label: 'Workers CPU',
    value: formatCores(workersCpu),
    level: null,
    detail: facts([
      workerCount !== undefined && `${plural(workerCount, 'running worker')} sampled`,
      cores !== undefined && workersCpu !== undefined && `of ${formatCores(cores)}`,
    ]),
    peak: peakText(workersCpuValues, formatCores),
    series: [{ values: workersCpuValues, tone: 'primary', area: true }],
    legend: [],
    max: cores ? Math.max(cores, sparklineMax([workersCpuValues])) : null,
    ariaLabel: `CPU of the node's workers ${over}, now ${formatCores(workersCpu)}`,
  })

  const workersMemoryValues = valuesOf(slots, (point) => point.workersMemoryBytes)
  const workersMemory = sampled?.memoryBytes
  charts.push({
    key: 'workersMemory',
    label: 'Workers memory',
    value: formatBytes(workersMemory ?? null),
    level: null,
    detail: facts([
      memoryTotal !== undefined && workersMemory !== undefined && `of ${formatBytes(memoryTotal)}`,
      sampled?.rxBytesPerSec !== undefined && `↓ ${formatByteRate(sampled.rxBytesPerSec)} · ↑ ${formatByteRate(sampled.txBytesPerSec)}`,
    ]),
    peak: peakText(workersMemoryValues, (value) => formatBytes(value)),
    series: [{ values: workersMemoryValues, tone: 'primary', area: true }],
    legend: [],
    max: memoryTotal ? Math.max(memoryTotal, sparklineMax([workersMemoryValues])) : null,
    ariaLabel: `Memory of the node's workers ${over}, now ${formatBytes(workersMemory ?? null)}`,
  })
  return charts
}

export interface InterfaceRow {
  name: string
  default: boolean
  rx: string
  tx: string
}

/** The host's network interfaces with their rates (default-route interfaces first, as the daemon reports them). */
export function interfaceRows(metrics: NodeMetrics | null): InterfaceRow[] {
  return (metrics?.network?.interfaces ?? []).map((entry) => ({
    name: stripEscapes(entry.name),
    default: entry.default,
    rx: formatByteRate(entry.rxBytesPerSec),
    tx: formatByteRate(entry.txBytesPerSec),
  }))
}

/** "142 points · every 20 s": the resolution of a loaded window. */
export function metricsResolutionText(history: Pick<NodeMetricsHistory, 'stepMs' | 'items'>): string {
  const seconds = Math.round(history.stepMs / 1000)
  const step = seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 6) / 10} min`
  return `${formatCount(history.items.length)} ${history.items.length === 1 ? 'point' : 'points'}, one per ${step}`
}

import type {
  MasterService,
  NodeMetrics,
  NodeMetricsHelperState,
  NodeMetricsPoint,
  NodeOverview,
  NodeOverviewNode,
  NodeOverviewScan,
  NodeOverviewWorker,
  ScantorNode,
} from '#shared/types/nodes'
import type { NodeState, WorkerRole, WorkerState } from '#shared/utils/enums'
import { stripEscapes } from './ansi'
import { formatByteRate, formatBytes, formatCores, formatUsage, plural, shortId } from './format'
import { nodeCapacity, pendingReasonLabel } from './nodes'
import type { CanvasPosition } from './ui-prefs'
import { type StatusColor, statusMeta } from './status'

// The node canvas of /admin/nodes (docs/ui.md §5.15): the auto layout (the master on the left, sized to hold the
// built-in node card, the remote nodes in a grid on the right), the edges from the master to the remote nodes styled
// by node state, the cards' positions (stored ones over the auto layout), the workers of a node card grouped by scan
// under a cap, the metric tiles with their gauges and sparklines, and the texts and labels of the cards. Pure
// functions; NodeCanvas.vue turns them into vue-flow nodes and edges.

/** The vue-flow id of the master card; node ids are uuids, so it never collides. */
export const MASTER_CANVAS_ID = 'master'

/** Sizes and gaps of the canvas in canvas pixels; the cards use the same numbers. */
export const CANVAS_GEOMETRY = {
  /** width of a node card */
  cardWidth: 344,
  /** width of the master's information column */
  masterInfoWidth: 312,
  /** height of the master's header bar */
  masterHeaderHeight: 52,
  /** padding inside the master card */
  masterPadding: 16,
  /** gap between the master's information column and the built-in node card */
  masterGap: 16,
  /** horizontal distance between the master and the grid of remote nodes */
  gridOffset: 160,
  columnGap: 48,
  rowGap: 48,
  maxColumns: 4,
  /** heights used before vue-flow has measured a card */
  estimatedCardHeight: 460,
  estimatedMasterInfoHeight: 380,
} as const

/** Worker chips a node card shows at most; the rest is counted as "+N more". */
export const CANVAS_WORKER_CHIP_CAP = 60

export interface CanvasSize {
  width: number
  height: number
}

export interface CanvasLayoutInput {
  /** the built-in node, drawn inside the master card */
  builtInId: string | null
  /** the remote nodes in display order */
  remoteIds: readonly string[]
  /** the cards' measured sizes by id (`master` for the master); missing ones are estimated */
  sizes?: Readonly<Record<string, CanvasSize>>
}

export interface CanvasLayout {
  /** the width of the master card; its height follows its content */
  masterWidth: number
  /** the built-in node card's position relative to the master card, null without a built-in node */
  builtIn: CanvasPosition | null
  /** the top-level cards' positions: the master and every remote node */
  positions: Record<string, CanvasPosition>
}

/** The width of the master card: its information column plus, with a built-in node, room for that node's card. */
export function masterCardWidth(hasBuiltIn: boolean): number {
  const g = CANVAS_GEOMETRY
  return g.masterPadding * 2 + g.masterInfoWidth + (hasBuiltIn ? g.masterGap + g.cardWidth : 0)
}

/** The built-in node card's position inside the master card (to the right of the information column). */
export function builtInCardPosition(): CanvasPosition {
  const g = CANVAS_GEOMETRY
  return { x: g.masterPadding + g.masterInfoWidth + g.masterGap, y: g.masterHeaderHeight + g.masterPadding }
}

/**
 * The auto layout: the master at the origin, the remote nodes in a grid to its right with ⌈√n⌉ columns (at most
 * `maxColumns`), each row as high as its tallest card, the grid centred on the master's height when it is lower.
 */
export function canvasLayout(input: CanvasLayoutInput): CanvasLayout {
  const g = CANVAS_GEOMETRY
  const sizes = input.sizes ?? {}
  const hasBuiltIn = input.builtInId !== null
  const masterWidth = masterCardWidth(hasBuiltIn)
  const builtInHeight = input.builtInId === null ? 0 : (sizes[input.builtInId]?.height ?? g.estimatedCardHeight)
  const masterHeight = sizes[MASTER_CANVAS_ID]?.height ?? g.masterHeaderHeight + g.masterPadding * 2 + Math.max(g.estimatedMasterInfoHeight, builtInHeight)

  const positions: Record<string, CanvasPosition> = { [MASTER_CANVAS_ID]: { x: 0, y: 0 } }
  const count = input.remoteIds.length
  if (count > 0) {
    const columns = Math.min(g.maxColumns, Math.max(1, Math.ceil(Math.sqrt(count))))
    const rows: string[][] = []
    for (let index = 0; index < count; index += columns) rows.push(input.remoteIds.slice(index, index + columns))
    const rowHeights = rows.map((row) => Math.max(...row.map((id) => sizes[id]?.height ?? g.estimatedCardHeight)))
    const gridHeight = rowHeights.reduce((sum, height) => sum + height, 0) + g.rowGap * (rows.length - 1)
    let y = Math.round(Math.max(0, (masterHeight - gridHeight) / 2))
    rows.forEach((row, rowIndex) => {
      row.forEach((id, column) => {
        positions[id] = { x: masterWidth + g.gridOffset + column * (g.cardWidth + g.columnGap), y }
      })
      y += rowHeights[rowIndex]! + g.rowGap
    })
  }
  return { masterWidth, builtIn: hasBuiltIn ? builtInCardPosition() : null, positions }
}

export interface CanvasPlacementInput extends CanvasLayoutInput {
  /** the top-level cards without a position, in display order */
  missing: readonly string[]
  /** the top-level cards that keep their positions (stored, dragged or placed before) */
  positioned: Readonly<Record<string, CanvasPosition>>
}

interface CanvasRect {
  x: number
  y: number
  width: number
  height: number
}

/** Whether two cards overlap (cards that only touch do not). */
function rectsOverlap(a: CanvasRect, b: CanvasRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/**
 * Positions for the top-level cards that have none yet (a node added while the canvas is open, or since the positions
 * were stored), never on top of a positioned card: each card takes its slot of the auto layout when that slot is free,
 * else the first free slot of the auto layout's grid, row by row from the grid's top and on below its last row. A card
 * placed here counts as positioned for the next. Sizes not measured yet are estimated, as in the auto layout.
 */
export function placeCanvasCards(input: CanvasPlacementInput): Record<string, CanvasPosition> {
  const g = CANVAS_GEOMETRY
  const sizes = input.sizes ?? {}
  const layout = canvasLayout(input)
  const builtInHeight = input.builtInId === null ? 0 : (sizes[input.builtInId]?.height ?? g.estimatedCardHeight)
  const sizeOf = (id: string): CanvasSize =>
    sizes[id] ??
    (id === MASTER_CANVAS_ID
      ? { width: layout.masterWidth, height: g.masterHeaderHeight + g.masterPadding * 2 + Math.max(g.estimatedMasterInfoHeight, builtInHeight) }
      : { width: g.cardWidth, height: g.estimatedCardHeight })
  const taken: CanvasRect[] = Object.entries(input.positioned).map(([id, position]) => ({ ...position, ...sizeOf(id) }))
  const free = (rect: CanvasRect) => !taken.some((other) => rectsOverlap(rect, other))

  const gridX = layout.masterWidth + g.gridOffset
  const columns = Math.min(g.maxColumns, Math.max(1, Math.ceil(Math.sqrt(input.remoteIds.length))))
  const gridTop = input.remoteIds.reduce((top, id) => Math.min(top, layout.positions[id]?.y ?? top), Number.POSITIVE_INFINITY)

  /** The first free slot of the grid, row by row; every row below the lowest card is free, so the search ends there. */
  function gridSlot(size: CanvasSize): CanvasPosition {
    const top = Number.isFinite(gridTop) ? gridTop : 0
    const lowest = taken.reduce((bottom, rect) => Math.max(bottom, rect.y + rect.height), 0)
    for (let row = 0; ; row++) {
      const y = top + row * (size.height + g.rowGap)
      for (let column = 0; column < columns; column++) {
        const slot = { x: gridX + column * (g.cardWidth + g.columnGap), y }
        if (y >= lowest || free({ ...slot, ...size })) return slot
      }
    }
  }

  const result: Record<string, CanvasPosition> = {}
  for (const id of input.missing) {
    const size = sizeOf(id)
    const auto = layout.positions[id]
    const position = auto && free({ ...auto, ...size }) ? { x: auto.x, y: auto.y } : gridSlot(size)
    result[id] = position
    taken.push({ ...position, ...size })
  }
  return result
}

/** The position of every top-level card: the stored one where there is one, else the auto layout's. */
export function mergeCanvasPositions(
  ids: readonly string[],
  stored: Readonly<Record<string, CanvasPosition>>,
  auto: Readonly<Record<string, CanvasPosition>>,
): Record<string, CanvasPosition> {
  const result: Record<string, CanvasPosition> = {}
  for (const id of ids) {
    const position = Object.hasOwn(stored, id) ? stored[id] : Object.hasOwn(auto, id) ? auto[id] : undefined
    if (position) result[id] = { x: position.x, y: position.y }
  }
  return result
}

// ── status colors as classes ─────────────────────────────────────────────────

// Literal class names, so Tailwind generates them; the colors themselves come from utils/status.ts.
export const STATUS_TEXT_CLASS: Readonly<Record<StatusColor, string>> = {
  primary: 'text-primary',
  secondary: 'text-secondary',
  success: 'text-success',
  info: 'text-info',
  warning: 'text-warning',
  error: 'text-error',
  neutral: 'text-muted',
}

export const STATUS_BG_CLASS: Readonly<Record<StatusColor, string>> = {
  primary: 'bg-primary',
  secondary: 'bg-secondary',
  success: 'bg-success',
  info: 'bg-info',
  warning: 'bg-warning',
  error: 'bg-error',
  neutral: 'bg-(--ui-text-dimmed)',
}

/** The colors as CSS values for the inline styles of edge paths (custom properties work there, unlike in attributes). */
export const STATUS_CSS_COLOR: Readonly<Record<StatusColor, string>> = {
  primary: 'var(--ui-primary)',
  secondary: 'var(--ui-secondary)',
  success: 'var(--ui-success)',
  info: 'var(--ui-info)',
  warning: 'var(--ui-warning)',
  error: 'var(--ui-error)',
  neutral: 'var(--ui-border-accented)',
}

// ── edges ────────────────────────────────────────────────────────────────────

export interface CanvasEdgeStyle {
  color: StatusColor
  dashed: boolean
  /** moving dashes: an online node with running workers */
  animated: boolean
  /** thin and faded: a pending or revoked node */
  muted: boolean
}

/** The edge of a remote node by its state: solid (animated while workers run) online, dashed offline, muted otherwise. */
export function canvasEdgeStyle(state: NodeState, busy: boolean): CanvasEdgeStyle {
  const color = statusMeta('node', state).color
  if (state === 'online') return { color, dashed: false, animated: busy, muted: false }
  if (state === 'offline') return { color, dashed: true, animated: false, muted: false }
  return { color, dashed: true, animated: false, muted: true }
}

/** The inline style of an edge path. */
export function canvasEdgeCss(style: CanvasEdgeStyle): Record<string, string | number> {
  const css: Record<string, string | number> = { stroke: STATUS_CSS_COLOR[style.color], strokeWidth: style.muted ? 1 : 1.5 }
  if (style.dashed) css.strokeDasharray = '6 5'
  if (style.muted) css.opacity = 0.6
  return css
}

/** The host network rate of an online node ("↓ 1.5 MiB/s · ↑ 200 KiB/s"), the label of its edge; null without one. */
export function canvasEdgeLabel(node: Pick<ScantorNode, 'state' | 'metrics'>): string | null {
  const network = node.metrics?.network
  if (node.state !== 'online' || !network) return null
  if (network.rxBytesPerSec === undefined && network.txBytesPerSec === undefined) return null
  return `↓ ${formatByteRate(network.rxBytesPerSec)} · ↑ ${formatByteRate(network.txBytesPerSec)}`
}

/** The accessible name of an edge: the node it leads to, its state and its network rate. */
export function canvasEdgeAriaLabel(node: Pick<ScantorNode, 'name' | 'state' | 'metrics'>): string {
  const network = node.state === 'online' ? node.metrics?.network : undefined
  const rate = network ? `, receives ${formatByteRate(network.rxBytesPerSec)}, sends ${formatByteRate(network.txBytesPerSec)}` : ''
  return `Master to node ${stripEscapes(node.name)}: ${node.state}${rate}`
}

export interface CanvasEdge {
  id: string
  source: string
  target: string
  label: string | undefined
  ariaLabel: string
  animated: boolean
  style: Record<string, string | number>
}

/** Edges carry their network rate as a label up to this many remote nodes; above, the labels would pile up at the master. */
export const CANVAS_EDGE_LABELS_UP_TO = 6

/** An edge from the master to every remote node (the built-in node sits inside the master card). */
export function canvasEdges(nodes: readonly NodeOverviewNode[]): CanvasEdge[] {
  const remote = nodes.filter((entry) => !entry.node.builtIn)
  const labelled = remote.length <= CANVAS_EDGE_LABELS_UP_TO
  return remote.map((entry) => {
    const busy = entry.workers.some((worker) => worker.state === 'running')
    const style = canvasEdgeStyle(entry.node.state, busy)
    return {
      id: `edge-${entry.node.id}`,
      source: MASTER_CANVAS_ID,
      target: entry.node.id,
      label: (labelled ? canvasEdgeLabel(entry.node) : null) ?? undefined,
      ariaLabel: canvasEdgeAriaLabel(entry.node),
      animated: style.animated,
      style: canvasEdgeCss(style),
    }
  })
}

// ── labels ───────────────────────────────────────────────────────────────────

/** The accessible name of a node card: name, state, cordon and workers. */
export function canvasNodeLabel(node: ScantorNode): string {
  const capacity = nodeCapacity(node)
  const parts = [node.state, ...(node.cordoned ? ['cordoned'] : []), `${node.activeWorkers} of ${capacity ?? 'unknown'} workers`]
  return `Node ${stripEscapes(node.name)}${node.builtIn ? ' (built-in)' : ''}: ${parts.join(', ')}`
}

/** The accessible name of the master card. */
export function masterCanvasLabel(master: NodeOverview['master']): string {
  return `Master: health ${master.health.status}, version ${stripEscapes(master.version)}`
}

/** A scan's name for display, or its short id when it has none. */
export function canvasScanName(id: string, name: string | null): string {
  return name ? stripEscapes(name) : shortId(id)
}

// ── workers ──────────────────────────────────────────────────────────────────

export interface WorkerChip {
  id: string
  role: WorkerRole
  state: WorkerState
  color: StatusColor
  /** the tooltip, one fact per line */
  lines: string[]
  /** the accessible name */
  label: string
}

export interface WorkerGroup {
  scanId: string
  scanName: string
  scan: NodeOverviewScan | null
  chips: WorkerChip[]
  /** the group's listed workers beyond the cap */
  hidden: number
  /** "3 runners + scheduler", from the scan's counts on the node or the listed workers */
  summary: string
  /** "allocated 3 · limit 4", null without a node allocation or scan node limit */
  allocation: string | null
}

export interface WorkerGroups {
  groups: WorkerGroup[]
  /** workers not drawn: beyond the cap, and active workers the overview did not list */
  more: number
}

/** The node allocation and scan node limit of a scan on the node. */
export function canvasAllocationText(allocation: NodeOverviewScan['allocation']): string | null {
  if (!allocation) return null
  const parts: string[] = []
  if (allocation.workers !== null) parts.push(`allocated ${allocation.workers}`)
  if (allocation.maxWorkers !== null) parts.push(`limit ${allocation.maxWorkers}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

function workerChip(worker: NodeOverviewWorker, scanName: string): WorkerChip {
  const processes = `${worker.processes.running ?? 0} of ${worker.processes.desired} processes running`
  const usage: string[] = []
  if (worker.metrics?.cpuCores !== undefined) usage.push(`CPU ${formatCores(worker.metrics.cpuCores)}`)
  if (worker.metrics?.memoryBytes !== undefined) {
    const limit = worker.metrics.memoryLimitBytes ? ` of ${formatBytes(worker.metrics.memoryLimitBytes)}` : ''
    usage.push(`memory ${formatBytes(worker.metrics.memoryBytes)}${limit}`)
  }
  return {
    id: worker.id,
    role: worker.role,
    state: worker.state,
    color: statusMeta('worker', worker.state).color,
    lines: [`Scan ${scanName}`, `${worker.role} · ${worker.state}`, processes, ...usage.map((text) => text[0]!.toUpperCase() + text.slice(1))],
    label: [`Worker ${shortId(worker.id)} of scan ${scanName}: ${worker.role}, ${worker.state}`, processes, ...usage].join(', '),
  }
}

function groupSummary(scan: NodeOverviewScan | null, workers: readonly NodeOverviewWorker[]): string {
  const runners = scan ? scan.runners : workers.filter((worker) => worker.role === 'runner').length
  const schedulers = scan ? scan.schedulers : workers.filter((worker) => worker.role === 'scheduler').length
  const parts = [plural(runners, 'runner')]
  if (schedulers > 0) parts.push(schedulers === 1 ? 'scheduler' : plural(schedulers, 'scheduler'))
  return parts.join(' + ')
}

/**
 * The workers of a node card by scan: one group per scan on the node (also a scan with only a node allocation there),
 * ordered by scan name, runners and schedulers as the overview lists them. At most `cap` chips are drawn over all
 * groups; the rest of each group is its `hidden` count.
 */
export function canvasWorkerGroups(entry: Pick<NodeOverviewNode, 'workers' | 'scans' | 'workersOmitted'>, cap: number = CANVAS_WORKER_CHIP_CAP): WorkerGroups {
  const byScan = new Map<string, { scan: NodeOverviewScan | null; workers: NodeOverviewWorker[] }>()
  for (const scan of entry.scans) byScan.set(scan.id, { scan, workers: [] })
  for (const worker of entry.workers) {
    const group = byScan.get(worker.scanId) ?? { scan: null, workers: [] }
    group.workers.push(worker)
    byScan.set(worker.scanId, group)
  }
  const ordered = [...byScan.entries()]
    .map(([scanId, group]) => ({ scanId, scanName: canvasScanName(scanId, group.scan?.name ?? null), ...group }))
    .sort((a, b) => a.scanName.localeCompare(b.scanName) || a.scanId.localeCompare(b.scanId))
  let budget = Math.max(0, cap)
  let more = Math.max(0, entry.workersOmitted)
  const groups = ordered.map((group): WorkerGroup => {
    const shown = group.workers.slice(0, budget)
    budget -= shown.length
    const hidden = group.workers.length - shown.length
    more += hidden
    return {
      scanId: group.scanId,
      scanName: group.scanName,
      scan: group.scan,
      chips: shown.map((worker) => workerChip(worker, group.scanName)),
      hidden,
      summary: groupSummary(group.scan, group.workers),
      allocation: canvasAllocationText(group.scan?.allocation ?? null),
    }
  })
  return { groups, more }
}

// ── metrics ──────────────────────────────────────────────────────────────────

export type UsageLevel = 'normal' | 'high' | 'critical'

/** Usage from 75 % is high, from 90 % critical. */
export function usageLevel(ratio: number | null | undefined): UsageLevel | null {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return null
  if (ratio >= 0.9) return 'critical'
  if (ratio >= 0.75) return 'high'
  return 'normal'
}

export interface MetricSeries {
  values: (number | null)[]
  tone: StatusColor
  /** fill the area below the line */
  area: boolean
}

export type MetricKey = 'cpu' | 'memory' | 'disk' | 'network'

export interface MetricTile {
  key: MetricKey
  label: string
  /** the current value */
  value: string
  /** a second line of facts, null without any */
  detail: string | null
  /** the gauge (0…1), null for a rate or an unknown value */
  ratio: number | null
  level: UsageLevel | null
  series: MetricSeries[]
  /** the top of the sparkline's scale; null scales to the data */
  max: number | null
  /** the sparkline's accessible name, carrying the current value */
  ariaLabel: string
}

/** used / total within [0, 1]; null when either is unknown or the total is 0. */
export function ratioOf(used: number | null | undefined, total: number | null | undefined): number | null {
  if (used === null || used === undefined || !total || !Number.isFinite(used) || !Number.isFinite(total)) return null
  return Math.min(1, Math.max(0, used / total))
}

function difference(total: number | undefined, part: number | undefined): number | null {
  return total === undefined || part === undefined ? null : Math.max(0, total - part)
}

/** The used memory of a sample: `usedBytes`, else total − available; null when not measured. */
export function memoryUsedBytes(metrics: Pick<NodeMetrics, 'memory'> | null): number | null {
  return metrics?.memory?.usedBytes ?? difference(metrics?.memory?.totalBytes, metrics?.memory?.availableBytes)
}

/** The used space of Docker's storage filesystem: total − free; null when not measured. */
export function diskUsedBytes(metrics: Pick<NodeMetrics, 'disk'> | null): number | null {
  return difference(metrics?.disk?.totalBytes, metrics?.disk?.freeBytes)
}

/** The tone of a usage level's line and value (status kind `usage`); neutral without a level. */
export function levelTone(level: UsageLevel | null): StatusColor {
  return level ? statusMeta('usage', level).color : 'neutral'
}

const HISTORY_TEXT = 'over the last 15 minutes'

/** The CPU, memory, disk and network tiles of a node card from its latest metrics and their history; none without metrics. */
export function nodeMetricTiles(metrics: NodeMetrics | null, history: readonly NodeMetricsPoint[]): MetricTile[] {
  if (!metrics) return []
  const tiles: MetricTile[] = []

  const cpuRatio = metrics.cpu?.usage ?? null
  const cpuLevel = usageLevel(cpuRatio)
  const cpuValue = formatUsage(cpuRatio)
  const cpuDetail = [
    ...(metrics.cpu?.cores !== undefined ? [formatCores(metrics.cpu.cores)] : []),
    ...(metrics.load?.load1 !== undefined ? [`load ${metrics.load.load1.toFixed(2)}`] : []),
  ]
  tiles.push({
    key: 'cpu',
    label: 'CPU',
    value: cpuValue,
    detail: cpuDetail.length > 0 ? cpuDetail.join(' · ') : null,
    ratio: cpuRatio,
    level: cpuLevel,
    series: [{ values: history.map((point) => point.cpuUsage), tone: levelTone(cpuLevel), area: true }],
    max: 1,
    ariaLabel: `CPU usage ${HISTORY_TEXT}, now ${cpuValue}`,
  })

  const memoryTotal = metrics.memory?.totalBytes
  const memoryUsed = memoryUsedBytes(metrics)
  const memoryRatio = ratioOf(memoryUsed, memoryTotal)
  const memoryLevel = usageLevel(memoryRatio)
  const memoryValue = formatUsage(memoryRatio)
  tiles.push({
    key: 'memory',
    label: 'Memory',
    value: memoryValue,
    detail: memoryUsed !== null && memoryTotal !== undefined ? `${formatBytes(memoryUsed)} of ${formatBytes(memoryTotal)}` : null,
    ratio: memoryRatio,
    level: memoryLevel,
    series: [{ values: history.map((point) => ratioOf(point.memoryUsedBytes, point.memoryTotalBytes)), tone: levelTone(memoryLevel), area: true }],
    max: 1,
    ariaLabel: `Memory usage ${HISTORY_TEXT}, now ${memoryValue}`,
  })

  const diskTotal = metrics.disk?.totalBytes
  const diskRatio = ratioOf(diskUsedBytes(metrics), diskTotal)
  const diskLevel = usageLevel(diskRatio)
  const diskValue = formatUsage(diskRatio)
  const diskFree = metrics.disk?.availBytes ?? metrics.disk?.freeBytes
  tiles.push({
    key: 'disk',
    label: 'Disk',
    value: diskValue,
    detail: diskFree !== undefined && diskTotal !== undefined ? `${formatBytes(diskFree)} free of ${formatBytes(diskTotal)}` : null,
    ratio: diskRatio,
    level: diskLevel,
    series: [{ values: history.map((point) => ratioOf(point.diskUsedBytes, point.diskTotalBytes)), tone: levelTone(diskLevel), area: true }],
    max: 1,
    ariaLabel: `Disk usage ${HISTORY_TEXT}, now ${diskValue}`,
  })

  const network = metrics.network
  const rx = network?.rxBytesPerSec
  const tx = network?.txBytesPerSec
  tiles.push({
    key: 'network',
    label: 'Network',
    value: network ? `↓ ${formatByteRate(rx)}` : '–',
    detail: network ? `↑ ${formatByteRate(tx)}` : 'not measured',
    ratio: null,
    level: null,
    series: network
      ? [
          { values: history.map((point) => point.rxBytesPerSec), tone: 'primary', area: true },
          { values: history.map((point) => point.txBytesPerSec), tone: 'info', area: false },
        ]
      : [],
    max: null,
    ariaLabel: network
      ? `Network traffic ${HISTORY_TEXT}, now receiving ${formatByteRate(rx)} and sending ${formatByteRate(tx)}`
      : 'Network traffic not measured',
  })
  return tiles
}

/** What the node's worker containers use together ("Workers use 1.5 cores · 2.1 GiB"), null when not measured. */
export function workerUsageText(metrics: NodeMetrics | null): string | null {
  const workers = metrics?.workers
  if (!workers || (workers.cpuCores === undefined && workers.memoryBytes === undefined)) return null
  const parts = [
    ...(workers.cpuCores !== undefined ? [formatCores(workers.cpuCores)] : []),
    ...(workers.memoryBytes !== undefined ? [formatBytes(workers.memoryBytes)] : []),
  ]
  return `Workers use ${parts.join(' · ')}`
}

/** The fixed error codes of the metrics helper as readable text (docs/nodes.md §6.13). */
const HELPER_ERROR_TEXT: Readonly<Record<string, string>> = {
  noImage: 'the daemon could not find its own image to run it',
  createFailed: 'its container could not be created',
  startFailed: 'its container did not start',
  exited: 'it exited',
  stale: 'it stopped sampling',
  unreadable: 'its samples cannot be read',
}

export interface MetricsHelperHint {
  state: NodeMetricsHelperState
  text: string
}

/** Why a node's card lacks network metrics (its metrics helper is not ready), or null. */
export function metricsHelperHint(metrics: NodeMetrics | null): MetricsHelperHint | null {
  const helper = metrics?.helper
  if (!helper || helper.state === 'ready') return null
  if (helper.state === 'starting') return { state: helper.state, text: 'Metrics helper starting: network metrics follow shortly' }
  if (helper.state === 'disabled') return { state: helper.state, text: 'Metrics helper disabled (SCANTOR_NODE_METRICS_HELPER): no network metrics' }
  const reason = helper.error ? (Object.hasOwn(HELPER_ERROR_TEXT, helper.error) ? HELPER_ERROR_TEXT[helper.error] : stripEscapes(helper.error)) : null
  return { state: helper.state, text: reason ? `Metrics helper failed: ${reason}` : 'Metrics helper failed: no network metrics' }
}

// ── sparklines ───────────────────────────────────────────────────────────────

/** The sparkline's drawing box; the SVG stretches it to the tile (the stroke does not scale). */
export const SPARKLINE_WIDTH = 120
export const SPARKLINE_HEIGHT = 28
const SPARKLINE_PADDING = 1.5

export interface SparklineShape {
  /** `points` of each line segment (a gap in the data starts a new one) */
  lines: string[]
  /** `points` of the area below each segment */
  areas: string[]
}

function coordinate(value: number): string {
  return String(Math.round(value * 100) / 100)
}

/** The top of a shared scale for several series: their largest value, 1 when there is none or all are 0. */
export function sparklineMax(series: readonly (readonly (number | null)[])[]): number {
  let max = 0
  for (const values of series) for (const value of values) if (value !== null && Number.isFinite(value) && value > max) max = value
  return max > 0 ? max : 1
}

/** The polylines of a series from 0 to `max` (values are clamped), spread over the width; null values leave gaps. */
export function sparklineShape(
  values: readonly (number | null)[],
  max: number,
  width: number = SPARKLINE_WIDTH,
  height: number = SPARKLINE_HEIGHT,
): SparklineShape {
  const count = values.length
  const top = SPARKLINE_PADDING
  const bottom = height - SPARKLINE_PADDING
  const scale = max > 0 ? max : 1
  const xOf = (index: number): number => (count <= 1 ? width / 2 : (index / (count - 1)) * width)
  const yOf = (value: number): number => bottom - Math.min(1, Math.max(0, value / scale)) * (bottom - top)
  const segments: [number, number][][] = []
  let current: [number, number][] = []
  values.forEach((value, index) => {
    if (value === null || !Number.isFinite(value)) {
      if (current.length > 0) segments.push(current)
      current = []
      return
    }
    current.push([xOf(index), yOf(value)])
  })
  if (current.length > 0) segments.push(current)
  const shape: SparklineShape = { lines: [], areas: [] }
  for (const segment of segments) {
    // A lone point becomes a short dash, so it stays visible.
    const points: [number, number][] =
      segment.length === 1
        ? [
            [Math.max(0, segment[0]![0] - 1), segment[0]![1]],
            [Math.min(width, segment[0]![0] + 1), segment[0]![1]],
          ]
        : segment
    const text = points.map(([x, y]) => `${coordinate(x)},${coordinate(y)}`).join(' ')
    shape.lines.push(text)
    shape.areas.push(`${text} ${coordinate(points.at(-1)![0])},${coordinate(height)} ${coordinate(points[0]![0])},${coordinate(height)}`)
  }
  return shape
}

// ── master ───────────────────────────────────────────────────────────────────

/** "Nodes report every 2s": the status interval the nodes use now (the live interval while node metrics are watched). */
export function statusIntervalText(ms: number): string {
  const seconds = Math.round(ms / 100) / 10
  return `Nodes report every ${seconds}s`
}

/** The health components of the master in display order. */
export const MASTER_HEALTH_COMPONENTS = ['mongo', 'rabbitmq', 's3', 'registry'] as const

/** A compose service's display state (status kind `masterService`): Docker's health while it runs with a healthcheck, else its container state. */
export function masterServiceState(service: Pick<MasterService, 'state' | 'health'>): string {
  return service.state === 'running' && service.health ? service.health : service.state
}

export interface PendingScanRow {
  id: string
  name: string
  workers: number
  /** the reasons by count, largest first */
  reasons: { reason: string; label: string; count: number }[]
}

/** The scans whose workers wait for placement, most waiting workers first. */
export function pendingScanRows(pending: NodeOverview['pending']): PendingScanRow[] {
  return pending.scans
    .map((scan) => ({
      id: scan.id,
      name: canvasScanName(scan.id, scan.name),
      workers: scan.workers,
      reasons: Object.entries(scan.reasons)
        .filter((pair): pair is [string, number] => typeof pair[1] === 'number' && pair[1] > 0)
        .map(([reason, count]) => ({ reason, label: pendingReasonLabel(reason), count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    }))
    .sort((a, b) => b.workers - a.workers || a.name.localeCompare(b.name))
}

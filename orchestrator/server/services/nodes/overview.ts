import type { Filter } from 'mongodb'
import type { Health } from '#shared/types/instance'
import type {
  MasterService,
  Node,
  NodeMetricsPoint,
  NodeOverview,
  NodeOverviewNode,
  NodeOverviewPendingScan,
  NodeOverviewScan,
  NodeOverviewWorker,
  WorkerMetrics,
} from '#shared/types/nodes'
import {
  ACTIVE_SCAN_STATES,
  ACTIVE_WORKER_STATES,
  PENDING_REASONS,
  type PendingReason,
  type ScanState,
  type WorkerRole,
  type WorkerState,
} from '#shared/utils/enums'
import type { NodeDoc, ScanDoc, WorkerDoc } from '../../types/documents'
import { checkHealth } from '../../utils/health'
import { useCollections } from '../../utils/mongo'
import { isoDateOrNull } from '../../utils/serialize'
import { scantorVersion } from '../../utils/version'
import { markNodeMetricsWatched, type StatusIntervalSettings, statusIntervalInUse } from './live'
import { toApiNode } from './mappers'
import { masterServices } from './master-services'
import { loadMetricsHistory, OVERVIEW_HISTORY_POINTS, OVERVIEW_HISTORY_WINDOW_MS } from './metrics'
import { getWorkerMetrics } from './worker-metrics'

// getNodeOverview (docs/api.md §4.17): the one read the node canvas polls. The master (version, health, its compose
// services), every node with its daemon configuration, latest metrics and last 15 minutes of history, its active
// workers with their latest usage, the scans on it with their node allocations, and the workers of active scans that
// wait for placement. Every node's workers come from the `{nodeId, state}` index; scans are read by id. Serving it
// turns the live interval on.

/** Active workers listed per node; the rest is counted in `workersOmitted`. */
export const OVERVIEW_WORKERS_PER_NODE = 200

/** States in which a worker holds its place on a node (active without draining). */
const PLACED_STATES: readonly WorkerState[] = ACTIVE_WORKER_STATES.filter((state) => state !== 'draining')

export type OverviewWorkerDoc = Pick<WorkerDoc, '_id' | 'nodeId' | 'scanId' | 'role' | 'state' | 'processes' | 'startedAt' | 'createdAt'>

/** A scan as the overview reads it; `nodeAllocations` (docs/nodes.md §12.9) is absent on scans without any. */
export type OverviewScanDoc = Pick<ScanDoc, '_id' | 'name' | 'state' | 'nodeAllocations'> & {
  settings?: { workers?: number }
}

/** Active workers per node, scan, role and state. */
export interface WorkerCountRow {
  _id: { nodeId: string; scanId: string; role: WorkerRole; state: WorkerState }
  n: number
}

/** Pending workers per scan and pending reason (absent before the first placement pass). */
export interface PendingRow {
  _id: { scanId: string; reason?: string | null }
  n: number
}

export interface OverviewInput {
  now: Date
  statusIntervalMs: number
  health: Health
  services: MasterService[] | null
  /** in the order of the overview: the built-in node first, then by name */
  nodes: NodeDoc[]
  history: Map<string, NodeMetricsPoint[]>
  /** the listed active workers of each node, in their order */
  workers: Map<string, OverviewWorkerDoc[]>
  workerCounts: WorkerCountRow[]
  scans: OverviewScanDoc[]
  pending: PendingRow[]
  workerMetrics: (workerId: string, nodeId: string) => WorkerMetrics | null
}

function toOverviewWorker(doc: OverviewWorkerDoc, metrics: WorkerMetrics | null): NodeOverviewWorker {
  return {
    id: doc._id,
    scanId: doc.scanId,
    role: doc.role,
    state: doc.state,
    processes: { desired: doc.processes.desired, assigned: doc.processes.assigned, running: doc.processes.running ?? null },
    startedAt: isoDateOrNull(doc.startedAt),
    metrics,
  }
}

function isActiveScan(scan: OverviewScanDoc): boolean {
  return (ACTIVE_SCAN_STATES as readonly ScanState[]).includes(scan.state)
}

function allocationOf(scan: OverviewScanDoc, nodeId: string): NodeOverviewScan['allocation'] {
  const entry = scan.nodeAllocations?.find((allocation) => allocation.nodeId === nodeId)
  return entry ? { workers: entry.workers ?? null, maxWorkers: entry.maxWorkers ?? null } : null
}

/** The scans of one node: those with an active worker on it and the active ones with a node allocation for it. */
function nodeScans(nodeId: string, counts: WorkerCountRow[], scans: OverviewScanDoc[], byId: Map<string, OverviewScanDoc>): NodeOverviewScan[] {
  const tally = new Map<string, { runners: number; schedulers: number }>()
  for (const row of counts) {
    if (row._id.nodeId !== nodeId) continue
    const entry = tally.get(row._id.scanId) ?? { runners: 0, schedulers: 0 }
    if (PLACED_STATES.includes(row._id.state)) {
      if (row._id.role === 'runner') entry.runners += row.n
      else entry.schedulers += row.n
    }
    tally.set(row._id.scanId, entry)
  }
  for (const scan of scans) {
    if (!tally.has(scan._id) && isActiveScan(scan) && allocationOf(scan, nodeId)) tally.set(scan._id, { runners: 0, schedulers: 0 })
  }
  const result: NodeOverviewScan[] = []
  for (const [scanId, { runners, schedulers }] of tally) {
    const scan = byId.get(scanId)
    if (!scan) continue
    result.push({
      id: scan._id,
      name: scan.name ?? null,
      state: scan.state,
      workers: scan.settings?.workers ?? 0,
      runners,
      schedulers,
      allocation: allocationOf(scan, nodeId),
    })
  }
  return result.sort((a, b) => a.id.localeCompare(b.id))
}

/** The workers of active scans that wait for placement, per scan (most first) with their pending reasons. */
function pendingScans(rows: PendingRow[], byId: Map<string, OverviewScanDoc>): NodeOverview['pending'] {
  const perScan = new Map<string, NodeOverviewPendingScan>()
  for (const row of rows) {
    const scan = byId.get(row._id.scanId)
    if (!scan || !isActiveScan(scan)) continue
    let entry = perScan.get(scan._id)
    if (!entry) {
      entry = { id: scan._id, name: scan.name ?? null, workers: 0, reasons: {} }
      perScan.set(scan._id, entry)
    }
    entry.workers += row.n
    const reason = row._id.reason
    if (reason && (PENDING_REASONS as readonly string[]).includes(reason)) {
      entry.reasons[reason as PendingReason] = (entry.reasons[reason as PendingReason] ?? 0) + row.n
    }
  }
  const scans = [...perScan.values()].sort((a, b) => b.workers - a.workers || a.id.localeCompare(b.id))
  return { workers: scans.reduce((sum, scan) => sum + scan.workers, 0), scans }
}

/** Assembles the overview from what getNodeOverview read (pure). */
export function assembleNodeOverview(input: OverviewInput): NodeOverview {
  const byId = new Map(input.scans.map((scan) => [scan._id, scan]))
  const activeCounts = new Map<string, number>()
  for (const row of input.workerCounts) activeCounts.set(row._id.nodeId, (activeCounts.get(row._id.nodeId) ?? 0) + row.n)
  const nodes: NodeOverviewNode[] = input.nodes.map((doc) => {
    const node: Node = toApiNode(doc, activeCounts.get(doc._id) ?? 0, { daemonConfig: true })
    const workers = (input.workers.get(doc._id) ?? []).map((worker) => toOverviewWorker(worker, input.workerMetrics(worker._id, doc._id)))
    return {
      node,
      history: input.history.get(doc._id) ?? [],
      workers,
      workersOmitted: Math.max(0, node.activeWorkers - workers.length),
      scans: nodeScans(doc._id, input.workerCounts, input.scans, byId),
    }
  })
  return {
    generatedAt: input.now.toISOString(),
    statusIntervalMs: input.statusIntervalMs,
    master: {
      version: scantorVersion,
      health: input.health,
      services: input.services,
      builtInNodeId: input.nodes.find((node) => node.builtIn)?._id ?? null,
    },
    nodes,
    pending: pendingScans(input.pending, byId),
  }
}

const WORKER_PROJECTION = { _id: 1, nodeId: 1, scanId: 1, role: 1, state: 1, processes: 1, startedAt: 1, createdAt: 1 } as const

async function loadNodeWorkers(nodeIds: string[]): Promise<Map<string, OverviewWorkerDoc[]>> {
  const { workers } = useCollections()
  const lists = await Promise.all(
    nodeIds.map((nodeId) =>
      workers
        .find<OverviewWorkerDoc>({ nodeId, state: { $in: [...ACTIVE_WORKER_STATES] } }, { projection: WORKER_PROJECTION })
        .sort({ scanId: 1, role: 1, createdAt: 1, _id: 1 })
        .limit(OVERVIEW_WORKERS_PER_NODE)
        .toArray(),
    ),
  )
  return new Map(nodeIds.map((nodeId, index) => [nodeId, lists[index]!]))
}

async function loadScans(scanIds: string[], nodeIds: string[]): Promise<OverviewScanDoc[]> {
  const clauses: Filter<ScanDoc>[] = []
  if (scanIds.length > 0) clauses.push({ _id: { $in: scanIds } })
  // node allocations of active scans (the multikey index on nodeAllocations.nodeId serves it)
  if (nodeIds.length > 0) clauses.push({ nodeAllocations: { $elemMatch: { nodeId: { $in: nodeIds } } }, state: { $in: [...ACTIVE_SCAN_STATES] } })
  if (clauses.length === 0) return []
  return useCollections()
    .scans.find<OverviewScanDoc>({ $or: clauses }, { projection: { _id: 1, name: 1, state: 1, 'settings.workers': 1, nodeAllocations: 1 } })
    .toArray()
}

/** getNodeOverview: reads everything the overview shows and turns the live interval on. */
export async function getNodeOverview(settings: StatusIntervalSettings, now = Date.now()): Promise<NodeOverview> {
  markNodeMetricsWatched(now)
  const { nodes, workers } = useCollections()
  const nodeDocs = await nodes.find({}).sort({ builtIn: -1, name: 1 }).toArray()
  const nodeIds = nodeDocs.map((node) => node._id)
  const [health, services, history, nodeWorkers, workerCounts, pending] = await Promise.all([
    checkHealth(now),
    masterServices(now),
    loadMetricsHistory(nodeIds, OVERVIEW_HISTORY_WINDOW_MS, OVERVIEW_HISTORY_POINTS, now),
    loadNodeWorkers(nodeIds),
    nodeIds.length === 0
      ? Promise.resolve([])
      : workers
          .aggregate<WorkerCountRow>([
            { $match: { nodeId: { $in: nodeIds }, state: { $in: [...ACTIVE_WORKER_STATES] } } },
            { $group: { _id: { nodeId: '$nodeId', scanId: '$scanId', role: '$role', state: '$state' }, n: { $sum: 1 } } },
          ])
          .toArray(),
    workers
      .aggregate<PendingRow>([
        { $match: { nodeId: null, state: 'pending' } },
        { $group: { _id: { scanId: '$scanId', reason: '$stateReason.code' }, n: { $sum: 1 } } },
      ])
      .toArray(),
  ])
  const scanIds = [...new Set([...workerCounts.map((row) => row._id.scanId), ...pending.map((row) => row._id.scanId)])]
  const scans = await loadScans(scanIds, nodeIds)
  return assembleNodeOverview({
    now: new Date(now),
    statusIntervalMs: statusIntervalInUse(settings, now),
    health,
    services,
    nodes: nodeDocs,
    history: history.byNode,
    workers: nodeWorkers,
    workerCounts,
    scans,
    pending,
    workerMetrics: (workerId, nodeId) => getWorkerMetrics(workerId, nodeId, now),
  })
}

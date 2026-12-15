import type { PendingReason } from '#shared/utils/enums'
import { nodeEnforcesOptOut } from '../opt-outs/gate'
import { cost, isActive, NodeView, reservedProcesses } from './node-view'
import type { PlacementNode, PlacementPlan, PlacementScan, PlacementSnapshot, PlacementWorker } from './types'

/*
 * Phase 2 of placement (docs/nodes.md §12.2–§12.6): place pending workers on nodes with hard filters in a fixed
 * order and a stable spread score, record why unplaceable workers stay pending, and resize the process limits of
 * placed runners. Pure and deterministic: the same snapshot gives the same plan.
 *
 * Interpretation of §12.6: the node view already reserves max(desired, assigned) processes for every placed worker,
 * so a scale-up fits when the node's usage without the worker's own reservation plus cost(p) stays within capacity.
 *
 * Node allocations (§12.9): the first pending runners of a scan (placement order), as many as its node allocations
 * miss on their nodes, are allocated runners: their candidates are only the nodes whose allocation still misses
 * runners, and they wait with `nodeAllocation` (the message names the filter that removed the last of those nodes)
 * instead of going elsewhere. The other runners float: every node, within the scan node limits.
 */

export const PENDING_MESSAGES: Record<PendingReason, string> = {
  noNodes: 'no online node is available',
  archMismatch: 'no online node has the platform of the revision',
  selectorMismatch: 'no node matches the scan’s node selector',
  insufficientCapacity: 'no matching node has free capacity',
  userMaxWorkers: 'the worker limit of the personal space is reached',
  groupMaxWorkers: 'the worker limit of the group is reached',
  dindUnavailable: 'no node allows Docker-in-Docker (privileged) workers',
  diskLow: 'the matching nodes are low on disk space',
  pullLimit: 'waiting for other image pulls to finish',
  optOutNotApplied: 'no matching node enforces the current opt-out list',
  nodeAllocation: 'the nodes the scan’s runners are allocated to cannot take them now',
  scanNodeLimit: 'every matching node holds the scan’s node limit',
}

/** A pending worker's `stateReason.message`: an allocated runner's names the filter its allocated nodes failed. */
export function pendingMessage(reason: PendingReason, cause: PendingReason | null = null): string {
  return cause ? `${PENDING_MESSAGES[reason]} (${PENDING_MESSAGES[cause]})` : PENDING_MESSAGES[reason]
}

interface Filter {
  reason: PendingReason
  accepts: (node: PlacementNode, worker: PlacementWorker, scan: PlacementScan, view: NodeView, snapshot: PlacementSnapshot) => boolean
}

const FILTERS: readonly Filter[] = [
  { reason: 'noNodes', accepts: (node) => node.state === 'online' && !node.cordoned && node.hasToken && node.info !== null },
  { reason: 'archMismatch', accepts: (node, _worker, scan) => node.info!.os === scan.revision.platform.os && node.info!.arch === scan.revision.platform.arch },
  {
    reason: 'selectorMismatch',
    accepts: (node, _worker, scan) =>
      node.pool === scan.settings.nodeSelector.pool &&
      Object.entries(scan.settings.nodeSelector.labels).every(([key, value]) => node.labels[key] === value),
  },
  // The scan's runners on the node, placements of this pass included, stay below its scan node limit (§12.9).
  { reason: 'scanNodeLimit', accepts: (node, worker, scan, view) => worker.role !== 'runner' || belowLimit(scan, node.id, view) },
  { reason: 'dindUnavailable', accepts: (node, worker) => !worker.privileged || node.info!.dindMode !== 'disabled' },
  // After the filters that describe the scan, so optOutNotApplied names only nodes that would otherwise match.
  { reason: 'optOutNotApplied', accepts: (node, _worker, _scan, _view, snapshot) => nodeEnforcesOptOut(node.optOut, snapshot.optOutRequiredRevision) },
  { reason: 'diskLow', accepts: (node, _worker, _scan, _view, snapshot) => node.info!.diskFreeBytes >= snapshot.minFreeDiskBytes },
  { reason: 'insufficientCapacity', accepts: (node, worker, _scan, view) => view.fits(node.id, worker.resources, worker.processes.desired, true) },
  {
    reason: 'pullLimit',
    accepts: (node, worker, _scan, view, snapshot) => view.has(node.id, worker.digest) || view.pullsInFlight(worker.digest) < snapshot.maxConcurrentPulls,
  },
]

function belowLimit(scan: PlacementScan, nodeId: string, view: NodeView): boolean {
  const limit = scan.nodeAllocations.find((entry) => entry.nodeId === nodeId)?.maxWorkers ?? null
  return limit === null || view.runnersOf(nodeId, scan.id) < limit
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** docs/nodes.md §12.4: the scheduler prefers the built-in node; otherwise argmin(score, same-scan workers, node id). */
export function chooseNode(candidates: readonly PlacementNode[], worker: PlacementWorker, view: NodeView): PlacementNode {
  if (worker.role === 'scheduler') {
    const builtIn = candidates.find((node) => node.builtIn)
    if (builtIn) return builtIn
  }
  let best: PlacementNode | null = null
  let bestKey: [number, number, string] | null = null
  for (const node of candidates) {
    const key: [number, number, string] = [view.score(node.id, worker.resources, worker.processes.desired), view.sameScanCount(node.id, worker.scanId), node.id]
    if (!bestKey || key[0] < bestKey[0] || (key[0] === bestKey[0] && (key[1] < bestKey[1] || (key[1] === bestKey[1] && compareIds(key[2], bestKey[2]) < 0)))) {
      best = node
      bestKey = key
    }
  }
  return best!
}

/** Pending workers in placement order: schedulers first, then by scan start, worker creation and id. */
export function placementOrder(workers: readonly PlacementWorker[], scans: ReadonlyMap<string, PlacementScan>): PlacementWorker[] {
  const startOf = (worker: PlacementWorker) => {
    const scan = scans.get(worker.scanId)
    return (scan?.startedAt ?? scan?.createdAt ?? worker.createdAt).getTime()
  }
  return [...workers].sort(
    (a, b) =>
      (a.role === 'scheduler' ? 0 : 1) - (b.role === 'scheduler' ? 0 : 1) ||
      startOf(a) - startOf(b) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      compareIds(a.id, b.id),
  )
}

export function planPlacement(snapshot: PlacementSnapshot): PlacementPlan {
  const plan: PlacementPlan = { placements: [], pending: [], resizes: [], conditions: {}, touchedNodes: [] }
  const scans = new Map(snapshot.scans.map((scan) => [scan.id, scan]))
  const view = new NodeView(snapshot.nodes, snapshot.workers)
  const nodes = [...snapshot.nodes].sort((a, b) => compareIds(a.id, b.id))
  const touched = new Set<string>()
  const pendingByScan = new Map<string, Partial<Record<PendingReason, number>>>()
  const notePending = (scanId: string, reason: PendingReason) => {
    const reasons = pendingByScan.get(scanId) ?? {}
    reasons[reason] = (reasons[reason] ?? 0) + 1
    pendingByScan.set(scanId, reasons)
  }

  // Filter 0: the cap of the worker's space (docs/nodes.md §12.3), counted over every active worker of the space. A
  // worker counts in its scan's current space: its own copy can trail a move of the scan until it follows.
  const activeBySpace = new Map<string, number>()
  for (const worker of snapshot.workers) {
    const spaceId = scans.get(worker.scanId)?.spaceId ?? worker.spaceId
    if (isActive(worker)) activeBySpace.set(spaceId, (activeBySpace.get(spaceId) ?? 0) + 1)
  }

  // Node allocations (§12.9): per running scan, the runners each allocated node still misses (its placed runners
  // count, draining ones not), and how many of the scan's pending runners are allocated ones.
  const allocations = new Map<string, { missing: Map<string, number>; allocated: number }>()
  for (const scan of snapshot.scans) {
    if (scan.state !== 'running') continue
    const missing = new Map<string, number>()
    let allocated = 0
    for (const entry of scan.nodeAllocations) {
      const count = Math.max(0, (entry.workers ?? 0) - view.runnersOf(entry.nodeId, scan.id))
      if (count === 0) continue
      missing.set(entry.nodeId, count)
      allocated += count
    }
    if (allocated > 0) allocations.set(scan.id, { missing, allocated })
  }

  const pendingWorkers = snapshot.workers.filter((worker) => worker.state === 'pending' && scans.get(worker.scanId)?.state === 'running')
  for (const worker of placementOrder(pendingWorkers, scans)) {
    const scan = scans.get(worker.scanId)!
    const allocation = worker.role === 'runner' ? allocations.get(scan.id) : undefined
    const allocated = allocation !== undefined && allocation.allocated > 0
    if (allocated) allocation.allocated -= 1
    let reason: PendingReason | null = null
    let cause: PendingReason | null = null
    const limit = snapshot.spaceMaxWorkers[scan.spaceId]
    if (limit === undefined || (limit > 0 && (activeBySpace.get(scan.spaceId) ?? 0) >= limit)) {
      reason = scan.groupId === null ? 'userMaxWorkers' : 'groupMaxWorkers'
    }
    // an allocated runner whose node is gone (deleted) has no candidate from the start
    let candidates = allocated ? nodes.filter((node) => (allocation.missing.get(node.id) ?? 0) > 0) : nodes
    if (!reason && allocated && candidates.length === 0) {
      reason = 'nodeAllocation'
      cause = 'noNodes'
    }
    for (const filter of reason ? [] : FILTERS) {
      const next = candidates.filter((node) => filter.accepts(node, worker, scan, view, snapshot))
      if (next.length === 0) {
        reason = allocated ? 'nodeAllocation' : filter.reason
        cause = allocated ? filter.reason : null
        break
      }
      candidates = next
    }
    if (reason) {
      notePending(worker.scanId, reason)
      const message = pendingMessage(reason, cause)
      if (worker.reason !== reason || worker.reasonMessage !== message) {
        plan.pending.push({ workerId: worker.id, scanId: worker.scanId, reason, message, previous: worker.reason })
      }
      continue
    }
    const node = chooseNode(candidates, worker, view)
    if (allocated) allocation.missing.set(node.id, allocation.missing.get(node.id)! - 1)
    plan.placements.push({
      workerId: worker.id,
      scanId: worker.scanId,
      nodeId: node.id,
      dindMode: worker.privileged ? (node.info!.dindMode === 'disabled' ? null : node.info!.dindMode) : null,
      assigned: worker.processes.desired,
    })
    touched.add(node.id)
    view.reserve(node.id, worker, worker.processes.desired)
    activeBySpace.set(scan.spaceId, (activeBySpace.get(scan.spaceId) ?? 0) + 1)
  }

  // Live resize of runner processes (docs/nodes.md §12.6), in id order so the result never depends on input order.
  for (const worker of [...snapshot.workers].sort((a, b) => compareIds(a.id, b.id))) {
    const scan = scans.get(worker.scanId)
    if (!scan || scan.state !== 'running' || worker.role !== 'runner' || worker.nodeId === null || !isActive(worker) || worker.state === 'draining') continue
    const { desired, assigned } = worker.processes
    if (desired === assigned) continue
    if (desired > assigned) {
      const own = cost(worker.resources, reservedProcesses(worker))
      let fit = assigned
      for (let processes = desired; processes > assigned; processes--) {
        if (view.fits(worker.nodeId, worker.resources, processes, false, own)) {
          fit = processes
          break
        }
      }
      if (fit > assigned) {
        plan.resizes.push({ workerId: worker.id, nodeId: worker.nodeId, assigned: fit })
        touched.add(worker.nodeId)
        view.resize(worker.nodeId, worker.resources, reservedProcesses(worker), Math.max(fit, desired))
      }
      if (fit < desired) notePending(worker.scanId, 'insufficientCapacity')
    } else if ((worker.processes.running ?? 0) <= desired) {
      plan.resizes.push({ workerId: worker.id, nodeId: worker.nodeId, assigned: desired })
      touched.add(worker.nodeId)
      view.resize(worker.nodeId, worker.resources, reservedProcesses(worker), desired)
    }
  }

  for (const scan of snapshot.scans) {
    const reasons = pendingByScan.get(scan.id)
    plan.conditions[scan.id] =
      scan.state === 'running' && reasons ? { count: Object.values(reasons).reduce((sum, n) => sum + (n ?? 0), 0), reasons } : null
  }
  plan.touchedNodes = [...touched].sort()
  return plan
}

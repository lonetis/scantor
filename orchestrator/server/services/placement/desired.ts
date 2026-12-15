import type { WorkerRole, WorkerState } from '#shared/utils/enums'
import { NodeView } from './node-view'
import type { DesiredPlan, PlacementScan, PlacementSnapshot, PlacementWorker } from './types'

// Phase 1 of placement (docs/nodes.md §12.1): reconcile the worker count per (scan, role) with the desired set.
// Running scans want one scheduler while scheduling is pending or running, plus `settings.workers` runners; every
// other scan state (and a scan that no longer exists) wants none. Workers in pending … backoff count; draining,
// stopped and lost ones do not. Missing workers are inserted `pending` (by the applier, which also increments the
// scheduler epoch); surplus workers are picked as victims: pending ones stop, placed ones drain. The runners of a
// running scan with node allocations or scan node limits also drain where they exceed them (§12.9), and the inserts
// replace them, so the new pending runners fill the allocations.

const COUNTED = new Set<WorkerState>(['pending', 'assigned', 'pulling', 'starting', 'running', 'backoff'])

export function wantedWorkers(scan: PlacementScan | undefined): Record<WorkerRole, number> {
  if (!scan || scan.state !== 'running') return { scheduler: 0, runner: 0 }
  return {
    scheduler: scan.schedulingState === 'pending' || scan.schedulingState === 'running' ? 1 : 0,
    runner: scan.settings.workers,
  }
}

function drainReason(scan: PlacementScan | undefined, role: WorkerRole): string {
  if (!scan) return 'scan deleted'
  switch (scan.state) {
    case 'running':
      return role === 'scheduler' ? 'scheduling finished' : 'scaled in'
    case 'paused':
      return 'scan paused'
    case 'cancelled':
      return 'scan cancelled'
    case 'completed':
    case 'failed':
      return `scan ${scan.state}`
    default:
      return `scan ${scan.state}`
  }
}

/**
 * Victim order for scale-in (docs/nodes.md §12.5): pending first, then the least busy (in-memory busy[] of state
 * polls), then workers on the most loaded node, then the newest.
 */
export function orderVictims(workers: readonly PlacementWorker[], busy: Readonly<Record<string, number>>, view: NodeView): PlacementWorker[] {
  return [...workers].sort((a, b) => {
    const pendingA = a.state === 'pending' ? 0 : 1
    const pendingB = b.state === 'pending' ? 0 : 1
    if (pendingA !== pendingB) return pendingA - pendingB
    const busyDiff = (busy[a.id] ?? 0) - (busy[b.id] ?? 0)
    if (busyDiff !== 0) return busyDiff
    const loadDiff = (b.nodeId ? view.load(b.nodeId) : 0) - (a.nodeId ? view.load(a.nodeId) : 0)
    if (loadDiff !== 0) return loadDiff
    const ageDiff = b.createdAt.getTime() - a.createdAt.getTime()
    if (ageDiff !== 0) return ageDiff
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  })
}

export const LIMIT_LOWERED = 'scan node limit lowered'
export const ALLOCATION_CHANGED = 'node allocation changed'

/**
 * The victims among the counted runners of a running scan with node allocations or scan node limits (docs/nodes.md
 * §12.9), in the order picked, each with its drain reason:
 *
 * 1. on every node above the scan node limit, the excess (victim order);
 * 2. on every node with a node allocation, the `workers` runners the victim order ranks last are kept;
 * 3. the other placed runners float: those beyond the floating budget (`settings.workers` − Σ `workers`) drain;
 * 4. then the ordinary surplus over `settings.workers`, pending runners first and kept ones last.
 *
 * As many victims as the scan has runners above `settings.workers` are scale-in; the inserts replace the others. A
 * victim of 3 is "scaled in" while that share lasts (victims of 1 use it up first), else "node allocation changed".
 */
export function allocationVictims(
  scan: PlacementScan,
  runners: readonly PlacementWorker[],
  busy: Readonly<Record<string, number>>,
  view: NodeView,
): { worker: PlacementWorker; reason: string }[] {
  const ordered = orderVictims(runners, busy, view)
  const victims: { worker: PlacementWorker; reason: string }[] = []
  const picked = new Set<string>()
  let scaleIn = Math.max(0, runners.length - scan.settings.workers)
  const pick = (worker: PlacementWorker, reason: string) => {
    victims.push({ worker, reason })
    picked.add(worker.id)
    scaleIn = Math.max(0, scaleIn - 1)
  }
  // the placed runners per node, in victim order
  const byNode = new Map<string, PlacementWorker[]>()
  for (const worker of ordered) {
    if (worker.state === 'pending' || worker.nodeId === null) continue
    const list = byNode.get(worker.nodeId)
    if (list) list.push(worker)
    else byNode.set(worker.nodeId, [worker])
  }
  const placedOn = (nodeId: string) => (byNode.get(nodeId) ?? []).filter((worker) => !picked.has(worker.id))

  for (const entry of scan.nodeAllocations) {
    if (entry.maxWorkers === null) continue
    const onNode = placedOn(entry.nodeId)
    for (const worker of onNode.slice(0, Math.max(0, onNode.length - entry.maxWorkers))) pick(worker, LIMIT_LOWERED)
  }

  const kept = new Set<string>()
  let allocated = 0
  for (const entry of scan.nodeAllocations) {
    if (entry.workers === null) continue
    allocated += entry.workers
    const onNode = placedOn(entry.nodeId)
    for (const worker of onNode.slice(Math.max(0, onNode.length - entry.workers))) kept.add(worker.id)
  }

  const floating = ordered.filter((worker) => worker.state !== 'pending' && worker.nodeId !== null && !picked.has(worker.id) && !kept.has(worker.id))
  const budget = Math.max(0, scan.settings.workers - allocated)
  for (const worker of floating.slice(0, Math.max(0, floating.length - budget))) pick(worker, scaleIn > 0 ? drainReason(scan, 'runner') : ALLOCATION_CHANGED)

  const rest = ordered.filter((worker) => !picked.has(worker.id))
  const surplus = [...rest.filter((worker) => !kept.has(worker.id)), ...rest.filter((worker) => kept.has(worker.id))]
  for (const worker of surplus.slice(0, Math.max(0, rest.length - scan.settings.workers))) pick(worker, drainReason(scan, 'runner'))
  return victims
}

/** Desired processes of a worker: the scan's settings for runners, always 1 for the scheduler. */
export function desiredProcesses(scan: PlacementScan, role: WorkerRole): number {
  return role === 'scheduler' ? 1 : scan.settings.processes
}

export function planDesiredWorkers(snapshot: PlacementSnapshot): DesiredPlan {
  const plan: DesiredPlan = { inserts: [], stops: [], drains: [], desiredUpdates: [] }
  const scans = new Map(snapshot.scans.map((scan) => [scan.id, scan]))
  const view = new NodeView(snapshot.nodes, snapshot.workers)
  const groups = new Map<string, PlacementWorker[]>()
  for (const worker of snapshot.workers) {
    if (!COUNTED.has(worker.state)) continue
    const key = `${worker.scanId}\n${worker.role}`
    groups.set(key, [...(groups.get(key) ?? []), worker])
  }
  const scanIds = new Set([...scans.keys(), ...snapshot.workers.map((worker) => worker.scanId)])
  for (const scanId of [...scanIds].sort()) {
    const scan = scans.get(scanId)
    const wanted = wantedWorkers(scan)
    for (const role of ['scheduler', 'runner'] as const) {
      const current = groups.get(`${scanId}\n${role}`) ?? []
      const want = wanted[role]
      const picked =
        role === 'runner' && scan?.state === 'running' && scan.nodeAllocations.length > 0
          ? allocationVictims(scan, current, snapshot.busy, view)
          : current.length > want
            ? orderVictims(current, snapshot.busy, view)
                .slice(0, current.length - want)
                .map((worker) => ({ worker, reason: drainReason(scan, role) }))
            : []
      const victims = new Set<string>()
      for (const { worker: victim, reason } of picked) {
        victims.add(victim.id)
        if (victim.state === 'pending' || victim.nodeId === null) plan.stops.push({ workerId: victim.id, scanId })
        else plan.drains.push({ workerId: victim.id, scanId, nodeId: victim.nodeId, reason })
      }
      if (current.length - picked.length < want) plan.inserts.push({ scanId, role, count: want - (current.length - picked.length) })
      if (!scan) continue
      const desired = desiredProcesses(scan, role)
      for (const worker of current) {
        if (!victims.has(worker.id) && worker.processes.desired !== desired) plan.desiredUpdates.push({ workerId: worker.id, desired })
      }
    }
  }
  return plan
}

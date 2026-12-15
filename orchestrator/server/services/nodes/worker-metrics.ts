import type { NodeWorkerMetricsReportInput } from '#shared/schemas/nodes'
import type { WorkerMetrics } from '#shared/types/nodes'

// In-memory worker metrics (docs/nodes.md §6.13, docs/api.md §4.17 getNodeOverview): every status of a node replaces
// the latest usage of its workers (`workerMetrics`); nothing is written to MongoDB. Like the in-flight analyses
// (server/services/inflight.ts) the store lives in the api process, so it serves one api process only and is empty
// after a restart until the next status of each node. Only workers assigned to the reporting node are kept; an entry
// expires three status intervals (the interval the node was told to use) after the status that carried it, and the
// entries of a node end when it goes offline or is deleted.

/** Status intervals after which the latest sample of a worker no longer describes it. */
export const WORKER_METRICS_STALE_INTERVALS = 3
/** At most this often, a status also prunes the expired entries of other nodes. */
const PRUNE_EVERY_MS = 60_000

type Sample = NodeWorkerMetricsReportInput[number]

interface Entry {
  nodeId: string
  scanId: string
  metrics: WorkerMetrics
  expiresAt: number
}

export class WorkerMetricsStore {
  private readonly byWorker = new Map<string, Entry>()
  private readonly byNode = new Map<string, Set<string>>()
  private prunedAt = 0

  /**
   * Replaces the worker metrics of a node with one status's samples. `scanIds` holds the workers assigned to the node
   * (worker id → scan id); samples of other workers are dropped.
   */
  replaceNode(nodeId: string, samples: readonly Sample[], scanIds: ReadonlyMap<string, string>, expiresAt: number, now = Date.now()): void {
    this.forgetNode(nodeId)
    const workers = new Set<string>()
    for (const sample of samples) {
      const scanId = scanIds.get(sample.workerId)
      if (scanId === undefined) continue
      // A worker reported by another node (it moved after a lost lease) belongs to that node now.
      const previous = this.byWorker.get(sample.workerId)
      if (previous) this.byNode.get(previous.nodeId)?.delete(sample.workerId)
      const { workerId, at, ...usage } = sample
      this.byWorker.set(workerId, { nodeId, scanId, metrics: { at: new Date(at).toISOString(), ...usage }, expiresAt })
      workers.add(workerId)
    }
    if (workers.size > 0) this.byNode.set(nodeId, workers)
    if (now - this.prunedAt >= PRUNE_EVERY_MS) this.prune(now)
  }

  forgetNode(nodeId: string): void {
    const workers = this.byNode.get(nodeId)
    if (!workers) return
    for (const workerId of workers) {
      if (this.byWorker.get(workerId)?.nodeId === nodeId) this.byWorker.delete(workerId)
    }
    this.byNode.delete(nodeId)
  }

  forgetWorker(workerId: string): void {
    const entry = this.byWorker.get(workerId)
    if (!entry) return
    this.byWorker.delete(workerId)
    const workers = this.byNode.get(entry.nodeId)
    workers?.delete(workerId)
    if (workers && workers.size === 0) this.byNode.delete(entry.nodeId)
  }

  /** The latest usage of a worker on `nodeId`; null when unknown, expired or reported by another node. */
  get(workerId: string, nodeId: string, now = Date.now()): WorkerMetrics | null {
    const entry = this.byWorker.get(workerId)
    if (!entry || entry.nodeId !== nodeId) return null
    if (entry.expiresAt <= now) {
      this.forgetWorker(workerId)
      return null
    }
    return entry.metrics
  }

  /** Drops every expired entry. */
  prune(now = Date.now()): void {
    this.prunedAt = now
    for (const [workerId, entry] of this.byWorker) if (entry.expiresAt <= now) this.forgetWorker(workerId)
  }

  get size(): number {
    return this.byWorker.size
  }

  clear(): void {
    this.byWorker.clear()
    this.byNode.clear()
    this.prunedAt = 0
  }
}

const store = new WorkerMetricsStore()

/**
 * Records the worker metrics of one status: a list replaces the node's entries, null (an invalid report) removes them,
 * and undefined (a daemon that does not send them) leaves them to expire.
 */
export function recordWorkerMetrics(
  nodeId: string,
  report: NodeWorkerMetricsReportInput | null | undefined,
  scanIds: ReadonlyMap<string, string>,
  statusIntervalMs: number,
  now = Date.now(),
): void {
  if (report === undefined) return
  if (report === null) {
    store.forgetNode(nodeId)
    return
  }
  store.replaceNode(nodeId, report, scanIds, now + WORKER_METRICS_STALE_INTERVALS * statusIntervalMs, now)
}

export function getWorkerMetrics(workerId: string, nodeId: string, now = Date.now()): WorkerMetrics | null {
  return store.get(workerId, nodeId, now)
}

/** A node went offline or was deleted: its worker metrics end. */
export function forgetNodeWorkerMetrics(nodeId: string): void {
  store.forgetNode(nodeId)
}

/** Every worker metric (tests). */
export function clearWorkerMetrics(): void {
  store.clear()
}

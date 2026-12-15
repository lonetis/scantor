import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearWorkerMetrics,
  forgetNodeWorkerMetrics,
  getWorkerMetrics,
  recordWorkerMetrics,
  WorkerMetricsStore,
} from '../../../server/services/nodes/worker-metrics'
import { MiB, NODE_ID, SCAN_ID, workerMetricsReport } from './helpers'

// The in-memory worker metrics (docs/nodes.md §6.13): each status replaces the latest usage of the reporting node's
// workers, only workers assigned to that node are kept, an entry expires three status intervals after its status, and
// a node's entries end when it goes offline or is deleted (or its report is invalid).

const OTHER_NODE = '9c8b7a6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d'
const W1 = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const W2 = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'
const W3 = '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f'
const NOW = Date.parse('2026-10-21T10:00:00.000Z')

const assigned = (...workerIds: string[]) => new Map(workerIds.map((workerId) => [workerId, SCAN_ID]))

beforeEach(() => clearWorkerMetrics())

describe('WorkerMetricsStore', () => {
  it('keeps the samples of the workers assigned to the reporting node, with a normalized time', () => {
    const store = new WorkerMetricsStore()
    store.replaceNode(NODE_ID, workerMetricsReport([W1, W2], '2026-10-21T11:59:55+02:00'), assigned(W1), NOW + 30_000, NOW)
    expect(store.get(W1, NODE_ID, NOW)).toEqual({
      at: '2026-10-21T09:59:55.000Z',
      cpuCores: 0.5,
      memoryBytes: 256 * MiB,
      memoryLimitBytes: 512 * MiB,
      rxBytesPerSec: 1000,
      txBytesPerSec: 500,
      pids: 12,
    })
    expect(store.get(W2, NODE_ID, NOW)).toBeNull()
    expect(store.size).toBe(1)
  })

  it('replaces the entries of a node with each status', () => {
    const store = new WorkerMetricsStore()
    store.replaceNode(NODE_ID, workerMetricsReport([W1, W2]), assigned(W1, W2), NOW + 30_000, NOW)
    store.replaceNode(NODE_ID, workerMetricsReport([W2]), assigned(W1, W2), NOW + 40_000, NOW + 10_000)
    expect(store.get(W1, NODE_ID, NOW + 10_000)).toBeNull()
    expect(store.get(W2, NODE_ID, NOW + 10_000)).not.toBeNull()
  })

  it('expires an entry at its deadline and prunes expired entries of silent nodes', () => {
    const store = new WorkerMetricsStore()
    store.replaceNode(NODE_ID, workerMetricsReport([W1]), assigned(W1), NOW + 30_000, NOW)
    expect(store.get(W1, NODE_ID, NOW + 29_999)).not.toBeNull()
    expect(store.get(W1, NODE_ID, NOW + 30_000)).toBeNull()
    expect(store.size).toBe(0)

    store.replaceNode(NODE_ID, workerMetricsReport([W1]), assigned(W1), NOW + 30_000, NOW)
    // A status of another node a minute later prunes the silent node's entry.
    store.replaceNode(OTHER_NODE, workerMetricsReport([W3]), assigned(W3), NOW + 120_000, NOW + 90_000)
    expect(store.size).toBe(1)
  })

  it('answers only for the node that reported a worker, and moves a worker that another node reports', () => {
    const store = new WorkerMetricsStore()
    store.replaceNode(NODE_ID, workerMetricsReport([W1]), assigned(W1), NOW + 30_000, NOW)
    expect(store.get(W1, OTHER_NODE, NOW)).toBeNull()
    store.replaceNode(OTHER_NODE, workerMetricsReport([W1]), assigned(W1), NOW + 30_000, NOW)
    expect(store.get(W1, OTHER_NODE, NOW)).not.toBeNull()
    expect(store.get(W1, NODE_ID, NOW)).toBeNull()
    // The first node's next status without the worker leaves the other node's entry alone.
    store.replaceNode(NODE_ID, [], assigned(), NOW + 30_000, NOW)
    expect(store.get(W1, OTHER_NODE, NOW)).not.toBeNull()
  })

  it('forgets a node and a worker', () => {
    const store = new WorkerMetricsStore()
    store.replaceNode(NODE_ID, workerMetricsReport([W1, W2]), assigned(W1, W2), NOW + 30_000, NOW)
    store.forgetWorker(W1)
    expect(store.get(W1, NODE_ID, NOW)).toBeNull()
    store.forgetNode(NODE_ID)
    expect(store.size).toBe(0)
  })
})

describe('recordWorkerMetrics', () => {
  it('expires the samples three status intervals after the status', () => {
    recordWorkerMetrics(NODE_ID, workerMetricsReport([W1]), assigned(W1), 2000, NOW)
    expect(getWorkerMetrics(W1, NODE_ID, NOW + 5999)).not.toBeNull()
    expect(getWorkerMetrics(W1, NODE_ID, NOW + 6000)).toBeNull()
  })

  it('leaves the entries of a daemon that sends none to expire and drops them on an invalid report', () => {
    recordWorkerMetrics(NODE_ID, workerMetricsReport([W1]), assigned(W1), 10_000, NOW)
    recordWorkerMetrics(NODE_ID, undefined, assigned(W1), 10_000, NOW + 10_000)
    expect(getWorkerMetrics(W1, NODE_ID, NOW + 10_000)).not.toBeNull()
    recordWorkerMetrics(NODE_ID, null, assigned(W1), 10_000, NOW + 20_000)
    expect(getWorkerMetrics(W1, NODE_ID, NOW + 20_000)).toBeNull()
  })

  it('drops the entries of a node that went offline or was deleted', () => {
    recordWorkerMetrics(NODE_ID, workerMetricsReport([W1]), assigned(W1), 10_000, NOW)
    forgetNodeWorkerMetrics(NODE_ID)
    expect(getWorkerMetrics(W1, NODE_ID, NOW)).toBeNull()
  })
})

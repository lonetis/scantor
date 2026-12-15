import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Health } from '../../../shared/types/instance'
import type { MasterService } from '../../../shared/types/nodes'
import type { NodeDoc, NodeMetricsSampleDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { at, daemonConfigDoc, NODE_ID, nodeDoc, scanDoc, T0, workerDoc, workerMetricsReport } from './helpers'

// getNodeOverview (docs/api.md §4.17): the master with its health and compose services, every node (the built-in node
// first) with its Node representation, 15 minutes of history, its active workers with their latest usage and the scans
// on it with their node allocations, and the pending workers of active scans by reason. Reading it turns the live
// interval on.

const nodes = new FakeCollection<NodeDoc>('nodes')
const workers = new FakeCollection<WorkerDoc>('workers')
const scans = new FakeCollection<ScanDoc>('scans')
const nodeMetrics = new FakeCollection<NodeMetricsSampleDoc>('nodeMetrics')
vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({
    nodes: nodes.asCollection(),
    workers: workers.asCollection(),
    scans: scans.asCollection(),
    nodeMetrics: nodeMetrics.asCollection(),
  }),
}))

const HEALTH: Health = { status: 'ok', version: 'dev', components: { mongo: 'ok', rabbitmq: 'ok', s3: 'ok', registry: 'ok' }, alarms: [] }
const SERVICES: MasterService[] = [{ name: 'mongo', state: 'running', health: 'healthy', cpuCores: 0.2, memoryBytes: 500_000_000 }]
const services = vi.fn(async (): Promise<MasterService[] | null> => SERVICES)
vi.mock('../../../server/utils/health', () => ({ checkHealth: async () => HEALTH }))
vi.mock('../../../server/services/nodes/master-services', () => ({ masterServices: () => services() }))

const { getNodeOverview, OVERVIEW_WORKERS_PER_NODE } = await import('../../../server/services/nodes/overview')
const { resetNodeMetricsWatch, statusIntervalInUse } = await import('../../../server/services/nodes/live')
const { clearWorkerMetrics, recordWorkerMetrics } = await import('../../../server/services/nodes/worker-metrics')

const BUILTIN_ID = '0f0e0d0c-0b0a-4908-8706-050403020100'
const IDLE_ID = 'ffeeddcc-bbaa-4998-8877-665544332211'
const SCAN_B = '6f2a3b4c-5d6e-4f7a-8b9c-0d1e2f3a4b5c'
const SCAN_C = '7a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d'
const SCAN_DONE = '8b4c5d6e-7f8a-4b9c-8d1e-2f3a4b5c6d7e'
const settings = { nodeStatusIntervalMs: 10_000, nodeLiveStatusIntervalMs: 2000 }
const NOW = T0.getTime() + 30_000

function workerId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

beforeEach(async () => {
  for (const collection of [nodes, workers, scans, nodeMetrics]) collection.docs.length = 0
  clearWorkerMetrics()
  resetNodeMetricsWatch()
  services.mockClear()
  await nodes.insertMany([
    nodeDoc({ daemonConfig: daemonConfigDoc('engine-a:7d1e') }),
    nodeDoc({ _id: IDLE_ID, name: 'idle', state: 'offline' }),
    nodeDoc({ _id: BUILTIN_ID, name: 'builtin', builtIn: true, endpointProfile: 'internal' }),
  ])
})

describe('getNodeOverview', () => {
  it('shows the master and every node, the built-in node first, and turns the live interval on', async () => {
    const overview = await getNodeOverview(settings, NOW)
    expect(overview.generatedAt).toBe(new Date(NOW).toISOString())
    expect(overview.statusIntervalMs).toBe(2000)
    expect(statusIntervalInUse(settings, NOW + 1000)).toBe(2000)
    expect(overview.master).toEqual({ version: expect.any(String), health: HEALTH, services: SERVICES, builtInNodeId: BUILTIN_ID })
    expect(overview.nodes.map((entry) => entry.node.name)).toEqual(['builtin', 'idle', 'scan-eu-1'])
    const remote = overview.nodes[2]!
    expect(remote.node.daemonConfig?.values.maxWorkers).toBe(16)
    expect(remote.node.metrics).toBeNull()
    expect(remote).toMatchObject({ history: [], workers: [], workersOmitted: 0, scans: [] })
    expect(overview.pending).toEqual({ workers: 0, scans: [] })
  })

  it('tells the normal status interval while the live interval is off, and null services without Docker', async () => {
    services.mockResolvedValueOnce(null)
    const overview = await getNodeOverview({ nodeStatusIntervalMs: 10_000, nodeLiveStatusIntervalMs: 0 }, NOW)
    expect(overview.statusIntervalMs).toBe(10_000)
    expect(overview.master.services).toBeNull()
  })

  it('lists the active workers of each node with their latest usage, and the scans on it', async () => {
    await scans.insertMany([
      scanDoc(),
      scanDoc({ _id: SCAN_B, name: null, settings: { ...scanDoc().settings, workers: 6 } }),
      scanDoc({ _id: SCAN_DONE, state: 'completed' }),
    ])
    await workers.insertMany([
      workerDoc(workerId(1), { role: 'scheduler', startedAt: at(5) }),
      workerDoc(workerId(2)),
      workerDoc(workerId(3), { state: 'draining' }),
      workerDoc(workerId(4), { scanId: SCAN_B, state: 'pulling', processes: { desired: 2, assigned: 2, applied: null, running: null } }),
      workerDoc(workerId(5), { state: 'stopped' }),
      workerDoc(workerId(6), { nodeId: BUILTIN_ID }),
      workerDoc(workerId(7), { scanId: SCAN_DONE, state: 'draining' }),
    ])
    recordWorkerMetrics(NODE_ID, workerMetricsReport([workerId(2)]), new Map([[workerId(2), scanDoc()._id]]), 10_000, NOW)

    const overview = await getNodeOverview(settings, NOW)
    const remote = overview.nodes.find((entry) => entry.node.id === NODE_ID)!
    expect(remote.node.activeWorkers).toBe(5)
    expect(remote.workers.map((worker) => [worker.id, worker.role, worker.state])).toEqual([
      [workerId(2), 'runner', 'running'],
      [workerId(3), 'runner', 'draining'],
      [workerId(1), 'scheduler', 'running'],
      [workerId(4), 'runner', 'pulling'],
      [workerId(7), 'runner', 'draining'],
    ])
    expect(remote.workers.find((worker) => worker.id === workerId(1))).toEqual({
      id: workerId(1),
      scanId: scanDoc()._id,
      role: 'scheduler',
      state: 'running',
      processes: { desired: 2, assigned: 2, running: 2 },
      startedAt: at(5).toISOString(),
      metrics: null,
    })
    expect(remote.workers.find((worker) => worker.id === workerId(2))?.metrics).toMatchObject({ cpuCores: 0.5, memoryBytes: 256 * 1024 ** 2 })
    expect(remote.scans).toEqual([
      { id: scanDoc()._id, name: 'tranco top 100k', state: 'running', workers: 4, runners: 1, schedulers: 1, allocation: null },
      { id: SCAN_B, name: null, state: 'running', workers: 6, runners: 1, schedulers: 0, allocation: null },
      { id: SCAN_DONE, name: 'tranco top 100k', state: 'completed', workers: 4, runners: 0, schedulers: 0, allocation: null },
    ])
    const builtin = overview.nodes[0]!
    expect(builtin.workers.map((worker) => worker.id)).toEqual([workerId(6)])
    expect(builtin.scans.map((scan) => scan.id)).toEqual([scanDoc()._id])
  })

  it('lists at most 200 workers per node and counts the rest', async () => {
    await scans.insertOne(scanDoc())
    await workers.insertMany(Array.from({ length: OVERVIEW_WORKERS_PER_NODE + 3 }, (_, index) => workerDoc(workerId(index), { createdAt: at(index) })))
    const remote = (await getNodeOverview(settings, NOW)).nodes.find((entry) => entry.node.id === NODE_ID)!
    expect(remote.workers).toHaveLength(OVERVIEW_WORKERS_PER_NODE)
    expect(remote.workers[0]?.id).toBe(workerId(0))
    expect(remote.workersOmitted).toBe(3)
    expect(remote.scans).toEqual([expect.objectContaining({ runners: OVERVIEW_WORKERS_PER_NODE + 3 })])
  })

  it('shows the node allocations of active scans, also on nodes without their workers', async () => {
    const allocated = (doc: ScanDoc, nodeAllocations: unknown[]) => ({ ...doc, nodeAllocations }) as unknown as ScanDoc
    await scans.insertMany([
      allocated(scanDoc({ _id: SCAN_B }), [
        { nodeId: BUILTIN_ID, workers: 2, maxWorkers: null },
        { nodeId: NODE_ID, workers: null, maxWorkers: 0 },
      ]),
      allocated(scanDoc({ _id: SCAN_DONE, state: 'completed' }), [{ nodeId: NODE_ID, workers: 1, maxWorkers: 1 }]),
    ])
    await workers.insertOne(workerDoc(workerId(1), { scanId: SCAN_B, nodeId: BUILTIN_ID }))
    const overview = await getNodeOverview(settings, NOW)
    expect(overview.nodes[0]?.scans).toEqual([expect.objectContaining({ id: SCAN_B, runners: 1, allocation: { workers: 2, maxWorkers: null } })])
    expect(overview.nodes.find((entry) => entry.node.id === NODE_ID)?.scans).toEqual([
      expect.objectContaining({ id: SCAN_B, runners: 0, schedulers: 0, allocation: { workers: null, maxWorkers: 0 } }),
    ])
  })

  it('adds the last 15 minutes of history of every node', async () => {
    await nodeMetrics.insertMany([
      {
        _id: 'a',
        nodeId: NODE_ID,
        at: at(1),
        cpuUsage: 0.25,
        load1: 1,
        memoryTotalBytes: 8,
        memoryUsedBytes: 4,
        diskTotalBytes: 10,
        diskUsedBytes: 5,
        rxBytesPerSec: 100,
        txBytesPerSec: 50,
        workersCpuCores: 0.5,
        workersMemoryBytes: 2,
        activeWorkers: 1,
      },
      {
        _id: 'b',
        nodeId: NODE_ID,
        at: at(-1000),
        cpuUsage: 1,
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
      },
    ])
    const overview = await getNodeOverview(settings, NOW)
    expect(overview.nodes.find((entry) => entry.node.id === NODE_ID)?.history).toEqual([
      {
        at: T0.toISOString(),
        cpuUsage: 0.25,
        load1: 1,
        memoryUsedBytes: 4,
        memoryTotalBytes: 8,
        diskUsedBytes: 5,
        diskTotalBytes: 10,
        rxBytesPerSec: 100,
        txBytesPerSec: 50,
        workersCpuCores: 0.5,
        workersMemoryBytes: 2,
        activeWorkers: 1,
      },
    ])
    expect(overview.nodes[0]?.history).toEqual([])
  })

  it('counts the workers of active scans that wait for placement, by scan and reason', async () => {
    await scans.insertMany([scanDoc(), scanDoc({ _id: SCAN_C, name: 'second' }), scanDoc({ _id: SCAN_DONE, state: 'cancelled' })])
    const pending = (index: number, scanId: string, code: string | null) =>
      workerDoc(workerId(index), { scanId, nodeId: null, state: 'pending', assignedAt: null, stateReason: code ? { code, message: code, at: T0 } : null })
    await workers.insertMany([
      pending(1, scanDoc()._id, 'insufficientCapacity'),
      pending(2, scanDoc()._id, 'insufficientCapacity'),
      pending(3, scanDoc()._id, 'archMismatch'),
      pending(4, SCAN_C, null),
      pending(5, SCAN_DONE, 'noNodes'),
      pending(6, SCAN_C, 'notAReason'),
    ])
    const overview = await getNodeOverview(settings, NOW)
    expect(overview.pending).toEqual({
      workers: 5,
      scans: [
        { id: scanDoc()._id, name: 'tranco top 100k', workers: 3, reasons: { insufficientCapacity: 2, archMismatch: 1 } },
        { id: SCAN_C, name: 'second', workers: 2, reasons: {} },
      ],
    })
  })
})

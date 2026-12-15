import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventDoc, NodeDoc, NodeMetricsSampleDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { NODE_ID, nodeDoc, recordingLogger, SCAN_ID, scanDoc, USER_ID, workerDoc } from './helpers'

// deleteNode (docs/api.md §4.17): revokes the node, marks its active workers lost, removes it from the node
// allocations of every scan that still exists (an event per scan, docs/nodes.md §12.9) and deletes the record. The
// built-in node cannot be deleted.

const nodes = new FakeCollection<NodeDoc>('nodes')
const workers = new FakeCollection<WorkerDoc>('workers')
const scans = new FakeCollection<ScanDoc>('scans')
const events = new FakeCollection<EventDoc>('events')
const nodeMetrics = new FakeCollection<NodeMetricsSampleDoc>('nodeMetrics')
vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ nodes: nodes.asCollection(), workers: workers.asCollection(), scans: scans.asCollection(), events: events.asCollection(), nodeMetrics: nodeMetrics.asCollection() }),
}))

const { deleteNode } = await import('../../../server/services/nodes/admin')

const OTHER_NODE = '3e0f5a2b-7c8d-4e9f-8a1b-2c3d4e5f6a7b'
const DONE_SCAN = '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d'
const WORKER = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const log = recordingLogger()

beforeEach(async () => {
  for (const collection of [nodes, workers, scans, events, nodeMetrics]) collection.docs.length = 0
  log.records.length = 0
  await nodes.insertMany([nodeDoc(), nodeDoc({ _id: OTHER_NODE, name: 'scan-eu-2' })])
  await workers.insertOne(workerDoc(WORKER))
  await scans.insertMany([
    scanDoc({
      nodeAllocations: [
        { nodeId: NODE_ID, workers: 2, maxWorkers: null },
        { nodeId: OTHER_NODE, workers: 1, maxWorkers: 3 },
      ],
    }),
    scanDoc({ _id: DONE_SCAN, state: 'completed', nodeAllocations: [{ nodeId: NODE_ID, workers: 1, maxWorkers: null }] }),
  ])
})

describe('deleteNode', () => {
  it('removes the node from the node allocations of every scan, terminal ones included', async () => {
    await deleteNode(NODE_ID, USER_ID, log)
    expect(nodes.docs.map((doc) => doc._id)).toEqual([OTHER_NODE])
    expect(workers.docs[0]).toMatchObject({ state: 'lost', stateReason: { code: 'nodeDeleted' } })
    const scan = (id: string) => scans.docs.find((doc) => doc._id === id) as unknown as ScanDoc
    expect(scan(SCAN_ID).nodeAllocations).toEqual([{ nodeId: OTHER_NODE, workers: 1, maxWorkers: 3 }])
    // A retry of failed analyses runs a terminal scan again, so its entry goes too.
    expect('nodeAllocations' in scan(DONE_SCAN)).toBe(false)
    expect(events.docs.filter((event) => event.type === 'scan.nodeAllocationsChanged')).toEqual([
      expect.objectContaining({
        scanId: SCAN_ID,
        nodeId: NODE_ID,
        userId: USER_ID,
        spaceId: USER_ID,
        data: { nodes: [{ nodeId: OTHER_NODE, workers: 1, maxWorkers: 3 }], workers: 4, by: USER_ID, reason: 'nodeDeleted' },
      }),
      expect.objectContaining({ scanId: DONE_SCAN, nodeId: NODE_ID, data: expect.objectContaining({ nodes: [], reason: 'nodeDeleted' }) }),
    ])
    expect(log.records.find((record) => record.msg === 'node deleted')?.fields).toMatchObject({ lostWorkers: 1, scansReallocated: 2 })
  })
})

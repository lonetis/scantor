import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NODE_ALLOCATIONS_MAX, startScanBody, updateScanNodeAllocationsBody } from '../../../shared/schemas/scans'
import type { EventDoc, NodeAllocationDoc, NodeDoc, ScanDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import { FakeCollection } from '../../helpers/fake-collection'
import { routeOpenApiDocument, routeOperation } from '../../helpers/route-openapi'
import { nodeDoc, scanDoc } from './fixtures'

// Node allocations and scan node limits (docs/nodes.md §12.9, docs/api.md §4.13) against in-memory collections: the
// PATCH merges per node or replaces the list, checks every node it keeps against the scan (exists, node selector,
// platform, Docker-in-Docker) and the sum against the scan's workers, writes conditionally on the list and the
// workers it read (one more decision after a lost race, then 409), and records scan.nodeAllocationsChanged (and
// scan.scaled for a workers change). scaleScan never goes below the sum, the deleteNode cascade removes a node from
// every scan that still exists, and the Scan representation names the nodes.

type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

const scans = new FakeCollection<ScanDoc>('scans')
const nodes = new FakeCollection<NodeDoc>('nodes')
const events = new FakeCollection<EventDoc>('events')
vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ scans: scans.asCollection(), nodes: nodes.asCollection(), events: events.asCollection() }),
}))

const { allocatedWorkers, mergeAllocations, removeNodeFromAllocations, sameAllocationsFilter, updateScanNodeAllocations } =
  await import('../../../server/services/scans/node-allocations')
const { scaleScan } = await import('../../../server/services/scans/lifecycle')
const { toApiScan } = await import('../../../server/services/scans/mappers')
const { loadAllocationNodeNames } = await import('../../../server/services/scans/node-allocations')

const SCAN = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'
const N1 = '1a2b3c4d-1111-4aaa-8bbb-000000000001'
const N2 = '1a2b3c4d-2222-4aaa-8bbb-000000000002'
const N3 = '1a2b3c4d-3333-4aaa-8bbb-000000000003'
const GONE = '1a2b3c4d-9999-4aaa-8bbb-000000000009'
const ADMIN_ID = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'

const admin = { kind: 'user', via: 'session', user: { id: ADMIN_ID }, groupIds: [], isAdmin: true } as unknown as UserPrincipal
const config = { maxWorkersPerScan: 100, maxProcessesPerWorker: 64 } as Config

const patch = (body: unknown) => updateScanNodeAllocationsBody.parse(body)
const alloc = (nodeId: string, workers: number | null, maxWorkers: number | null = null): NodeAllocationDoc => ({ nodeId, workers, maxWorkers })

function stored(): ScanDoc {
  return scans.docs.find((doc) => doc._id === SCAN) as unknown as ScanDoc
}

async function seedScan(overrides: Parameters<typeof scanDoc>[0] = {}): Promise<ScanDoc> {
  const scan = scanDoc({ _id: SCAN, userId: 'user-a', settings: { workers: 10 }, ...overrides })
  await scans.insertOne(scan)
  return structuredClone(scan)
}

async function failure(promise: Promise<unknown>): Promise<{ code?: string; message?: string; details?: Record<string, unknown> }> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught as { code?: string; message?: string; details?: Record<string, unknown> },
  )
  expect(error, 'expected a rejection').not.toBeNull()
  return error!
}

async function issuesOf(promise: Promise<unknown>): Promise<{ path: string; message: string }[]> {
  const error = await failure(promise)
  expect(error.code).toBe('validationFailed')
  return error.details!.issues as { path: string; message: string }[]
}

beforeEach(async () => {
  for (const collection of [scans, nodes, events]) collection.docs.length = 0
  vi.restoreAllMocks()
  await nodes.insertMany([
    nodeDoc({ _id: N1, name: 'node-1', builtIn: false }),
    nodeDoc({ _id: N2, name: 'node-2', builtIn: false }),
    nodeDoc({ _id: N3, name: 'node-3', builtIn: false }),
  ])
})

describe('mergeAllocations', () => {
  it('merges per node: an omitted value keeps the stored one, null removes it, a node without both values goes', () => {
    const current = [alloc(N1, 2, 4), alloc(N2, 3)]
    expect(
      mergeAllocations(
        current,
        [
          { nodeId: N3, maxWorkers: 0 },
          { nodeId: N1, workers: 3 },
        ],
        false,
      ),
    ).toEqual([alloc(N1, 3, 4), alloc(N2, 3), alloc(N3, null, 0)])
    expect(mergeAllocations(current, [{ nodeId: N1, maxWorkers: null }], false)).toEqual([alloc(N1, 2), alloc(N2, 3)])
    expect(mergeAllocations(current, [{ nodeId: N2, workers: null }], false)).toEqual([alloc(N1, 2, 4)])
    expect(mergeAllocations(current, [{ nodeId: N1, workers: null, maxWorkers: null }, { nodeId: N2 }], false)).toEqual([alloc(N2, 3)])
  })

  it('replaces the whole list with replace, lowercases node ids and sorts by node id', () => {
    expect(
      mergeAllocations(
        [alloc(N1, 2)],
        [
          { nodeId: N3.toUpperCase(), workers: 1 },
          { nodeId: N2, maxWorkers: 5 },
        ],
        true,
      ),
    ).toEqual([alloc(N2, null, 5), alloc(N3, 1)])
    expect(mergeAllocations([alloc(N1, 2)], [], true)).toEqual([])
    expect(allocatedWorkers([alloc(N1, 2, 4), alloc(N2, null, 0), alloc(N3, 5)])).toBe(7)
  })
})

describe('updateScanNodeAllocationsBody', () => {
  it('needs nodes or workers, nodes with replace, unique nodes and an allocation within the same entry’s limit', () => {
    const issues = (body: unknown) => updateScanNodeAllocationsBody.safeParse(body).error?.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    expect(issues({})).toEqual([': nodes or workers is required'])
    expect(issues({ workers: 4, replace: true })).toEqual(['nodes: replace needs nodes (an empty list clears them)'])
    expect(
      issues({
        nodes: [
          { nodeId: N1, workers: 1 },
          { nodeId: N1.toUpperCase(), maxWorkers: 2 },
        ],
      }),
    ).toEqual(['nodes.1.nodeId: duplicate node'])
    expect(issues({ nodes: [{ nodeId: N1, workers: 3, maxWorkers: 2 }] })).toEqual(['nodes.0.workers: must be at most maxWorkers'])
    expect(issues({ nodes: [{ nodeId: N1, workers: 0 }] })).toHaveLength(1)
    expect(issues({ nodes: [{ nodeId: N1, maxWorkers: -1 }] })).toHaveLength(1)
    expect(issues({ nodes: [{ nodeId: 'node-1', workers: 1 }] })).toHaveLength(1)
    expect(issues({ nodes: Array.from({ length: 65 }, () => ({ nodeId: N1 })) })?.[0]).toMatch(/^nodes:/)
    expect(issues({ nodes: [{ nodeId: N1, workers: null, maxWorkers: null }], replace: false })).toBeUndefined()
    expect(issues({ nodes: [], replace: true })).toBeUndefined()
  })

  it('takes the same entries in startScan', () => {
    expect(startScanBody.safeParse({ revision: 'echo@1', nodeAllocations: [{ nodeId: N1, workers: 2 }] }).success).toBe(true)
    expect(startScanBody.safeParse({ revision: 'echo@1', nodeAllocations: [{ nodeId: N1, workers: 2, extra: 1 }] }).success).toBe(false)
  })
})

describe('updateScanNodeAllocations', () => {
  it('merges the nodes into the stored list, sets the workers and records the change', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N2, 3)] })
    const updated = await updateScanNodeAllocations(
      scan,
      patch({
        nodes: [
          { nodeId: N3, workers: 10 },
          { nodeId: N1, maxWorkers: 0 },
        ],
        workers: 20,
      }),
      admin,
      config,
    )
    expect(updated.nodeAllocations).toEqual([alloc(N1, null, 0), alloc(N2, 3), alloc(N3, 10)])
    expect(stored()).toMatchObject({ nodeAllocations: [alloc(N1, null, 0), alloc(N2, 3), alloc(N3, 10)], settings: { workers: 20 } })
    expect(events.docs).toEqual([
      expect.objectContaining({
        type: 'scan.nodeAllocationsChanged',
        level: 'info',
        scanId: SCAN,
        userId: 'user-a',
        spaceId: 'user-a',
        groupId: null,
        message: 'node allocations changed: 13 of 20 workers allocated on 3 nodes',
        data: { nodes: [alloc(N1, null, 0), alloc(N2, 3), alloc(N3, 10)], workers: 20, by: ADMIN_ID },
      }),
      // the workers changed: scan.scaled as from scaleScan
      expect.objectContaining({
        type: 'scan.scaled',
        level: 'info',
        scanId: SCAN,
        userId: 'user-a',
        spaceId: 'user-a',
        message: `scaled to 20 workers × ${scan.settings.processes} processes`,
        data: { workers: 20, processes: scan.settings.processes },
      }),
    ])
  })

  it('names a change of the workers alone as such', async () => {
    const scan = await seedScan()
    const scaled = await updateScanNodeAllocations(scan, patch({ workers: 12 }), admin, config)
    await updateScanNodeAllocations(scaled, patch({ nodes: [{ nodeId: N1, workers: 2 }] }), admin, config)
    const allocated = await updateScanNodeAllocations(stored(), patch({ workers: 14 }), admin, config)
    expect(allocated.nodeAllocations).toEqual([alloc(N1, 2)])
    expect(events.docs.map((event) => [event.type, event.message])).toEqual([
      ['scan.nodeAllocationsChanged', 'workers set to 12; no node allocations'],
      ['scan.scaled', `scaled to 12 workers × ${scan.settings.processes} processes`],
      ['scan.nodeAllocationsChanged', 'node allocations changed: 2 of 12 workers allocated on 1 node'],
      ['scan.nodeAllocationsChanged', 'workers set to 14; 2 allocated on 1 node'],
      ['scan.scaled', `scaled to 14 workers × ${scan.settings.processes} processes`],
    ])
  })

  it('replaces the list with replace and stores an emptied list as an absent field', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N1, 2), alloc(N2, 3)] })
    const replaced = await updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N3, workers: 1 }], replace: true }), admin, config)
    expect(replaced.nodeAllocations).toEqual([alloc(N3, 1)])
    const cleared = await updateScanNodeAllocations(replaced, patch({ nodes: [], replace: true }), admin, config)
    expect(cleared.nodeAllocations).toBeUndefined()
    expect('nodeAllocations' in stored()).toBe(false)
    expect(events.docs.at(-1)).toMatchObject({ message: 'node allocations removed; every worker floats', data: { nodes: [], workers: 10 } })
  })

  it('writes nothing when nothing changes', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N1, 2)] })
    const spy = vi.spyOn(scans, 'findOneAndUpdate')
    expect(await updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N1, workers: 2 }], workers: 10 }), admin, config)).toEqual(scan)
    expect(spy).not.toHaveBeenCalled()
    expect(events.docs).toHaveLength(0)
  })

  it('refuses a node that does not exist, does not match the node selector or cannot run the revision', async () => {
    await nodes.updateOne({ _id: N2 }, { $set: { pool: 'gpu' } })
    await nodes.updateOne({ _id: N3 }, { $set: { labels: { region: 'us' } } })
    const scan = await seedScan({ settings: { workers: 10, nodeSelector: { pool: 'shared', labels: { region: 'eu' } } } })
    await nodes.updateOne({ _id: N1 }, { $set: { labels: { region: 'eu' } } })
    expect(
      await issuesOf(
        updateScanNodeAllocations(
          scan,
          patch({
            nodes: [
              { nodeId: GONE, workers: 1 },
              { nodeId: N2, workers: 1 },
              { nodeId: N3, maxWorkers: 1 },
              { nodeId: N1, workers: 1 },
            ],
          }),
          admin,
          config,
        ),
      ),
    ).toEqual([
      { path: 'nodes.0.nodeId', message: 'node not found' },
      { path: 'nodes.1.nodeId', message: 'the node does not match the scan’s node selector' },
      { path: 'nodes.2.nodeId', message: 'the node does not match the scan’s node selector' },
    ])
    expect(stored().nodeAllocations).toBeUndefined()
  })

  it('checks the platform and Docker-in-Docker once the node reported them', async () => {
    await nodes.updateOne({ _id: N1 }, { $set: { 'info.arch': 'arm64' } })
    await nodes.updateOne({ _id: N2 }, { $set: { info: null } })
    const scan = await seedScan({ revision: { ...scanDoc().revision, privileged: true }, settings: { workers: 10, privileged: true } })
    expect(
      await issuesOf(
        updateScanNodeAllocations(
          scan,
          patch({
            nodes: [
              { nodeId: N1, workers: 1 },
              { nodeId: N2, workers: 1 },
              { nodeId: N3, workers: 1 },
            ],
          }),
          admin,
          config,
        ),
      ),
    ).toEqual([
      { path: 'nodes.0.nodeId', message: 'the node’s platform does not match the revision' },
      { path: 'nodes.2.nodeId', message: 'the node allows no Docker-in-Docker (privileged) workers' },
    ])
    await nodes.updateOne({ _id: N3 }, { $set: { 'info.dindMode': 'sysbox' } })
    const updated = await updateScanNodeAllocations(
      scan,
      patch({
        nodes: [
          { nodeId: N2, workers: 1 },
          { nodeId: N3, workers: 1 },
        ],
      }),
      admin,
      config,
    )
    expect(updated.nodeAllocations).toEqual([alloc(N2, 1), alloc(N3, 1)])
  })

  it('removes the entry of a deleted node without checking it', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(GONE, 4), alloc(N1, 1)] })
    const updated = await updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: GONE, workers: null, maxWorkers: null }] }), admin, config)
    expect(updated.nodeAllocations).toEqual([alloc(N1, 1)])
  })

  it('keeps the allocations within the scan’s workers and every allocation within its node’s limit', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N1, 6, 8)] })
    expect(await issuesOf(updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N2, workers: 5 }] }), admin, config))).toEqual([
      { path: 'nodes', message: 'the node allocations sum to 11 workers, more than the scan’s 10; raise workers in the same request' },
    ])
    expect(await issuesOf(updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N2, workers: 5 }], workers: 9 }), admin, config))).toEqual([
      { path: 'workers', message: 'must be at least the sum of the node allocations (11)' },
    ])
    expect(await issuesOf(updateScanNodeAllocations(scan, patch({ workers: 101 }), admin, config))).toEqual([
      { path: 'workers', message: 'must be between 1 and 100' },
    ])
    expect(await issuesOf(updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N1, maxWorkers: 5 }] }), admin, config))).toEqual([
      { path: 'nodes.0.maxWorkers', message: 'the node allocation (6) must be at most the scan node limit (5)' },
    ])
    expect(await issuesOf(updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N1, workers: 9 }] }), admin, config))).toEqual([
      { path: 'nodes.0.workers', message: 'the node allocation (9) must be at most the scan node limit (8)' },
    ])
    const raised = await updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N2, workers: 5 }], workers: 11 }), admin, config)
    expect(raised).toMatchObject({ nodeAllocations: [alloc(N1, 6, 8), alloc(N2, 5)], settings: { workers: 11 } })
  })

  it('holds at most 64 nodes', async () => {
    const many = Array.from({ length: 64 }, (_, i) => alloc(`1a2b3c4d-0000-4aaa-8bbb-${String(i + 100).padStart(12, '0')}`, null, 1))
    const scan = await seedScan({ nodeAllocations: many })
    expect(await issuesOf(updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N1, maxWorkers: 1 }] }), admin, config))).toEqual([
      { path: 'nodes', message: 'a scan has node allocations on at most 64 nodes' },
    ])
  })

  it('is allowed while the scan is creating, running or paused', async () => {
    for (const state of ['creating', 'paused'] as const) {
      scans.docs.length = 0
      const scan = await seedScan({ state })
      expect((await updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N1, workers: 1 }] }), admin, config)).nodeAllocations).toEqual([alloc(N1, 1)])
    }
    scans.docs.length = 0
    const completed = await seedScan({ state: 'completed' })
    const error = await failure(updateScanNodeAllocations(completed, patch({ nodes: [{ nodeId: N1, workers: 1 }] }), admin, config))
    expect(error).toMatchObject({ code: 'invalidState', details: { state: 'completed', allowed: ['creating', 'running', 'paused'] } })
    expect(error.message).toContain('changing the node allocations requires')
  })

  it('decides again on the fresh scan after a lost race, then gives up with 409', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N1, 2)] })
    const original = scans.findOneAndUpdate.bind(scans)
    let interfere = 1
    vi.spyOn(scans, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      if (interfere-- > 0) stored().nodeAllocations = [alloc(N1, 2), alloc(N2, 4)]
      return original(filter, update, options)
    })
    const updated = await updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N3, workers: 3 }] }), admin, config)
    expect(updated.nodeAllocations).toEqual([alloc(N1, 2), alloc(N2, 4), alloc(N3, 3)])
    expect(events.docs).toHaveLength(1)

    // The fresh scan is checked again: the concurrent allocation leaves no room for this one.
    interfere = 1
    vi.spyOn(scans, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      if (interfere-- > 0) stored().nodeAllocations = [alloc(N1, 2), alloc(N2, 4), alloc(N3, 3)]
      return original(filter, update, options)
    })
    expect(await issuesOf(updateScanNodeAllocations(scan, patch({ nodes: [{ nodeId: N3, workers: 5 }] }), admin, config))).toEqual([
      { path: 'nodes', message: 'the node allocations sum to 11 workers, more than the scan’s 10; raise workers in the same request' },
    ])

    let round = 0
    vi.spyOn(scans, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      stored().settings.workers = 10 + ++round
      return original(filter, update, options)
    })
    const error = await failure(updateScanNodeAllocations(structuredClone(stored()), patch({ nodes: [{ nodeId: N1, workers: 1 }] }), admin, config))
    expect(error).toMatchObject({ code: 'invalidState', message: 'the scan changed concurrently; try again' })
    expect(round).toBe(2)
  })

  it('matches an unchanged scan with or without an empty stored list', () => {
    expect(sameAllocationsFilter({})).toEqual({ $or: [{ nodeAllocations: { $exists: false } }, { nodeAllocations: [] }] })
    expect(sameAllocationsFilter({ nodeAllocations: [] })).toEqual({ $or: [{ nodeAllocations: { $exists: false } }, { nodeAllocations: [] }] })
    expect(sameAllocationsFilter({ nodeAllocations: [alloc(N1, 1)] })).toEqual({ nodeAllocations: [alloc(N1, 1)] })
  })
})

describe('scaleScan with node allocations', () => {
  it('never scales below the sum of the node allocations', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N1, 4), alloc(N2, 2, 3), alloc(N3, null, 0)] })
    expect(await issuesOf(scaleScan(scan, { workers: 5 }, config))).toEqual([
      { path: 'workers', message: 'must be at least 6, the sum of the scan’s node allocations' },
    ])
    expect((await scaleScan(scan, { workers: 6 }, config)).settings.workers).toBe(6)
    expect((await scaleScan(structuredClone(stored()), { processes: 4 }, config)).settings).toMatchObject({ workers: 6, processes: 4 })
  })

  it('checks an allocation written meanwhile again', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N1, 4)] })
    const original = scans.findOneAndUpdate.bind(scans)
    let interfere = 1
    vi.spyOn(scans, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      if (interfere-- > 0) stored().nodeAllocations = [alloc(N1, 4), alloc(N2, 3)]
      return original(filter, update, options)
    })
    expect(await issuesOf(scaleScan(scan, { workers: 5 }, config))).toEqual([
      { path: 'workers', message: 'must be at least 7, the sum of the scan’s node allocations' },
    ])
    expect(stored().settings.workers).toBe(10)
  })
})

describe('removeNodeFromAllocations (deleteNode)', () => {
  it('removes the node from every scan that still exists, terminal ones included, with an event per scan', async () => {
    const other = '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d'
    const done = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e'
    const solo = '8c9d0e1f-2a3b-4c4d-8e5f-6a7b8c9d0e1f'
    const gone = '9d0e1f2a-3b4c-4d5e-8f6a-7b8c9d0e1f2a'
    await seedScan({ nodeAllocations: [alloc(N1, 2), alloc(N2, 3, 5)] })
    await scans.insertMany([
      scanDoc({ _id: other, state: 'paused', nodeAllocations: [alloc(N1, 1)] }),
      // a retry of failed analyses runs a terminal scan again: its entries of a deleted node go too
      scanDoc({ _id: done, state: 'completed', nodeAllocations: [alloc(N2, 1)] }),
      scanDoc({ _id: solo, state: 'creating', nodeAllocations: [alloc(N2, null, 0)] }),
      scanDoc({ _id: gone, state: 'deleting', nodeAllocations: [alloc(N2, 1)] }),
    ])
    expect(await removeNodeFromAllocations(N2, ADMIN_ID)).toBe(3)
    expect(stored().nodeAllocations).toEqual([alloc(N1, 2)])
    const byId = (id: string) => scans.docs.find((doc) => doc._id === id) as unknown as ScanDoc
    expect('nodeAllocations' in byId(solo)).toBe(false)
    expect('nodeAllocations' in byId(done)).toBe(false)
    expect(byId(other).nodeAllocations).toEqual([alloc(N1, 1)])
    expect(byId(gone).nodeAllocations).toEqual([alloc(N2, 1)])
    expect(events.docs.map((event) => [event.scanId, event.nodeId, event.data])).toEqual([
      [SCAN, N2, { nodes: [alloc(N1, 2)], workers: 10, by: ADMIN_ID, reason: 'nodeDeleted' }],
      [done, N2, { nodes: [], workers: 1, by: ADMIN_ID, reason: 'nodeDeleted' }],
      [solo, N2, { nodes: [], workers: 1, by: ADMIN_ID, reason: 'nodeDeleted' }],
    ])
    expect(events.docs.map((event) => event.message)).toEqual([
      'node allocations changed: 2 of 10 workers allocated on 1 node (node deleted)',
      'node allocations removed; every worker floats (node deleted)',
      'node allocations removed; every worker floats (node deleted)',
    ])
  })
})

describe('the Scan representation', () => {
  it('lists the node allocations with the node names, null for a deleted node', async () => {
    const scan = await seedScan({ nodeAllocations: [alloc(N1, 2), alloc(GONE, null, 0)] })
    const names = await loadAllocationNodeNames(scan)
    expect(toApiScan(scan, {}, undefined, names).nodeAllocations).toEqual([
      { nodeId: N1, nodeName: 'node-1', workers: 2, maxWorkers: null },
      { nodeId: GONE, nodeName: null, workers: null, maxWorkers: 0 },
    ])
    expect(toApiScan(scanDoc(), {}).nodeAllocations).toEqual([])
    const spy = vi.spyOn(nodes, 'find')
    expect(await loadAllocationNodeNames(scanDoc())).toEqual(new Map())
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('OpenAPI', () => {
  type Schema = {
    type?: unknown
    required?: string[]
    maxItems?: number
    minimum?: number
    maximum?: number
    items?: Schema
    properties?: Record<string, Schema>
  }

  it('declares updateScanNodeAllocations admin-only, destructive and no MCP tool, with the bounds of the schemas', () => {
    const document = routeOpenApiDocument()
    const operation = routeOperation(document, 'updateScanNodeAllocations') as Record<string, unknown> & {
      requestBody: { content: { 'application/json': { schema: Schema } } }
    }
    expect(operation).toMatchObject({ 'x-scantor-scope': 'admin', 'x-admin-only': true, 'x-mcp': false, 'x-destructive': true, tags: ['scans'] })
    const body = operation.requestBody.content['application/json'].schema
    expect(body.properties?.nodes).toMatchObject({ maxItems: NODE_ALLOCATIONS_MAX, items: { $ref: '#/components/schemas/NodeAllocationInput' } })
    const schemas = document.components.schemas as Record<string, Schema>
    expect(schemas.NodeAllocationInput).toMatchObject({
      required: ['nodeId'],
      properties: { workers: { minimum: 1, maximum: 100_000 }, maxWorkers: { minimum: 0, maximum: 100_000 } },
    })
    expect(schemas.StartScan?.properties?.nodeAllocations).toMatchObject({ maxItems: NODE_ALLOCATIONS_MAX })
    expect(schemas.Scan?.required).toContain('nodeAllocations')
    expect(schemas.Scan?.properties?.nodeAllocations?.items?.required).toEqual(['nodeId', 'nodeName', 'workers', 'maxWorkers'])
  })
})

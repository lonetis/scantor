import { describe, expect, it } from 'vitest'
import type { ScantorNode } from '../../shared/types/nodes'
import type { ScanNodeAllocation } from '../../shared/types/scans'
import {
  allocatableScanChoice,
  allocatedWorkers,
  allocationEntries,
  allocationIssues,
  allocationNodeChoices,
  allocationRowName,
  allocationRowProblems,
  allocationRows,
  allocationText,
  filledAllocationRows,
  floatingWorkers,
  newAllocationRow,
  sameAllocationEntries,
  scanWorkersProblem,
  selectorProblem,
  singleAllocationErrorText,
  type NodeAllocationRow,
} from '../../app/utils/node-allocations'

// The pure helpers of the node allocation editor (docs/ui.md §5.12, §5.13; docs/nodes.md §12.9).

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const C = '00000000-0000-4000-8000-00000000000c'

function node(id: string, name: string, overrides: Partial<ScantorNode> = {}): ScantorNode {
  return { id, name, state: 'online', pool: 'shared', labels: {}, ...overrides } as ScantorNode
}

function row(overrides: Partial<NodeAllocationRow>): NodeAllocationRow {
  return { ...newAllocationRow(), ...overrides }
}

const SHARED = { pool: 'shared', labels: {} }

describe('rows and entries', () => {
  it('turns the scan’s node allocations into rows and back into request entries', () => {
    const stored: ScanNodeAllocation[] = [
      { nodeId: A, nodeName: 'scan-eu-1', workers: 2, maxWorkers: null },
      { nodeId: B, nodeName: null, workers: null, maxWorkers: 0 },
    ]
    const rows = allocationRows(stored)
    expect(rows.map(({ nodeId, workers, maxWorkers, nodeName }) => ({ nodeId, workers, maxWorkers, nodeName }))).toEqual(stored)
    expect(new Set(rows.map((r) => r.key)).size).toBe(2)
    expect(allocationEntries(rows)).toEqual([
      { nodeId: A, workers: 2 },
      { nodeId: B, maxWorkers: 0 },
    ])
  })

  it('leaves rows without a node or without a value out of the request', () => {
    const rows = [row({ nodeId: null, workers: 3 }), row({ nodeId: A }), row({ nodeId: B, workers: 1, maxWorkers: 2 })]
    expect(filledAllocationRows(rows).map((r) => r.nodeId)).toEqual([B])
    expect(allocationEntries(rows)).toEqual([{ nodeId: B, workers: 1, maxWorkers: 2 }])
  })

  it('compares entries whatever their order and the case of the ids', () => {
    expect(
      sameAllocationEntries(
        [
          { nodeId: A, workers: 1 },
          { nodeId: B, maxWorkers: 0 },
        ],
        [
          { nodeId: B, maxWorkers: 0 },
          { nodeId: A.toUpperCase(), workers: 1 },
        ],
      ),
    ).toBe(true)
    expect(sameAllocationEntries([{ nodeId: A, workers: 1 }], [{ nodeId: A, workers: 2 }])).toBe(false)
    expect(sameAllocationEntries([{ nodeId: A, workers: 1 }], [{ nodeId: A, workers: 1, maxWorkers: 1 }])).toBe(false)
    expect(sameAllocationEntries([], [])).toBe(true)
  })

  it('sums the allocations and the floating rest', () => {
    const entries = [{ workers: 2 }, { workers: null }, { workers: 3 }]
    expect(allocatedWorkers(entries)).toBe(5)
    expect(floatingWorkers(8, entries)).toBe(3)
    expect(floatingWorkers(4, entries)).toBe(0)
  })
})

describe('row problems', () => {
  it('names a node chosen twice, a row without a value, an allocation above the limit and a value without a node', () => {
    const first = row({ nodeId: A, workers: 1 })
    const twice = row({ nodeId: A, maxWorkers: 2 })
    const empty = row({ nodeId: B })
    const above = row({ nodeId: C, workers: 3, maxWorkers: 2 })
    const nodeless = row({ nodeId: null, maxWorkers: 0 })
    const blank = row({})
    const problems = allocationRowProblems([first, twice, empty, above, nodeless, blank])
    expect(Object.fromEntries(problems)).toEqual({
      [twice.key]: 'This node already has a row',
      [empty.key]: 'Set allocated workers, a limit or both',
      [above.key]: 'The allocated workers must be at most the limit',
      [nodeless.key]: 'Choose a node',
    })
  })

  it('accepts an allocation equal to its limit and a limit of 0', () => {
    expect(allocationRowProblems([row({ nodeId: A, workers: 2, maxWorkers: 2 }), row({ nodeId: B, maxWorkers: 0 })]).size).toBe(0)
  })
})

describe('node choices', () => {
  it('explains a node the scan’s node selector excludes', () => {
    expect(selectorProblem(node(A, 'a'), SHARED)).toBeNull()
    expect(selectorProblem(node(A, 'a', { pool: 'eu' }), SHARED)).toBe('pool eu, not shared')
    expect(selectorProblem(node(A, 'a', { labels: { zone: 'b' } }), { pool: 'shared', labels: { zone: 'a', tier: 'x' } })).toBe('without zone=a, tier=x')
    expect(selectorProblem(node(A, 'a', { labels: { zone: 'a', extra: '1' } }), { pool: 'shared', labels: { zone: 'a' } })).toBeNull()
  })

  it('disables nodes of other rows and of other pools, keeps the row’s own node and lists a deleted one', () => {
    const nodes = [node(A, 'scan-a'), node(B, 'scan-b', { pool: 'eu' }), node(C, 'scan-c', { state: 'offline' })]
    const own = row({ nodeId: B, maxWorkers: 0 })
    const other = row({ nodeId: C, workers: 1 })
    const gone = row({ nodeId: '00000000-0000-4000-8000-0000000000ff', workers: 1, nodeName: null })
    const rows = [own, other, gone]
    expect(allocationNodeChoices(nodes, SHARED, rows, own)).toEqual([
      { label: 'scan-a', value: A, description: 'online', disabled: false },
      { label: 'scan-b', value: B, description: 'pool eu, not shared', disabled: false },
      { label: 'scan-c', value: C, description: 'in another row', disabled: true },
    ])
    expect(allocationNodeChoices(nodes, SHARED, rows, other)[1]).toMatchObject({ value: B, disabled: true })
    expect(allocationNodeChoices(nodes, SHARED, rows, gone).at(-1)).toEqual({
      label: 'node 00000000',
      value: '00000000-0000-4000-8000-0000000000ff',
      description: 'not found',
      disabled: false,
    })
  })

  it('names rows by their node, the stored name or their position', () => {
    const nodes = [node(A, 'scan-\u001b[31ma')]
    expect(allocationRowName(row({ nodeId: A }), 0, nodes)).toBe('scan-a')
    expect(allocationRowName(row({ nodeId: B, nodeName: 'old-name' }), 1, nodes)).toBe('old-name')
    expect(allocationRowName(row({ nodeId: B }), 1, nodes)).toBe('node 00000000')
    expect(allocationRowName(row({}), 2, nodes)).toBe('node allocation 3')
  })
})

describe('server issues', () => {
  it('maps issues of the sent rows to their keys and keeps the others as text', () => {
    const sent = [row({ nodeId: A, workers: 1 }), row({ nodeId: B, maxWorkers: 0 })]
    const mapped = allocationIssues(
      [
        { path: 'nodes.1.nodeId', message: 'node not found' },
        { path: 'nodes.1.maxWorkers', message: 'too low' },
        { path: 'workers', message: 'must be at least 3' },
        { path: 'nodes.7.nodeId', message: 'out of range' },
        { path: '', message: 'invalid node allocations' },
      ],
      sent,
      'nodes',
    )
    expect(Object.fromEntries(mapped.rows)).toEqual({ [sent[1]!.key]: 'node not found; too low' })
    expect(mapped.other).toEqual(['workers: must be at least 3', 'nodes.7.nodeId: out of range', 'invalid node allocations'])
    expect(Object.fromEntries(allocationIssues([{ path: 'nodeAllocations.0', message: 'set workers' }], sent, 'nodeAllocations').rows)).toEqual({
      [sent[0]!.key]: 'set workers',
    })
  })
})

describe('settings card text', () => {
  it('lists the allocation and the limit, a deleted node by its short id', () => {
    expect(allocationText({ nodeId: A, nodeName: 'scan-eu-1', workers: 2, maxWorkers: 3 })).toBe('scan-eu-1: 2 workers, limit 3')
    expect(allocationText({ nodeId: A, nodeName: 'scan-eu-1', workers: 1, maxWorkers: null })).toBe('scan-eu-1: 1 worker')
    expect(allocationText({ nodeId: B, nodeName: null, workers: null, maxWorkers: 0 })).toBe('00000000 (deleted node): limit 0')
  })
})

describe('allocatableScanChoice', () => {
  const scan = {
    id: '6c1d2e3f-4a5b-4c6d-8e7f-901234567890',
    name: 'tranco\u001b[31m-top' as string | null,
    state: 'running' as const,
    revision: { id: 'r', number: 3, ref: 'echo@3' },
    settings: { workers: 4, processes: 1 },
  }

  it('names the scan, its revision, state and workers', () => {
    expect(allocatableScanChoice(scan)).toEqual({ label: 'tranco-top', value: scan.id, description: 'echo@3 · running · 4 workers' })
  })

  it('falls back to the short id of an unnamed scan', () => {
    expect(allocatableScanChoice({ ...scan, name: null, settings: { workers: 1, processes: 1 } })).toEqual({
      label: 'Scan 6c1d2e3f',
      value: scan.id,
      description: 'echo@3 · running · 1 worker',
    })
  })
})

describe('scanWorkersProblem', () => {
  it('explains an allocation above the scan’s workers, which no other node can make fit', () => {
    expect(scanWorkersProblem(3, 2)).toBe('The scan has only 2 runner workers: scale the scan first (“Scale scan” on its page).')
    expect(scanWorkersProblem(2, 1)).toBe('The scan has only 1 runner worker: scale the scan first (“Scale scan” on its page).')
    expect(scanWorkersProblem(2, 2)).toBeNull()
    expect(scanWorkersProblem(null, 2)).toBeNull()
  })
})

describe('singleAllocationErrorText', () => {
  it('turns the issues of a one-node request into sentences, else keeps the message', () => {
    expect(
      singleAllocationErrorText(
        [
          { path: 'nodes.0.nodeId', message: 'the node does not match the scan’s node selector' },
          { path: 'nodes', message: 'a scan has node allocations on at most 64 nodes' },
        ],
        'invalid node allocations',
      ),
    ).toBe('The node does not match the scan’s node selector. A scan has node allocations on at most 64 nodes.')
    expect(singleAllocationErrorText([], 'scan is completed')).toBe('scan is completed')
  })

  it('points the sum of the node allocations to the scan page instead of a workers field the card does not have', () => {
    expect(
      singleAllocationErrorText(
        [{ path: 'nodes', message: 'the node allocations sum to 14 workers, more than the scan’s 12; raise workers in the same request' }],
        'invalid node allocations',
      ),
    ).toBe(
      'The node allocations sum to 14 workers, more than the scan’s 12. Scale the scan first (“Scale scan” on its page) or lower its node allocations on other nodes (“Node allocations”).',
    )
    // The same text under another path is kept as it is.
    expect(singleAllocationErrorText([{ path: 'nodes.0.workers', message: 'the node allocations sum to 3 workers; x' }], 'f')).toBe(
      'The node allocations sum to 3 workers; x.',
    )
  })
})

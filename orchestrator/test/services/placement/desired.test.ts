import { describe, expect, it } from 'vitest'
import {
  ALLOCATION_CHANGED,
  desiredProcesses,
  LIMIT_LOWERED,
  orderVictims,
  planDesiredWorkers,
  wantedWorkers,
} from '../../../server/services/placement/desired'
import { NodeView } from '../../../server/services/placement/node-view'
import { canonicalJson, specHash } from '../../../server/services/placement/spec'
import type { DesiredPlan, PlacementSnapshot } from '../../../server/services/placement/types'
import { allocation, at, node, scan, snapshot, worker } from './helpers'

// Placement phase 1 (docs/nodes.md §12.1): desired worker counts per scan and role, victims on scale-in, the
// processes each worker should run, and the spec hash recorded at placement.

const placed = (id: string, scanId: string, overrides = {}) =>
  worker(id, scanId, { state: 'running', nodeId: 'n1', processes: { desired: 1, assigned: 1, running: 1 }, ...overrides })

describe('wantedWorkers', () => {
  it('wants one scheduler while scheduling is pending or running, plus the runner count, for running scans only', () => {
    expect(wantedWorkers(scan('s1', { schedulingState: 'pending', settings: { workers: 3 } }))).toEqual({ scheduler: 1, runner: 3 })
    expect(wantedWorkers(scan('s1', { schedulingState: 'running', settings: { workers: 3 } }))).toEqual({ scheduler: 1, runner: 3 })
    for (const state of ['done', 'retrying', 'failed'] as const) {
      expect(wantedWorkers(scan('s1', { schedulingState: state, settings: { workers: 3 } }))).toEqual({ scheduler: 0, runner: 3 })
    }
    for (const state of ['creating', 'paused', 'completed', 'failed', 'cancelled', 'deleting', 'deleted'] as const) {
      expect(wantedWorkers(scan('s1', { state }))).toEqual({ scheduler: 0, runner: 0 })
    }
    expect(wantedWorkers(undefined)).toEqual({ scheduler: 0, runner: 0 })
  })

  it('gives runners the scan processes and schedulers one process', () => {
    expect(desiredProcesses(scan('s1', { settings: { processes: 6 } }), 'runner')).toBe(6)
    expect(desiredProcesses(scan('s1', { settings: { processes: 6 } }), 'scheduler')).toBe(1)
  })
})

describe('planDesiredWorkers', () => {
  it('inserts the missing scheduler and runners of a new scan', () => {
    const plan = planDesiredWorkers(snapshot({ scans: [scan('s1', { schedulingState: 'pending', settings: { workers: 2 } })] }))
    expect(plan.inserts).toEqual([
      { scanId: 's1', role: 'scheduler', count: 1 },
      { scanId: 's1', role: 'runner', count: 2 },
    ])
    expect(plan.stops).toEqual([])
    expect(plan.drains).toEqual([])
  })

  it('counts pending … backoff workers, not draining, stopped or lost ones', () => {
    const workers = [
      worker('p', 's1'),
      placed('a', 's1', { state: 'assigned' }),
      placed('d', 's1', { state: 'draining' }),
      placed('x', 's1', { state: 'stopped' }),
      placed('l', 's1', { state: 'lost' }),
    ]
    const plan = planDesiredWorkers(snapshot({ scans: [scan('s1', { schedulingState: 'done', settings: { workers: 4 } })], workers }))
    expect(plan.inserts).toEqual([{ scanId: 's1', role: 'runner', count: 2 }])
  })

  it('drains the scheduler once scheduling is done', () => {
    const plan = planDesiredWorkers(
      snapshot({ scans: [scan('s1', { schedulingState: 'done' })], workers: [placed('sched', 's1', { role: 'scheduler' }), placed('r1', 's1')] }),
    )
    expect(plan.drains).toEqual([{ workerId: 'sched', scanId: 's1', nodeId: 'n1', reason: 'scheduling finished' }])
    expect(plan.inserts).toEqual([])
  })

  it('stops pending workers and drains placed ones of paused, cancelled, terminal and deleted scans', () => {
    for (const [state, reason] of [
      ['paused', 'scan paused'],
      ['cancelled', 'scan cancelled'],
      ['completed', 'scan completed'],
      ['failed', 'scan failed'],
    ] as const) {
      const plan = planDesiredWorkers(snapshot({ scans: [scan('s1', { state })], workers: [worker('p', 's1'), placed('r', 's1')] }))
      expect(plan.stops, state).toEqual([{ workerId: 'p', scanId: 's1' }])
      expect(plan.drains, state).toEqual([{ workerId: 'r', scanId: 's1', nodeId: 'n1', reason }])
    }
    const orphan = planDesiredWorkers(snapshot({ workers: [placed('r', 'gone')] }))
    expect(orphan.drains).toEqual([{ workerId: 'r', scanId: 'gone', nodeId: 'n1', reason: 'scan deleted' }])
  })

  it('picks scale-in victims: pending first, then least busy, then on the most loaded node, then newest', () => {
    const nodes = [node('n1'), node('n2')]
    const workers = [
      placed('busy', 's1', { nodeId: 'n2' }),
      placed('idle-loaded', 's1', { nodeId: 'n1' }),
      placed('idle-empty', 's1', { nodeId: 'n2', createdAt: at(10) }),
      placed('extra-1', 's9', { nodeId: 'n1' }),
      placed('extra-2', 's9', { nodeId: 'n1' }),
      worker('pending', 's1'),
    ]
    const plan = planDesiredWorkers(
      snapshot({ scans: [scan('s1', { schedulingState: 'done', settings: { workers: 2 } }), scan('s9', { schedulingState: 'done', settings: { workers: 2 } })], workers, nodes, busy: { busy: 2 } }),
    )
    expect(plan.stops).toEqual([{ workerId: 'pending', scanId: 's1' }])
    expect(plan.drains).toEqual([{ workerId: 'idle-loaded', scanId: 's1', nodeId: 'n1', reason: 'scaled in' }])
  })

  it('orders victims of equal load by newest first', () => {
    const view = new NodeView([node('n1')], [])
    const victims = orderVictims([placed('old', 's1', { createdAt: at(0) }), placed('new', 's1', { createdAt: at(5) })], {}, view)
    expect(victims.map((victim) => victim.id)).toEqual(['new', 'old'])
  })

  it('updates processes.desired of runners to the scan setting, but not of the scheduler or victims', () => {
    const workers = [placed('r1', 's1', { processes: { desired: 2, assigned: 2, running: 2 } }), placed('sched', 's1', { role: 'scheduler' })]
    const plan = planDesiredWorkers(snapshot({ scans: [scan('s1', { settings: { workers: 1, processes: 4 } })], workers }))
    expect(plan.desiredUpdates).toEqual([{ workerId: 'r1', desired: 4 }])

    const shrinking = planDesiredWorkers(
      snapshot({ scans: [scan('s1', { schedulingState: 'done', settings: { workers: 1, processes: 4 } })], workers: [placed('r1', 's1'), placed('r2', 's1', { createdAt: at(5) })] }),
    )
    expect(shrinking.drains.map((drain) => drain.workerId)).toEqual(['r2'])
    expect(shrinking.desiredUpdates).toEqual([{ workerId: 'r1', desired: 4 }])
  })

  it('changes nothing when the counts match', () => {
    const plan = planDesiredWorkers(snapshot({ scans: [scan('s1')], workers: [placed('sched', 's1', { role: 'scheduler' }), placed('r1', 's1')] }))
    expect(plan).toEqual({ inserts: [], stops: [], drains: [], desiredUpdates: [] })
  })
})

describe('planDesiredWorkers: node allocations and scan node limits (§12.9)', () => {
  const nodes = [node('n1'), node('n2'), node('n3')]
  // runners created one second apart: the victim order drains the newest first
  const on = (id: string, nodeId: string, second = 0, overrides = {}) => placed(id, 's1', { nodeId, createdAt: at(second), ...overrides })
  const plan = (
    workers: number,
    nodeAllocations: ReturnType<typeof allocation>[],
    runners: ReturnType<typeof worker>[],
    parts: Partial<PlacementSnapshot> = {},
  ) =>
    planDesiredWorkers(
      snapshot({ scans: [scan('s1', { schedulingState: 'done', settings: { workers }, nodeAllocations })], workers: runners, nodes, ...parts }),
    )
  const drained = (result: DesiredPlan) => result.drains.map((drain) => [drain.workerId, drain.nodeId, drain.reason])

  it.each([
    ['a fully manual split', 3, [allocation('n1', 2), allocation('n2', 1)]],
    ['an allocation with floating runners', 3, [allocation('n1', 1)]],
    ['scan node limits only', 3, [allocation('n1', null, 1)]],
  ])('inserts the runners of a new scan like any other (%s): settings.workers stays the total', (_name, workers, nodeAllocations) => {
    const result = plan(workers, nodeAllocations, [])
    expect(result).toEqual({ inserts: [{ scanId: 's1', role: 'runner', count: 3 }], stops: [], drains: [], desiredUpdates: [] })
  })

  it('changes nothing while the runners match their allocations, limits and floating budget', () => {
    const runners = [on('a', 'n1'), on('b', 'n1', 1), on('c', 'n2', 2), on('d', 'n3', 3)]
    expect(plan(4, [allocation('n1', 2), allocation('n2', 1, 1)], runners)).toEqual({ inserts: [], stops: [], drains: [], desiredUpdates: [] })
    // floating runners may stand on an allocated node: n1 keeps its 2 allocated runners and one floats
    expect(plan(4, [allocation('n1', 2)], [on('a', 'n1'), on('b', 'n1', 1), on('c', 'n1', 2), on('d', 'n2', 3)]).drains).toEqual([])
  })

  it('drains floating runners above the floating budget after an allocation grew, and inserts the runners it misses', () => {
    // n1's allocation grew from 1 to 3 runners: the floating budget shrank from 3 to 1; the victim order drains on
    // the most loaded node first
    const runners = [on('a', 'n1'), on('b', 'n2', 1), on('c', 'n2', 2), on('d', 'n3', 3)]
    const result = plan(4, [allocation('n1', 3)], runners)
    expect(drained(result)).toEqual([
      ['c', 'n2', ALLOCATION_CHANGED],
      ['b', 'n2', ALLOCATION_CHANGED],
    ])
    expect(result.inserts).toEqual([{ scanId: 's1', role: 'runner', count: 2 }])
    expect(result.stops).toEqual([])
  })

  it('drains the runners of a node whose allocation moved to another node, keeping the floating budget', () => {
    // the allocation moved from n2 (2 runners) to n3: all three runners float now, two of them beyond the budget of 1
    const runners = [on('a', 'n2'), on('b', 'n2', 1), on('c', 'n1', 2)]
    const result = plan(3, [allocation('n3', 2)], runners)
    expect(drained(result)).toEqual([
      ['b', 'n2', ALLOCATION_CHANGED],
      ['a', 'n2', ALLOCATION_CHANGED],
    ])
    expect(result.inserts).toEqual([{ scanId: 's1', role: 'runner', count: 2 }])
  })

  it.each([
    ['lowered to 1', 1, ['c', 'b']],
    ['lowered to 0 (never on the node)', 0, ['c', 'b', 'a']],
    ['at the runner count', 3, []],
  ])('drains the excess above a scan node limit %s and inserts replacements', (_name, maxWorkers, victims) => {
    const runners = [on('a', 'n1'), on('b', 'n1', 1), on('c', 'n1', 2), on('d', 'n2', 3)]
    const result = plan(4, [allocation('n1', null, maxWorkers)], runners)
    expect(drained(result)).toEqual(victims.map((id) => [id, 'n1', LIMIT_LOWERED]))
    expect(result.inserts).toEqual(victims.length > 0 ? [{ scanId: 's1', role: 'runner', count: victims.length }] : [])
  })

  it('keeps on an allocated node the runners the victim order ranks last (busiest, then oldest)', () => {
    // three runners on n1, two of them allocated: the floating one beyond the budget of 0 drains
    const runners = [on('a', 'n1'), on('b', 'n1', 1), on('c', 'n1', 2)]
    expect(drained(plan(2, [allocation('n1', 2)], runners))).toEqual([['c', 'n1', 'scaled in']])
    expect(drained(plan(2, [allocation('n1', 2)], runners, { busy: { a: 3, b: 2 } }))).toEqual([['c', 'n1', 'scaled in']])
    expect(drained(plan(2, [allocation('n1', 2)], runners, { busy: { c: 3, b: 2 } }))).toEqual([['a', 'n1', 'scaled in']])
  })

  it('lets the runners above a lowered allocation stay on the node as floating ones, unless a limit keeps them away', () => {
    // n1's allocation went from 3 to 1: two of its runners float now, within the floating budget of 3
    const runners = [on('a', 'n1'), on('b', 'n1', 1), on('c', 'n1', 2), on('d', 'n2', 3)]
    expect(plan(4, [allocation('n1', 1)], runners)).toEqual({ inserts: [], stops: [], drains: [], desiredUpdates: [] })
    // with a scan node limit of 1 as well, they drain and the inserts float elsewhere
    const limited = plan(4, [allocation('n1', 1, 1)], runners)
    expect(drained(limited)).toEqual([
      ['c', 'n1', LIMIT_LOWERED],
      ['b', 'n1', LIMIT_LOWERED],
    ])
    expect(limited.inserts).toEqual([{ scanId: 's1', role: 'runner', count: 2 }])
  })

  it('scales in by stopping pending runners first and never drains allocated runners', () => {
    const runners = [on('k1', 'n1'), on('k2', 'n1', 1), on('f1', 'n2', 2), worker('p1', 's1', { createdAt: at(3) }), worker('p2', 's1', { createdAt: at(4) })]
    // settings.workers 5 → 3: the floating runner fits the budget of 1, the pending ones stop
    const three = plan(3, [allocation('n1', 2)], runners)
    expect(three.stops.map((stop) => stop.workerId).sort()).toEqual(['p1', 'p2'])
    expect(three.drains).toEqual([])
    expect(three.inserts).toEqual([])
    // settings.workers 5 → 2: the floating runner drains as well
    const two = plan(2, [allocation('n1', 2)], runners)
    expect(drained(two)).toEqual([['f1', 'n2', 'scaled in']])
    expect(two.stops.map((stop) => stop.workerId).sort()).toEqual(['p1', 'p2'])
    expect(two.inserts).toEqual([])
  })

  it('names the victims of a write that scales in and moves an allocation: scaled in first, then node allocation changed', () => {
    // settings.workers 4 → 3 and n1's allocation 1 → 3 in one write: the budget of 0 drains all 3 floating runners,
    // one of them for the lower runner count, two to make room for n1's allocation
    const runners = [on('k', 'n1'), on('f1', 'n2', 1), on('f2', 'n2', 2), on('f3', 'n3', 3)]
    const result = plan(3, [allocation('n1', 3)], runners)
    expect(drained(result)).toEqual([
      ['f2', 'n2', 'scaled in'],
      ['f1', 'n2', ALLOCATION_CHANGED],
      ['f3', 'n3', ALLOCATION_CHANGED],
    ])
    expect(result.inserts).toEqual([{ scanId: 's1', role: 'runner', count: 2 }])
  })

  it('drains the excess above a limit before it keeps allocated runners, and counts the limit victims as scale-in first', () => {
    // n1: allocation 2, limit 3; 5 runners on n1 → 2 above the limit drain, 2 are kept, 1 floats within the budget
    const runners = ['a', 'b', 'c', 'd', 'e'].map((id, index) => on(id, 'n1', index))
    const result = plan(4, [allocation('n1', 2, 3)], runners)
    expect(drained(result)).toEqual([
      ['e', 'n1', LIMIT_LOWERED],
      ['d', 'n1', LIMIT_LOWERED],
    ])
    expect(result.inserts).toEqual([{ scanId: 's1', role: 'runner', count: 1 }])
  })

  it('keeps the missing runners of an allocation pending: no stop, no drain, no fallback', () => {
    // a node that is gone (or offline: its workers were lost) keeps its runners pending until it returns
    const pending = [worker('p1', 's1'), worker('p2', 's1', { createdAt: at(1) })]
    expect(plan(2, [allocation('gone', 2)], pending)).toEqual({ inserts: [], stops: [], drains: [], desiredUpdates: [] })
    expect(plan(3, [allocation('gone', 2)], [...pending, on('f', 'n1', 2)])).toEqual({ inserts: [], stops: [], drains: [], desiredUpdates: [] })
  })

  it('drains kept runners only as a last resort, when the allocations exceed the runner count', () => {
    const runners = [on('a', 'n1'), on('b', 'n1', 1), on('c', 'n2', 2), on('d', 'n2', 3)]
    const result = plan(2, [allocation('n1', 2), allocation('n2', 2)], runners)
    expect(drained(result)).toEqual([
      ['d', 'n2', 'scaled in'],
      ['c', 'n2', 'scaled in'],
    ])
    expect(result.inserts).toEqual([])
  })

  it('leaves the scheduler alone and treats scans that are not running like any other', () => {
    const scheduler = placed('sched', 's1', { role: 'scheduler', nodeId: 'n1' })
    const running = planDesiredWorkers(
      snapshot({ scans: [scan('s1', { settings: { workers: 1 }, nodeAllocations: [allocation('n1', null, 0)] })], workers: [scheduler, on('r', 'n2')], nodes }),
    )
    expect(running).toEqual({ inserts: [], stops: [], drains: [], desiredUpdates: [] })

    const paused = planDesiredWorkers(
      snapshot({ scans: [scan('s1', { state: 'paused', nodeAllocations: [allocation('n1', 1)] })], workers: [on('r', 'n1'), worker('p', 's1')], nodes }),
    )
    expect(paused.drains).toEqual([{ workerId: 'r', scanId: 's1', nodeId: 'n1', reason: 'scan paused' }])
    expect(paused.stops).toEqual([{ workerId: 'p', scanId: 's1' }])
    expect(paused.inserts).toEqual([])
  })

  it('never drains another scan’s workers for an allocation (no preemption)', () => {
    const others = ['o1', 'o2'].map((id) => placed(id, 's9', { nodeId: 'n1' }))
    const result = planDesiredWorkers(
      snapshot({
        scans: [
          scan('s1', { schedulingState: 'done', settings: { workers: 1 }, nodeAllocations: [allocation('n1', 1)] }),
          scan('s9', { schedulingState: 'done', settings: { workers: 2 } }),
        ],
        workers: others,
        nodes: [node('n1', { info: { maxWorkers: 2 } })],
      }),
    )
    expect(result).toEqual({ inserts: [{ scanId: 's1', role: 'runner', count: 1 }], stops: [], drains: [], desiredUpdates: [] })
  })

  it('gives the same plan for the same snapshot in any input order', () => {
    const scans = [
      scan('s1', { schedulingState: 'done', settings: { workers: 3 }, nodeAllocations: [allocation('n1', 2), allocation('n2', null, 0)] }),
      scan('s2', { schedulingState: 'done', settings: { workers: 2 }, nodeAllocations: [allocation('n3', 1, 1)] }),
    ]
    const workers = [
      on('a', 'n1'),
      on('b', 'n2', 1),
      on('c', 'n2', 1),
      on('d', 'n3', 2),
      worker('e', 's1', { createdAt: at(4) }),
      placed('f', 's2', { nodeId: 'n3' }),
      placed('g', 's2', { nodeId: 'n3', createdAt: at(1) }),
      placed('h', 's2', { nodeId: 'n1', createdAt: at(2) }),
    ]
    const reference = planDesiredWorkers(snapshot({ scans, workers, nodes }))
    expect(reference.drains.length).toBeGreaterThan(0)
    for (let round = 0; round < 5; round++) {
      const shuffled = snapshot({ scans: shuffle(scans, round), workers: shuffle(workers, round + 1), nodes: shuffle(nodes, round + 2) })
      expect(planDesiredWorkers(shuffled)).toEqual(reference)
    }
  })
})

describe('specHash', () => {
  const base = { repository: 'tasks/t1', digest: 'sha256:abc', privileged: false, dindMode: null, capAdd: ['NET_RAW', 'NET_BIND_SERVICE'] }

  it('hashes the canonical JSON of {image, privileged, dindMode, capAdd}', () => {
    const hash = specHash(base)
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(specHash({ ...base, capAdd: ['NET_BIND_SERVICE', 'NET_RAW'] })).toBe(hash)
    expect(specHash({ ...base, dindMode: 'sysbox', privileged: true })).not.toBe(hash)
    expect(specHash({ ...base, digest: 'sha256:def' })).not.toBe(hash)
  })

  it('serializes objects with sorted keys and drops undefined members', () => {
    expect(canonicalJson({ b: 1, a: [true, null, { d: 'x', c: undefined }] })).toBe('{"a":[true,null,{"d":"x"}],"b":1}')
  })
})

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items]
  let state = seed + 1
  for (let index = copy.length - 1; index > 0; index--) {
    state = (state * 1103515245 + 12345) % 2147483648
    const other = state % (index + 1)
    ;[copy[index], copy[other]] = [copy[other]!, copy[index]!]
  }
  return copy
}

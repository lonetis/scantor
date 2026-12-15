import { describe, expect, it } from 'vitest'
import { type NodeGaugeDoc, nodeGaugeSamples } from '../../../server/services/metrics/collect'

// The per-node gauges of /api/metrics (docs/deployment.md §13.1): heartbeat age, free disk, capacity (min of the
// reported value and the admin worker limit), the node resolver gauges of online nodes and whether a node enforces the
// opt-out list.

const NOW = Date.parse('2026-10-21T10:01:00.000Z')

function node(name: string, overrides: Partial<NodeGaugeDoc> = {}): NodeGaugeDoc {
  return {
    name,
    state: 'online',
    lastSeenAt: new Date(NOW - 15_000),
    maxWorkers: null,
    info: { diskFreeBytes: 100, maxWorkers: 8, resolver: { state: 'ready', stats: { queries: 1000, cacheHits: 750, qps: 12.5 } } },
    ...overrides,
  }
}

describe('nodeGaugeSamples', () => {
  it('samples heartbeat, disk and capacity of every node with info', () => {
    const samples = nodeGaugeSamples([node('a', { maxWorkers: 4 }), node('b', { state: 'pending', lastSeenAt: null, info: null })], NOW)
    expect(samples.states).toEqual(
      new Map([
        ['online', 1],
        ['pending', 1],
      ]),
    )
    expect(samples.heartbeat).toEqual([[{ node: 'a' }, 15]])
    expect(samples.disk).toEqual([[{ node: 'a' }, 100]])
    expect(samples.capacity).toEqual([[{ node: 'a' }, 4]])
  })

  it('samples the node resolver of online nodes', () => {
    const samples = nodeGaugeSamples(
      [
        node('ready'),
        node('failed', { info: { diskFreeBytes: 1, maxWorkers: 1, resolver: { state: 'failed', stats: null } } }),
        node('idle', { info: { diskFreeBytes: 1, maxWorkers: 1, resolver: { state: 'ready', stats: { queries: 0, cacheHits: 0, qps: 0 } } } }),
        node('offline', { state: 'offline' }),
        node('old-daemon', { info: { diskFreeBytes: 1, maxWorkers: 1 } }),
        node('invalid-report', { info: { diskFreeBytes: 1, maxWorkers: 1, resolver: null } }),
      ],
      NOW,
    )
    expect(samples.resolverReady).toEqual([
      [{ node: 'ready' }, 1],
      [{ node: 'failed' }, 0],
      [{ node: 'idle' }, 1],
    ])
    expect(samples.resolverQps).toEqual([
      [{ node: 'ready' }, 12.5],
      [{ node: 'idle' }, 0],
    ])
    expect(samples.resolverCacheHitRatio).toEqual([[{ node: 'ready' }, 0.75]])
  })
})

describe('the node metrics gauges', () => {
  const metrics = {
    cpu: { usage: 0.42 },
    load: { load1: 1.5 },
    memory: { totalBytes: 64, availableBytes: 48 },
    disk: { totalBytes: 1000 },
    network: { rxBytesPerSec: 125, txBytesPerSec: 64 },
    workers: { cpuCores: 1.5, memoryBytes: 2 },
  }

  it('samples what online nodes last reported, each value only when measured', () => {
    const samples = nodeGaugeSamples(
      [
        node('full', { metrics }),
        node('partial', { metrics: { cpu: { usage: 0.1 }, memory: { totalBytes: 8 } } }),
        node('offline', { state: 'offline', metrics }),
        node('invalid-report', { metrics: null }),
        node('old-daemon'),
      ],
      NOW,
    )
    expect(samples.cpuUsage).toEqual([
      [{ node: 'full' }, 0.42],
      [{ node: 'partial' }, 0.1],
    ])
    expect(samples.memoryTotal).toEqual([
      [{ node: 'full' }, 64],
      [{ node: 'partial' }, 8],
    ])
    expect(samples.load1).toEqual([[{ node: 'full' }, 1.5]])
    expect(samples.memoryAvailable).toEqual([[{ node: 'full' }, 48]])
    expect(samples.diskTotal).toEqual([[{ node: 'full' }, 1000]])
    expect(samples.networkReceive).toEqual([[{ node: 'full' }, 125]])
    expect(samples.networkTransmit).toEqual([[{ node: 'full' }, 64]])
    expect(samples.workersCpuCores).toEqual([[{ node: 'full' }, 1.5]])
    expect(samples.workersMemory).toEqual([[{ node: 'full' }, 2]])
  })
})

describe('the opt-out gauge', () => {
  const optOut = (state: 'applied' | 'failed' | 'disabled', revision: number | null) => ({ state, revision })
  const withTable = (name: string, table: ReturnType<typeof optOut> | null | undefined, overrides: Partial<NodeGaugeDoc> = {}) =>
    node(name, { info: { diskFreeBytes: 1, maxWorkers: 1, ...(table !== undefined ? { optOut: table } : {}) }, ...overrides })

  it('is 1 for online nodes that enforce the required revision, whatever the mode, and 0 otherwise', () => {
    const samples = nodeGaugeSamples(
      [
        withTable('current', optOut('applied', 7)),
        withTable('behind', optOut('applied', 5)),
        withTable('failed', optOut('failed', 7)),
        withTable('old-daemon', undefined),
        withTable('offline', optOut('applied', 7), { state: 'offline' }),
        withTable('revoked', optOut('applied', 7), { state: 'revoked' }),
        node('never-reported', { state: 'pending', lastSeenAt: null, info: null }),
      ],
      NOW,
      6,
    )
    expect(samples.optOutApplied).toEqual([
      [{ node: 'current' }, 1],
      [{ node: 'behind' }, 0],
      [{ node: 'failed' }, 0],
      [{ node: 'old-daemon' }, 0],
      [{ node: 'offline' }, 0],
      [{ node: 'never-reported' }, 0],
    ])
  })

  it('is 1 for every online node while nothing is required', () => {
    const samples = nodeGaugeSamples([withTable('failed', optOut('failed', null)), withTable('old-daemon', undefined)], NOW)
    expect(samples.optOutApplied).toEqual([
      [{ node: 'failed' }, 1],
      [{ node: 'old-daemon' }, 1],
    ])
  })
})

describe('recordOptOutSubmission', () => {
  it('counts the form submissions by outcome, every outcome exported from the start', async () => {
    const { optOutSubmissions, recordOptOutSubmission } = await import('../../../server/services/metrics/catalogue')
    const before = optOutSubmissions.get({ outcome: 'accepted' })
    recordOptOutSubmission('accepted')
    expect(optOutSubmissions.get({ outcome: 'accepted' })).toBe(before + 1)
    const rendered = optOutSubmissions.render().join('\n')
    for (const outcome of ['accepted', 'invalid', 'rateLimited', 'unavailable', 'refused', 'honeypot', 'inactive']) {
      expect(rendered).toContain(`scantor_opt_out_submissions_total{outcome="${outcome}"}`)
    }
  })
})

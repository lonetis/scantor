import { describe, expect, it } from 'vitest'
import {
  createNodeBody,
  listNodeEventsQuery,
  listNodesQuery,
  nodeAssignmentsQuery,
  nodeFormSchema,
  nodeHelloBody,
  nodeMetricsQuery,
  nodeMetricsReport,
  nodeOptOutReport,
  nodeResolverReport,
  nodeStatusBody,
  nodeWorkerMetricsReport,
  updateNodeBody,
  updateNodeDaemonOverridesBody,
  workerLogsBody,
} from '../../../shared/schemas/nodes'
import { readRepoFile } from '../../helpers/repo'
import { METRICS_REPORT, workerMetricsReport } from './helpers'

// Request schemas of the node API and node administration (docs/api.md §4.17, §7): the docs/api.md examples parse,
// unknown keys are rejected, the built-in node's name is reserved.

const HELLO = {
  instanceId: '4c6f2b1e-9a8d-4e7f-b6c5-3d2e1f0a9b8c:7d1e',
  version: '1.4.0',
  info: {
    hostname: 'scan-eu-1',
    os: 'linux',
    arch: 'amd64',
    kernel: '6.8.0-48-generic',
    dockerVersion: '29.9.2',
    cpus: 16,
    memoryBytes: 68719476736,
    diskFreeBytes: 412316860416,
    dindMode: 'disabled',
    maxWorkers: 8,
    egressDenyApplied: true,
  },
  containers: [{ workerId: '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', containerId: 'f1e2d3c4b5a6', state: 'running', specHash: 'sha256:5d41' }],
}

const STATUS = {
  instanceId: '4c6f2b1e-9a8d-4e7f-b6c5-3d2e1f0a9b8c:7d1e',
  appliedRev: 42,
  clockOffsetMs: -8,
  info: { version: '1.4.0', cpus: 16, memoryBytes: 68719476736, diskFreeBytes: 409600000000, dindMode: 'disabled', maxWorkers: 8, egressDenyApplied: true },
  workers: [
    { workerId: '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', state: 'running', containerId: 'f1e2d3c4b5a6', startedAt: '2026-10-21T10:00:20.000Z', restarts: 0, applied: { processes: 2, nanoCpus: 2000000000, memoryBytes: 1342177280 } },
    { workerId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', state: 'backoff', containerId: 'a9b8c7d6e5f4', restarts: 3, lastExit: { exitCode: 137, oomKilled: true, at: '2026-10-21T10:04:58.000Z', logTail: '…' }, nextRestartAt: '2026-10-21T10:05:38.000Z' },
    { workerId: '1c2d3e4f-5a6b-4c7d-9e8f-0a1b2c3d4e5f', state: 'pulling', pull: { image: 'registry.example.com/tasks/7f3b@sha256:4e5f', startedAt: '2026-10-21T10:05:01.000Z' } },
    { workerId: '2d3e4f5a-6b7c-4d8e-8f9a-0b1c2d3e4f5a', state: 'error', error: { code: 'imagePullFailed', message: 'manifest unknown' } },
    { workerId: '3e4f5a6b-7c8d-4e9f-9a0b-1c2d3e4f5a6b', state: 'removed' },
  ],
}

const OPT_OUT = {
  state: 'applied',
  revision: 7,
  sha256: '952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d',
  v4: 2,
  v6: 1,
  domains: 1,
  error: null,
  networks: ['scantor-workers'],
  since: '2026-10-21T10:00:06.000Z',
}

describe('node API bodies', () => {
  it('accepts the docs/api.md §7.1 hello and §7.3 status examples', () => {
    expect(nodeHelloBody.parse(HELLO).containers).toHaveLength(1)
    expect(nodeStatusBody.parse(STATUS).workers).toHaveLength(5)
  })

  it('accepts the null lists a Go daemon sends for empty slices', () => {
    expect(nodeHelloBody.parse({ ...HELLO, containers: null }).containers).toBeNull()
    expect(nodeStatusBody.parse({ ...STATUS, workers: null }).workers).toBeNull()
  })

  it('rejects unknown keys, unknown states and DinD modes', () => {
    expect(nodeHelloBody.safeParse({ ...HELLO, extra: 1 }).success).toBe(false)
    expect(nodeHelloBody.safeParse({ ...HELLO, info: { ...HELLO.info, dindMode: 'rootless' } }).success).toBe(false)
    expect(nodeStatusBody.safeParse({ ...STATUS, workers: [{ workerId: 'x', state: 'exploded' }] }).success).toBe(false)
    expect(nodeStatusBody.safeParse({ ...STATUS, workers: [{ workerId: 'x', state: 'error', error: { code: 'other', message: '' } }] }).success).toBe(false)
  })

  it('takes the daemon-reported sub-reports as they are, so a bad one never fails the heartbeat', () => {
    for (const daemonConfig of [{ values: 'not an object' }, null, 42, { values: {}, extra: true }]) {
      expect(nodeHelloBody.safeParse({ ...HELLO, daemonConfig }).success).toBe(true)
      expect(nodeStatusBody.safeParse({ ...STATUS, daemonConfig }).success).toBe(true)
    }
    for (const resolver of [{ state: 'exploded' }, null, 'x']) {
      expect(nodeHelloBody.safeParse({ ...HELLO, info: { ...HELLO.info, resolver } }).success).toBe(true)
      expect(nodeStatusBody.safeParse({ ...STATUS, info: { ...STATUS.info, resolver } }).success).toBe(true)
    }
    for (const optOut of [OPT_OUT, { state: 'exploded' }, null, 7]) {
      expect(nodeHelloBody.safeParse({ ...HELLO, info: { ...HELLO.info, optOut } }).success).toBe(true)
      expect(nodeStatusBody.safeParse({ ...STATUS, info: { ...STATUS.info, optOut } }).success).toBe(true)
    }
    // The rest of the bodies stays strict.
    expect(nodeStatusBody.safeParse({ ...STATUS, info: { ...STATUS.info, resolvers: {} } }).success).toBe(false)
    expect(nodeStatusBody.safeParse({ ...STATUS, daemonConfigs: {} }).success).toBe(false)
  })

  it('parses the assignments query and caps wait at 60 s', () => {
    expect(nodeAssignmentsQuery.parse({ rev: '41', wait: '25' })).toEqual({ rev: 41, wait: 25 })
    expect(nodeAssignmentsQuery.parse({ rev: '0', wait: '0' })).toEqual({ rev: 0, wait: 0 })
    expect(nodeAssignmentsQuery.safeParse({ wait: '61' }).success).toBe(false)
    expect(nodeAssignmentsQuery.safeParse({ rev: 'x' }).success).toBe(false)
  })

  it('accepts the docs/api.md §7.4 log answer', () => {
    const body = { requestId: '61c0e9a2-3b4d-4e5f-8a6b-7c8d9e0f1a2b', text: 'line\n', bytes: 65536, truncated: true, collectedAt: '2026-10-21T10:06:00.000Z' }
    expect(workerLogsBody.parse(body)).toEqual(body)
    expect(workerLogsBody.safeParse({ ...body, requestId: 'nope' }).success).toBe(false)
  })
})

describe('daemon-reported opt-out table (info.optOut)', () => {
  it('parses the docs/api.md example', () => {
    expect(nodeOptOutReport.parse(OPT_OUT)).toEqual(OPT_OUT)
  })

  it('is lenient: null lists, missing counters and unknown keys of a daemon are fine', () => {
    expect(nodeOptOutReport.parse({ state: 'disabled', networks: null, extra: true })).toEqual({
      state: 'disabled',
      revision: null,
      sha256: null,
      v4: 0,
      v6: 0,
      domains: 0,
      error: null,
      networks: [],
    })
    expect(nodeOptOutReport.parse({ state: 'applied', revision: 7, error: 'fetchFailed' })).toMatchObject({ revision: 7, error: 'fetchFailed' })
  })

  it('refuses an unknown state and anything that is not a code, a hash or a network name', () => {
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, state: 'pending' }).success).toBe(false)
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, error: 'nft: syntax error' }).success).toBe(false)
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, error: 'x'.repeat(33) }).success).toBe(false)
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, sha256: 'ABC' }).success).toBe(false)
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, revision: -1 }).success).toBe(false)
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, networks: ['-bad'] }).success).toBe(false)
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, networks: Array.from({ length: 9 }, (_, i) => `net-${i}`) }).success).toBe(false)
    expect(nodeOptOutReport.safeParse({ ...OPT_OUT, v4: 10_000_001 }).success).toBe(false)
  })

  it('adds the opt-out counters to the resolver statistics', () => {
    const report = { mode: 'recursive', state: 'ready', stats: { queries: 10, optOutDomains: 1, blocked: 17 } }
    expect(nodeResolverReport.parse(report).stats).toMatchObject({ queries: 10, optOutDomains: 1, blocked: 17 })
    expect(nodeResolverReport.parse({ ...report, stats: { queries: 10 } }).stats).toMatchObject({ optOutDomains: 0, blocked: 0 })
  })
})

describe('node metrics (metrics and workerMetrics of a status)', () => {
  it('parses a report with every section; the format version is read and the rest kept', () => {
    expect(nodeMetricsReport.parse(METRICS_REPORT)).toEqual(METRICS_REPORT)
  })

  it('lets a status carry anything under both keys, so a bad report never fails the heartbeat', () => {
    for (const metrics of [METRICS_REPORT, { cpu: { usage: 'high' } }, null, 7, []]) {
      expect(nodeStatusBody.safeParse({ ...STATUS, metrics }).success).toBe(true)
    }
    for (const workerMetrics of [workerMetricsReport(['w1']), [{ workerId: 1 }], null, 'x']) {
      expect(nodeStatusBody.safeParse({ ...STATUS, workerMetrics }).success).toBe(true)
    }
    // Only a status carries them; hello stays strict.
    expect(nodeHelloBody.safeParse({ ...HELLO, metrics: METRICS_REPORT }).success).toBe(false)
    expect(nodeStatusBody.safeParse({ ...STATUS, info: { ...STATUS.info, metrics: METRICS_REPORT } }).success).toBe(false)
  })

  it('is lenient: every section and key is optional, unknown keys are stripped and a null interface list is empty', () => {
    expect(nodeMetricsReport.parse({})).toEqual({})
    expect(nodeMetricsReport.parse({ at: METRICS_REPORT.at, cpu: { cores: 4 } })).toEqual({ at: METRICS_REPORT.at, cpu: { cores: 4 } })
    const parsed = nodeMetricsReport.parse({ v: 2, gpu: { count: 1 }, cpu: { usage: 0.5, nice: 0.1 }, network: { interfaces: null } })
    expect(parsed).toEqual({ v: 2, cpu: { usage: 0.5 }, network: { interfaces: [] } })
    expect(nodeMetricsReport.parse({ network: { rxBytesPerSec: 1, interfaces: [{ name: 'eth0' }] } }).network?.interfaces).toEqual([
      { name: 'eth0', default: false },
    ])
  })

  it('clamps ratios to [0, 1] and rounds byte counts to whole bytes', () => {
    expect(nodeMetricsReport.parse({ cpu: { usage: 1.0000001, user: -0.01, steal: 0.25 } }).cpu).toEqual({ usage: 1, user: 0, steal: 0.25 })
    expect(nodeMetricsReport.parse({ memory: { totalBytes: 1024.4, usedBytes: 511.5 }, workers: { memoryBytes: 0.2, cpuCores: 0.25 } })).toEqual({
      memory: { totalBytes: 1024, usedBytes: 512 },
      workers: { memoryBytes: 0, cpuCores: 0.25 },
    })
    expect(nodeWorkerMetricsReport.parse([{ workerId: 'w', at: '2026-10-21T10:00:00Z', memoryBytes: 10.7, memoryLimitBytes: 2.2 }])).toEqual([
      { workerId: 'w', at: '2026-10-21T10:00:00Z', memoryBytes: 11, memoryLimitBytes: 2 },
    ])
  })

  it('refuses negative numbers, fractional counts, bad interface names and too many interfaces', () => {
    const refused = [
      { memory: { totalBytes: -1 } },
      { load: { load1: -0.5 } },
      { cpu: { cores: 1.5 } },
      { workers: { count: 2.5 } },
      { windowMs: -10 },
      { at: 'yesterday' },
      { network: { interfaces: [{ name: 'eth0; rm -rf /' }] } },
      { network: { interfaces: [{ name: 'a-very-long-interface-name' }] } },
      { network: { interfaces: Array.from({ length: 17 }, (_, index) => ({ name: `eth${index}` })) } },
      { cpu: 'busy' },
    ]
    for (const report of refused) expect(nodeMetricsReport.safeParse(report).success, JSON.stringify(report)).toBe(false)
    expect(nodeMetricsReport.parse({ helper: { state: 'failed', error: 'createFailed' } }).helper).toEqual({ state: 'failed', error: 'createFailed' })
  })

  it('drops only a helper section it does not understand, keeping the host metrics', () => {
    for (const helper of [{ state: 'exploded' }, { state: '' }, { error: 'noImage' }, { state: 'failed', error: 'docker: no such image' }]) {
      const parsed = nodeMetricsReport.parse({ memory: { totalBytes: 1024, availableBytes: 512 }, helper })
      expect(parsed.helper, JSON.stringify(helper)).toBeUndefined()
      expect(parsed.memory).toEqual({ totalBytes: 1024, availableBytes: 512 })
    }
  })

  it('reads the missing sums of an idle node as 0 and keeps them unknown while workers were sampled', () => {
    expect(nodeMetricsReport.parse({ workers: { count: 0 } }).workers).toEqual({ count: 0, cpuCores: 0, memoryBytes: 0, rxBytesPerSec: 0, txBytesPerSec: 0 })
    expect(nodeMetricsReport.parse({ workers: { count: 2, memoryBytes: 2048 } }).workers).toEqual({ count: 2, memoryBytes: 2048 })
  })

  it('parses worker metrics with every key but workerId and at optional, at most 10000 entries', () => {
    const report = workerMetricsReport(['9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'])
    expect(nodeWorkerMetricsReport.parse(report)).toEqual(report)
    expect(nodeWorkerMetricsReport.parse([{ workerId: 'w', at: '2026-10-21T10:00:00Z', extra: 1 }])).toEqual([{ workerId: 'w', at: '2026-10-21T10:00:00Z' }])
    expect(nodeWorkerMetricsReport.parse(null)).toEqual([])
    expect(nodeWorkerMetricsReport.safeParse([{ workerId: 'w' }]).success).toBe(false)
    expect(nodeWorkerMetricsReport.safeParse([{ workerId: 'w', at: '2026-10-21T10:00:00Z', pids: -1 }]).success).toBe(false)
    const many = Array.from({ length: 10_001 }, (_, index) => ({ workerId: `w${index}`, at: '2026-10-21T10:00:00Z' }))
    expect(nodeWorkerMetricsReport.safeParse(many).success).toBe(false)
    expect(nodeWorkerMetricsReport.safeParse(many.slice(1)).success).toBe(true)
  })

  it('reads a history window of 15m, 1h, 6h or 24h, 1h by default', () => {
    expect(nodeMetricsQuery.parse({})).toEqual({ window: '1h' })
    expect(nodeMetricsQuery.parse({ window: '24h' })).toEqual({ window: '24h' })
    expect(nodeMetricsQuery.safeParse({ window: '2h' }).success).toBe(false)
    expect(nodeMetricsQuery.safeParse({ window: '1h', step: '1m' }).success).toBe(false)
  })
})

describe('node administration bodies', () => {
  it('fills the defaults of createNode', () => {
    expect(createNodeBody.parse({ name: 'scan-eu-1' })).toEqual({ name: 'scan-eu-1', pool: 'shared', labels: {} })
    expect(createNodeBody.parse({ name: 'n2', pool: 'gpu', labels: { region: 'eu' }, maxWorkers: 4 })).toEqual({ name: 'n2', pool: 'gpu', labels: { region: 'eu' }, maxWorkers: 4 })
  })

  it('reserves the built-in node name and validates slugs and labels', () => {
    expect(createNodeBody.safeParse({ name: 'builtin' }).success).toBe(false)
    expect(updateNodeBody.safeParse({ name: 'builtin' }).success).toBe(false)
    expect(createNodeBody.safeParse({ name: 'Scan_EU' }).success).toBe(false)
    expect(createNodeBody.safeParse({ name: 'n', labels: { 'Bad Key': 'x' } }).success).toBe(false)
    expect(createNodeBody.safeParse({ name: 'n', labels: { k: 'v'.repeat(64) } }).success).toBe(false)
    const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, 'v']))
    expect(createNodeBody.safeParse({ name: 'n', labels: tooMany }).success).toBe(false)
  })

  it('requires at least one field in updateNode and allows clearing maxWorkers', () => {
    expect(updateNodeBody.safeParse({}).success).toBe(false)
    expect(updateNodeBody.parse({ maxWorkers: null })).toEqual({ maxWorkers: null })
    expect(updateNodeBody.parse({ cordoned: true })).toEqual({ cordoned: true })
    expect(updateNodeBody.safeParse({ cordoned: true, tokenHash: 'x' }).success).toBe(false)
  })

  it('lets the UI form keep the built-in name for the built-in node only', () => {
    const form = { name: 'builtin', pool: 'shared', labels: {}, maxWorkers: null, cordoned: true }
    expect(nodeFormSchema(true).safeParse(form).success).toBe(true)
    expect(nodeFormSchema(false).safeParse(form).success).toBe(false)
    expect(nodeFormSchema(true).safeParse({ ...form, name: 'renamed' }).success).toBe(false)
    expect(nodeFormSchema(false).safeParse({ ...form, name: 'scan-eu-1' }).success).toBe(true)
  })

  it('adds the daemon configuration to listNodes only on request', () => {
    expect(listNodesQuery.parse({ include: 'daemonConfig' })).toEqual({ include: 'daemonConfig' })
    expect(listNodesQuery.safeParse({ include: 'tokens' }).success).toBe(false)
  })

  it('takes a JSON merge patch of daemon overrides with at least one key', () => {
    expect(updateNodeDaemonOverridesBody.safeParse({}).success).toBe(false)
    expect(updateNodeDaemonOverridesBody.parse({ maxWorkers: null, dns: { mode: 'iterative', upstreams: null } })).toEqual({
      maxWorkers: null,
      dns: { mode: 'iterative', upstreams: null },
    })
    expect(updateNodeDaemonOverridesBody.parse({ dns: null })).toEqual({ dns: null })
    expect(updateNodeDaemonOverridesBody.safeParse({ url: 'https://elsewhere.example' }).success).toBe(false)
    expect(updateNodeDaemonOverridesBody.safeParse({ dns: { upstreams: [] } }).success).toBe(false)
    expect(updateNodeDaemonOverridesBody.safeParse({ dns: { upstreams: ['dns.google'] } }).success).toBe(false)
    expect(updateNodeDaemonOverridesBody.safeParse({ dns: { localDomains: ['bad domain'] } }).success).toBe(false)
    expect(updateNodeDaemonOverridesBody.safeParse({ maxWorkers: 0 }).success).toBe(false)
  })

  it('accepts event type prefixes', () => {
    expect(listNodeEventsQuery.parse({ type: 'worker.' })).toEqual({ type: 'worker.' })
    expect(listNodeEventsQuery.parse({ type: 'node.instanceConflict' })).toEqual({ type: 'node.instanceConflict' })
    expect(listNodeEventsQuery.safeParse({ type: '$where' }).success).toBe(false)
  })
})

// The daemon's own example (internal/api/testdata/examples.json, which mirrors docs/api.md §7.3 and which the Go
// round trip checks against the wire types) must pass the master's schemas unchanged: the one place where the two
// halves of the node metrics contract meet in a unit test.
describe('the daemon example of a status', () => {
  const example = (JSON.parse(readRepoFile('internal/api/testdata/examples.json')) as Record<string, Record<string, unknown>>).NodeStatusRequest!

  it('is a valid status whose metrics and worker metrics parse without loss', () => {
    expect(nodeStatusBody.safeParse(example).success).toBe(true)
    expect(example.metrics).toBeDefined()
    expect(nodeMetricsReport.parse(example.metrics)).toEqual(example.metrics)
    expect(example.workerMetrics).toBeDefined()
    expect(nodeWorkerMetricsReport.parse(example.workerMetrics)).toEqual(example.workerMetrics)
  })
})

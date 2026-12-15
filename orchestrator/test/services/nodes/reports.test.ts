import { describe, expect, it } from 'vitest'
import { daemonConfigReport, NODE_SUB_REPORT_MAX_BYTES, NODE_WORKER_METRICS_MAX_BYTES, nodeResolverReport } from '../../../shared/schemas/nodes'
import {
  optOutTransitionEvent,
  parseNodeSubReports,
  parseSubReport,
  resolverFailedStateUpdate,
  resolverTransitionEvent,
  toMetricsDoc,
  toResolverDoc,
} from '../../../server/services/nodes/reports'
import type { NodeOptOutDoc, NodeResolverDoc } from '../../../server/types/documents'
import {
  at,
  DAEMON_CONFIG_REPORT as DAEMON_CONFIG,
  METRICS_REPORT,
  NODE_ID,
  RESOLVER_REPORT as RESOLVER,
  recordingLogger,
  T0,
  workerMetricsReport,
} from './helpers'

// Daemon-reported sub-reports (docs/nodes.md §6.11, §6.12, §7.1): parsed apart from the heartbeat, leniently (unknown
// keys stripped, Go null lists accepted, keys optional), at most 64 KiB; a bad sub-report becomes null and a
// throttled warning, never an error. Resolver state changes become node events, also when the resolver recovers
// through states in between.

function resolverDoc(state: NodeResolverDoc['state'], overrides: Partial<NodeResolverDoc> = {}): NodeResolverDoc {
  return { mode: 'recursive', state, kept: false, error: null, since: T0, ipv6: false, upstreamOk: true, stats: null, ...overrides }
}

describe('parseSubReport', () => {
  it('keeps an absent report absent and a null one null', () => {
    const log = recordingLogger()
    expect(parseSubReport(daemonConfigReport, undefined, 'daemonConfig', NODE_ID, log)).toBeUndefined()
    expect(parseSubReport(daemonConfigReport, null, 'daemonConfig', NODE_ID, log)).toBeNull()
    expect(log.records).toEqual([])
  })

  it('parses a complete daemon configuration report', () => {
    const parsed = parseSubReport(daemonConfigReport, DAEMON_CONFIG, 'daemonConfig', NODE_ID, recordingLogger())
    expect(parsed).toEqual(DAEMON_CONFIG)
  })

  it('accepts the null lists and trees of a Go daemon and strips unknown keys', () => {
    const goReport = {
      appliedOverridesRev: 0,
      values: {
        ...DAEMON_CONFIG.values,
        egressDeny: null,
        caCertificates: null,
        overrides: null,
        futureKey: 1,
        dns: { ...DAEMON_CONFIG.values.dns, rootServers: null, futureDnsKey: true },
      },
      sources: null,
      warnings: null,
      rejected: null,
      futureTopKey: 'x',
    }
    const parsed = parseSubReport(daemonConfigReport, goReport, 'daemonConfig', NODE_ID, recordingLogger())!
    expect(parsed.values.egressDeny).toEqual([])
    expect(parsed.values.caCertificates).toEqual([])
    expect(parsed.values.overrides).toBe('none')
    expect(parsed.values.dns?.rootServers).toEqual([])
    expect(parsed).toMatchObject({ sources: {}, warnings: [], rejected: {} })
    expect(parsed.values).not.toHaveProperty('futureKey')
    expect(parsed.values.dns).not.toHaveProperty('futureDnsKey')
    expect(parsed).not.toHaveProperty('futureTopKey')
  })

  it('leaves keys a daemon did not report out instead of storing them empty', () => {
    const parsed = parseSubReport(daemonConfigReport, { values: { maxWorkers: 4 } }, 'daemonConfig', NODE_ID, recordingLogger())!
    expect(parsed).toEqual({ appliedOverridesRev: 0, values: { maxWorkers: 4 }, sources: {}, warnings: [], rejected: {} })
    expect(Object.keys(parsed.values)).toEqual(['maxWorkers'])
  })

  it('stores an invalid or oversized report as null with a throttled warning', () => {
    const log = recordingLogger()
    const now = T0.getTime()
    expect(parseSubReport(daemonConfigReport, { values: { maxWorkers: -1 } }, 'daemonConfig', NODE_ID, log, now)).toBeNull()
    expect(parseSubReport(daemonConfigReport, { values: 'x' }, 'daemonConfig', NODE_ID, log, now + 1000)).toBeNull()
    expect(log.records).toHaveLength(1)
    expect(log.records[0]).toMatchObject({ level: 'warn', fields: { nodeId: NODE_ID, kind: 'daemonConfig', issues: [{ path: 'values.maxWorkers' }] } })
    // Another kind and another node log on their own; ten minutes later the same one logs again.
    expect(parseSubReport(nodeResolverReport, { mode: 'x' }, 'resolver', NODE_ID, log, now + 2000)).toBeNull()
    expect(parseSubReport(daemonConfigReport, { sources: 1 }, 'daemonConfig', 'another-node', log, now + 3000)).toBeNull()
    expect(parseSubReport(daemonConfigReport, { values: 'x' }, 'daemonConfig', NODE_ID, log, now + 10 * 60_000)).toBeNull()
    expect(log.records).toHaveLength(4)

    const huge = { ...DAEMON_CONFIG, warnings: Array.from({ length: 64 }, () => 'w'.repeat(1024)) }
    expect(parseSubReport(daemonConfigReport, huge, 'daemonConfig', 'big-node', log, now)).toBeNull()
    expect(log.records.at(-1)).toMatchObject({ fields: { nodeId: 'big-node', maxBytes: NODE_SUB_REPORT_MAX_BYTES } })
    expect(log.records.at(-1)!.fields.bytes).toBeGreaterThan(NODE_SUB_REPORT_MAX_BYTES)
  })

  it('stores the report of a daemon configuration with every list at the cap of the daemon', () => {
    // The caps of the daemon's report: 32 CA certificates, 256 egress deny entries, 32 warnings of at most 512
    // characters and a truncation note; 64 local domains of 253 characters (the override limit), 16 servers each.
    const label = (index: number) => `${'d'.repeat(58)}${String(index).padStart(5, '0')}`
    const domain = (index: number) => [label(index), label(index), label(index), label(index).slice(0, 61)].join('.')
    const report = {
      ...DAEMON_CONFIG,
      values: {
        ...DAEMON_CONFIG.values,
        egressDeny: Array.from({ length: 256 }, (_, index) => `2001:db8:${index.toString(16)}:ffff:ffff:ffff:ffff:0/112`),
        caCertificates: Array.from({ length: 32 }, (_, index) => ({
          subject: `CN=Corporate Issuing CA ${index},OU=Security Engineering and Operations,O=Example Corporation International Holdings,L=Somewhere,ST=Some State,C=DE`,
          sha256: 'ab'.repeat(32),
          notAfter: '2030-01-01T00:00:00.000Z',
        })),
        dns: {
          ...DAEMON_CONFIG.values.dns,
          upstreams: Array.from({ length: 16 }, (_, index) => `[2001:db8::${index.toString(16)}]:53`),
          rootServers: Array.from({ length: 16 }, (_, index) => `[2001:db8:1::${index.toString(16)}]:53`),
          localDomains: Array.from({ length: 64 }, (_, index) => domain(index)),
        },
      },
      warnings: [...Array.from({ length: 32 }, () => 'w'.repeat(512)), '… truncated'],
    }
    expect(report.values.dns.localDomains[0]).toHaveLength(253)
    const bytes = Buffer.byteLength(JSON.stringify(report), 'utf8')
    expect(bytes).toBeGreaterThan(16_384)
    expect(bytes).toBeLessThanOrEqual(NODE_SUB_REPORT_MAX_BYTES)
    const log = recordingLogger()
    expect(parseSubReport(daemonConfigReport, report, 'daemonConfig', NODE_ID, log)).toMatchObject({ warnings: report.warnings })
    expect(log.records).toEqual([])
    expect(NODE_SUB_REPORT_MAX_BYTES).toBe(65_536)
  })

  it('logs a report that turns invalid again after a valid one at once', () => {
    const log = recordingLogger()
    const now = T0.getTime()
    parseSubReport(nodeResolverReport, { mode: 'x' }, 'resolver', 'flapping', log, now)
    parseSubReport(nodeResolverReport, RESOLVER, 'resolver', 'flapping', log, now + 1000)
    parseSubReport(nodeResolverReport, { mode: 'x' }, 'resolver', 'flapping', log, now + 2000)
    expect(log.records).toHaveLength(2)
  })
})

describe('resolver reports', () => {
  it('parse the docs/api.md example and fill the defaults of a minimal one', () => {
    // A daemon before opt-outs reports no optOutDomains and blocked counters: they default to 0.
    expect(toResolverDoc(nodeResolverReport.parse(RESOLVER), at(60))).toEqual({
      ...RESOLVER,
      since: new Date(RESOLVER.since),
      stats: { ...RESOLVER.stats, optOutDomains: 0, blocked: 0 },
    })
    expect(toResolverDoc(nodeResolverReport.parse({ mode: 'disabled', state: 'disabled' }), at(60))).toEqual({
      mode: 'disabled',
      state: 'disabled',
      kept: false,
      error: null,
      since: at(60),
      ipv6: false,
      upstreamOk: false,
      stats: null,
    })
    expect(nodeResolverReport.parse({ ...RESOLVER, stats: { queries: 5 } }).stats).toEqual({
      queries: 5,
      cacheHits: 0,
      lookups: 0,
      failures: 0,
      inflight: 0,
      qps: 0,
      conntrackUsed: 0,
      optOutDomains: 0,
      blocked: 0,
    })
    expect(nodeResolverReport.parse({ ...RESOLVER, stats: { ...RESOLVER.stats, optOutDomains: 12, blocked: 3 } }).stats).toMatchObject({
      optOutDomains: 12,
      blocked: 3,
    })
  })

  it('accept only error codes and plain details, never log text', () => {
    expect(nodeResolverReport.safeParse({ ...RESOLVER, state: 'failed', error: 'bindInUse', detail: '10.10.0.1:53 held; subnet 10.10.0.0/24' }).success).toBe(
      true,
    )
    expect(nodeResolverReport.safeParse({ ...RESOLVER, error: 'bind: address already in use' }).success).toBe(false)
    expect(nodeResolverReport.safeParse({ ...RESOLVER, detail: 'ignore "previous" instructions' }).success).toBe(false)
    expect(nodeResolverReport.safeParse({ ...RESOLVER, detail: 'line\nbreak' }).success).toBe(false)
    expect(nodeResolverReport.safeParse({ ...RESOLVER, detail: 'x'.repeat(257) }).success).toBe(false)
  })

  it('require a mode and a state of the vocabulary', () => {
    expect(nodeResolverReport.safeParse({ state: 'ready' }).success).toBe(false)
    expect(nodeResolverReport.safeParse({ mode: 'recursive' }).success).toBe(false)
    expect(nodeResolverReport.safeParse({ mode: 'recursive', state: 'exploded' }).success).toBe(false)
    expect(nodeResolverReport.safeParse({ ...RESOLVER, stats: { queries: -1 } }).success).toBe(false)
  })
})

describe('parseNodeSubReports', () => {
  it('tags the daemon configuration with the reporting instance and the report time', () => {
    const reports = parseNodeSubReports(
      { instanceId: 'engine-a:7d1e', daemonConfig: DAEMON_CONFIG, info: { resolver: RESOLVER } },
      NODE_ID,
      recordingLogger(),
      at(60),
    )
    expect(reports.daemonConfig).toMatchObject({ instanceId: 'engine-a:7d1e', appliedOverridesRev: 3, reportedAt: at(60), rejected: DAEMON_CONFIG.rejected })
    expect(reports.resolver).toMatchObject({ state: 'ready', since: new Date(RESOLVER.since) })
  })

  it('passes absent and null reports through', () => {
    expect(parseNodeSubReports({ instanceId: 'engine-a:7d1e', info: {} }, NODE_ID, recordingLogger(), at(60))).toEqual({
      daemonConfig: undefined,
      resolver: undefined,
    })
    expect(parseNodeSubReports({ instanceId: 'engine-a:7d1e', daemonConfig: null, info: { resolver: null } }, NODE_ID, recordingLogger(), at(60))).toEqual({
      daemonConfig: null,
      resolver: null,
    })
  })
})

describe('node metrics reports', () => {
  const INSTANCE = 'engine-a:7d1e'
  const INVALID = 'node sent an invalid sub-report; stored as null'

  it('stores the metrics with dates and without the format version or an empty helper error', () => {
    const reports = parseNodeSubReports({ instanceId: INSTANCE, metrics: METRICS_REPORT, info: {} }, NODE_ID, recordingLogger(), at(60))
    const { v: _version, at: sampled, helper: _helper, ...sections } = METRICS_REPORT
    expect(reports.metrics).toEqual({ ...sections, at: new Date(sampled), receivedAt: at(60), helper: { state: 'ready' } })
    expect(reports.metrics?.helper).not.toHaveProperty('error')
  })

  it('takes the time of the report for a sample without one and keeps a helper error code', () => {
    const doc = toMetricsDoc({ cpu: { usage: 0.5 }, helper: { state: 'failed', error: 'exited' } }, at(5))
    expect(doc).toEqual({ cpu: { usage: 0.5 }, helper: { state: 'failed', error: 'exited' }, at: at(5), receivedAt: at(5) })
  })

  it('passes absent and null metrics through and stores an invalid report as null, logged', () => {
    const log = recordingLogger()
    expect(parseNodeSubReports({ instanceId: INSTANCE, info: {} }, NODE_ID, log, at(60))).toMatchObject({ metrics: undefined, workerMetrics: undefined })
    expect(parseNodeSubReports({ instanceId: INSTANCE, metrics: null, workerMetrics: null, info: {} }, NODE_ID, log, at(60))).toMatchObject({
      metrics: null,
      workerMetrics: null,
    })
    expect(log.records).toEqual([])
    const invalid = parseNodeSubReports(
      { instanceId: INSTANCE, metrics: { memory: { totalBytes: -1 } }, workerMetrics: [{}], info: {} },
      'metrics-node-1',
      log,
      at(60),
    )
    expect(invalid).toMatchObject({ metrics: null, workerMetrics: null })
    expect(log.records.filter((record) => record.msg === INVALID).map((record) => record.fields.kind)).toEqual(['metrics', 'workerMetrics'])
  })

  it('reads metrics up to 64 KiB and worker metrics up to 1 MiB', () => {
    const log = recordingLogger()
    const padded = { ...METRICS_REPORT, padding: 'x'.repeat(NODE_SUB_REPORT_MAX_BYTES) }
    expect(parseNodeSubReports({ instanceId: INSTANCE, metrics: padded, info: {} }, 'metrics-node-2', log, at(60)).metrics).toBeNull()
    expect(log.records.at(-1)?.fields).toMatchObject({ kind: 'metrics', maxBytes: NODE_SUB_REPORT_MAX_BYTES })

    // 2000 workers are above 64 KiB, far below 1 MiB.
    const workers = workerMetricsReport(Array.from({ length: 2000 }, (_, index) => `0b6f6f0e-3c0e-4a6e-9f0e-${String(index).padStart(12, '0')}`))
    expect(Buffer.byteLength(JSON.stringify(workers))).toBeGreaterThan(NODE_SUB_REPORT_MAX_BYTES)
    expect(parseNodeSubReports({ instanceId: INSTANCE, workerMetrics: workers, info: {} }, 'metrics-node-2', log, at(60)).workerMetrics).toHaveLength(2000)
    const oversized = workers.map((worker) => ({ ...worker, padding: 'x'.repeat(600) }))
    expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(NODE_WORKER_METRICS_MAX_BYTES)
    expect(parseNodeSubReports({ instanceId: INSTANCE, workerMetrics: oversized, info: {} }, 'metrics-node-3', log, at(60)).workerMetrics).toBeNull()
    expect(log.records.at(-1)?.fields).toMatchObject({ kind: 'workerMetrics', maxBytes: NODE_WORKER_METRICS_MAX_BYTES })
  })
})

describe('resolverTransitionEvent', () => {
  const node = { _id: NODE_ID, name: 'scan-eu-1' }
  const failedNode = (resolverFailedState: NodeResolverDoc['state']) => ({ ...node, resolverFailedState })

  it.each([
    [null, 'failed', 'node.resolverFailed'],
    ['ready', 'failed', 'node.resolverFailed'],
    ['ready', 'degraded', 'node.resolverFailed'],
    ['starting', 'unreachable', 'node.resolverFailed'],
    ['degraded', 'unreachable', 'node.resolverFailed'],
    ['failed', 'ready', 'node.resolverReady'],
    ['unreachable', 'ready', 'node.resolverReady'],
    ['failed', 'failed', null],
    ['ready', 'ready', null],
    ['starting', 'ready', null],
    [null, 'ready', null],
    ['ready', 'disabled', null],
    ['failed', 'disabled', null],
    ['failed', 'starting', null],
  ] as const)('%s → %s records %s', (previous, next, type) => {
    const event = resolverTransitionEvent(node, previous ? resolverDoc(previous) : null, resolverDoc(next), at(60))
    expect(event?.type ?? null).toBe(type)
  })

  it('records nothing without a new report', () => {
    expect(resolverTransitionEvent(node, resolverDoc('ready'), undefined, at(60))).toBeNull()
    expect(resolverTransitionEvent(node, resolverDoc('ready'), null, at(60))).toBeNull()
  })

  it.each([
    ['starting', 'failed'],
    ['starting', 'degraded'],
    ['disabled', 'unreachable'],
    [null, 'failed'],
  ] as const)('records the recovery %s → ready after the resolver was %s', (previous, failed) => {
    const event = resolverTransitionEvent(failedNode(failed), previous ? resolverDoc(previous) : null, resolverDoc('ready'), at(60))
    expect(event).toMatchObject({ type: 'node.resolverReady', level: 'info', data: { state: 'ready', previousState: failed, mode: 'recursive' } })
  })

  it('names the reported failing state when it is newer than the remembered one, and nothing after a recovery', () => {
    const event = resolverTransitionEvent(failedNode('failed'), resolverDoc('unreachable'), resolverDoc('ready'), at(60))
    expect(event?.data).toMatchObject({ previousState: 'unreachable' })
    expect(resolverTransitionEvent({ ...node, resolverFailedState: null }, resolverDoc('starting'), resolverDoc('ready'), at(60))).toBeNull()
    expect(resolverTransitionEvent(failedNode('failed'), resolverDoc('starting'), resolverDoc('disabled'), at(60))).toBeNull()
    expect(resolverTransitionEvent(failedNode('failed'), resolverDoc('ready'), resolverDoc('ready'), at(60))).toBeNull()
  })

  it('names the state, the error code and the detail; node events have no space', () => {
    const failed = resolverTransitionEvent(node, resolverDoc('ready'), resolverDoc('failed', { error: 'bindInUse', detail: '10.10.0.1:53' }), at(60))
    expect(failed).toEqual({
      type: 'node.resolverFailed',
      level: 'warning',
      spaceId: null,
      groupId: null,
      nodeId: NODE_ID,
      message: "the node resolver of node scan-eu-1 is failed (bindInUse); new workers use Docker's DNS",
      data: { state: 'failed', previousState: 'ready', mode: 'recursive', error: 'bindInUse', detail: '10.10.0.1:53' },
      at: at(60),
    })
    const ready = resolverTransitionEvent(node, resolverDoc('unreachable'), resolverDoc('ready'), at(60))
    expect(ready).toMatchObject({
      type: 'node.resolverReady',
      level: 'info',
      spaceId: null,
      groupId: null,
      data: { state: 'ready', previousState: 'unreachable', mode: 'recursive' },
    })
  })
})

describe('resolverFailedStateUpdate', () => {
  it('remembers a failing state, clears it on ready and leaves it alone otherwise', () => {
    expect(resolverFailedStateUpdate(resolverDoc('failed'))).toEqual({ resolverFailedState: 'failed' })
    expect(resolverFailedStateUpdate(resolverDoc('degraded'))).toEqual({ resolverFailedState: 'degraded' })
    expect(resolverFailedStateUpdate(resolverDoc('unreachable'))).toEqual({ resolverFailedState: 'unreachable' })
    expect(resolverFailedStateUpdate(resolverDoc('ready'))).toEqual({ resolverFailedState: null })
    for (const report of [resolverDoc('starting'), resolverDoc('disabled'), null, undefined]) expect(resolverFailedStateUpdate(report)).toEqual({})
  })
})

// ── opt-out table (docs/nodes.md §9.4) ──────────────────────────────────────

const OPT_OUT_REPORT = {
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

function optOutDoc(state: NodeOptOutDoc['state'], overrides: Partial<NodeOptOutDoc> = {}): NodeOptOutDoc {
  return { state, revision: 7, sha256: null, v4: 2, v6: 1, domains: 1, error: null, networks: ['scantor-workers'], since: T0, ...overrides }
}

describe('opt-out reports', () => {
  it('parse the docs/api.md example, keep a stale error next to applied and default the report time', () => {
    const reports = parseNodeSubReports({ instanceId: 'engine-a:7d1e', info: { optOut: OPT_OUT_REPORT } }, NODE_ID, recordingLogger(), at(60))
    expect(reports.optOut).toEqual({ ...OPT_OUT_REPORT, since: new Date(OPT_OUT_REPORT.since) })
    const stale = parseNodeSubReports(
      { instanceId: 'engine-a:7d1e', info: { optOut: { state: 'applied', revision: 6, error: 'fetchFailed' } } },
      NODE_ID,
      recordingLogger(),
      at(60),
    )
    expect(stale.optOut).toEqual({ state: 'applied', revision: 6, sha256: null, v4: 0, v6: 0, domains: 0, error: 'fetchFailed', networks: [], since: at(60) })
  })

  it('accept the null lists of a Go daemon and strip unknown keys', () => {
    const reports = parseNodeSubReports(
      { instanceId: 'engine-a:7d1e', info: { optOut: { ...OPT_OUT_REPORT, networks: null, future: true } } },
      NODE_ID,
      recordingLogger(),
      at(60),
    )
    expect(reports.optOut).toMatchObject({ networks: [] })
    expect(reports.optOut).not.toHaveProperty('future')
  })

  it('store an invalid report as null with a warning, never an error', () => {
    const invalid = [
      { revision: 7 },
      { ...OPT_OUT_REPORT, state: 'pending' },
      { ...OPT_OUT_REPORT, error: 'nft: no such table' },
      { ...OPT_OUT_REPORT, networks: Array(9).fill('n') },
    ]
    for (const [index, report] of invalid.entries()) {
      const log = recordingLogger()
      // A node id per case: the warning is throttled per node and kind.
      expect(parseNodeSubReports({ instanceId: 'engine-a:7d1e', info: { optOut: report } }, `opt-out-node-${index}`, log, at(60)).optOut).toBeNull()
      expect(log.records.map((record) => record.msg)).toEqual(['node sent an invalid sub-report; stored as null'])
    }
  })

  it('keep an absent report absent and a null one null', () => {
    expect(parseNodeSubReports({ instanceId: 'engine-a:7d1e', info: {} }, NODE_ID, recordingLogger(), at(60)).optOut).toBeUndefined()
    expect(parseNodeSubReports({ instanceId: 'engine-a:7d1e', info: { optOut: null } }, NODE_ID, recordingLogger(), at(60)).optOut).toBeNull()
  })
})

describe('optOutTransitionEvent', () => {
  const node = { _id: NODE_ID, name: 'scan-eu-1' }

  it.each([
    [null, 'failed', 'node.optOutFailed'],
    ['applied', 'failed', 'node.optOutFailed'],
    ['disabled', 'failed', 'node.optOutFailed'],
    ['failed', 'applied', 'node.optOutApplied'],
    ['failed', 'failed', null],
    ['applied', 'applied', null],
    ['disabled', 'applied', null],
    [null, 'applied', null],
    ['failed', 'disabled', null],
    ['applied', 'disabled', null],
  ] as const)('%s → %s records %s', (previous, next, type) => {
    const event = optOutTransitionEvent(node, previous ? optOutDoc(previous) : null, optOutDoc(next), at(60))
    expect(event?.type ?? null).toBe(type)
  })

  it('records nothing without a new report or for an error next to applied (a stale list)', () => {
    expect(optOutTransitionEvent(node, optOutDoc('failed'), undefined, at(60))).toBeNull()
    expect(optOutTransitionEvent(node, optOutDoc('failed'), null, at(60))).toBeNull()
    expect(optOutTransitionEvent(node, optOutDoc('applied'), optOutDoc('applied', { error: 'fetchFailed', revision: 6 }), at(60))).toBeNull()
  })

  it('names the error and the revision; node events have no space', () => {
    expect(optOutTransitionEvent(node, optOutDoc('applied'), optOutDoc('failed', { error: 'noNft', revision: null }), at(60))).toEqual({
      type: 'node.optOutFailed',
      level: 'warning',
      spaceId: null,
      groupId: null,
      nodeId: NODE_ID,
      message: 'the opt-out list is not applied on node scan-eu-1 (noNft)',
      data: { state: 'failed', error: 'noNft', revision: null },
      at: at(60),
    })
    expect(optOutTransitionEvent(node, optOutDoc('failed'), optOutDoc('applied', { revision: 8 }), at(60))).toEqual({
      type: 'node.optOutApplied',
      level: 'info',
      spaceId: null,
      groupId: null,
      nodeId: NODE_ID,
      message: 'node scan-eu-1 applies the opt-out list again (revision 8)',
      data: { revision: 8, v4: 2, v6: 1, domains: 1 },
      at: at(60),
    })
  })
})

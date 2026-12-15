import { EDITOR_STATES, NODE_STATES, type NodeOptOutState, OPT_OUT_REQUEST_STATES, OPT_OUT_TARGET_KINDS, SCAN_STATES } from '#shared/utils/enums'
import type { NodeDoc } from '../../types/documents'
import { GLOBAL_QUEUES } from '../../utils/amqp'
import { useConfig } from '../../utils/config'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { RABBITMQ_VHOST, useRabbitmqManagement } from '../../utils/rabbitmq-management'
import { scantorVersion } from '../../utils/version'
import { optOutDescriptor } from '../opt-outs/blocklist'
import { nodeEnforcesOptOut } from '../opt-outs/gate'
import { registryGcLastSuccess } from '../registry/gc'
import {
  buildInfo,
  editorsByState,
  ingestLag,
  jobsByKindAndState,
  metricsRegistry,
  nodeCpuUsage,
  nodeDiskFree,
  nodeDiskTotal,
  nodeHeartbeatAge,
  nodeLoad1,
  nodeMemoryAvailable,
  nodeMemoryTotal,
  nodeNetworkReceive,
  nodeNetworkTransmit,
  nodeOptOutApplied,
  nodeResolverCacheHitRatio,
  nodeResolverQps,
  nodeResolverReady,
  nodesByState,
  nodeWorkersCapacity,
  nodeWorkersCpuCores,
  nodeWorkersMemory,
  optOutRequestsByState,
  optOutsByKind,
  rabbitmqAlarm,
  registryGcLastSuccessTimestamp,
  scanQueueMessages,
  scansByState,
  workersByState,
} from './catalogue'
import type { Labels } from './registry'

// Scrape-time gauges of /api/metrics (docs/deployment.md §13.1): counts from MongoDB on every scrape, and the
// broker view (scan queue depths, ingest lag, alarms) from the RabbitMQ management API at most every 15 s. A
// source that fails keeps its previous values and is logged; the scrape itself never fails because of it.

export const BROKER_REFRESH_MS = 15_000
const log = useLogger('metrics')

let brokerRefreshedAt = 0
let brokerRefresh: Promise<void> | null = null

function zeroFilled(states: readonly string[], counts: Map<string, number>, label: string): [Labels, number][] {
  const keys = new Set([...states, ...counts.keys()])
  return [...keys].map((state) => [{ [label]: state }, counts.get(state) ?? 0])
}

async function countBy(collection: 'scans' | 'editors' | 'optOutRequests' | 'optOuts', field: string): Promise<Map<string, number>> {
  const source = useCollections()[collection]
  const rows = await source.aggregate<{ _id: string; n: number }>([{ $group: { _id: `$${field}`, n: { $sum: 1 } } }]).toArray()
  return new Map(rows.filter((row) => typeof row._id === 'string').map((row) => [row._id, row.n]))
}

/** The fields of a node document the node gauges read. */
export type NodeGaugeDoc = Pick<NodeDoc, 'name' | 'state' | 'lastSeenAt' | 'maxWorkers'> & {
  info?: {
    diskFreeBytes: number
    maxWorkers: number
    resolver?: { state: string; stats: { queries: number; cacheHits: number; qps: number } | null } | null
    optOut?: { state: NodeOptOutState; revision: number | null } | null
  } | null
  metrics?: {
    cpu?: { usage?: number }
    load?: { load1?: number }
    memory?: { totalBytes?: number; availableBytes?: number }
    disk?: { totalBytes?: number }
    network?: { rxBytesPerSec?: number; txBytesPerSec?: number }
    workers?: { cpuCores?: number; memoryBytes?: number }
  } | null
}

export interface NodeGaugeSamples {
  states: Map<string, number>
  heartbeat: [Labels, number][]
  disk: [Labels, number][]
  capacity: [Labels, number][]
  resolverReady: [Labels, number][]
  resolverQps: [Labels, number][]
  resolverCacheHitRatio: [Labels, number][]
  optOutApplied: [Labels, number][]
  cpuUsage: [Labels, number][]
  load1: [Labels, number][]
  memoryTotal: [Labels, number][]
  memoryAvailable: [Labels, number][]
  diskTotal: [Labels, number][]
  networkReceive: [Labels, number][]
  networkTransmit: [Labels, number][]
  workersCpuCores: [Labels, number][]
  workersMemory: [Labels, number][]
}

/** Adds a sample when the value was reported. */
function pushReported(samples: [Labels, number][], labels: Labels, value: number | undefined): void {
  if (typeof value === 'number') samples.push([labels, value])
}

/**
 * The samples of the per-node gauges. Capacity is min(reported, admin worker limit), as in placement. The resolver
 * gauges cover online nodes whose daemon reported a node resolver (a stale report of an offline node is left out);
 * the cache hit ratio needs at least one query. The opt-out gauge covers every node that is not revoked: 1 while it is
 * online and enforces `optOutRequiredRevision` (the verdict whatever the enforcement mode; null requires nothing). The
 * node metrics gauges cover online nodes with a valid report, each value only when the daemon measured it.
 */
export function nodeGaugeSamples(nodeDocs: NodeGaugeDoc[], now: number, optOutRequiredRevision: number | null = null): NodeGaugeSamples {
  const samples: NodeGaugeSamples = {
    states: new Map(),
    heartbeat: [],
    disk: [],
    capacity: [],
    resolverReady: [],
    resolverQps: [],
    resolverCacheHitRatio: [],
    optOutApplied: [],
    cpuUsage: [],
    load1: [],
    memoryTotal: [],
    memoryAvailable: [],
    diskTotal: [],
    networkReceive: [],
    networkTransmit: [],
    workersCpuCores: [],
    workersMemory: [],
  }
  for (const node of nodeDocs) {
    samples.states.set(node.state, (samples.states.get(node.state) ?? 0) + 1)
    const labels = { node: node.name }
    if (node.state !== 'revoked') {
      const enforcing = node.state === 'online' && nodeEnforcesOptOut(node.info?.optOut, optOutRequiredRevision)
      samples.optOutApplied.push([labels, enforcing ? 1 : 0])
    }
    if (node.lastSeenAt) samples.heartbeat.push([labels, Math.max(0, (now - node.lastSeenAt.getTime()) / 1000)])
    const metrics = node.state === 'online' ? node.metrics : null
    if (metrics) {
      pushReported(samples.cpuUsage, labels, metrics.cpu?.usage)
      pushReported(samples.load1, labels, metrics.load?.load1)
      pushReported(samples.memoryTotal, labels, metrics.memory?.totalBytes)
      pushReported(samples.memoryAvailable, labels, metrics.memory?.availableBytes)
      pushReported(samples.diskTotal, labels, metrics.disk?.totalBytes)
      pushReported(samples.networkReceive, labels, metrics.network?.rxBytesPerSec)
      pushReported(samples.networkTransmit, labels, metrics.network?.txBytesPerSec)
      pushReported(samples.workersCpuCores, labels, metrics.workers?.cpuCores)
      pushReported(samples.workersMemory, labels, metrics.workers?.memoryBytes)
    }
    if (!node.info) continue
    samples.disk.push([labels, node.info.diskFreeBytes])
    const reported = node.info.maxWorkers
    samples.capacity.push([labels, node.maxWorkers === null || node.maxWorkers === undefined ? reported : Math.min(reported, node.maxWorkers)])
    const resolver = node.info.resolver
    if (node.state !== 'online' || !resolver) continue
    samples.resolverReady.push([labels, resolver.state === 'ready' ? 1 : 0])
    if (!resolver.stats) continue
    samples.resolverQps.push([labels, resolver.stats.qps])
    if (resolver.stats.queries > 0) samples.resolverCacheHitRatio.push([labels, resolver.stats.cacheHits / resolver.stats.queries])
  }
  return samples
}

async function collectDatabaseGauges(now: number): Promise<void> {
  const { workers, nodes, jobs } = useCollections()
  const [scans, editors, optOutRequests, optOuts, descriptor, workerRows, jobRows, nodeDocs] = await Promise.all([
    countBy('scans', 'state'),
    countBy('editors', 'state'),
    countBy('optOutRequests', 'state'),
    countBy('optOuts', 'kind'),
    optOutDescriptor(useConfig()),
    workers
      .aggregate<{ _id: { state: string; role: string }; n: number }>([
        { $group: { _id: { state: '$state', role: '$role' }, n: { $sum: 1 } } },
      ])
      .toArray(),
    jobs
      .aggregate<{ _id: { kind: string; state: string }; n: number }>([
        { $group: { _id: { kind: '$kind', state: '$state' }, n: { $sum: 1 } } },
      ])
      .toArray(),
    nodes
      .find<NodeGaugeDoc>(
        {},
        {
          projection: {
            name: 1,
            state: 1,
            lastSeenAt: 1,
            maxWorkers: 1,
            'info.diskFreeBytes': 1,
            'info.maxWorkers': 1,
            'info.resolver.state': 1,
            'info.resolver.stats.queries': 1,
            'info.resolver.stats.cacheHits': 1,
            'info.resolver.stats.qps': 1,
            'info.optOut.state': 1,
            'info.optOut.revision': 1,
            'metrics.cpu.usage': 1,
            'metrics.load.load1': 1,
            'metrics.memory.totalBytes': 1,
            'metrics.memory.availableBytes': 1,
            'metrics.disk.totalBytes': 1,
            'metrics.network.rxBytesPerSec': 1,
            'metrics.network.txBytesPerSec': 1,
            'metrics.workers.cpuCores': 1,
            'metrics.workers.memoryBytes': 1,
          },
        },
      )
      .toArray(),
  ])
  scansByState.replace(zeroFilled(SCAN_STATES, scans, 'state'))
  editorsByState.replace(zeroFilled(EDITOR_STATES, editors, 'state'))
  optOutRequestsByState.replace(zeroFilled(OPT_OUT_REQUEST_STATES, optOutRequests, 'state'))
  optOutsByKind.replace(zeroFilled(OPT_OUT_TARGET_KINDS, optOuts, 'kind'))
  workersByState.replace(workerRows.map((row) => [{ state: String(row._id.state), role: String(row._id.role) }, row.n]))
  jobsByKindAndState.replace(jobRows.map((row) => [{ kind: String(row._id.kind), state: String(row._id.state) }, row.n]))

  // The verdict whatever the mode: the descriptor's required revision as it stands.
  const samples = nodeGaugeSamples(nodeDocs, now, descriptor?.requiredRevision ?? null)
  nodesByState.replace(zeroFilled(NODE_STATES, samples.states, 'state'))
  nodeHeartbeatAge.replace(samples.heartbeat)
  nodeDiskFree.replace(samples.disk)
  nodeWorkersCapacity.replace(samples.capacity)
  nodeResolverReady.replace(samples.resolverReady)
  nodeResolverQps.replace(samples.resolverQps)
  nodeResolverCacheHitRatio.replace(samples.resolverCacheHitRatio)
  nodeOptOutApplied.replace(samples.optOutApplied)
  nodeCpuUsage.replace(samples.cpuUsage)
  nodeLoad1.replace(samples.load1)
  nodeMemoryTotal.replace(samples.memoryTotal)
  nodeMemoryAvailable.replace(samples.memoryAvailable)
  nodeDiskTotal.replace(samples.diskTotal)
  nodeNetworkReceive.replace(samples.networkReceive)
  nodeNetworkTransmit.replace(samples.networkTransmit)
  nodeWorkersCpuCores.replace(samples.workersCpuCores)
  nodeWorkersMemory.replace(samples.workersMemory)
}

async function refreshBrokerGauges(): Promise<void> {
  const management = useRabbitmqManagement()
  const [queues, ingest, alarms] = await Promise.all([
    management.listAllQueues(RABBITMQ_VHOST, {
      nameRegex: '^scantor\\.scan\\.',
      columns: ['name', 'messages_ready', 'messages_unacknowledged', 'messages_delayed'],
    }),
    management.getQueue(RABBITMQ_VHOST, GLOBAL_QUEUES.resultsIngest),
    management.activeAlarms(),
  ])
  const samples: [Labels, number][] = []
  for (const queue of queues) {
    const scanId = queue.name.slice('scantor.scan.'.length)
    samples.push([{ scanId, state: 'ready' }, queue.messages_ready ?? 0])
    samples.push([{ scanId, state: 'unacked' }, queue.messages_unacknowledged ?? 0])
    samples.push([{ scanId, state: 'delayed' }, queue.messages_delayed ?? 0])
  }
  scanQueueMessages.replace(samples)
  ingestLag.set(undefined, ingest?.messages_ready ?? 0)
  rabbitmqAlarm.replace([
    [{ type: 'memory' }, alarms.includes('memory') ? 1 : 0],
    [{ type: 'disk' }, alarms.includes('disk') ? 1 : 0],
  ])
}

/** Refreshes the broker gauges when they are older than BROKER_REFRESH_MS (one refresh at a time). */
async function collectBrokerGauges(now: number): Promise<void> {
  if (now - brokerRefreshedAt < BROKER_REFRESH_MS) return
  brokerRefresh ??= refreshBrokerGauges()
    .then(() => {
      brokerRefreshedAt = Date.now()
    })
    .finally(() => {
      brokerRefresh = null
    })
  await brokerRefresh
}

/** Refreshes the scrape-time gauges and renders every metric (GET /api/metrics). */
export async function renderMetrics(now = Date.now()): Promise<string> {
  buildInfo.replace([[{ version: scantorVersion }, 1]])
  const gcAt = registryGcLastSuccess()
  if (gcAt) registryGcLastSuccessTimestamp.set(undefined, gcAt.getTime() / 1000)
  const results = await Promise.allSettled([collectDatabaseGauges(now), collectBrokerGauges(now)])
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      log.warn('metrics source unavailable; serving its previous values', { source: index === 0 ? 'mongodb' : 'rabbitmq', err: result.reason })
    }
  }
  return metricsRegistry.render()
}

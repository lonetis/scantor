import type { DindMode, EndpointProfile, NodeOptOutState, NodeState, PendingReason, ScanState, WorkerRole, WorkerState } from '../utils/enums'
import type { IsoDate } from './common'
import type { Health } from './instance'

// Node representations (docs/api.md §2, §4.17; docs/data-model.md §4.8). `Node` collides with the DOM global of
// the same name when auto-imported into app code; import it explicitly or use the `ScantorNode` alias there.

export interface NodeInfo {
  version: string
  hostname: string
  os: string
  arch: string
  kernel: string
  dockerVersion: string
  cpus: number
  memoryBytes: number
  diskFreeBytes: number
  dindMode: DindMode
  maxWorkers: number
  egressDenyApplied: boolean
  networkIsolated?: boolean
  clockOffsetMs?: number
  /** Absent until a daemon that runs a node resolver reported it (docs/nodes.md §6.11). */
  resolver?: NodeResolverReport | null
  /** Absent until a daemon that enforces opt-outs reported; null when invalid (docs/nodes.md §9.4). */
  optOut?: NodeOptOutReport | null
}

export type ResolverState = 'starting' | 'ready' | 'degraded' | 'unreachable' | 'failed' | 'disabled'
export type ResolverMode = 'recursive' | 'iterative' | 'disabled'

export interface NodeResolverStats {
  queries: number
  cacheHits: number
  lookups: number
  failures: number
  inflight: number
  qps: number
  conntrackUsed: number
  /** opted-out names the serving resolver refuses */
  optOutDomains: number
  /** queries it answered blocked (an opted-out name) */
  blocked: number
}

/** The node resolver part of a node's report (`info.resolver`). `error` is a fixed code, never log text. */
export interface NodeResolverReport {
  mode: ResolverMode
  state: ResolverState
  address?: string
  kept: boolean
  error: string | null
  detail?: string
  since: IsoDate
  spec?: string
  ipv6: boolean
  upstreamOk: boolean
  stats: NodeResolverStats | null
}

/**
 * The opt-out table of a node's report (`info.optOut`, docs/nodes.md §9.4). `revision` is the revision the kernel table
 * enforces; `error` is a fixed code (NODE_OPT_OUT_ERRORS), which next to `applied` means a stale list; `networks` are
 * the worker networks whose bridges the applied table matches.
 */
export interface NodeOptOutReport {
  state: NodeOptOutState
  revision: number | null
  sha256: string | null
  v4: number
  v6: number
  domains: number
  error: string | null
  networks: string[]
  since: IsoDate
}

export type DaemonConfigSource = 'env' | 'default' | 'override'

export interface DaemonDnsConfig {
  mode: ResolverMode
  upstreams: string[]
  rootServers: string[]
  localDomains: string[]
  cacheSizeBytes: number
  maxLookups: number
  upstreamQps: number
  authoritativeQps: number
}

export interface CaCertificate {
  subject: string
  sha256: string
  notAfter: IsoDate
}

/** The values of a daemon configuration (docs/nodes.md §6.12); secrets are never part of it. */
export interface DaemonConfigValues {
  url: string
  builtIn: boolean
  maxWorkers: number
  dind: DindMode
  egressDeny: string[]
  allowUnisolatedNetworks: boolean
  allowInsecureTransport: boolean
  caCertificates: CaCertificate[]
  pidsLimit: number
  shmSizeBytes: number
  nofile: number
  workerLogMaxSizeBytes: number
  workerLogMaxFiles: number
  imageRetentionMs: number
  pullTimeoutMs: number
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  logFormat: 'json' | 'text'
  /** `all`, `none` or the override keys this daemon accepts (SCANTOR_NODE_OVERRIDES). */
  overrides: 'all' | 'none' | string[]
  dns: DaemonDnsConfig
}

/** Mirrors the structure of DaemonConfigValues with a leaf type T (sources, rejected messages, overrides). */
export type DaemonConfigTree<T> = { [K in keyof DaemonConfigValues]?: DaemonConfigValues[K] extends DaemonDnsConfig ? { [D in keyof DaemonDnsConfig]?: T } : T }

/** The overrides an admin set (only overridden keys; `dns` nested). */
export interface DaemonOverrideValues {
  maxWorkers?: number
  pidsLimit?: number
  shmSizeBytes?: number
  nofile?: number
  workerLogMaxSizeBytes?: number
  workerLogMaxFiles?: number
  imageRetentionMs?: number
  pullTimeoutMs?: number
  logLevel?: DaemonConfigValues['logLevel']
  dns?: Partial<Pick<DaemonDnsConfig, 'mode' | 'upstreams' | 'rootServers' | 'localDomains' | 'cacheSizeBytes' | 'maxLookups' | 'upstreamQps' | 'authoritativeQps'>>
}

/** `Node.daemonConfig`: the daemon's report plus the daemon overrides of its instance. */
export interface NodeDaemonConfig {
  values: DaemonConfigValues
  sources: DaemonConfigTree<DaemonConfigSource>
  warnings: string[]
  overrides: DaemonOverrideValues
  overridesRev: number
  appliedOverridesRev: number
  pending: boolean
  rejected: DaemonConfigTree<string>
  overriddenBy: string | null
  overriddenAt: IsoDate | null
  reportedAt: IsoDate
}

export interface NodeInstance {
  version: string
  startedAt: IsoDate
  lastSeenAt: IsoDate
}

// ── node metrics (docs/nodes.md §6.13, docs/api.md §2) ──────────────────────

export type NodeMetricsHelperState = 'disabled' | 'starting' | 'ready' | 'failed'

/** One network interface of the host (default-route interfaces first). */
export interface NodeInterfaceMetrics {
  name: string
  /** carries a default route */
  default: boolean
  rxBytesPerSec?: number
  txBytesPerSec?: number
}

/**
 * `Node.metrics`: the latest node metrics the daemon sent with its status. Every section is absent when the daemon did
 * not measure it (an older daemon, a setup that hides it, or the first sample, which has no CPU shares and no rates).
 * `windowMs` is the span of the CPU shares; every rate is per second (network rates between two samples of the metrics
 * helper, worker rates between two stats samples of a container); ratios lie in [0, 1].
 */
export interface NodeMetrics {
  /** the sample time (daemon clock) */
  at: IsoDate
  /** when the orchestrator received it */
  receivedAt: IsoDate
  windowMs?: number
  cpu?: { cores?: number; usage?: number; user?: number; system?: number; iowait?: number; steal?: number }
  load?: { load1?: number; load5?: number; load15?: number }
  memory?: { totalBytes?: number; availableBytes?: number; usedBytes?: number; swapTotalBytes?: number; swapUsedBytes?: number }
  /** Docker's storage filesystem */
  disk?: { totalBytes?: number; freeBytes?: number; availBytes?: number }
  /** the host network (through the metrics helper) */
  network?: { rxBytesPerSec?: number; txBytesPerSec?: number; interfaces: NodeInterfaceMetrics[] }
  /** the sum over the node's running worker containers */
  workers?: { count?: number; cpuCores?: number; memoryBytes?: number; rxBytesPerSec?: number; txBytesPerSec?: number }
  /** the metrics helper; `error` is a fixed code (noImage, createFailed, startFailed, exited, stale, unreadable) */
  helper?: { state: NodeMetricsHelperState; error?: string }
}

/** One point of the node metrics history: the average of the samples of one time step, null where none was known. */
export interface NodeMetricsPoint {
  /** the start of the time step */
  at: IsoDate
  cpuUsage: number | null
  load1: number | null
  memoryUsedBytes: number | null
  memoryTotalBytes: number | null
  diskUsedBytes: number | null
  diskTotalBytes: number | null
  rxBytesPerSec: number | null
  txBytesPerSec: number | null
  workersCpuCores: number | null
  workersMemoryBytes: number | null
  activeWorkers: number | null
}

/** `getNodeMetrics`: the history of one node over a window, oldest first. */
export interface NodeMetricsHistory {
  nodeId: string
  window: '15m' | '1h' | '6h' | '24h'
  stepMs: number
  items: NodeMetricsPoint[]
}

/** The latest usage of one worker container, as its node sampled it. */
export interface WorkerMetrics {
  at: IsoDate
  cpuCores?: number
  memoryBytes?: number
  memoryLimitBytes?: number
  rxBytesPerSec?: number
  txBytesPerSec?: number
  pids?: number
}

/** A compose service of the master's Docker engine (the orchestrator's own compose project). */
export interface MasterService {
  /** the compose service name (mongo, rabbitmq, …) */
  name: string
  /** Docker's container state (running, exited, …) */
  state: string
  /** healthy, unhealthy or starting; null without a healthcheck */
  health: string | null
  cpuCores: number | null
  memoryBytes: number | null
}

export interface NodeOverviewWorker {
  id: string
  scanId: string
  role: WorkerRole
  state: WorkerState
  processes: { desired: number; assigned: number; running: number | null }
  startedAt: IsoDate | null
  metrics: WorkerMetrics | null
}

export interface NodeOverviewScan {
  id: string
  name: string | null
  state: ScanState
  /** the scan's `settings.workers` */
  workers: number
  /** the scan's runners on this node in states assigned … backoff */
  runners: number
  /** its schedulers on this node in states assigned … backoff */
  schedulers: number
  /** the node allocation and scan node limit of the scan for this node; null without */
  allocation: { workers: number | null; maxWorkers: number | null } | null
}

export interface NodeOverviewNode {
  /** the Node representation with its daemon configuration and metrics */
  node: Node
  /** the last 15 minutes, oldest first */
  history: NodeMetricsPoint[]
  /** active workers (assigned … draining), by scan, role and creation */
  workers: NodeOverviewWorker[]
  /** active workers beyond the listed ones */
  workersOmitted: number
  /** scans with an active worker on the node or a node allocation for it */
  scans: NodeOverviewScan[]
}

export interface NodeOverviewPendingScan {
  id: string
  name: string | null
  /** its workers waiting for placement */
  workers: number
  reasons: Partial<Record<PendingReason, number>>
}

/** `getNodeOverview`: the master, every node with its metrics, workers and scans, and the workers awaiting placement. */
export interface NodeOverview {
  generatedAt: IsoDate
  /** the status interval nodes use right now (the live interval while node metrics are watched) */
  statusIntervalMs: number
  master: {
    version: string
    /** as GET /api/health */
    health: Health
    /** null when the master's Docker engine cannot be read */
    services: MasterService[] | null
    builtInNodeId: string | null
  }
  /** the built-in node first, then by name */
  nodes: NodeOverviewNode[]
  /** workers of active scans that wait for placement */
  pending: { workers: number; scans: NodeOverviewPendingScan[] }
}

export interface Node {
  id: string
  name: string
  builtIn: boolean
  state: NodeState
  endpointProfile: EndpointProfile
  tokenPrefix: string | null
  tokenRotatedAt: IsoDate | null
  pool: string
  labels: Record<string, string>
  maxWorkers: number | null
  cordoned: boolean
  instance: NodeInstance | null
  info: NodeInfo | null
  assignmentsRev: number
  lastSeenAt: IsoDate | null
  createdBy: string | null
  activeWorkers: number
  /**
   * Present on getNode, on the daemon overrides routes and on listNodes with `include=daemonConfig`; null when no
   * daemon of the current instance reported its configuration.
   */
  daemonConfig?: NodeDaemonConfig | null
  /** The latest node metrics; null until a daemon that measures them reported, or when its report was invalid. */
  metrics: NodeMetrics | null
  createdAt: IsoDate
  updatedAt: IsoDate
}

export type ScantorNode = Node

/** Join instructions for a remote node; the token is inlined or `${SCANTOR_NODE_TOKEN}`. */
export interface NodeJoin {
  dockerRun: string
  compose: string
  env: { SCANTOR_URL: string; SCANTOR_NODE_TOKEN: string }
}

/** `createNode` / `rotateNodeToken` response: the token is shown once. */
export interface NodeWithToken {
  node: Node
  token: string
  join: NodeJoin
}

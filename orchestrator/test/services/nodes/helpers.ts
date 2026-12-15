import type { DaemonConfigDoc, NodeDoc, ScanDoc, WorkerDoc } from '../../../server/types/documents'
import type { LogFields, Logger, LogLevelName } from '../../../server/utils/logger'

// Builders and a recording logger for the node, runtime and registry tests: plain documents with readable defaults,
// overridden per test (docs/data-model.md §4.5, §4.7, §4.8).

export const T0 = new Date('2026-10-21T10:00:00.000Z')
export const MiB = 1024 ** 2

export function at(seconds: number): Date {
  return new Date(T0.getTime() + seconds * 1000)
}

export const USER_ID = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
export const SCAN_ID = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'
export const NODE_ID = '2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a'
export const TASK_ID = '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c'
export const REVISION_ID = 'c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
export const DIGEST = `sha256:${'4e5f6a7b'.repeat(8)}`

export interface RecordedLog {
  level: LogLevelName
  msg: string
  fields: LogFields
}

export function recordingLogger(records: RecordedLog[] = [], base: LogFields = {}): Logger & { records: RecordedLog[] } {
  const emit = (level: LogLevelName) => (msg: string, fields?: LogFields) => {
    records.push({ level, msg, fields: { ...base, ...fields } })
  }
  return {
    records,
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    warnUnredacted: emit('warn'),
    child: (fields) => recordingLogger(records, { ...base, ...fields }),
  }
}

export function nodeDoc(overrides: Partial<NodeDoc> = {}): NodeDoc {
  return {
    _id: NODE_ID,
    name: 'scan-eu-1',
    builtIn: false,
    state: 'online',
    endpointProfile: 'public',
    tokenHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    tokenPrefix: 'snt_3q8Z',
    tokenRotatedAt: null,
    pool: 'shared',
    labels: { region: 'eu' },
    maxWorkers: null,
    cordoned: false,
    instance: { id: 'engine-a:7d1e', version: '1.4.0', startedAt: T0, lastSeenAt: T0 },
    info: {
      version: '1.4.0',
      hostname: 'scan-eu-1',
      os: 'linux',
      arch: 'amd64',
      kernel: '6.8.0',
      dockerVersion: '29.9.2',
      cpus: 16,
      memoryBytes: 64 * 1024 ** 3,
      diskFreeBytes: 400 * 1024 ** 3,
      dindMode: 'disabled',
      maxWorkers: 8,
      egressDenyApplied: true,
    },
    assignmentsRev: 42,
    lastSeenAt: T0,
    createdBy: USER_ID,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  }
}

/** A daemon configuration report of a daemon of this release, as sent in hello and status (docs/nodes.md §6.12). */
export const DAEMON_CONFIG_REPORT = {
  appliedOverridesRev: 3,
  values: {
    url: 'https://scantor.example.com',
    builtIn: false,
    maxWorkers: 16,
    dind: 'disabled',
    egressDeny: ['169.254.0.0/16', '100.100.100.200/32'],
    allowUnisolatedNetworks: false,
    allowInsecureTransport: false,
    caCertificates: [{ subject: 'CN=corp root', sha256: 'ab'.repeat(32), notAfter: '2030-01-01T00:00:00.000Z' }],
    pidsLimit: 256,
    shmSizeBytes: 67108864,
    nofile: 65536,
    workerLogMaxSizeBytes: 10485760,
    workerLogMaxFiles: 3,
    imageRetentionMs: 604800000,
    pullTimeoutMs: 600000,
    logLevel: 'info',
    logFormat: 'json',
    overrides: 'all',
    dns: {
      mode: 'iterative',
      upstreams: ['1.1.1.1', '8.8.8.8'],
      rootServers: [],
      localDomains: ['corp.example'],
      cacheSizeBytes: 268435456,
      maxLookups: 1000,
      upstreamQps: 0,
      authoritativeQps: 200,
    },
  },
  sources: { maxWorkers: 'override', url: 'env', dns: { mode: 'override', upstreams: 'default' } },
  warnings: ['SCANTOR_NODE_DNS_CACHE_SIZE: "lots" is not a byte size; using the default'],
  rejected: { dns: { upstreams: 'not allowed on this node' } },
}

/** A node resolver report (`info.resolver`, docs/nodes.md §6.11). */
export const RESOLVER_REPORT = {
  mode: 'recursive',
  state: 'ready',
  address: '10.10.0.1',
  kept: false,
  error: null,
  since: '2026-10-21T09:58:00.000Z',
  spec: `sha256:${'c0'.repeat(32)}`,
  ipv6: false,
  upstreamOk: true,
  stats: { queries: 120345, cacheHits: 98000, lookups: 20100, failures: 340, inflight: 12, qps: 850.5, conntrackUsed: 0.05 },
}

/** The stored form of DAEMON_CONFIG_REPORT for the daemon instance `instanceId`. */
export function daemonConfigDoc(instanceId: string, overrides: Partial<DaemonConfigDoc> = {}): DaemonConfigDoc {
  return {
    instanceId,
    appliedOverridesRev: 0,
    values: structuredClone(DAEMON_CONFIG_REPORT.values) as DaemonConfigDoc['values'],
    sources: structuredClone(DAEMON_CONFIG_REPORT.sources) as DaemonConfigDoc['sources'],
    warnings: [],
    rejected: {},
    reportedAt: T0,
    ...overrides,
  }
}

export function workerDoc(id: string, overrides: Partial<WorkerDoc> = {}): WorkerDoc {
  return {
    _id: id,
    userId: USER_ID,
    spaceId: USER_ID,
    groupId: null,
    scanId: SCAN_ID,
    role: 'runner',
    nodeId: NODE_ID,
    epoch: 0,
    state: 'running',
    stateReason: null,
    spec: {
      repository: `tasks/${TASK_ID}`,
      digest: DIGEST,
      resources: { cpus: 1, memoryMiB: 512 },
      privileged: false,
      dindMode: null,
      specHash: 'sha256:5d41402abc4b2a76b9719d911017c592',
    },
    processes: { desired: 2, assigned: 2, applied: 2, running: 2 },
    container: null,
    runtime: null,
    logs: null,
    createdAt: T0,
    assignedAt: T0,
    startedAt: null,
    stoppedAt: null,
    updatedAt: T0,
    ...overrides,
  }
}

export function scanDoc(overrides: Partial<ScanDoc> = {}): ScanDoc {
  return {
    _id: SCAN_ID,
    userId: USER_ID,
    spaceId: USER_ID,
    groupId: null,
    name: 'tranco top 100k',
    task: { id: TASK_ID, name: 'origins' },
    revision: {
      id: REVISION_ID,
      number: 3,
      language: 'typescript',
      repository: `tasks/${TASK_ID}`,
      digest: DIGEST,
      platform: { os: 'linux', arch: 'amd64' },
      privileged: false,
      schedule: { kind: 'template', template: 'tranco' },
    },
    state: 'running',
    stateReason: null,
    taskConfig: { expectedStatus: 200, apiKey: '***' },
    scanConfig: { list: 'latest', subdomains: false, offset: 0, limit: 100000 },
    secrets: { taskConfig: {}, scanConfig: {} },
    secretPaths: { taskConfig: ['/apiKey'], scanConfig: [], analysisConfig: [], result: [] },
    uploadIds: [],
    settings: {
      workers: 4,
      processes: 2,
      timeoutMs: 300000,
      maxAttempts: 3,
      backoff: { initialMs: 5000, factor: 2, maxMs: 600000, jitter: true },
      resources: { cpus: 1, memoryMiB: 512 },
      maxAnalysesPerProcess: 1000,
      nodeSelector: { pool: 'shared', labels: {} },
      privileged: false,
    },
    round: 1,
    scheduling: { state: 'running', confirmed: 42000, tailHash: `sha256:${'9b1c'.repeat(16)}`, epoch: 1, restarts: 0, resolved: {}, error: null, startedAt: T0, checkpointAt: T0, doneAt: null },
    stats: { pending: 0, retrying: 17, succeeded: 39811, failed: 102, lost: 0, cancelled: 0, expectedTotal: 100000, ratePerMin: 8100, recountedAt: T0 },
    conditions: [],
    breaker: null,
    clonedFrom: null,
    createdAt: T0,
    updatedAt: T0,
    startedAt: T0,
    pausedAt: null,
    completedAt: null,
    deletedAt: null,
    ...overrides,
  }
}

/** A node metrics report (`metrics` of a status, docs/nodes.md §6.13) with every section. */
export const METRICS_REPORT = {
  v: 1,
  at: '2026-10-21T09:59:58.000Z',
  windowMs: 10000,
  cpu: { cores: 16, usage: 0.42, user: 0.3, system: 0.1, iowait: 0.01, steal: 0 },
  load: { load1: 1.2, load5: 0.9, load15: 0.7 },
  memory: { totalBytes: 64 * 1024 ** 3, availableBytes: 48 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, swapTotalBytes: 0, swapUsedBytes: 0 },
  disk: { totalBytes: 1000 * 1024 ** 3, freeBytes: 400 * 1024 ** 3, availBytes: 350 * 1024 ** 3 },
  network: {
    rxBytesPerSec: 125000,
    txBytesPerSec: 64000,
    interfaces: [
      { name: 'eth0', default: true, rxBytesPerSec: 120000, txBytesPerSec: 60000 },
      { name: 'wg0', default: false, rxBytesPerSec: 5000, txBytesPerSec: 4000 },
    ],
  },
  workers: { count: 2, cpuCores: 1.5, memoryBytes: 2 * 1024 ** 3, rxBytesPerSec: 90000, txBytesPerSec: 30000 },
  helper: { state: 'ready', error: '' },
}

/** Worker metrics of a status (`workerMetrics`). */
export function workerMetricsReport(workerIds: string[], at = '2026-10-21T09:59:55.000Z') {
  return workerIds.map((workerId, index) => ({
    workerId,
    at,
    cpuCores: 0.5 + index,
    memoryBytes: 256 * MiB,
    memoryLimitBytes: 512 * MiB,
    rxBytesPerSec: 1000,
    txBytesPerSec: 500,
    pids: 12,
  }))
}

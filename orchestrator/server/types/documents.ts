import type {
  AnalysisStatus,
  BuildErrorPhase,
  BundleState,
  ConditionType,
  CredentialKind,
  DindMode,
  DisclaimerFormat,
  EditorState,
  EndpointProfile,
  EventLevel,
  ExportFormat,
  ExportJsonReason,
  ExportState,
  JobKind,
  JobState,
  JobSubjectKind,
  NodeState,
  OptOutBlocklistError,
  OptOutExclusionCode,
  OptOutRequestState,
  OptOutResolutionError,
  OptOutResolutionState,
  OptOutTargetKind,
  RevisionSourceKind,
  RevisionState,
  ScanState,
  ScantorErrorPhase,
  ScantorErrorType,
  ScheduleKind,
  SchedulingState,
  ScriptOutputState,
  ScriptRunErrorType,
  ScriptRunLogStream,
  ScriptRunState,
  ScriptSourceKind,
  Severity,
  TaskSourceKind,
  TestRunAnalysisStatus,
  TestRunState,
  UploadKind,
  WorkerRole,
  WorkerState,
} from '#shared/utils/enums'
import type { NotificationTrigger } from '#shared/utils/notifications'
import type { DaemonConfigReport, NodeMetricsReportInput, NodeOptOutReportInput, NodeResolverReportInput } from '#shared/schemas/nodes'
import type { ExportColumnMode, ExportSchemaSource } from '#shared/types/exports'
import type { DaemonOverrideValues, ResolverState } from '#shared/types/nodes'

// MongoDB document types of every scantor collection, including internal fields (docs/data-model.md §4).
// Server-only: API representations live in shared/types and are produced by mappers. Timestamps are BSON Dates.

// ── shared shapes ───────────────────────────────────────────────────────────

/** Where a document lives (docs/data-model.md §2.2): `groupId` ∈ {null, spaceId}. */
export interface SpaceFieldsDoc {
  spaceId: string
  groupId: string | null
}

/**
 * The marker of a task or script move in progress (docs/data-model.md §4.1): set together with the new space before
 * the workspace folder moves, unset after the derived documents followed; the tasks GC finishes or rolls back a stale one.
 */
export interface MoveMarkerDoc {
  from: SpaceFieldsDoc
  to: SpaceFieldsDoc
  at: Date
}

export interface ScantorErrorDoc {
  type: ScantorErrorType
  message: string
  retryable: boolean
  phase: ScantorErrorPhase
  attempt: number
  stack?: string
  details?: Record<string, unknown>
  at: Date
}

export interface BuildErrorDoc {
  phase: BuildErrorPhase
  file?: string
  line?: number
  column?: number
  message: string
}

export interface FileRefDoc {
  id: string
  name: string
  size: number
  sha256: string
  contentType: string
  /** internal: S3 key */
  key?: string
}

export interface BackoffDoc {
  initialMs: number
  factor: number
  maxMs: number
  jitter: boolean
}

export interface ProcessResourcesDoc {
  cpus: number
  memoryMiB: number
}

export interface ScanSettingsDoc {
  workers: number
  processes: number
  timeoutMs: number
  maxAttempts: number
  backoff: BackoffDoc
  resources: ProcessResourcesDoc
  maxAnalysesPerProcess: number
  nodeSelector: { pool: string; labels: Record<string, string> }
  privileged: boolean
}

export type ScanSettingsDefaultsDoc = Omit<ScanSettingsDoc, 'nodeSelector'>

export interface SecretPathsDoc {
  taskConfig: string[]
  scanConfig: string[]
  analysisConfig: string[]
  result: string[]
}

export interface DescriptionDoc {
  protocolVersion: number
  connector: { language: string; version: string }
  schemas: {
    taskConfig: Record<string, unknown>
    scanConfig: Record<string, unknown>
    analysisConfig: Record<string, unknown>
    result: Record<string, unknown>
  }
  schedule: { kind: ScheduleKind; template?: string }
  secretPaths: SecretPathsDoc
  uploadPaths: { taskConfig: string[]; scanConfig: string[] }
  fileRefPaths: string[]
  warnings: string[]
}

export interface StateReasonDoc {
  code: string
  message: string
  at: Date
}

export interface TimingsDoc {
  scheduledAt: Date | null
  startedAt: Date | null
  finishedAt: Date | null
  durationMs: number | null
}

export interface AttemptDoc {
  attempt: number
  round: number
  executionId: string
  workerId: string | null
  nodeId: string | null
  startedAt: Date | null
  finishedAt: Date | null
  durationMs: number | null
  error: ScantorErrorDoc | null
  logTail: string
}

// ── tasks (§4.1) ────────────────────────────────────────────────────────────

export interface GitSourceDoc {
  url: string
  ref: string
  path: string
  credentialId?: string | null
  commit: string
  packSha256: string
  pulledAt: Date
}

export interface RevisionPointerDoc {
  id: string
  number: number
  state: RevisionState
  packSha256: string
  createdAt: Date
}

export interface TaskDoc {
  _id: string
  /** the creator: the user who created the document (immutable) */
  userId: string
  /** internal: the space (docs/data-model.md §2.2): the user id of a personal space or the group id */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  name: string
  language: string
  description?: string | null
  source: { kind: TaskSourceKind; template?: string; git?: GitSourceDoc }
  workspace: {
    packSha256: string | null
    fileCount: number
    bytes: number
    checkedAt: Date | null
    lastSyncSha256: string | null
  }
  revisionSeq: number
  latestRevision: RevisionPointerDoc | null
  latestReadyRevision: RevisionPointerDoc | null
  privileged: boolean
  deletingAt?: Date | null
  moving?: MoveMarkerDoc | null
  createdAt: Date
  updatedAt: Date
}

// ── revisions (§4.2) ────────────────────────────────────────────────────────

export interface RevisionDoc {
  _id: string
  /** the creator: the user who published the revision (immutable) */
  userId: string
  /** internal: the task's space (copied at create, follows a task move) */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  taskId: string
  taskName: string
  number: number
  state: RevisionState
  message?: string | null
  source: {
    kind: RevisionSourceKind
    packSha256: string
    packBytes: number
    fileCount: number
    git?: { url: string; ref: string; path: string; commit: string; dirty: boolean }
  }
  snapshotKey: string
  manifest?: Record<string, unknown> | null
  language?: string | null
  baseImage?: { ref: string; digest: string } | null
  image?: {
    repository: string
    tag: string
    digest: string
    bytes: number
    platform: { os: string; arch: string }
  } | null
  description?: DescriptionDoc | null
  settingsDefaults?: ScanSettingsDefaultsDoc | null
  privileged: boolean
  buildLogKey: string
  errors: BuildErrorDoc[]
  jobId: string
  createdAt: Date
  startedAt?: Date | null
  finishedAt?: Date | null
  updatedAt: Date
}

// ── testRuns, testRunAnalyses (§4.3, §4.4) ──────────────────────────────────

export interface TestRunDoc {
  _id: string
  /** the creator: the user who started the test run (immutable) */
  userId: string
  /** internal: the task's space (copied at create, follows a task move) */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  taskId: string
  taskName: string
  state: TestRunState
  input: {
    taskConfig?: Record<string, unknown>
    scanConfig?: Record<string, unknown>
    analysisConfig?: Record<string, unknown>
    limit: number
    maxAttempts: number
    timeoutMs: number
  }
  /** internal: encrypted writeOnly input values by config kind and JSON pointer */
  secrets?: Record<string, Record<string, string>>
  /**
   * internal: the uploads the effective configs reference (uploads of the task's space), recorded by the test-run job
   * before the container starts; moveUpload refuses to move an upload an unfinished test run of another space uses
   */
  uploadIds?: string[]
  packSha256?: string | null
  draftImage?: { ref: string; digest: string; cached: boolean } | null
  description?: DescriptionDoc | null
  errors: BuildErrorDoc[]
  summary: { analyses: number; succeeded: number; failed: number }
  buildLogKey: string
  logKey: string
  jobId: string
  createdAt: Date
  startedAt?: Date | null
  finishedAt?: Date | null
  updatedAt: Date
  expiresAt: Date
}

export interface TestRunAnalysisDoc {
  _id: string
  testRunId: string
  userId: string
  seq: number
  status: TestRunAnalysisStatus
  attempt: number
  config?: Record<string, unknown>
  result?: Record<string, unknown> | null
  error?: ScantorErrorDoc | null
  attempts: Omit<AttemptDoc, 'round' | 'executionId' | 'workerId' | 'nodeId'>[]
  files: FileRefDoc[]
  logTail?: string
  timings?: TimingsDoc
  createdAt: Date
  updatedAt: Date
  expiresAt: Date
}

// ── scans (§4.5) ────────────────────────────────────────────────────────────

export interface ResolutionDoc {
  template: string
  scanConfig: Record<string, unknown>
  provenance: Record<string, unknown>
  expectedTotal: number | null
  at: Date
}

export interface SchedulingDoc {
  state: SchedulingState
  confirmed: number
  tailHash: string | null
  epoch: number
  restarts: number
  resolved: Record<string, ResolutionDoc>
  error: ScantorErrorDoc | null
  startedAt: Date | null
  checkpointAt: Date | null
  doneAt: Date | null
}

export interface ScanStatsDoc {
  pending: number
  retrying: number
  succeeded: number
  failed: number
  lost: number
  cancelled: number
  expectedTotal: number | null
  ratePerMin: number
  recountedAt: Date | null
}

export interface ConditionDoc {
  type: ConditionType
  severity: Severity
  reason: string
  message: string
  since: Date
  updatedAt: Date
  details?: Record<string, unknown>
}

/** One node of a scan's `nodeAllocations` (docs/data-model.md §4.5); at least one of the two numbers is set. */
export interface NodeAllocationDoc {
  nodeId: string
  /** node allocation (≥ 1): this many of the scan's runners are placed on the node and wait for it, never elsewhere */
  workers: number | null
  /** scan node limit: never more of the scan's runners on the node (≥ 0; 0 = none); at least `workers` */
  maxWorkers: number | null
}

export interface ScanDoc {
  _id: string
  /** the creator: the user who started the scan, or restarted the original (immutable) */
  userId: string
  /** internal: the space (docs/data-model.md §2.2): the user id of a personal space or the group id */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  name?: string | null
  task: { id: string; name: string }
  revision: {
    id: string
    number: number
    language: string
    repository: string
    digest: string
    platform: { os: string; arch: string }
    privileged: boolean
    schedule: { kind: ScheduleKind; template?: string }
  }
  state: ScanState
  stateReason: StateReasonDoc | null
  taskConfig: Record<string, unknown>
  scanConfig: Record<string, unknown>
  /** internal: encrypted writeOnly values by config kind and JSON pointer */
  secrets: { taskConfig: Record<string, string>; scanConfig: Record<string, string> }
  secretPaths: SecretPathsDoc
  uploadIds: string[]
  settings: ScanSettingsDoc
  /**
   * admin-set node allocations and scan node limits (docs/nodes.md §12.9): at most NODE_ALLOCATIONS_MAX entries, one per
   * node, sorted by node id; absent on scans without any (= [])
   */
  nodeAllocations?: NodeAllocationDoc[]
  round: number
  scheduling: SchedulingDoc
  stats: ScanStatsDoc
  conditions: ConditionDoc[]
  breaker: { trippedAt: Date; ratio: number; attempts: number; windowMs: number } | null
  clonedFrom: string | null
  createdAt: Date
  updatedAt: Date
  startedAt: Date | null
  pausedAt: Date | null
  completedAt: Date | null
  deletedAt: Date | null
  purgeAfter?: Date
}

// ── analyses (§4.6) ─────────────────────────────────────────────────────────

export interface AnalysisDoc {
  _id: string
  scanId: string
  userId: string
  seq: number
  round: number
  status: AnalysisStatus
  attempt: number
  config?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: ScantorErrorDoc
  attempts: AttemptDoc[]
  files: FileRefDoc[]
  logTail?: string
  timings?: TimingsDoc
  workerId?: string
  nodeId?: string
  executionId?: string
  createdAt: Date
  updatedAt: Date
}

// ── workers (§4.7) ──────────────────────────────────────────────────────────

export interface WorkerDoc {
  _id: string
  /** the scan's creator (copied from the scan) */
  userId: string
  /** internal: the scan's space (copied, follows a scan move); placement caps workers per space */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  scanId: string
  role: WorkerRole
  nodeId: string | null
  epoch: number
  state: WorkerState
  stateReason: StateReasonDoc | null
  spec: {
    repository: string
    digest: string
    resources: ProcessResourcesDoc
    privileged: boolean
    dindMode: 'sysbox' | 'privileged' | null
    specHash: string
  }
  processes: { desired: number; assigned: number; applied: number | null; running: number | null }
  container: {
    id: string
    name: string
    startedAt: Date | null
    restarts: number
    lastExit: { exitCode: number; oomKilled: boolean; at: Date; logTail: string } | null
    nextRestartAt: Date | null
  } | null
  runtime: {
    version: string | null
    protocolVersion: number | null
    bootstrappedAt: Date | null
    lastSeenAt: Date | null
    lastError: ScantorErrorDoc | null
    /** schedulers: the publish counters of the latest state poll (missing before the first one) */
    scheduler?: { published: number; confirmed: number; nacked: number; backpressure: boolean } | null
  } | null
  logs: {
    requestId: string
    requestedAt: Date
    tailBytes: number
    text: string | null
    collectedAt: Date | null
    truncated: boolean
  } | null
  createdAt: Date
  assignedAt: Date | null
  startedAt: Date | null
  stoppedAt: Date | null
  updatedAt: Date
  expiresAt?: Date
}

// ── nodes (§4.8) ────────────────────────────────────────────────────────────

export interface NodeDoc {
  _id: string
  name: string
  builtIn: boolean
  state: NodeState
  endpointProfile: EndpointProfile
  /** internal: lowercase hex SHA-256 of the full token; null when revoked */
  tokenHash: string | null
  tokenPrefix?: string | null
  tokenRotatedAt: Date | null
  pool: string
  labels: Record<string, string>
  maxWorkers: number | null
  cordoned: boolean
  instance: { id: string; version: string; startedAt: Date; lastSeenAt: Date } | null
  info: {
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
    /** absent until a daemon that reports it has connected (docs/nodes.md §6.8) */
    networkIsolated?: boolean
    clockOffsetMs?: number
    /** absent until a daemon that runs a node resolver reported it; null when its report was invalid (§6.11) */
    resolver?: NodeResolverDoc | null
    /** absent until a daemon that enforces opt-outs reported it; null when its report was invalid (§9.4) */
    optOut?: NodeOptOutDoc | null
  } | null
  assignmentsRev: number
  lastSeenAt: Date | null
  /** the configuration reported by a daemon instance (docs/nodes.md §6.12); absent on nodes created before it */
  daemonConfig?: DaemonConfigDoc | null
  /** the daemon overrides an admin set for one daemon instance; absent on nodes created before them */
  daemonOverrides?: DaemonOverridesDoc | null
  /**
   * internal: the failing state (failed, degraded, unreachable) the node resolver last entered and has not yet been
   * reported `ready` after; it outlives hello, which replaces `info`, so a recovery through `starting` still records
   * `node.resolverReady` (docs/nodes.md §6.11.5). Absent or null otherwise.
   */
  resolverFailedState?: ResolverState | null
  /**
   * the latest node metrics of a status (docs/nodes.md §6.13); absent on nodes that never reported any, null when the
   * last report was invalid. Top level, not in `info`, which hello replaces.
   */
  metrics?: NodeMetricsDoc | null
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
}

/** The node metrics of a status as stored (docs/nodes.md §6.13): the report with dates and without its version. */
export type NodeMetricsDoc = Omit<NodeMetricsReportInput, 'v' | 'at'> & {
  /** the sample time of the daemon (the time of the report when the daemon did not say) */
  at: Date
  receivedAt: Date
}

/**
 * `nodeMetrics`: one sample of the node metrics history (docs/data-model.md §4.25), written for every new sample of a
 * node while SCANTOR_NODE_METRICS_RETENTION is above 0 and expired by a TTL index on `at`. Admin data in no space.
 */
export interface NodeMetricsSampleDoc {
  _id: string
  nodeId: string
  /** the sample time on the master's clock */
  at: Date
  cpuUsage: number | null
  load1: number | null
  memoryTotalBytes: number | null
  memoryUsedBytes: number | null
  diskTotalBytes: number | null
  diskUsedBytes: number | null
  rxBytesPerSec: number | null
  txBytesPerSec: number | null
  workersCpuCores: number | null
  workersMemoryBytes: number | null
  /** the node's active workers (assigned … draining) when the sample arrived */
  activeWorkers: number | null
}

/** The node resolver part of a daemon report (docs/nodes.md §6.11). */
export type NodeResolverDoc = Omit<NodeResolverReportInput, 'since'> & {
  /** when the resolver entered its state (the time of the report when the daemon did not say) */
  since: Date
}

/** The opt-out table part of a daemon report (docs/nodes.md §9.4). */
export type NodeOptOutDoc = Omit<NodeOptOutReportInput, 'since'> & {
  /** when the table entered its state (the time of the report when the daemon did not say) */
  since: Date
}

/** The daemon configuration as reported by the daemon instance `instanceId` (docs/nodes.md §6.12). */
export interface DaemonConfigDoc {
  instanceId: string
  appliedOverridesRev: number
  /** as reported: a daemon of an older release lacks the keys added after it (docs/nodes.md §7.1) */
  values: DaemonConfigReport['values']
  sources: DaemonConfigReport['sources']
  warnings: string[]
  rejected: DaemonConfigReport['rejected']
  reportedAt: Date
}

/** Daemon overrides of the daemon instance `instanceId`; they end when another instance says hello. */
export interface DaemonOverridesDoc {
  instanceId: string
  values: DaemonOverrideValues
  /** incremented by every change; the daemon reports the revision it applied (`appliedOverridesRev`) */
  rev: number
  updatedAt: Date
  /** the admin who changed them last */
  updatedBy: string | null
}

// ── credentials, uploads (§4.9, §4.10) ──────────────────────────────────────

export interface CredentialDoc {
  _id: string
  /** the creator: the user who created the document (immutable) */
  userId: string
  /** internal: the space (docs/data-model.md §2.2): the user id of a personal space or the group id */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  kind: CredentialKind
  name: string
  host: string
  username: string
  /** internal: AES-256-GCM `enc:v1:…` (HKDF label `credentials`, AAD `credentials:<_id>:secretEnc`) */
  secretEnc: string
  last4: string
  lastUsedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface UploadDoc {
  _id: string
  /** the creator: the user who created the document (immutable) */
  userId: string
  /** internal: the space (docs/data-model.md §2.2): the user id of a personal space or the group id */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  kind: UploadKind
  name: string
  contentType: string
  bytes: number
  sha256: string
  lines: number
  /** internal: the S3 key (`uploads/<uploadId>` for new uploads; legacy objects keep `uploads/<userId>/<sha256>`) */
  key: string
  lastUsedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

// ── events (§4.11) ──────────────────────────────────────────────────────────

export interface EventDoc {
  _id: string
  at: Date
  type: string
  level: EventLevel
  /** the creator of the subject (null for node and system events) */
  userId: string | null
  /** internal: the subject's space (null for node and system documents without a user) */
  spaceId: string | null
  /** spaceId for a group space, else null */
  groupId: string | null
  scanId?: string
  taskId?: string
  revisionId?: string
  workerId?: string
  nodeId?: string
  scriptId?: string
  scriptRunId?: string
  message: string
  data?: Record<string, unknown>
}

// ── jobs (§4.12) ────────────────────────────────────────────────────────────

export interface JobDoc {
  _id: string
  kind: JobKind
  /** the creator: the user whose action created the job (null for system jobs) */
  userId: string | null
  /** internal: the subject's space (null for node and system documents without a user) */
  spaceId: string | null
  /** spaceId for a group space, else null */
  groupId: string | null
  subject: { kind: JobSubjectKind; id: string }
  state: JobState
  /** true while queued or running (partial unique index: one active job per kind and subject) */
  active: boolean
  params: Record<string, unknown>
  cursor: Record<string, unknown>
  progress: { done: number; total: number | null }
  attempts: number
  maxAttempts: number
  lease: { owner: string; expiresAt: Date } | null
  notBefore: Date
  error: { code: string; message: string } | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  updatedAt: Date
  expiresAt?: Date
}

// ── locks (§4.13) ───────────────────────────────────────────────────────────

export type LockName = 'reconciler' | 'gc' | 'bootSweep' | 'migrations' | 'registryGc' | 'scriptsGc' | 'optOutRefresh'

export interface LockDoc {
  _id: LockName | (string & {})
  owner: string
  acquiredAt: Date
  expiresAt: Date
}

// ── exports (§4.14) ─────────────────────────────────────────────────────────

/** One object of a parquet export: its path relative to the export's prefix, size and SHA-256 (hex). */
export interface ObjectRefDoc {
  path: string
  bytes: number
  sha256: string
}

/**
 * One column of an export table (docs/data-model.md §4.14.2), as the writer reports it: stored once per export
 * (`parquet.columnTree`), copied into the export manifest and the tables' footers (schemas/export-manifest.schema.json).
 */
export interface ColumnNode {
  name: string
  type: 'string' | 'int32' | 'int64' | 'double' | 'boolean' | 'timestamp' | 'json' | 'struct' | 'list' | 'map'
  nullable: boolean
  source: 'envelope' | 'schema' | 'secret' | 'fallback'
  /** config and result nodes: their path, `*` for array items and map values */
  pointer?: string
  /** a JSON node mapped from a schema: why (`openObject`, `mixedUnion`, `recursive`, …) */
  reason?: ExportJsonReason
  fileRef?: true
  fields?: ColumnNode[]
  element?: ColumnNode
  /** the value of a map; its keys are always strings */
  value?: ColumnNode
}

/** One committed part of a parquet export: the same seq range of both tables, plus its download lists. */
export interface ExportPartDoc {
  /** 0-based part number */
  n: number
  /** 8 lowercase hex characters, random per write attempt (in every object name of the part) */
  writeId: string
  /** null only for an empty part 0 */
  firstSeq: number | null
  lastSeq: number | null
  rows: number
  /** UTF-8 bytes of the row lines fed to the writer */
  inputBytes: number
  statuses: Partial<Record<AnalysisStatus, number>>
  nonconforming: { config: number; result: number }
  /** tables/analyses/part-<n5>-<writeId>.parquet */
  analyses: ObjectRefDoc
  /** tables/files/part-<n5>-<writeId>.parquet; `rows` counts every files[] entry, `fileBytes` their sizes */
  files: ObjectRefDoc & { rows: number; fileBytes: number; listed: number; listedBytes: number; unlisted: number; unverifiable: number }
  /** lists/files-<n5>-<writeId>.{txt,aria2,sha256}; null when the part lists no file */
  lists: { txt: ObjectRefDoc & { lines: number }; aria2: ObjectRefDoc & { lines: number }; sha256: ObjectRefDoc & { lines: number } } | null
  writtenAt: Date
}

/** The sums over the committed parts of a parquet export (grown with every commit). */
export interface ExportParquetTotals {
  analysesBytes: number
  filesTableBytes: number
  listsBytes: number
  filesRows: number
  fileCount: number
  fileBytes: number
  listed: number
  listedBytes: number
  unlisted: number
  unverifiable: number
  nonconformingConfig: number
  nonconformingResult: number
  statuses: Partial<Record<AnalysisStatus, number>>
}

/**
 * What the export manifest of a parquet export takes from outside its document, frozen by the first finalize step so
 * that every finalize of the export writes the same manifest (services/exports/manifest.ts, manifestInputsOf).
 */
export interface ExportManifestInputsDoc {
  /** the manifest's `scan`: picked from the masked Scan representation (ExportManifest['scan']) */
  scan: Record<string, unknown>
  /** the scan's scheduling.confirmed */
  confirmed: number
  scantorVersion: string
  /** the part bounds (SCANTOR_EXPORT_PARQUET_PART_ROWS, SCANTOR_EXPORT_PARQUET_PART_FILES, EXPORT_PART_MAX_INPUT_BYTES) */
  part: { maxRows: number; maxFiles: number; maxInputBytes: number }
  /** the origin of SCANTOR_S3_PUBLIC_URL */
  filesOrigin: string
}

/** The state of a parquet export (docs/data-model.md §4.14): initialised at insert with nulls, zeros and no parts. */
export interface ExportParquetDoc {
  /** `source-<id>.json` (a random id per write), the schema snapshot written once at the first start */
  source: ObjectRefDoc | null
  /** the first start */
  snapshotAt: Date | null
  scanStateAtStart: ScanState | null
  /** the scan's highest seq at the first start; -1 = it had none */
  untilSeq: number | null
  schemaSource: ExportSchemaSource | null
  /** from part 0 */
  columns: { config: ExportColumnMode; result: ExportColumnMode; configJsonPaths: string[]; resultJsonPaths: string[] } | null
  /** from part 0 */
  columnTree: { structFieldOrder: 'schema' | 'alphabetical'; analyses: ColumnNode[]; files: ColumnNode[] } | null
  partCount: number
  /**
   * the seq the next part starts after: the lastSeq of the last committed part, or the end of the seq range it read when
   * it closed at its feed budget (a selective filter); null before a part with rows
   */
  lastSeq: number | null
  /** internal: never in representations or reads of /dl */
  parts: ExportPartDoc[]
  totals: ExportParquetTotals
  /** internal: frozen by the first finalize step (never in representations) */
  manifestInputs: ExportManifestInputsDoc | null
  /** the objects written by the finalize step */
  final: { manifest: ObjectRefDoc; sums: ObjectRefDoc; index: ObjectRefDoc; indexAria2: ObjectRefDoc } | null
  /** set when `ready` */
  complete: boolean | null
}

export interface ExportDoc {
  _id: string
  /** the creator: the user who requested the export (immutable) */
  userId: string
  /** internal: the scan's space (copied, follows a scan move) */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  scanId: string
  format: ExportFormat
  filter: Record<string, unknown>
  fields: string[] | null
  afterSeq: number | null
  state: ExportState
  /**
   * internal: jsonl and csv: the S3 key (`exports/<scanId>/<exportId>.<format>` for new exports; legacy ones keep their
   * key); parquet: the export's prefix `exports/<scanId>/<exportId>/` (always ends with `/`)
   */
  key: string
  /** parquet: bytes of every committed own object (tables, lists, then the final objects) */
  bytes: number
  /** parquet: analyses rows committed so far */
  rows: number
  error: { code: string; message: string } | null
  jobId: string
  /** parquet only: bumped by revokeExportLinks, part of every export link (starts at 0) */
  linkEpoch?: number
  /** parquet only */
  parquet?: ExportParquetDoc
  createdAt: Date
  finishedAt: Date | null
  updatedAt: Date
  expiresAt: Date
}

// ── bundles (§4.21) ─────────────────────────────────────────────────────────

/** One bundle per revision (unique `revisionId`): a gzip Docker image archive of the revision in S3. */
export interface BundleDoc {
  _id: string
  /** the creator: the user who requested the bundle (immutable) */
  userId: string
  /** internal: the task's space (copied, follows a task move) */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  taskId: string
  taskName: string
  revisionId: string
  revisionNumber: number
  state: BundleState
  /** `localhost/scantor/<task>:<number>` */
  image: string
  /** the revision's image platform; `variant` once the archive reported one */
  platform: { os: string; arch: string; variant?: string }
  /** internal: `bundles/<taskId>/<bundleId>.tar.gz` */
  key: string
  /** `<task>-<number>-<os>-<arch>.bundle.tar.gz` */
  fileName: string
  bytes: number | null
  sha256: string | null
  /** the version of the runtime baked into the image */
  scantorVersion: string | null
  jobId: string | null
  error: { code: string; message: string } | null
  createdAt: Date
  updatedAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  /** `createdAt + SCANTOR_BUNDLE_RETENTION_DAYS`, then `finishedAt + …` once ready (TTL) */
  expiresAt: Date
}

// ── editors, meta (§4.15, §4.16) ────────────────────────────────────────────

export interface EditorDoc {
  /** the user id */
  _id: string
  state: EditorState
  containerId: string | null
  containerName: string | null
  image: string
  /** internal */
  apiKeyId: string | null
  /** internal */
  apiKeyExpiresAt: Date | null
  startedAt: Date | null
  lastActivityAt: Date | null
  stoppedAt: Date | null
  updatedAt: Date
  error: string | null
  /** the groups whose workspaces the running editor mounts (read at its start) */
  groups?: { id: string; name: string }[]
}

// ── groups (§4.22) ──────────────────────────────────────────────────────────

/** An admin-managed set of users that share a group space (docs/data-model.md §4.22). */
export interface GroupDoc {
  _id: string
  /** slug (task-name rules), unique and immutable */
  name: string
  description: string | null
  /** at most GROUP_MAX_MEMBERS user ids; a user is in at most USER_MAX_GROUPS groups */
  memberIds: string[]
  /** the space's privileged flag (like `user.canRunPrivileged`) */
  canRunPrivileged: boolean
  /** the space's worker cap; 0 = unlimited */
  maxWorkers: number
  /** set by deleteGroup: the group is then invisible (404) to everyone but admins listing */
  deletingAt: Date | null
  /** the admin who created the group */
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
}

// ── scripts, scriptRuns, scriptRunLogs (docs/scripts.md) ───────────────────

/** The JSON Schemas a script run reported for the script's code of one pack (`scriptRuntimeDescribe`). */
export interface ScriptDescribeDoc {
  packSha256: string
  configSchema: Record<string, unknown> | null
  resultSchema: Record<string, unknown> | null
  at: Date
}

export interface ScriptRunPointerDoc {
  id: string
  state: ScriptRunState
  createdAt: Date
  finishedAt: Date | null
}

export interface ScriptDoc {
  _id: string
  /** the creator: the user who created the document (immutable) */
  userId: string
  /** internal: the space (docs/data-model.md §2.2): the user id of a personal space or the group id */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  name: string
  language: string
  description: string | null
  source: { kind: ScriptSourceKind }
  workspace: {
    packSha256: string | null
    fileCount: number
    bytes: number
    checkedAt: Date | null
    lastSyncSha256: string | null
  }
  describe: ScriptDescribeDoc | null
  latestRun: ScriptRunPointerDoc | null
  deletingAt?: Date | null
  moving?: MoveMarkerDoc | null
  createdAt: Date
  updatedAt: Date
}

/**
 * Settings of a script run. Until the build merged them (explicit > manifest defaults > SCANTOR_SCRIPT_RUN_TIMEOUT),
 * `timeoutMs` and the resources hold the explicit request only; null = not given.
 */
export interface ScriptRunSettingsDoc {
  timeoutMs: number | null
  resources: { cpus: number | null; memoryMiB: number | null }
  /** at most this many analyses per stream (a sample run); null = all */
  limit: number | null
}

export interface ScriptRunErrorDoc {
  type: ScriptRunErrorType
  message: string
  stack?: string
}

export interface ScriptRunOutputDoc {
  id: string
  name: string
  /** internal: `script-runs/<runId>/outputs/<outputId>/<safeName>` */
  key: string
  contentType: string
  state: ScriptOutputState
  /** internal: the S3 multipart upload while `pending` */
  uploadId: string | null
  /** internal: bytes reserved by part presigns while `pending` (storage quota) */
  reservedBytes: number
  size: number | null
  sha256: string | null
  createdAt: Date
  storedAt: Date | null
}

export interface ScriptRunLogStateDoc {
  /** stored lines, including those later dropped by the retention */
  lines: number
  bytes: number
  /** the first retained line number (the retention keeps the head chunks and the tail; docs/scripts.md) */
  firstLine: number
  /** lines dropped by the retention or the ingestion rate limit */
  droppedLines: number
  /** the chunk the next line goes into (the open chunk: stored with fewer than 500 lines, rewritten while it fills) */
  nextChunk: number
  /** resume position of the log follower after an adoption: the last stored line's timestamp */
  cursor: { ts: string; countAtTs: number } | null
}

export interface ScriptRunDoc {
  _id: string
  /** the creator: the user who started (or restarted) the run (immutable) */
  userId: string
  /** internal: the script's space (copied, follows a script move); the run reads only scans of this space */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  scriptId: string
  scriptName: string
  /** 1–20 scans of the script's space, in request order */
  scanIds: string[]
  state: ScriptRunState
  input: { config: Record<string, unknown>; settings: ScriptRunSettingsDoc }
  /** internal: the secret values, sealed (HKDF label `config-secrets`, AAD `scriptRuns:<id>:secrets`) */
  secrets: { names: string[]; enc: string } | null
  source: {
    /** internal: `script-runs/<id>/source.tar.gz` */
    key: string
    packSha256: string
    packBytes: number
    fileCount: number
  }
  restartedFrom: { id: string; resume: boolean } | null
  image: { ref: string; id: string; cached: boolean } | null
  entry: string | null
  container: { id: string; name: string; createdAt: Date } | null
  /**
   * A cancel of a `running` run, until its job stopped the container (60 s SIGTERM grace, the run token still works)
   * and wrote `cancelled`; the representation already reports `cancelled` and the request's `error`.
   */
  cancelRequest?: { at: Date; reason: string | null } | null
  errors: BuildErrorDoc[]
  error: ScriptRunErrorDoc | null
  exitCode: number | null
  progress: { done: number; total: number | null; message: string | null; updatedAt: Date } | null
  /** `bytes`: the serialized size of `state` (at most 1 MiB) */
  checkpoint: { state: unknown; savedAt: Date; bytes: number } | null
  result: unknown
  outputs: ScriptRunOutputDoc[]
  log: ScriptRunLogStateDoc
  jobId: string
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  updatedAt: Date
  /** finishedAt + SCANTOR_SCRIPT_RUN_RETENTION_DAYS; null while active or when runs are kept forever */
  expiresAt: Date | null
}

export interface ScriptRunLogLineDoc {
  at: Date
  stream: ScriptRunLogStream
  /** at most 16 KiB, redacted */
  text: string
}

export interface ScriptRunLogChunkDoc {
  /** `<scriptRunId>-<chunk>` */
  _id: string
  scriptRunId: string
  chunk: number
  firstLine: number
  lines: ScriptRunLogLineDoc[]
  bytes: number
  /** the chunk holds the retention marker line (set only then) */
  retentionMarker?: true
}

// ── notificationSettings (§4.17) ───────────────────────────────────────────

export interface NotificationDeliveryDoc {
  at: Date
  ok: boolean
  status: number | null
  message: string | null
}

export interface NtfyChannelDoc {
  enabled: boolean
  topic: string | null
  /** internal; the access token, encrypted (HKDF label `credentials`, AAD `notificationSettings:<userId>:/ntfy/token`) */
  tokenEnc: string | null
  triggers: NotificationTrigger[]
  lastDelivery: NotificationDeliveryDoc | null
}

export interface NotificationSettingsDoc {
  /** the user id */
  _id: string
  ntfy: NtfyChannelDoc | null
  createdAt: Date
  updatedAt: Date
}

export interface MetaDoc {
  _id: 'schema' | (string & {})
  version: number
  updatedAt: Date
}

// ── disclaimer, opt-outs (§4.16, §4.23, §4.24) ──────────────────────────────
// The two singletons below are further typed views of the `meta` collection (`disclaimerMeta`, `blocklistMeta` in
// server/utils/mongo.ts); MetaDoc stays the schema-version document.

/** `meta` document `disclaimer` (docs/data-model.md §4.16). Absent until the first save. */
export interface DisclaimerDoc {
  _id: 'disclaimer'
  enabled: boolean
  format: DisclaimerFormat
  title: string
  content: string
  revision: number
  createdAt: Date
  updatedAt: Date
  /** the admin who saved last (a plain id, not scrubbed on user purge) */
  updatedBy: string | null
}

/** `meta` document `optOutBlocklist`: the compiled blocklist nodes enforce (docs/data-model.md §4.16). */
export interface OptOutBlocklistDoc {
  _id: 'optOutBlocklist'
  /** +1 whenever sha256 changes; 0 before the first compile */
  revision: number
  /** the last revision whose address set was not a subset of the previous one; null while no address is compiled */
  requiredRevision: number | null
  /** lowercase hex SHA-256 of JSON.stringify({v4, v6, domains}) */
  sha256: string
  v4: string[]
  v6: string[]
  domains: string[]
  counts: { optOuts: number; v4: number; v6: number; domains: number; ipv4Addresses: number; excluded: number }
  compiledAt: Date | null
  /** the last full refresh (daily) */
  refreshedAt: Date | null
  /** +1 on every change of an opt-out; the compile records the value it compiled */
  entriesRev: number
  compiledEntriesRev: number
  error: { code: OptOutBlocklistError; message: string; at: Date } | null
  /** when optOut.requested was last recorded (at most once per 15 min) */
  lastRequestEventAt: Date | null
  createdAt: Date
  updatedAt: Date
}

/**
 * The preview of one target of a pending request: aggregates only, never the prefix list of an AS number (anonymous
 * input must not grow the request documents; approve checks the caps with these counts and the master hosts with
 * masterHost).
 */
export interface OptOutTargetPreviewDoc {
  addresses: string[] | null
  prefixCount: number | null
  ipv4Addresses: number | null
  /** asn: its IPv6 prefixes shorter than /32 after aggregation (approve's short-IPv6 cap check); else null; never in the API */
  shortIpv6Prefixes: number | null
  cname: string[] | null
  masterHost: string | null
  error: OptOutResolutionError | null
  at: Date
}

/** An opt-out request (docs/data-model.md §4.23): one submission of the opt-out form. Admin-only, no space. */
export interface OptOutRequestDoc {
  _id: string
  state: OptOutRequestState
  /** canonical targets in submission order; preview set by the optOutPreview job (every kind) */
  targets: { kind: OptOutTargetKind; value: string; preview?: OptOutTargetPreviewDoc }[]
  name: string | null
  email: string | null
  message: string | null
  clientIp: string
  /** clientNetworks(clientIp): the network and block the submission limits key on */
  clientNet: string
  clientBlock: string
  userAgent: string | null
  createdAt: Date
  updatedAt: Date
  /** the retention TTL index keys on it (decided requests only) */
  decidedAt: Date | null
  decidedBy: string | null
  note: string | null
  /** the opt-outs an approval created or matched */
  optOutIds: string[]
}

export interface OptOutResolutionDoc {
  state: OptOutResolutionState
  at: Date | null
  /** domain: addresses (≤ 64), kept per family on failure */
  addresses: string[] | null
  /** asn: prefixes (≤ 50 000), kept on failure */
  prefixes: string[] | null
  /** asn: prefixes.length; domain: null — written with every resolution, kept on failure */
  prefixCount: number | null
  /** domain: IPv4 address count; asn: IPv4 addresses of the prefixes — written with every resolution */
  ipv4Addresses: number | null
  /**
   * set to now by the refresh job whenever the kept addresses (domain) or prefixes (asn) change, the first successful
   * resolution included; null until then
   */
  changedAt: Date | null
  /** domain: the CNAME chain when it leaves the opted-out domain; else null */
  cname: string[] | null
  /**
   * since when an empty answer (NXDOMAIN/NODATA per family; an empty ASN answer sets both) was observed over non-empty
   * data without being accepted yet; null otherwise
   */
  emptySince: { v4: Date | null; v6: Date | null }
  /** why the last resolution failed (state failed); the compile's exclusion is `excluded`, never an error */
  error: OptOutResolutionError | null
  /**
   * set and cleared by every successful compile, whatever the state: the cap that left the entry out of the blocklist;
   * null (or absent on documents written before the field) while it is compiled
   */
  excluded?: OptOutExclusionCode | null
}

/** An opt-out (docs/data-model.md §4.24): one entry of the opt-out list. Admin-only, no space. */
export interface OptOutDoc {
  _id: string
  kind: OptOutTargetKind
  /** canonical (shared/utils/opt-out-targets.ts); unique with kind */
  value: string
  blockAddresses: boolean
  note: string | null
  optOutRequestId: string | null
  createdAt: Date
  createdBy: string | null
  updatedAt: Date
  updatedBy: string | null
  /**
   * null for ip and cidr; at creation for domain and asn: {state: 'pending', at: null, addresses: null, prefixes: null,
   * prefixCount: null, ipv4Addresses: null, changedAt: null, cname: <preview cname or null>,
   * emptySince: {v4: null, v6: null}, error: null, excluded: null}
   */
  resolution: OptOutResolutionDoc | null
}

// ── better-auth collections read directly for listings (docs/data-model.md §3) ──

export interface AuthUserDoc {
  _id: string
  name: string
  email: string
  emailVerified: boolean
  image?: string | null
  role?: string | null
  banned?: boolean | null
  banReason?: string | null
  banExpires?: Date | null
  canRunPrivileged?: boolean | null
  maxWorkers?: number | null
  createdAt: Date
  updatedAt: Date
}

export interface AuthApiKeyDoc {
  _id: string
  configId: string
  name: string | null
  start: string | null
  prefix: string | null
  key: string
  referenceId: string
  enabled: boolean
  expiresAt: Date | null
  lastRequest: Date | null
  createdAt: Date
  updatedAt: Date
}

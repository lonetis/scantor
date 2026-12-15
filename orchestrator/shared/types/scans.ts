import type { ConditionType, ScanState, SchedulingState, Severity, WorkerState } from '../utils/enums'
import type { IsoDate, Platform, ScanSettings, ScantorError, ScheduleDescription, SecretPaths, StateReason } from './common'
import type { SpaceFields } from './groups'

// Scan representations (docs/api.md §2, §4.13; docs/data-model.md §4.5). A scan lives in a space (`SpaceFields`);
// `userId` is its creator (the user who started it, or restarted the original).

export interface ScanTaskRef {
  id: string
  name: string
}

export interface ScanRevisionRef {
  id: string
  number: number
  /** `<task>@<number>`, the task qualified by its group for a group task (`team-a/echo@3`) */
  ref: string
  language: string
  repository: string
  digest: string
  platform: Platform
  privileged: boolean
  schedule: ScheduleDescription
}

export interface Resolution {
  template: string
  scanConfig: Record<string, unknown>
  provenance: Record<string, unknown>
  expectedTotal: number | null
  at: IsoDate
}

export interface Scheduling {
  state: SchedulingState
  confirmed: number
  tailHash: string | null
  epoch: number
  restarts: number
  resolved: Record<string, Resolution>
  error: ScantorError | null
  startedAt: IsoDate | null
  checkpointAt: IsoDate | null
  doneAt: IsoDate | null
}

export interface ScanStats {
  pending: number
  retrying: number
  succeeded: number
  failed: number
  lost: number
  cancelled: number
  expectedTotal: number | null
  ratePerMin: number
  recountedAt: IsoDate | null
}

/** `total` = expectedTotal if known, else `scheduling.confirmed` once scheduling is done, else null. */
export interface ScanProgress {
  scheduled: number
  terminal: number
  total: number | null
  percent: number | null
  etaSeconds: number | null
}

export interface ScanWorkersSummary {
  desired: number
  active: number
  pending: number
  byState: Partial<Record<WorkerState, number>>
}

export interface Condition {
  type: ConditionType
  severity: Severity
  reason: string
  message: string
  since: IsoDate
  updatedAt: IsoDate
  details?: Record<string, unknown>
}

/**
 * One node of a scan's node allocations (docs/api.md §2, docs/nodes.md §12.9), set by admins: `workers` is the node
 * allocation (this many of the scan's runners are kept on the node), `maxWorkers` the scan node limit (never more of
 * the scan's runners on it; 0 = none). At least one of them is set.
 */
export interface ScanNodeAllocation {
  nodeId: string
  /** null when the node no longer exists */
  nodeName: string | null
  workers: number | null
  maxWorkers: number | null
}

export interface Breaker {
  trippedAt: IsoDate
  ratio: number
  attempts: number
  windowMs: number
}

export interface Scan extends SpaceFields {
  id: string
  /** the creator */
  userId: string
  name?: string | null
  task: ScanTaskRef
  revision: ScanRevisionRef
  state: ScanState
  stateReason: StateReason | null
  taskConfig: Record<string, unknown>
  scanConfig: Record<string, unknown>
  secretPaths: SecretPaths
  uploadIds: string[]
  settings: ScanSettings
  /** sorted by node id; empty when the scan has none */
  nodeAllocations: ScanNodeAllocation[]
  round: number
  scheduling: Scheduling
  stats: ScanStats
  progress: ScanProgress
  workers: ScanWorkersSummary
  conditions: Condition[]
  breaker: Breaker | null
  clonedFrom: string | null
  createdAt: IsoDate
  updatedAt: IsoDate
  startedAt: IsoDate | null
  pausedAt: IsoDate | null
  completedAt: IsoDate | null
  deletedAt: IsoDate | null
}

export interface ScanSummary extends SpaceFields {
  id: string
  /** the creator */
  userId: string
  name?: string | null
  task: ScanTaskRef
  revision: { id: string; number: number; ref: string }
  state: ScanState
  stateReason: StateReason | null
  settings: Pick<ScanSettings, 'workers' | 'processes'>
  progress: ScanProgress
  stats: ScanStats
  conditionsCount: number
  createdAt: IsoDate
  completedAt: IsoDate | null
}

export interface InflightAnalysis {
  analysisId: string
  seq: number
  round: number
  attempt: number
  startedAt: IsoDate
  workerId: string
  nodeId: string
  progress: unknown
}

export interface InflightList {
  items: InflightAnalysis[]
  updatedAt: IsoDate | null
}

export interface WorkerLogs {
  text: string
  collectedAt: IsoDate | null
  requestedAt: IsoDate | null
  pending: boolean
  truncated: boolean
}

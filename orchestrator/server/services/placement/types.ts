import type { DindMode, NodeOptOutState, NodeState, PendingReason, ScanState, SchedulingState, WorkerRole, WorkerState } from '#shared/utils/enums'

// The snapshot placement works on and the plans it produces (docs/nodes.md §12). Everything here is plain data, so
// the planners are pure, deterministic functions that unit tests can table-drive.

export const MIB = 1024 * 1024
/** Per-container memory overhead on top of processes × memoryMiB (docs/data-model.md §4.5.1). */
export const CONTAINER_OVERHEAD_BYTES = 256 * MIB

/**
 * One entry of a scan's `nodeAllocations` (docs/nodes.md §12.9): a node allocation (`workers`: this many of the scan's
 * runners are placed on the node and wait for it, never elsewhere; floating runners may land there too) and/or a scan
 * node limit (`maxWorkers`: never more of the scan's runners on the node; 0 = none). Runners only: the scheduler
 * ignores both.
 */
export interface PlacementAllocation {
  nodeId: string
  workers: number | null
  maxWorkers: number | null
}

export interface PlacementScan {
  id: string
  userId: string
  /** the scan's space (docs/data-model.md §2.2) */
  spaceId: string
  groupId: string | null
  state: ScanState
  createdAt: Date
  startedAt: Date | null
  schedulingState: SchedulingState
  settings: {
    workers: number
    processes: number
    resources: { cpus: number; memoryMiB: number }
    nodeSelector: { pool: string; labels: Record<string, string> }
  }
  revision: { repository: string; digest: string; platform: { os: string; arch: string }; privileged: boolean }
  /** the admin-set node allocations and scan node limits, sorted by node id; empty for most scans */
  nodeAllocations: PlacementAllocation[]
}

export interface PlacementWorker {
  id: string
  scanId: string
  userId: string
  /**
   * the copy of the scan's space; it can trail a move of the scan until the worker follows, so the caps count the
   * active workers of a space by the space of their scan (this copy only when the scan is not in the snapshot)
   */
  spaceId: string
  groupId: string | null
  role: WorkerRole
  state: WorkerState
  nodeId: string | null
  createdAt: Date
  digest: string
  resources: { cpus: number; memoryMiB: number }
  privileged: boolean
  processes: { desired: number; assigned: number; running: number | null }
  /** the current `stateReason.code` (pending reasons) */
  reason: string | null
  /** the current `stateReason.message` (pending reasons) */
  reasonMessage: string | null
}

export interface PlacementNode {
  id: string
  builtIn: boolean
  state: NodeState
  cordoned: boolean
  hasToken: boolean
  pool: string
  labels: Record<string, string>
  maxWorkers: number | null
  info: {
    os: string
    arch: string
    cpus: number
    memoryBytes: number
    diskFreeBytes: number
    dindMode: DindMode
    maxWorkers: number
  } | null
  /** the opt-out table its daemon reports (`info.optOut`); null without a report (docs/nodes.md §9.4) */
  optOut: { state: NodeOptOutState; revision: number | null } | null
}

export interface PlacementSnapshot {
  now: Date
  scans: PlacementScan[]
  /** workers in non-terminal states (pending … draining) */
  workers: PlacementWorker[]
  nodes: PlacementNode[]
  /**
   * The worker cap of each space by `spaceId`: `user.maxWorkers` of a personal space, `group.maxWorkers` of a group
   * space (0 = unlimited). A space missing here does not exist (a purged user, a missing or deleting group): its
   * workers are never placed.
   */
  spaceMaxWorkers: Record<string, number>
  /** in-memory busy[] length by worker id (state polls) */
  busy: Record<string, number>
  minFreeDiskBytes: number
  maxConcurrentPulls: number
  /** the blocklist revision nodes must enforce (strict mode); null when nothing gates */
  optOutRequiredRevision: number | null
}

/** Phase 1 (docs/nodes.md §12.1): workers to create, stop and drain so counts match the desired set. */
export interface DesiredPlan {
  inserts: { scanId: string; role: WorkerRole; count: number }[]
  /** pending workers no longer needed → stopped */
  stops: { workerId: string; scanId: string }[]
  /** placed workers no longer needed (or above a node allocation's or scan node limit's share) → draining */
  drains: { workerId: string; scanId: string; nodeId: string; reason: string }[]
  /** workers whose processes.desired must follow the scan's settings */
  desiredUpdates: { workerId: string; desired: number }[]
}

export interface Placement {
  workerId: string
  scanId: string
  nodeId: string
  dindMode: 'sysbox' | 'privileged' | null
  assigned: number
}

/** Phase 2 (docs/nodes.md §12.3–§12.6): placements, pending reasons, live resizes and the workersPending condition. */
export interface PlacementPlan {
  placements: Placement[]
  /** pending workers whose reason (code or message) changed */
  pending: { workerId: string; scanId: string; reason: PendingReason; message: string; previous: string | null }[]
  resizes: { workerId: string; nodeId: string; assigned: number }[]
  /** per scan: the workersPending details, or null to clear the condition */
  conditions: Record<string, { count: number; reasons: Partial<Record<PendingReason, number>> } | null>
  /** nodes whose desired set changed (assignmentsRev must be bumped) */
  touchedNodes: string[]
}

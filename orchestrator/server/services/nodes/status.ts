import type { NodeStatusBody, NodeWorkerReport } from '#shared/schemas/nodes'
import { ACTIVE_WORKER_STATES, type WorkerState } from '#shared/utils/enums'
import type { NodeDoc, StateReasonDoc, WorkerDoc } from '../../types/documents'
import { apiError } from '../../utils/errors'
import type { Logger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { forgetWorker } from '../inflight'
import { clearScanCondition, raiseScanCondition } from '../runtime/conditions'
import { subjectOf } from '../scans/events'
import { type EventInput, NODE_EVENT_SPACE, recordEvent, recordEvents } from './events'
import { leaseRemainingMs } from './lease'
import { statusIntervalInUse } from './live'
import { tailBytesOf } from './logs'
import { historySample, isNewSample, recordMetricsHistory } from './metrics'
import { type NodeSubReports, optOutTransitionEvent, parseNodeSubReports, resolverFailedStateUpdate, resolverTransitionEvent } from './reports'
import { recordWorkerMetrics } from './worker-metrics'
import { workerExpiresAt } from './workers'

// POST /api/node/status (docs/api.md §7.3, docs/nodes.md §7): the node's heartbeat and a complete snapshot of its
// workers. The orchestrator stores the node info (including the clock offset, from which the reconciler derives the
// scan condition clockSkew), moves worker states (docs/data-model.md §6.6), records container details and applied
// limits, raises `crashLoop` and `imagePullFailed`, and completes drains: a `draining` worker reported `removed`, or
// absent from two consecutive reports, is `stopped`. Entries for workers that are not assigned to the reporting
// node are ignored and logged. Scheduler crashes are counted by the reconciler's scheduler supervision from the
// `container.lastExit` stored here. The daemon configuration, the resolver state and the opt-out table are stored for
// the reporting instance (parsed apart, server/services/nodes/reports.ts); their state changes become node events. The
// node metrics are stored on the node, and each new sample also in the history (docs/nodes.md §7.2); the worker
// metrics of the node's workers are kept in memory. `nextStatusMs` is the live interval while an admin watches node
// metrics.

/** Consecutive reports without a draining worker after which it counts as stopped. */
export const DRAIN_ABSENT_REPORTS = 2
const LOG_TAIL_MAX_BYTES = 4096

export interface WorkerUpdate {
  workerId: string
  /** the update applies only while the worker is in one of these states */
  fromStates: WorkerState[]
  set: Record<string, unknown>
}

export interface CrashReport {
  worker: WorkerDoc
  exitCode: number
  oomKilled: boolean
  restarts: number
  logTail: string
  at: Date
}

export interface StatusPlan {
  updates: WorkerUpdate[]
  crashes: CrashReport[]
  pullFailures: { worker: WorkerDoc; message: string }[]
  /**
   * workers whose task image arrived on the node: reported with a container while still assigned or pulling, or for
   * the first time at all (the runtime's bootstrap may have moved the worker to running before this report).
   * imagePullFailed clears for their scans.
   */
  pulled: WorkerDoc[]
  stopped: WorkerDoc[]
  /** worker ids reported by the node that are not active workers of it */
  ignored: string[]
  /** next absence counts of draining workers */
  absences: Map<string, number>
}

const PRE_START: readonly WorkerState[] = ['assigned', 'pulling']
const CONTAINER_EXISTS: readonly NodeWorkerReport['state'][] = ['starting', 'running', 'backoff']

/** State transition implied by a report (null = none). */
export function nextWorkerState(current: WorkerState, reported: NodeWorkerReport['state']): WorkerState | null {
  switch (reported) {
    case 'pulling':
      return current === 'assigned' ? 'pulling' : null
    case 'starting':
    case 'running':
      // The node's `running` means the container runs; the worker is `running` only after its first bootstrap.
      return [...PRE_START, 'backoff'].includes(current) ? 'starting' : null
    case 'backoff':
      return [...PRE_START, 'starting', 'running'].includes(current) ? 'backoff' : null
    case 'removed':
      return current === 'draining' ? 'stopped' : null
    default:
      return null
  }
}

/** The last 4 KiB of a log tail, cut on a UTF-8 boundary. */
export function boundLogTail(text: string, maxBytes = LOG_TAIL_MAX_BYTES): string {
  return tailBytesOf(text, maxBytes).text
}

function exitReason(exitCode: number, oomKilled: boolean, at: Date): StateReasonDoc {
  if (exitCode === 0 && !oomKilled) return { code: 'exited', message: 'the runtime exited normally; restarting', at }
  return { code: 'crashed', message: `exited with code ${exitCode}${oomKilled ? ' (OOM killed)' : ''}`, at }
}

function sameTime(a: Date | null | undefined, b: Date): boolean {
  return a instanceof Date && a.getTime() === b.getTime()
}

/** Plans every worker change of one status report (pure; docs/data-model.md §6.6). */
export function planStatus(input: {
  workers: WorkerDoc[]
  reports: NodeWorkerReport[]
  absences: ReadonlyMap<string, number>
  now: Date
}): StatusPlan {
  const { now } = input
  const byId = new Map(input.workers.map((worker) => [worker._id, worker]))
  const reported = new Map<string, NodeWorkerReport>()
  const ignored: string[] = []
  for (const report of input.reports) {
    if (byId.has(report.workerId)) reported.set(report.workerId, report)
    else ignored.push(report.workerId)
  }

  const plan: StatusPlan = { updates: [], crashes: [], pullFailures: [], pulled: [], stopped: [], ignored, absences: new Map() }

  for (const worker of input.workers) {
    const report = reported.get(worker._id)
    if (!report) {
      if (worker.state === 'draining') {
        const absent = (input.absences.get(worker._id) ?? 0) + 1
        if (absent >= DRAIN_ABSENT_REPORTS) {
          plan.updates.push({
            workerId: worker._id,
            fromStates: ['draining'],
            set: { state: 'stopped', stoppedAt: now, expiresAt: workerExpiresAt(now), updatedAt: now },
          })
          plan.stopped.push(worker)
        } else {
          plan.absences.set(worker._id, absent)
        }
      }
      continue
    }

    const set: Record<string, unknown> = {}
    const next = nextWorkerState(worker.state, report.state)
    const reportedExit = report.lastExit
      ? { exitCode: report.lastExit.exitCode, oomKilled: report.lastExit.oomKilled, at: new Date(report.lastExit.at), logTail: boundLogTail(report.lastExit.logTail) }
      : null
    const lastExit = reportedExit ?? worker.container?.lastExit ?? null

    if (report.containerId) {
      set.container = {
        id: report.containerId,
        name: `scantor-w-${worker._id}`,
        startedAt: report.startedAt ? new Date(report.startedAt) : (worker.container?.startedAt ?? null),
        restarts: report.restarts ?? worker.container?.restarts ?? 0,
        lastExit,
        nextRestartAt: report.nextRestartAt ? new Date(report.nextRestartAt) : null,
      }
    }
    if (report.applied) set['processes.applied'] = report.applied.processes

    // A new exit with a non-zero code or an OOM kill is a crash; exit 0 (drain, stop, 401) never is.
    if (reportedExit && !sameTime(worker.container?.lastExit?.at, reportedExit.at) && (reportedExit.exitCode !== 0 || reportedExit.oomKilled)) {
      plan.crashes.push({
        worker,
        exitCode: reportedExit.exitCode,
        oomKilled: reportedExit.oomKilled,
        restarts: report.restarts ?? worker.container?.restarts ?? 0,
        logTail: reportedExit.logTail,
        at: reportedExit.at,
      })
    }

    if (worker.state !== 'draining') {
      if (report.state === 'backoff' && (next === 'backoff' || worker.state === 'backoff')) {
        set.stateReason = exitReason(lastExit?.exitCode ?? 0, lastExit?.oomKilled ?? false, now)
      } else if (report.state === 'error' && report.error) {
        set.stateReason = { code: report.error.code, message: report.error.message, at: now }
      } else if (next === 'starting' || next === 'pulling') {
        set.stateReason = null
      }
    }
    if (worker.state !== 'draining' && report.state === 'error' && report.error?.code === 'imagePullFailed') {
      plan.pullFailures.push({ worker, message: report.error.message })
    }
    if (CONTAINER_EXISTS.includes(report.state) && (PRE_START.includes(worker.state) || (report.containerId && !worker.container))) plan.pulled.push(worker)

    if (next) {
      set.state = next
      if (next === 'stopped') {
        set.stoppedAt = now
        set.expiresAt = workerExpiresAt(now)
        plan.stopped.push(worker)
      }
      if (next === 'starting' && !worker.startedAt && report.startedAt) set.startedAt = new Date(report.startedAt)
    }
    if (Object.keys(set).length === 0) continue
    set.updatedAt = now
    // State changes are conditional on the state that was planned against; other fields apply in any active state.
    plan.updates.push({ workerId: worker._id, fromStates: next ? [worker.state] : [...ACTIVE_WORKER_STATES], set })
  }
  return plan
}

// ── handler ─────────────────────────────────────────────────────────────────

/** Absence counts of draining workers per worker id (in memory; restarting merely delays a stop by two reports). */
const drainAbsences = new Map<string, number>()

export interface NodeStatusResponse {
  serverTime: number
  rev: number
  nextStatusMs: number
}

export interface StatusSettings {
  nodeStatusIntervalMs: number
  nodeOfflineAfterMs: number
  /** SCANTOR_NODE_LIVE_STATUS_INTERVAL; 0 (or absent) disables the live interval */
  nodeLiveStatusIntervalMs?: number
  /** SCANTOR_NODE_METRICS_RETENTION; 0 (or absent) keeps no history */
  nodeMetricsRetentionMs?: number
}

/** The node as it was right before a status report was stored (the atomic before-image of the update). */
export type NodeBeforeReport = Pick<NodeDoc, '_id' | 'name' | 'state' | 'assignmentsRev' | 'resolverFailedState'> & {
  info?: Pick<NonNullable<NodeDoc['info']>, 'resolver' | 'optOut'> | null
  metrics?: Pick<NonNullable<NodeDoc['metrics']>, 'at'> | null
}

/**
 * Stores the node part of a report; the update requires the reporting instance to still hold the lease, so the
 * daemon configuration is stored only for the instance that reported it. Sub-reports the body does not carry keep
 * their stored value. Returns the node before the update: state changes (online, resolver) are judged against it, so
 * two overlapping reports record each change once.
 */
async function recordNodeReport(node: NodeDoc, body: NodeStatusBody, reports: NodeSubReports, settings: StatusSettings, now: Date): Promise<NodeBeforeReport> {
  const { nodes } = useCollections()
  const { resolver: _reportedResolver, optOut: _reportedOptOut, ...reportedInfo } = body.info
  const info: NonNullable<NodeDoc['info']> = {
    ...(node.info ?? { hostname: '', os: '', arch: '', kernel: '', dockerVersion: '' }),
    ...reportedInfo,
    clockOffsetMs: body.clockOffsetMs,
    ...(reports.resolver !== undefined ? { resolver: reports.resolver } : {}),
    ...(reports.optOut !== undefined ? { optOut: reports.optOut } : {}),
  }
  const previous = await nodes.findOneAndUpdate(
    { _id: node._id, 'instance.id': body.instanceId, state: { $ne: 'revoked' }, tokenHash: { $type: 'string' } },
    {
      $set: {
        info,
        lastSeenAt: now,
        'instance.lastSeenAt': now,
        'instance.version': body.info.version,
        state: 'online',
        updatedAt: now,
        ...(reports.daemonConfig !== undefined ? { daemonConfig: reports.daemonConfig } : {}),
        ...(reports.metrics !== undefined ? { metrics: reports.metrics } : {}),
        ...resolverFailedStateUpdate(reports.resolver),
      },
    },
    // The update leaves assignmentsRev alone, so the value before it is the current one.
    {
      returnDocument: 'before',
      projection: { name: 1, state: 1, assignmentsRev: 1, resolverFailedState: 1, 'info.resolver': 1, 'info.optOut': 1, 'metrics.at': 1 },
    },
  )
  if (previous) return previous
  // The lease or the token changed between the lease check and this update.
  const current = await nodes.findOne({ _id: node._id }, { projection: { state: 1, tokenHash: 1, instance: 1 } })
  if (!current || current.state === 'revoked' || !current.tokenHash) throw apiError('unauthorized', 'unknown or revoked node token')
  throw apiError('nodeInstanceConflict', 'another daemon instance holds the lease of this node', {
    retryAfterMs: current.instance ? leaseRemainingMs(current.instance, now, settings.nodeOfflineAfterMs) : 0,
  })
}

export async function handleStatus(node: NodeDoc, body: NodeStatusBody, settings: StatusSettings, log: Logger): Promise<NodeStatusResponse> {
  const { workers } = useCollections()
  const now = new Date()
  const reports = parseNodeSubReports(body, node._id, log, now)
  const previous = await recordNodeReport(node, body, reports, settings, now)
  const rev = previous.assignmentsRev
  if (previous.state !== 'online') {
    await recordEvent(
      {
        type: 'node.online',
        level: 'info',
        ...NODE_EVENT_SPACE,
        nodeId: node._id,
        message: `node ${node.name} is online again`,
        data: { instanceId: body.instanceId },
        at: now,
      },
      log,
    )
  }
  const resolverEvent = resolverTransitionEvent(previous, previous.info?.resolver, reports.resolver, now)
  if (resolverEvent) await recordEvent(resolverEvent, log)
  const optOutEvent = optOutTransitionEvent(previous, previous.info?.optOut, reports.optOut, now)
  if (optOutEvent) await recordEvent(optOutEvent, log)

  const active = await workers.find({ nodeId: node._id, state: { $in: [...ACTIVE_WORKER_STATES] } }).toArray()
  const plan = planStatus({ workers: active, reports: body.workers ?? [], absences: drainAbsences, now })
  for (const worker of active) drainAbsences.delete(worker._id)
  for (const [workerId, count] of plan.absences) drainAbsences.set(workerId, count)

  if (plan.ignored.length > 0) {
    const known = await workers.countDocuments({ _id: { $in: plan.ignored }, nodeId: node._id })
    // Terminal workers of this node (lost while it was away) are expected until the daemon removes them.
    if (known < plan.ignored.length) {
      log.warn('node reported workers that are not assigned to it; ignored', { nodeId: node._id, count: plan.ignored.length - known })
    }
  }

  if (plan.updates.length > 0) {
    await workers.bulkWrite(
      plan.updates.map((update) => ({
        updateOne: { filter: { _id: update.workerId, nodeId: node._id, state: { $in: update.fromStates } }, update: { $set: update.set } },
      })),
      { ordered: false },
    )
  }
  for (const worker of plan.stopped) forgetWorker(worker._id)

  const nextStatusMs = statusIntervalInUse(settings, now.getTime())
  const stopped = new Set(plan.stopped.map((worker) => worker._id))
  const assigned = active.filter((worker) => !stopped.has(worker._id))
  recordWorkerMetrics(node._id, reports.workerMetrics, new Map(assigned.map((worker) => [worker._id, worker.scanId])), nextStatusMs, now.getTime())
  if (reports.metrics && (settings.nodeMetricsRetentionMs ?? 0) > 0 && isNewSample(previous.metrics?.at, reports.metrics.at)) {
    await recordMetricsHistory(historySample(node._id, reports.metrics, assigned.length, body.clockOffsetMs), log)
  }

  await applyStatusEffects(node, plan, now, log)
  return { serverTime: Date.now(), rev, nextStatusMs }
}

async function applyStatusEffects(node: NodeDoc, plan: StatusPlan, now: Date, log: Logger): Promise<void> {
  const events: EventInput[] = []
  for (const crash of plan.crashes) {
    const { worker } = crash
    const description = `worker exited with code ${crash.exitCode}${crash.oomKilled ? ' (OOM killed)' : ''}, restart ${crash.restarts}`
    events.push({
      type: 'worker.crashed',
      level: 'error',
      ...subjectOf(worker),
      scanId: worker.scanId,
      workerId: worker._id,
      nodeId: node._id,
      message: description,
      data: { exitCode: crash.exitCode, oomKilled: crash.oomKilled, restarts: crash.restarts },
      at: crash.at,
    })
    await raiseScanCondition(
      worker.scanId,
      {
        type: 'crashLoop',
        severity: 'error',
        reason: crash.oomKilled ? 'oomKilled' : 'exitCode',
        message: `a ${worker.role} worker keeps crashing: ${description}`,
        details: { workerId: worker._id, nodeId: node._id, exitCode: crash.exitCode, oomKilled: crash.oomKilled, restarts: crash.restarts, logTail: crash.logTail },
      },
      now,
    )
  }

  const pullFailureScans = new Map<string, { worker: WorkerDoc; message: string }>()
  for (const failure of plan.pullFailures) pullFailureScans.set(failure.worker.scanId, failure)
  for (const [scanId, { message }] of pullFailureScans) {
    await raiseScanCondition(
      scanId,
      { type: 'imagePullFailed', severity: 'error', reason: 'imagePullFailed', message: `pulling the task image failed on node ${node.name}: ${message}`, details: { nodeId: node._id, message } },
      now,
    )
  }
  const pulledScans = new Set(plan.pulled.map((worker) => worker.scanId))
  for (const scanId of pulledScans) {
    if (!pullFailureScans.has(scanId)) await clearScanCondition(scanId, 'imagePullFailed', {}, now)
  }

  for (const worker of plan.stopped) {
    events.push({
      type: 'worker.stopped',
      level: 'info',
      ...subjectOf(worker),
      scanId: worker.scanId,
      workerId: worker._id,
      nodeId: node._id,
      message: `${worker.role} worker stopped`,
      data: { nodeId: node._id },
      at: now,
    })
  }
  await recordEvents(events, log)
}

import { z } from 'zod'
import { SCAN_STATES, WORKER_STATES } from '../utils/enums'
import { NODE_LABEL_KEY_PATTERN, NODE_LABEL_VALUE_MAX_LENGTH, parseQualifiedName, QUALIFIED_NAME_SEPARATOR, SLUG_PATTERN } from '../utils/slug'
import { cursorQuery, MAX_PAGE_LIMIT, qInt, qList, text, waitQueryShape } from './common'
import { createGroupField, spaceListQueryShape, withSpaceSelector } from './groups'

// Request schemas of the `scans` tag (docs/api.md §4.13, §5.1). Static bounds of ScanSettings live here
// (docs/data-model.md §4.5.1); the instance limits SCANTOR_MAX_WORKERS_PER_SCAN and SCANTOR_MAX_PROCESSES_PER_WORKER
// are checked by the server after the settings are merged over the revision defaults (step 7 of §5.1). The UI
// validates the static parts of the new-scan form with the same schemas.

export const SCAN_NAME_MAX_LENGTH = 100
export const NODE_SELECTOR_LABELS_MAX = 16
export const MAX_TIMEOUT_MS = 86_400_000
export const WORKER_LOGS_DEFAULT_TAIL_BYTES = 65_536
export const WORKER_LOGS_MAX_TAIL_BYTES = 262_144
export const WORKER_LOGS_MAX_WAIT_SECONDS = 30

export const scanIdParams = z.strictObject({ scanId: z.uuid() })
export const workerLogsParams = z.strictObject({ scanId: z.uuid(), workerId: z.uuid() })

/** A plain JSON object (task or scan config); its size and content are checked against the revision schema. */
const configObject = () => z.record(z.string(), z.unknown())

const nodeSelectorLabels = z
  .record(
    z.string().regex(NODE_LABEL_KEY_PATTERN, 'must be a label key'),
    z.string().max(NODE_LABEL_VALUE_MAX_LENGTH),
  )
  .refine((labels) => Object.keys(labels).length <= NODE_SELECTOR_LABELS_MAX, `at most ${NODE_SELECTOR_LABELS_MAX} labels`)

/** The workers and processes of a scale or restart request (instance limits are checked by the server). */
export const scalingShape = {
  workers: z.number().int().min(1).max(100_000).optional(),
  processes: z.number().int().min(1).max(10_000).optional(),
}

/** Partial ScanSettings without `privileged` (merged over the revision's settingsDefaults). */
export const scanSettingsInput = z.strictObject({
  ...scalingShape,
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional(),
  maxAttempts: z.number().int().min(1).max(20).optional(),
  backoff: z
    .strictObject({
      initialMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional(),
      factor: z.number().min(1).max(10).optional(),
      maxMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional(),
      jitter: z.boolean().optional(),
    })
    .optional(),
  resources: z
    .strictObject({
      cpus: z.number().min(0.1).max(64).optional(),
      memoryMiB: z.number().int().min(64).max(65_536).optional(),
    })
    .optional(),
  maxAnalysesPerProcess: z.number().int().min(1).max(1_000_000).optional(),
  nodeSelector: z
    .strictObject({
      pool: z.string().regex(SLUG_PATTERN, 'must be a pool slug').optional(),
      labels: nodeSelectorLabels.optional(),
    })
    .optional(),
})
export type ScanSettingsInput = z.infer<typeof scanSettingsInput>

/** At most this many nodes in a scan's node allocations (docs/data-model.md §4.5, §8). */
export const NODE_ALLOCATIONS_MAX = 64

/**
 * One node of a scan's node allocations (docs/nodes.md §12.9): `workers` is the node allocation (this many of the
 * scan's runners are kept on the node), `maxWorkers` the scan node limit (never more of the scan's runners on the node;
 * 0 = none). In updateScanNodeAllocations an omitted value keeps the stored one and null removes it; in startScan both
 * mean none. The node itself (it exists and can run the scan) is checked by the server.
 */
export const nodeAllocationInput = z.strictObject({
  nodeId: z.uuid(),
  workers: z.number().int().min(1).max(100_000).nullable().optional(),
  maxWorkers: z.number().int().min(0).max(100_000).nullable().optional(),
})
export type NodeAllocationInput = z.infer<typeof nodeAllocationInput>

/** Node allocation entries: at most NODE_ALLOCATIONS_MAX, one per node, no allocation above the same entry's limit. */
const nodeAllocationList = () =>
  z
    .array(nodeAllocationInput)
    .max(NODE_ALLOCATIONS_MAX)
    .superRefine((entries, ctx) => {
      const seen = new Set<string>()
      for (const [index, entry] of entries.entries()) {
        const nodeId = entry.nodeId.toLowerCase()
        if (seen.has(nodeId)) ctx.addIssue({ code: 'custom', path: [index, 'nodeId'], message: 'duplicate node' })
        seen.add(nodeId)
        if (typeof entry.workers === 'number' && typeof entry.maxWorkers === 'number' && entry.workers > entry.maxWorkers) {
          ctx.addIssue({ code: 'custom', path: [index, 'workers'], message: 'must be at most maxWorkers' })
        }
      }
    })

/**
 * `StartScan` (docs/api.md §4.13). `group` is three-state: omitted = the space of the revision's task, null = the
 * caller's personal space, a group id or name = that group (a member's group; admins: any group). `nodeAllocations` is
 * for admins only (403 adminRequired otherwise).
 */
export const startScanBody = z.strictObject({
  revision: z.string().trim().min(1).max(200),
  ...createGroupField,
  name: text(SCAN_NAME_MAX_LENGTH).optional(),
  taskConfig: configObject().optional(),
  scanConfig: configObject().optional(),
  settings: scanSettingsInput.optional(),
  nodeAllocations: nodeAllocationList().optional(),
  confirm: z.boolean().optional(),
})
export type StartScanBody = z.infer<typeof startScanBody>

export const scaleScanBody = z
  .strictObject(scalingShape)
  .refine((body) => body.workers !== undefined || body.processes !== undefined, 'workers or processes is required')
export type ScaleScanBody = z.infer<typeof scaleScanBody>

export const restartScanBody = z.strictObject({
  name: text(SCAN_NAME_MAX_LENGTH).optional(),
  settings: z.strictObject(scalingShape).optional(),
})
export type RestartScanBody = z.infer<typeof restartScanBody>

/**
 * updateScanNodeAllocations (admin, docs/api.md §4.13): `nodes` are merged per node into the stored node allocations
 * (an entry whose workers and maxWorkers both end up null is removed); `replace: true` replaces the whole list instead,
 * so `{nodes: [], replace: true}` clears it. `workers` sets settings.workers in the same write.
 */
export const updateScanNodeAllocationsBody = z
  .strictObject({
    nodes: nodeAllocationList().optional(),
    workers: scalingShape.workers,
    replace: z.boolean().optional(),
  })
  .refine((body) => body.nodes !== undefined || body.workers !== undefined, 'nodes or workers is required')
  .refine((body) => body.replace !== true || body.nodes !== undefined, { path: ['nodes'], message: 'replace needs nodes (an empty list clears them)' })
export type UpdateScanNodeAllocationsBody = z.infer<typeof updateScanNodeAllocationsBody>

/** The longest `?task` of listScans: a qualified name `<group>/<name>`. */
export const TASK_FILTER_MAX_LENGTH = 64 + QUALIFIED_NAME_SEPARATOR.length + 64

/**
 * `?task`: a task id, a bare task name (scans of every task of that name in the listed spaces, deleted tasks included)
 * or a qualified name `<group>/<name>` (resolved to that group task's id).
 */
const taskFilter = z
  .string()
  .trim()
  .min(1)
  .max(TASK_FILTER_MAX_LENGTH)
  .refine(
    (value) => /^[A-Za-z0-9-]{1,64}$/.test(value) || (value.includes(QUALIFIED_NAME_SEPARATOR) && parseQualifiedName(value) !== null),
    'must be a task id, a task name or <group>/<name>',
  )

/** `?q` of listScans: a case-insensitive substring of the scan name (the scan picker of the script run form). */
export const SCAN_NAME_QUERY_MAX_LENGTH = 64

/** listScans: the space selectors (`group`, `userId`, `mine`; at most one) and the filters. */
export const listScansQuery = withSpaceSelector(
  z.strictObject({
    state: qList(z.enum(SCAN_STATES), SCAN_STATES.length).optional(),
    task: taskFilter.optional(),
    q: text(SCAN_NAME_QUERY_MAX_LENGTH).optional(),
    limit: qInt(1, MAX_PAGE_LIMIT).optional(),
    cursor: cursorQuery.optional(),
    ...spaceListQueryShape,
  }),
)
export type ListScansQuery = z.infer<typeof listScansQuery>

export const getScanQuery = z.strictObject(waitQueryShape)

/** `?type`: an exact event type (`scan.stateChanged`) or a prefix ending in a dot (`scan.`, `worker.`). */
export const listScanEventsQuery = z.strictObject({
  type: z.string().regex(/^[a-z][A-Za-z]{0,31}(\.([A-Za-z]{1,64})?)?$/, 'must be an event type or a prefix such as "scan."').optional(),
  limit: qInt(1, MAX_PAGE_LIMIT).optional(),
  cursor: cursorQuery.optional(),
})
export type ListScanEventsQuery = z.infer<typeof listScanEventsQuery>

export const listScanWorkersQuery = z.strictObject({
  state: qList(z.enum(WORKER_STATES), WORKER_STATES.length).optional(),
  limit: qInt(1, MAX_PAGE_LIMIT).optional(),
  cursor: cursorQuery.optional(),
})
export type ListScanWorkersQuery = z.infer<typeof listScanWorkersQuery>

export const workerLogsQuery = z.strictObject({
  wait: qInt(0, WORKER_LOGS_MAX_WAIT_SECONDS).optional(),
  tailBytes: qInt(1024, WORKER_LOGS_MAX_TAIL_BYTES).optional(),
})
export type WorkerLogsQuery = z.infer<typeof workerLogsQuery>

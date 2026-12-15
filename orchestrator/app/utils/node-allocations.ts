import type { NodeAllocationInput } from '#shared/schemas/scans'
import type { NodeSelector } from '#shared/types/common'
import type { ScantorNode } from '#shared/types/nodes'
import type { ScanNodeAllocation, ScanSummary } from '#shared/types/scans'
import { stripEscapes } from './ansi'
import { plural, shortId } from './format'

// Node allocations and scan node limits in the UI (docs/ui.md §5.12, §5.13, §5.15; docs/nodes.md §12.9): the editable
// rows of NodeAllocationsFields, the request entries they become, the problems the server would refuse anyway, the node
// choices, the issues of a 400 answer per row, the texts of the settings card, and the scan choices of a node card's
// "Allocate scan". Pure functions; the requests live in composables/useScan.ts (useScanNodeAllocations,
// useAllocatableScans).

/** One editable row: a node (null until chosen), its node allocation and its scan node limit (null: none). */
export interface NodeAllocationRow {
  /** stable key of the row while it is edited */
  key: number
  nodeId: string | null
  workers: number | null
  maxWorkers: number | null
  /** the node's name as the scan knows it (null for a deleted node or a new row) */
  nodeName: string | null
}

let nextRowKey = 0

/** An empty row (the "Add node allocation" button). */
export function newAllocationRow(): NodeAllocationRow {
  return { key: nextRowKey++, nodeId: null, workers: null, maxWorkers: null, nodeName: null }
}

/** The rows of a scan's node allocations, in their stored order (by node id). */
export function allocationRows(allocations: readonly ScanNodeAllocation[]): NodeAllocationRow[] {
  return allocations.map((entry) => ({
    key: nextRowKey++,
    nodeId: entry.nodeId,
    workers: entry.workers,
    maxWorkers: entry.maxWorkers,
    nodeName: entry.nodeName,
  }))
}

/** The runners the node allocations keep on their nodes (the floating runners are the scan's workers minus this). */
export function allocatedWorkers(entries: readonly { workers: number | null }[]): number {
  return entries.reduce((sum, entry) => sum + (entry.workers ?? 0), 0)
}

/** The rows a request carries: a node is chosen; rows without any value are left out (they change nothing). */
export function filledAllocationRows(rows: readonly NodeAllocationRow[]): NodeAllocationRow[] {
  return rows.filter((row) => row.nodeId !== null && (row.workers !== null || row.maxWorkers !== null))
}

/** The request entries of the rows (startScan `nodeAllocations`, updateScanNodeAllocations `nodes` with `replace`). */
export function allocationEntries(rows: readonly NodeAllocationRow[]): NodeAllocationInput[] {
  return filledAllocationRows(rows).map((row) => ({
    nodeId: row.nodeId!,
    ...(row.workers !== null ? { workers: row.workers } : {}),
    ...(row.maxWorkers !== null ? { maxWorkers: row.maxWorkers } : {}),
  }))
}

/** Whether two lists hold the same node allocations, whatever their order. */
export function sameAllocationEntries(a: readonly NodeAllocationInput[], b: readonly NodeAllocationInput[]): boolean {
  const key = (entry: NodeAllocationInput) => `${entry.nodeId.toLowerCase()} ${entry.workers ?? '-'} ${entry.maxWorkers ?? '-'}`
  const left = a.map(key).sort()
  const right = b.map(key).sort()
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * What the server would refuse in a row (docs/api.md §4.13), by row key: a node named twice, a row with a node but no
 * value, or an allocation above the row's limit. Rows without a node are ignored (they are not sent).
 */
export function allocationRowProblems(rows: readonly NodeAllocationRow[]): Map<number, string> {
  const problems = new Map<number, string>()
  const seen = new Set<string>()
  for (const row of rows) {
    if (row.nodeId === null) {
      if (row.workers !== null || row.maxWorkers !== null) problems.set(row.key, 'Choose a node')
      continue
    }
    if (seen.has(row.nodeId)) problems.set(row.key, 'This node already has a row')
    else if (row.workers === null && row.maxWorkers === null) problems.set(row.key, 'Set allocated workers, a limit or both')
    else if (row.workers !== null && row.maxWorkers !== null && row.workers > row.maxWorkers) {
      problems.set(row.key, 'The allocated workers must be at most the limit')
    }
    seen.add(row.nodeId)
  }
  return problems
}

/** Why a node cannot hold the scan's runners because of the scan's node selector (null: it matches). */
export function selectorProblem(node: Pick<ScantorNode, 'pool' | 'labels'>, selector: NodeSelector): string | null {
  if (node.pool !== selector.pool) return `pool ${node.pool}, not ${selector.pool}`
  const missing = Object.entries(selector.labels).filter(([key, value]) => node.labels[key] !== value)
  if (missing.length > 0) return `without ${missing.map(([key, value]) => `${key}=${value}`).join(', ')}`
  return null
}

export interface AllocationNodeChoice {
  label: string
  value: string
  description: string
  disabled: boolean
}

/**
 * The node choices of one row: every node, the ones the scan's node selector excludes and the ones another row holds
 * disabled (the server refuses them), except the row's own node; a node the row holds that no longer exists is listed
 * by its short id.
 */
export function allocationNodeChoices(
  nodes: readonly ScantorNode[],
  selector: NodeSelector,
  rows: readonly NodeAllocationRow[],
  row: NodeAllocationRow,
): AllocationNodeChoice[] {
  const taken = new Set(rows.filter((other) => other.key !== row.key && other.nodeId !== null).map((other) => other.nodeId))
  const choices = nodes.map((node) => {
    const mismatch = selectorProblem(node, selector)
    const own = node.id === row.nodeId
    return {
      label: stripEscapes(node.name),
      value: node.id,
      description: taken.has(node.id) ? 'in another row' : (mismatch ?? node.state),
      disabled: !own && (taken.has(node.id) || mismatch !== null),
    }
  })
  if (row.nodeId !== null && !nodes.some((node) => node.id === row.nodeId)) {
    choices.push({
      label: row.nodeName ? stripEscapes(row.nodeName) : `node ${shortId(row.nodeId)}`,
      value: row.nodeId,
      description: 'not found',
      disabled: false,
    })
  }
  return choices
}

/** The name of a row in accessible names: its node's name, else "node allocation <n>". */
export function allocationRowName(row: NodeAllocationRow, index: number, nodes: readonly ScantorNode[]): string {
  const node = nodes.find((item) => item.id === row.nodeId)
  if (node) return stripEscapes(node.name)
  if (row.nodeName) return stripEscapes(row.nodeName)
  return row.nodeId ? `node ${shortId(row.nodeId)}` : `node allocation ${index + 1}`
}

/**
 * The issues of a 400 answer per row (by key) for the rows that were sent (`sent`, in request order) under `prefix`
 * (`nodes` or `nodeAllocations`), and the other issues as text.
 */
export function allocationIssues(
  issues: readonly { path: string; message: string }[],
  sent: readonly NodeAllocationRow[],
  prefix: string,
): { rows: Map<number, string>; other: string[] } {
  const rows = new Map<number, string>()
  const other: string[] = []
  const pattern = new RegExp(`^${prefix}\\.(\\d+)(?:\\.|$)`)
  for (const issue of issues) {
    const match = pattern.exec(issue.path)
    const row = match ? sent[Number(match[1])] : undefined
    if (row) rows.set(row.key, rows.has(row.key) ? `${rows.get(row.key)}; ${issue.message}` : issue.message)
    else other.push(issue.path ? `${issue.path}: ${issue.message}` : issue.message)
  }
  return { rows, other }
}

/** One node of the settings card: "scan-eu-1: 2 workers, limit 3"; a deleted node by its short id. */
export function allocationText(entry: ScanNodeAllocation): string {
  const name = entry.nodeName ? stripEscapes(entry.nodeName) : `${shortId(entry.nodeId)} (deleted node)`
  const values: string[] = []
  if (entry.workers !== null) values.push(plural(entry.workers, 'worker'))
  if (entry.maxWorkers !== null) values.push(`limit ${entry.maxWorkers}`)
  return `${name}: ${values.join(', ')}`
}

/** The floating runners of a scan: its workers minus the node allocations (never below 0). */
export function floatingWorkers(workers: number, entries: readonly { workers: number | null }[]): number {
  return Math.max(0, workers - allocatedWorkers(entries))
}

/** A scan of the "Allocate scan" select of a node card (docs/ui.md §5.15). */
export interface AllocatableScanChoice {
  label: string
  value: string
  description: string
}

/** The choice of a scan: its name (or short id), its revision, state and workers. */
export function allocatableScanChoice(scan: Pick<ScanSummary, 'id' | 'name' | 'state' | 'revision' | 'settings'>): AllocatableScanChoice {
  return {
    label: scan.name ? stripEscapes(scan.name) : `Scan ${shortId(scan.id)}`,
    value: scan.id,
    description: `${stripEscapes(scan.revision.ref)} · ${scan.state} · ${plural(scan.settings.workers, 'worker')}`,
  }
}

/** Where a node card points to when the scan's workers or its other node allocations must change first. */
const SCALE_FIRST = 'Scale the scan first (“Scale scan” on its page) or lower its node allocations on other nodes (“Node allocations”).'

/**
 * Why one node's allocation cannot hold that many runners whatever the other nodes hold: more than the scan's workers
 * (a node card has no workers field, so the scan is scaled on its page first); null when it fits.
 */
export function scanWorkersProblem(allocated: number | null, scanWorkers: number): string | null {
  if (allocated === null || allocated <= scanWorkers) return null
  return `The scan has only ${plural(scanWorkers, 'runner worker')}: scale the scan first (“Scale scan” on its page).`
}

/** The sum issue of updateScanNodeAllocations without `workers` ("the node allocations sum to …; raise workers …"). */
function isSumIssue(issue: { path: string; message: string }): boolean {
  return issue.path === 'nodes' && /^the node allocations sum to\b/i.test(issue.message.trim())
}

/**
 * The error of a request that carries one node's entry (a node card's node allocation): the issues of a 400 answer as
 * sentences (their paths can only name that entry, or the sum), else the error's message. The sum issue's advice to
 * raise workers in the same request does not apply where no workers field is, so it points to the scan page instead.
 */
export function singleAllocationErrorText(issues: readonly { path: string; message: string }[], fallback: string): string {
  const sentences = issues.map((issue) => {
    const sum = isSumIssue(issue)
    const text = sum ? issue.message.trim().split(';')[0]!.trim() : issue.message.trim()
    const capitalized = text.charAt(0).toUpperCase() + text.slice(1)
    const sentence = /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`
    return sum ? `${sentence} ${SCALE_FIRST}` : sentence
  })
  return sentences.length > 0 ? sentences.join(' ') : fallback
}

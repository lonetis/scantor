import type { Filter, UpdateFilter } from 'mongodb'
import { NODE_ALLOCATIONS_MAX, type NodeAllocationInput, type UpdateScanNodeAllocationsBody } from '#shared/schemas/scans'
import type { ValidationIssue } from '#shared/types/common'
import { SCAN_ACTION_STATES } from '#shared/utils/scan-actions'
import type { NodeAllocationDoc, NodeDoc, ScanDoc, ScanSettingsDoc } from '../../types/documents'
import type { Config } from '../../utils/config'
import { apiError, invalidState, notFound, validationError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { type EventInput, scaledEvent, subjectOf, writeEvent, writeEvents } from './events'

/*
 * Node allocations and scan node limits (docs/nodes.md §12.9, docs/api.md §4.13): admin intent per scan and node in the
 * top-level scan field `nodeAllocations` (never in `settings`, which every member reads wholesale and a restart
 * clones). A node allocation (`workers`) keeps that many of the scan's runners on the node, a scan node limit
 * (`maxWorkers`) caps the scan's runners there; placement converges to them (services/placement). The list holds at
 * most NODE_ALLOCATIONS_MAX entries, one per node, sorted by node id, each with at least one value; an empty list is
 * stored as an absent field. Every write is conditional on the list (and settings.workers) that was read, so the sum of
 * the allocations never exceeds settings.workers, whichever of updateScanNodeAllocations, scaleScan or the deleteNode
 * cascade writes concurrently.
 */

const ATTEMPTS = 2

/** The node allocations of a scan (an absent field is none). */
export function allocationsOf(scan: Pick<ScanDoc, 'nodeAllocations'>): NodeAllocationDoc[] {
  return scan.nodeAllocations ?? []
}

/** The runners the node allocations keep on their nodes (the floating runners are settings.workers minus this). */
export function allocatedWorkers(allocations: readonly NodeAllocationDoc[]): number {
  return allocations.reduce((sum, entry) => sum + (entry.workers ?? 0), 0)
}

/** A filter that matches the scan only while its node allocations are still the ones that were read. */
export function sameAllocationsFilter(scan: Pick<ScanDoc, 'nodeAllocations'>): Filter<ScanDoc> {
  const allocations = allocationsOf(scan)
  if (allocations.length > 0) return { nodeAllocations: allocations }
  return { $or: [{ nodeAllocations: { $exists: false } }, { nodeAllocations: [] }] }
}

/** The update that stores `allocations` (absent when empty) together with the other `$set` fields. */
function allocationsUpdate(allocations: NodeAllocationDoc[], set: Record<string, unknown>): UpdateFilter<ScanDoc> {
  if (allocations.length > 0) return { $set: { ...set, nodeAllocations: allocations } }
  return { $set: set, $unset: { nodeAllocations: '' } }
}

function entry(nodeId: string, workers: number | null, maxWorkers: number | null): NodeAllocationDoc {
  return { nodeId, workers, maxWorkers }
}

function sorted(allocations: NodeAllocationDoc[]): NodeAllocationDoc[] {
  return [...allocations].sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
}

function sameAllocations(a: readonly NodeAllocationDoc[], b: readonly NodeAllocationDoc[]): boolean {
  return a.length === b.length && a.every((x, i) => x.nodeId === b[i]!.nodeId && x.workers === b[i]!.workers && x.maxWorkers === b[i]!.maxWorkers)
}

/**
 * The node allocations after a patch: `entries` are merged per node into `current` (an omitted value keeps the stored
 * one, null removes it; an entry left without both values is removed), or replace it with `replace`. Sorted by node id.
 */
export function mergeAllocations(current: readonly NodeAllocationDoc[], entries: readonly NodeAllocationInput[], replace: boolean): NodeAllocationDoc[] {
  const merged = new Map<string, NodeAllocationDoc>()
  if (!replace) for (const stored of current) merged.set(stored.nodeId, entry(stored.nodeId, stored.workers, stored.maxWorkers))
  for (const patch of entries) {
    const nodeId = patch.nodeId.toLowerCase()
    const before = merged.get(nodeId)
    const workers = patch.workers === undefined ? (before?.workers ?? null) : patch.workers
    const maxWorkers = patch.maxWorkers === undefined ? (before?.maxWorkers ?? null) : patch.maxWorkers
    if (workers === null && maxWorkers === null) merged.delete(nodeId)
    else merged.set(nodeId, entry(nodeId, workers, maxWorkers))
  }
  return sorted([...merged.values()])
}

// ── checks ──────────────────────────────────────────────────────────────────

/** What the node of an entry is checked against: the scan's node selector, its revision's platform and privilege. */
export interface AllocationTarget {
  settings: Pick<ScanSettingsDoc, 'nodeSelector'>
  revision: { platform: { os: string; arch: string }; privileged: boolean }
}

type AllocationNode = Pick<NodeDoc, '_id' | 'name' | 'pool' | 'labels' | 'info'>

async function loadAllocationNodes(nodeIds: readonly string[]): Promise<Map<string, AllocationNode>> {
  const ids = [...new Set(nodeIds)]
  if (ids.length === 0) return new Map()
  const nodes = await useCollections()
    .nodes.find({ _id: { $in: ids } }, { projection: { _id: 1, name: 1, pool: 1, labels: 1, info: 1 } })
    .toArray()
  return new Map(nodes.map((node) => [node._id, node]))
}

/**
 * Why a node cannot hold the scan's runners (null: it can), so an entry never waits forever for a node that can never
 * run the scan: the node exists, matches the node selector (pool and labels, docs/security.md MC-7: allocations never
 * bypass it), and, once it reported its platform, has the revision's platform and allows privileged workers when the
 * revision needs them.
 */
export function nodeProblem(node: AllocationNode | undefined, target: AllocationTarget): string | null {
  if (!node) return 'node not found'
  const selector = target.settings.nodeSelector
  if (node.pool !== selector.pool || !Object.entries(selector.labels).every(([key, value]) => node.labels[key] === value)) {
    return 'the node does not match the scan’s node selector'
  }
  if (node.info && (node.info.os !== target.revision.platform.os || node.info.arch !== target.revision.platform.arch)) {
    return 'the node’s platform does not match the revision'
  }
  if (node.info && target.revision.privileged && node.info.dindMode === 'disabled') return 'the node allows no Docker-in-Docker (privileged) workers'
  return null
}

/** One entry of a request with the node allocation it results in (null: the entry removes the node). */
interface CheckedEntry {
  /** the request path of the entry, e.g. `nodes.2` */
  path: string
  patch: NodeAllocationInput
  result: NodeAllocationDoc | null
}

function entryIssues(entries: readonly CheckedEntry[], nodes: ReadonlyMap<string, AllocationNode>, target: AllocationTarget): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const { path, patch, result } of entries) {
    // Removing a node needs no check: it also removes the entry of a node that was deleted or changed meanwhile.
    if (result === null) continue
    const problem = nodeProblem(nodes.get(result.nodeId), target)
    if (problem) issues.push({ path: `${path}.nodeId`, message: problem })
    if (result.workers !== null && result.maxWorkers !== null && result.workers > result.maxWorkers) {
      const field = patch.workers !== undefined ? 'workers' : 'maxWorkers'
      issues.push({ path: `${path}.${field}`, message: `the node allocation (${result.workers}) must be at most the scan node limit (${result.maxWorkers})` })
    }
  }
  return issues
}

/** The node allocations of startScan (admins only, checked by the caller): sorted entries, 400 for invalid ones. */
export async function startNodeAllocations(
  entries: readonly NodeAllocationInput[] | undefined,
  target: AllocationTarget & { settings: Pick<ScanSettingsDoc, 'workers'> },
): Promise<NodeAllocationDoc[]> {
  if (!entries || entries.length === 0) return []
  const nodes = await loadAllocationNodes(entries.map((patch) => patch.nodeId.toLowerCase()))
  const issues: ValidationIssue[] = []
  const checked: CheckedEntry[] = []
  for (const [index, patch] of entries.entries()) {
    const workers = patch.workers ?? null
    const maxWorkers = patch.maxWorkers ?? null
    if (workers === null && maxWorkers === null) {
      issues.push({ path: `nodeAllocations.${index}`, message: 'set workers, maxWorkers or both' })
      continue
    }
    checked.push({ path: `nodeAllocations.${index}`, patch, result: entry(patch.nodeId.toLowerCase(), workers, maxWorkers) })
  }
  issues.push(...entryIssues(checked, nodes, target))
  const allocations = sorted(checked.map((item) => item.result!))
  const allocated = allocatedWorkers(allocations)
  if (allocated > target.settings.workers) {
    issues.push({ path: 'settings.workers', message: `must be at least the sum of the node allocations (${allocated})` })
  }
  if (issues.length > 0) throw validationError(issues, 'invalid node allocations')
  return allocations
}

/** scaleScan: a scan never gets fewer runners than its node allocations keep (400 at `workers`). */
export function assertWorkersCoverAllocations(scan: Pick<ScanDoc, 'nodeAllocations'>, workers: number | undefined): void {
  if (workers === undefined) return
  const allocated = allocatedWorkers(allocationsOf(scan))
  if (workers < allocated) {
    throw validationError([{ path: 'workers', message: `must be at least ${allocated}, the sum of the scan’s node allocations` }])
  }
}

// ── updateScanNodeAllocations ───────────────────────────────────────────────

/** The issues of a patch that results in `merged` and `workers` on `scan`. */
function patchIssues(
  scan: ScanDoc,
  body: UpdateScanNodeAllocationsBody,
  merged: readonly NodeAllocationDoc[],
  nodes: ReadonlyMap<string, AllocationNode>,
  config: Pick<Config, 'maxWorkersPerScan'>,
): ValidationIssue[] {
  const results = new Map(merged.map((item) => [item.nodeId, item]))
  const checked = (body.nodes ?? []).map((patch, index) => ({
    path: `nodes.${index}`,
    patch,
    result: results.get(patch.nodeId.toLowerCase()) ?? null,
  }))
  const issues = entryIssues(checked, nodes, scan)
  if (merged.length > NODE_ALLOCATIONS_MAX) issues.push({ path: 'nodes', message: `a scan has node allocations on at most ${NODE_ALLOCATIONS_MAX} nodes` })
  if (body.workers !== undefined && body.workers > config.maxWorkersPerScan) {
    issues.push({ path: 'workers', message: `must be between 1 and ${config.maxWorkersPerScan}` })
  }
  const workers = body.workers ?? scan.settings.workers
  const allocated = allocatedWorkers(merged)
  if (allocated > workers) {
    issues.push(
      body.workers !== undefined
        ? { path: 'workers', message: `must be at least the sum of the node allocations (${allocated})` }
        : { path: 'nodes', message: `the node allocations sum to ${allocated} workers, more than the scan’s ${workers}; raise workers in the same request` },
    )
  }
  return issues
}

/** 409 invalidState unless the scan is in a state of the scale action (creating, running, paused). */
function assertAllocatable(scan: Pick<ScanDoc, 'state'>): void {
  const allowed = SCAN_ACTION_STATES.scale
  if (!allowed.includes(scan.state)) throw invalidState('scan', scan.state, allowed, 'changing the node allocations')
}

/** The message of scan.nodeAllocationsChanged for a change from `before` to `allocations` with `workers` runners. */
function changedMessage(before: readonly NodeAllocationDoc[], allocations: readonly NodeAllocationDoc[], workers: number): string {
  const nodes = allocations.length === 1 ? '1 node' : `${allocations.length} nodes`
  if (sameAllocations(before, allocations)) {
    // only the workers changed
    if (allocations.length === 0) return `workers set to ${workers}; no node allocations`
    return `workers set to ${workers}; ${allocatedWorkers(allocations)} allocated on ${nodes}`
  }
  if (allocations.length === 0) return 'node allocations removed; every worker floats'
  return `node allocations changed: ${allocatedWorkers(allocations)} of ${workers} workers allocated on ${nodes}`
}

/**
 * PATCH /api/scans/{scanId}/node-allocations (admin): merges `body.nodes` into the scan's node allocations (or replaces
 * them) and sets settings.workers to `body.workers` in the same conditional write. A write that lost a race decides once
 * more on the fresh scan, then answers 409. Writes the event scan.nodeAllocationsChanged, and scan.scaled when the
 * workers changed (as scaleScan does); an unchanged result writes nothing.
 */
export async function updateScanNodeAllocations(
  scan: ScanDoc,
  body: UpdateScanNodeAllocationsBody,
  principal: UserPrincipal,
  config: Pick<Config, 'maxWorkersPerScan'>,
): Promise<ScanDoc> {
  const { scans } = useCollections()
  const nodes = await loadAllocationNodes((body.nodes ?? []).map((patch) => patch.nodeId.toLowerCase()))
  let current = scan
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    assertAllocatable(current)
    const merged = mergeAllocations(allocationsOf(current), body.nodes ?? [], body.replace === true)
    const issues = patchIssues(current, body, merged, nodes, config)
    if (issues.length > 0) throw validationError(issues, 'invalid node allocations')
    const workers = body.workers ?? current.settings.workers
    const scaled = workers !== current.settings.workers
    if (!scaled && sameAllocations(merged, allocationsOf(current))) return current
    const message = changedMessage(allocationsOf(current), merged, workers)
    const updated = await scans.findOneAndUpdate(
      { _id: current._id, state: current.state, 'settings.workers': current.settings.workers, ...sameAllocationsFilter(current) },
      allocationsUpdate(merged, { 'settings.workers': workers, updatedAt: new Date() }),
      { returnDocument: 'after' },
    )
    if (updated) {
      useLogger('scans').info('scan node allocations changed', {
        scanId: updated._id,
        nodes: merged.length,
        allocated: allocatedWorkers(merged),
        workers,
        by: principal.user.id,
      })
      const written: EventInput[] = [
        {
          type: 'scan.nodeAllocationsChanged',
          level: 'info',
          ...subjectOf(updated),
          scanId: updated._id,
          message,
          data: { nodes: merged, workers, by: principal.user.id },
        },
      ]
      if (scaled) written.push(scaledEvent(updated))
      await writeEvents(written)
      return updated
    }
    const fresh = await scans.findOne({ _id: current._id })
    if (!fresh) throw notFound('scan')
    current = fresh
  }
  throw apiError('invalidState', 'the scan changed concurrently; try again', { state: current.state })
}

// ── deleteNode cascade ──────────────────────────────────────────────────────

/**
 * deleteNode: removes the node from the node allocations of every scan that still exists (terminal ones included: a
 * retry of failed analyses runs a completed, failed or cancelled scan again, and an entry of a missing node would keep
 * its allocated runners waiting), with a scan.nodeAllocationsChanged event per scan; its allocated runners float from
 * then on. Returns the number of scans changed.
 */
export async function removeNodeFromAllocations(nodeId: string, adminId: string): Promise<number> {
  const { scans } = useCollections()
  const affected = await scans.find({ nodeAllocations: { $elemMatch: { nodeId } }, state: { $nin: ['deleting', 'deleted'] } }).toArray()
  let changed = 0
  for (const found of affected) {
    let current: ScanDoc | null = found
    for (let attempt = 0; current && attempt < 3; attempt++) {
      const before = allocationsOf(current)
      const remaining = before.filter((item) => item.nodeId !== nodeId)
      if (remaining.length === before.length) break
      const updated: ScanDoc | null = await scans.findOneAndUpdate(
        { _id: current._id, ...sameAllocationsFilter(current) },
        allocationsUpdate(remaining, { updatedAt: new Date() }),
        { returnDocument: 'after' },
      )
      if (updated) {
        changed++
        await writeEvent({
          type: 'scan.nodeAllocationsChanged',
          level: 'info',
          ...subjectOf(updated),
          scanId: updated._id,
          nodeId,
          message: `${changedMessage(before, remaining, updated.settings.workers)} (node deleted)`,
          data: { nodes: remaining, workers: updated.settings.workers, by: adminId, reason: 'nodeDeleted' },
        })
        break
      }
      current = await scans.findOne({ _id: current._id })
    }
  }
  return changed
}

// ── representation ──────────────────────────────────────────────────────────

/** The names of the nodes of a scan's node allocations (one query; none without allocations). */
export async function loadAllocationNodeNames(scan: Pick<ScanDoc, 'nodeAllocations'>): Promise<Map<string, string>> {
  const ids = allocationsOf(scan).map((item) => item.nodeId)
  if (ids.length === 0) return new Map()
  const nodes = await useCollections()
    .nodes.find({ _id: { $in: ids } }, { projection: { _id: 1, name: 1 } })
    .toArray()
  return new Map(nodes.map((node) => [node._id, node.name]))
}

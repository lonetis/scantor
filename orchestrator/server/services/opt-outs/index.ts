import { randomUUID } from 'node:crypto'
import type { Filter } from 'mongodb'
import type {
  ApproveOptOutRequestBody,
  CreateOptOutBody,
  DeleteOptOutRequestsQuery,
  ListOptOutRequestsQuery,
  ListOptOutsQuery,
  RefreshOptOutsBody,
  RejectOptOutRequestBody,
  UpdateOptOutBody,
} from '#shared/schemas/opt-outs'
import type { JobRef, Page, ValidationIssue } from '#shared/types/common'
import type { OptOut, OptOutRequest, OptOutSummary } from '#shared/types/opt-outs'
import type { OptOutImportOutcome, OptOutRequestState } from '#shared/utils/enums'
import {
  needsOptOutConfirmation,
  OPT_OUT_CONFIRM_IPV4_ADDRESSES,
  OPT_OUT_SHORT_IPV6_PREFIX,
  optOutCoverageOf,
  type OptOutTarget,
} from '#shared/utils/opt-out-targets'
import type { JobDoc, OptOutDoc, OptOutRequestDoc, OptOutTargetPreviewDoc } from '../../types/documents'
import { useConfig } from '../../utils/config'
import { apiError, cappedValidationError, invalidState, notFound, validationError } from '../../utils/errors'
import { createJob } from '../../utils/jobs'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { findPage } from '../../utils/pagination'
import type { UserPrincipal } from '../../utils/principal'
import { toJobRef } from '../jobs/mappers'
import { BLOCKLIST_ID, blocklistInsertFields } from './blocklist'
import { toApiOptOut, toApiOptOutRequest } from './mappers'
import { pendingResolution } from './refresh'
import { capIssues, masterHostConflict, masterHostInRanges, type SelectionItem } from './validate'

// The opt-out list and the opt-out requests (docs/api.md tag opt-outs, docs/data-model.md §4.23–§4.24): admin-only,
// without spaces. Every change of an opt-out bumps `entriesRev` of the blocklist document and creates a (non-full)
// refresh job, which resolves new domains and AS numbers, compiles the blocklist and wakes the nodes; a retried create
// or update bumps again, so a change whose bump failed is still compiled. Approving a request writes its opt-outs
// before the request's state, so an interruption errs toward enforcing more and leaves the request pending; a decision
// that lost a race keeps the opt-outs its call wrote (another approval may use them; an admin deletes what is not
// wanted). The export and the import of the list (transfer.ts) share the checks and the upsert of an addition.

const log = useLogger('opt-outs')

function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function retentionDays(): number {
  return useConfig().optOutRequestRetentionDays
}

// ── loaders ─────────────────────────────────────────────────────────────────

/** The opt-out `id`, or 404 notFound. */
export async function loadOptOut(id: string): Promise<OptOutDoc> {
  const doc = await useCollections().optOuts.findOne({ _id: id })
  if (!doc) throw notFound('opt-out')
  return doc
}

/** The opt-out request `id`, or 404 notFound. */
export async function loadOptOutRequest(id: string): Promise<OptOutRequestDoc> {
  const doc = await useCollections().optOutRequests.findOne({ _id: id })
  if (!doc) throw notFound('opt-out request')
  return doc
}

// ── blocklist bookkeeping and jobs ──────────────────────────────────────────

/** Records a change of an opt-out: `entriesRev` + 1 (the loop compiles until `compiledEntriesRev` caught up). */
export async function bumpEntries(now = new Date()): Promise<void> {
  const { entriesRev: _entriesRev, updatedAt: _updatedAt, ...insert } = blocklistInsertFields(now)
  await useCollections().blocklistMeta.updateOne(
    { _id: BLOCKLIST_ID },
    { $inc: { entriesRev: 1 }, $set: { updatedAt: now }, $setOnInsert: insert },
    { upsert: true },
  )
}

/** The `optOutRefresh` job (singleton: an active one is returned as it is). */
export async function createRefreshJob(params: { full: boolean }): Promise<JobDoc> {
  const { job } = await createJob({ kind: 'optOutRefresh', userId: null, spaceId: null, groupId: null, subject: { kind: 'optOut', id: 'refresh' }, params })
  return job
}

/** The `optOutPreview` job (singleton: an active one is returned as it is). */
export async function createPreviewJob(): Promise<JobDoc> {
  const { job } = await createJob({ kind: 'optOutPreview', userId: null, spaceId: null, groupId: null, subject: { kind: 'optOut', id: 'preview' }, params: {} })
  return job
}

/** `refreshOptOuts`: a full refresh by default; an active refresh job is answered as it is. */
export async function refreshOptOuts(body: RefreshOptOutsBody): Promise<{ job: JobRef }> {
  return { job: toJobRef(await createRefreshJob({ full: body.full ?? true })) }
}

/** The entry changed: compile it soon. */
export async function entriesChanged(now: Date): Promise<void> {
  await bumpEntries(now)
  await createRefreshJob({ full: false })
}

// ── representations ─────────────────────────────────────────────────────────

/** The states of the requests the opt-outs name (one query for all of them); a deleted request is missing. */
async function requestStatesOf(docs: readonly Pick<OptOutDoc, 'optOutRequestId'>[]): Promise<Map<string, OptOutRequestState>> {
  const ids = [...new Set(docs.flatMap((doc) => doc.optOutRequestId ?? []))]
  if (ids.length === 0) return new Map()
  const requests = await useCollections()
    .optOutRequests.find({ _id: { $in: ids } }, { projection: { _id: 1, state: 1 } })
    .toArray()
  return new Map(requests.map((request) => [request._id, request.state]))
}

/** Opt-out representations with the states of their requests. */
async function toApiOptOuts(docs: readonly OptOutDoc[], options: { prefixes?: boolean } = {}): Promise<OptOut[]> {
  const states = await requestStatesOf(docs)
  return docs.map((doc) => toApiOptOut(doc, { ...options, requestState: doc.optOutRequestId === null ? null : (states.get(doc.optOutRequestId) ?? null) }))
}

/** The opt-outs the requests name in optOutIds that still exist (one query for all of them). */
async function optOutSummariesOf(docs: readonly Pick<OptOutRequestDoc, 'optOutIds'>[]): Promise<Map<string, OptOutSummary>> {
  const ids = [...new Set(docs.flatMap((doc) => doc.optOutIds))]
  if (ids.length === 0) return new Map()
  const entries = await useCollections()
    .optOuts.find({ _id: { $in: ids } }, { projection: { _id: 1, kind: 1, value: 1 } })
    .toArray()
  return new Map(entries.map((entry) => [entry._id, { id: entry._id, kind: entry.kind, value: entry.value }]))
}

/** Opt-out request representations with the opt-outs they name. */
async function toApiOptOutRequests(docs: readonly OptOutRequestDoc[]): Promise<OptOutRequest[]> {
  const days = retentionDays()
  const summaries = await optOutSummariesOf(docs)
  return docs.map((doc) => toApiOptOutRequest(doc, days, summaries))
}

// ── lists ───────────────────────────────────────────────────────────────────

function containing(q: string): { $regex: string; $options: string } {
  return { $regex: escapeRegex(q), $options: 'i' }
}

function allOf<TDoc>(clauses: Filter<TDoc>[]): Filter<TDoc> {
  return (clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0]! : { $and: clauses }) as Filter<TDoc>
}

/**
 * `listOptOuts`: newest first, by kind and a case-insensitive substring of the value or note; without ASN prefixes, with
 * the states of the requests they came from.
 */
export async function listOptOuts(query: ListOptOutsQuery): Promise<Page<OptOut>> {
  const clauses: Filter<OptOutDoc>[] = []
  if (query.kind) clauses.push({ kind: query.kind })
  if (query.q) clauses.push({ $or: [{ value: containing(query.q) }, { note: containing(query.q) }] })
  // An AS number can hold 50 000 prefixes; the counts are stored next to them.
  const page = await findPage(
    useCollections().optOuts,
    allOf(clauses),
    { limit: query.limit, cursor: query.cursor, projection: { 'resolution.prefixes': 0 } },
    (doc) => doc,
  )
  return { items: await toApiOptOuts(page.items), nextCursor: page.nextCursor }
}

/**
 * `listOptOutRequests`: newest first, by state, client block and a case-insensitive substring of a target, name or
 * email; with the opt-outs they name.
 */
export async function listOptOutRequests(query: ListOptOutRequestsQuery): Promise<Page<OptOutRequest>> {
  const clauses: Filter<OptOutRequestDoc>[] = []
  if (query.state) clauses.push({ state: query.state })
  if (query.clientBlock) clauses.push({ clientBlock: query.clientBlock })
  if (query.q) clauses.push({ $or: [{ 'targets.value': containing(query.q) }, { name: containing(query.q) }, { email: containing(query.q) }] })
  const page = await findPage(useCollections().optOutRequests, allOf(clauses), { limit: query.limit, cursor: query.cursor }, (doc) => doc)
  return { items: await toApiOptOutRequests(page.items), nextCursor: page.nextCursor }
}

/** `getOptOut`: with the announced prefixes of an AS number. */
export async function getOptOut(doc: OptOutDoc): Promise<OptOut> {
  return (await toApiOptOuts([doc], { prefixes: true }))[0]!
}

/** `getOptOutRequest`: with the opt-outs it names. */
export async function getOptOutRequest(doc: OptOutRequestDoc): Promise<OptOutRequest> {
  return (await toApiOptOutRequests([doc]))[0]!
}

// ── checks shared by create, approve and import ─────────────────────────────

/** One target of a create, an approval or an import with the index its issues name. */
export interface Selected {
  index: number
  target: OptOutTarget
  blockAddresses: boolean
  preview: OptOutTargetPreviewDoc | null
}

function hostIssue(host: string): string {
  return `covers a host of this master (${host})`
}

/**
 * What a selected target adds for the cap check, from its preview (counts only for an AS number). An AS number that is
 * already an opt-out adds nothing: its prefixes are compiled already (or excluded by the compile).
 */
function selectionItem(selected: Selected, isFresh: boolean): SelectionItem {
  const preview = selected.preview
  const adds = selected.target.kind !== 'asn' || isFresh
  return {
    target: selected.target,
    blockAddresses: selected.blockAddresses,
    ranges: selected.target.kind === 'domain' ? (preview?.addresses ?? []) : [],
    ipv4Addresses: adds ? (preview?.ipv4Addresses ?? null) : null,
    shortIpv6Prefixes: adds ? (preview?.shortIpv6Prefixes ?? null) : null,
  }
}

/**
 * The checks of an addition (docs/api.md tag opt-outs): no target covers a master host (by name or address, a domain
 * with address blocking also by its preview addresses, an AS number by its preview's masterHost), the list stays within
 * the caps (400 for both; `maxIssues` caps the issues of a large selection), and a broad selection of targets that are
 * new (or a DNS-only domain that starts blocking addresses) needs `confirm` (422).
 */
export async function checkAddition(
  selection: Selected[],
  fresh: (selected: Selected) => boolean,
  confirm: boolean | undefined,
  pathOf: (index: number) => string,
  options: { maxIssues?: number } = {},
): Promise<void> {
  const issues: ValidationIssue[] = []
  for (const selected of selection) {
    let host = await masterHostConflict(selected.target)
    const byPreview = selected.target.kind === 'asn' || (selected.target.kind === 'domain' && selected.blockAddresses)
    if (!host && byPreview && selected.preview) {
      host = selected.preview.masterHost ?? (await masterHostInRanges(selected.preview.addresses ?? []))
    }
    if (host) issues.push({ path: pathOf(selected.index), message: hostIssue(host) })
  }
  const items = selection.map((selected) => selectionItem(selected, fresh(selected)))
  for (const cap of await capIssues(items)) issues.push({ path: pathOf(selection[cap.index]!.index), message: cap.message })
  if (issues.length > 0) throw options.maxIssues === undefined ? validationError(issues) : cappedValidationError(issues, options.maxIssues)
  const coverage = optOutCoverageOf(
    selection.filter(fresh).map((selected) => ({
      ...selected.target,
      blockAddresses: selected.blockAddresses,
      ipv4Addresses: selected.preview?.ipv4Addresses ?? null,
    })),
  )
  if (!confirm && needsOptOutConfirmation(coverage)) {
    throw apiError(
      'confirmationRequired',
      `the selection blocks an AS number, more than ${OPT_OUT_CONFIRM_IPV4_ADDRESSES} IPv4 addresses or an IPv6 range shorter than /${OPT_OUT_SHORT_IPV6_PREFIX} for every worker; ask the user, then repeat with confirm: true`,
      { ...coverage },
    )
  }
}

// ── opt-outs ────────────────────────────────────────────────────────────────

/** `createOptOut`: an opt-out by an admin (blockAddresses applies to domains only; other kinds always block). */
export async function createOptOut(admin: UserPrincipal, body: CreateOptOutBody): Promise<OptOut> {
  const { optOuts } = useCollections()
  const target = body.target
  const existing = await optOuts.findOne({ kind: target.kind, value: target.value }, { projection: { _id: 1 } })
  if (existing) {
    // Perhaps the retry of a create whose insert succeeded but whose bump failed: record the change again (a compile
    // without a change of the list costs one rebuild and wakes no node).
    await entriesChanged(new Date())
    throw apiError('alreadyExists', `${target.value} is already opted out`, { id: existing._id })
  }
  const blockAddresses = target.kind === 'domain' ? (body.blockAddresses ?? true) : true
  await checkAddition(
    [{ index: 0, target, blockAddresses, preview: null }],
    () => true,
    body.confirm,
    () => 'target',
  )
  const now = new Date()
  const doc: OptOutDoc = {
    _id: randomUUID(),
    kind: target.kind,
    value: target.value,
    blockAddresses,
    note: body.note ?? null,
    optOutRequestId: null,
    createdAt: now,
    createdBy: admin.user.id,
    updatedAt: now,
    updatedBy: null,
    resolution: target.kind === 'domain' || target.kind === 'asn' ? pendingResolution() : null,
  }
  try {
    await optOuts.insertOne(doc)
  } catch (error) {
    if (!isDuplicateKey(error)) throw error
    const winner = await optOuts.findOne({ kind: target.kind, value: target.value }, { projection: { _id: 1 } })
    await entriesChanged(new Date())
    throw apiError('alreadyExists', `${target.value} is already opted out`, winner ? { id: winner._id } : undefined)
  }
  await entriesChanged(now)
  log.info('opt-out created', { optOutId: doc._id, kind: doc.kind, by: admin.user.id })
  return toApiOptOut(doc, { requestState: null })
}

/**
 * `updateOptOut`: the note (null clears it) and the address blocking of a domain. Turning address blocking on adds
 * at most the domain's 64 addresses, so it needs no confirmation, only the caps. Any update that names blockAddresses
 * asks for a compile, also one that changes nothing (the retry of an update whose bump failed).
 */
export async function updateOptOut(admin: UserPrincipal, doc: OptOutDoc, body: UpdateOptOutBody): Promise<OptOut> {
  if (body.blockAddresses !== undefined && doc.kind !== 'domain') {
    throw validationError([{ path: 'blockAddresses', message: 'only domain opt-outs have blockAddresses' }])
  }
  if (body.blockAddresses === true && !doc.blockAddresses) {
    const item: SelectionItem = {
      target: doc,
      blockAddresses: true,
      ranges: doc.resolution?.addresses ?? [],
      ipv4Addresses: doc.resolution?.ipv4Addresses ?? null,
      shortIpv6Prefixes: null,
    }
    const issues = await capIssues([item])
    if (issues.length > 0) throw validationError(issues.map((issue) => ({ path: 'blockAddresses', message: issue.message })))
  }
  const now = new Date()
  const set: Partial<OptOutDoc> = { updatedAt: now, updatedBy: admin.user.id }
  if (body.blockAddresses !== undefined) set.blockAddresses = body.blockAddresses
  if (body.note !== undefined) set.note = body.note
  const updated = await useCollections().optOuts.findOneAndUpdate({ _id: doc._id }, { $set: set }, { returnDocument: 'after' })
  if (!updated) throw notFound('opt-out')
  if (body.blockAddresses !== undefined) await entriesChanged(now)
  return (await toApiOptOuts([updated]))[0]!
}

/** `deleteOptOut`: removals never gate placement; the next compile drops the entry from the blocklist. */
export async function deleteOptOut(doc: OptOutDoc): Promise<void> {
  const { deletedCount } = await useCollections().optOuts.deleteOne({ _id: doc._id })
  if (deletedCount === 0) throw notFound('opt-out')
  await entriesChanged(new Date())
  log.info('opt-out deleted', { optOutId: doc._id, kind: doc.kind })
}

// ── requests ────────────────────────────────────────────────────────────────

async function decidedConflict(id: string): Promise<never> {
  const current = await useCollections().optOutRequests.findOne({ _id: id }, { projection: { state: 1 } })
  if (!current) throw notFound('opt-out request')
  throw invalidState('opt-out request', current.state, ['pending'])
}

/** The targets an approval selects: the body's (matched against the request) or every target of the request. */
function selectTargets(doc: OptOutRequestDoc, body: ApproveOptOutRequestBody): Selected[] {
  const byKey = new Map(doc.targets.map((target) => [`${target.kind} ${target.value}`, target]))
  const defaultBlock = (target: OptOutRequestDoc['targets'][number], requested?: boolean) =>
    target.kind === 'domain' ? (requested ?? !target.preview?.cname) : true
  if (!body.targets) {
    return doc.targets.map((target, index) => ({
      index,
      target: { kind: target.kind, value: target.value },
      blockAddresses: defaultBlock(target),
      preview: target.preview ?? null,
    }))
  }
  const issues: ValidationIssue[] = []
  const seen = new Set<string>()
  const selection: Selected[] = []
  for (const [index, entry] of body.targets.entries()) {
    const key = `${entry.value.kind} ${entry.value.value}`
    const target = byKey.get(key)
    if (!target) issues.push({ path: `targets.${index}.value`, message: 'not a target of this request' })
    else if (seen.has(key)) issues.push({ path: `targets.${index}.value`, message: 'duplicate target' })
    else selection.push({ index, target: entry.value, blockAddresses: defaultBlock(target, entry.blockAddresses), preview: target.preview ?? null })
    seen.add(key)
  }
  if (issues.length > 0) throw validationError(issues)
  return selection
}

/** How an approval or an import writes one selected target. */
export interface AdditionContext {
  adminId: string
  now: Date
  /** the note of a new opt-out; with `fillNote` also of an existing one without a note */
  note: string | null
  fillNote: boolean
  /** the request of an approval; null for an import */
  optOutRequestId: string | null
}

/**
 * Brings an existing opt-out up to a selected target: a DNS-only domain starts blocking addresses when the selection
 * asks for it, and with `fillNote` a note fills a missing one; nothing is ever weakened or overwritten. Each write is
 * conditional on the state it changes, so concurrent writers never undo each other. Returns whether anything changed.
 */
export async function mergeIntoOptOut(
  existing: Pick<OptOutDoc, '_id' | 'blockAddresses' | 'note'>,
  selected: Selected,
  context: AdditionContext,
): Promise<boolean> {
  const { optOuts } = useCollections()
  const touched = { updatedBy: context.adminId, updatedAt: context.now }
  let changed = false
  if (selected.target.kind === 'domain' && selected.blockAddresses && !existing.blockAddresses) {
    const result = await optOuts.updateOne({ _id: existing._id, blockAddresses: false }, { $set: { blockAddresses: true, ...touched } })
    changed ||= result.modifiedCount > 0
  }
  if (context.fillNote && context.note !== null && existing.note === null) {
    const result = await optOuts.updateOne({ _id: existing._id, note: null }, { $set: { note: context.note, ...touched } })
    changed ||= result.modifiedCount > 0
  }
  return changed
}

/**
 * Inserts the opt-out of a selected target, or merges it into the existing one (mergeIntoOptOut). Returns its id and
 * what this call did: `created`, `updated` (an existing opt-out changed) or `unchanged`.
 */
export async function upsertOptOut(selected: Selected, context: AdditionContext): Promise<{ id: string; outcome: OptOutImportOutcome }> {
  const { optOuts } = useCollections()
  const { kind, value } = selected.target
  for (let attempt = 0; ; attempt++) {
    const id = randomUUID()
    try {
      const result = await optOuts.updateOne(
        { kind, value },
        {
          $setOnInsert: {
            _id: id,
            blockAddresses: selected.blockAddresses,
            note: context.note,
            optOutRequestId: context.optOutRequestId,
            createdAt: context.now,
            createdBy: context.adminId,
            updatedAt: context.now,
            updatedBy: null,
            resolution: kind === 'domain' || kind === 'asn' ? pendingResolution(selected.preview?.cname ?? null) : null,
          },
        },
        { upsert: true },
      )
      if (result.upsertedCount === 1) return { id, outcome: 'created' }
    } catch (error) {
      // Two upserts of the same target raced: the other one inserted it.
      if (isDuplicateKey(error) && attempt === 0) continue
      throw error
    }
    const existing = await optOuts.findOne({ kind, value }, { projection: { _id: 1, blockAddresses: 1, note: 1 } })
    if (!existing) {
      // Deleted between the upsert and the read.
      if (attempt === 0) continue
      throw new Error(`opt-out ${kind} ${value} vanished while it was written`)
    }
    return { id: existing._id, outcome: (await mergeIntoOptOut(existing, selected, context)) ? 'updated' : 'unchanged' }
  }
}

/** `approveOptOutRequest` (docs/api.md tag opt-outs): the crash-safe order of opt-outs first, the decision last. */
export async function approveOptOutRequest(admin: UserPrincipal, doc: OptOutRequestDoc, body: ApproveOptOutRequestBody): Promise<OptOutRequest> {
  if (doc.state !== 'pending') throw invalidState('opt-out request', doc.state, ['pending'])
  const selection = selectTargets(doc, body)
  const existing = await useCollections()
    .optOuts.find(
      { $or: selection.map((selected) => ({ kind: selected.target.kind, value: selected.target.value })) },
      { projection: { kind: 1, value: 1, blockAddresses: 1 } },
    )
    .toArray()
  const existingByKey = new Map(existing.map((entry) => [`${entry.kind} ${entry.value}`, entry]))
  // Only what the approval adds asks for a confirmation: new targets, and DNS-only domains that start blocking addresses.
  const fresh = (selected: Selected) => {
    const entry = existingByKey.get(`${selected.target.kind} ${selected.target.value}`)
    return !entry || (selected.target.kind === 'domain' && selected.blockAddresses && !entry.blockAddresses)
  }
  const pathOf = (index: number) => `targets.${index}.value`
  await checkAddition(selection, fresh, body.confirm, pathOf)

  const now = new Date()
  const note = body.note ?? null
  const optOutIds: string[] = []
  const inserted: string[] = []
  for (const selected of selection) {
    const { id, outcome } = await upsertOptOut(selected, { optOutRequestId: doc._id, note, fillNote: false, adminId: admin.user.id, now })
    if (!optOutIds.includes(id)) optOutIds.push(id)
    if (outcome === 'created') inserted.push(id)
  }
  await entriesChanged(now)

  const decided = await useCollections().optOutRequests.findOneAndUpdate(
    { _id: doc._id, state: 'pending' },
    { $set: { state: 'approved', decidedAt: now, decidedBy: admin.user.id, note, optOutIds, updatedAt: now } },
    { returnDocument: 'after' },
  )
  if (!decided) {
    // Decided (or deleted) concurrently. The opt-outs this call inserted stay: a concurrent approval of the same target
    // reuses them (and lists them in its optOutIds), and a removal is never needed for safety. An admin deletes the
    // ones that are not wanted (they keep this request's optOutRequestId).
    if (inserted.length > 0) {
      log.warn('an approval lost to a concurrent decision; the opt-outs it inserted stay', { optOutRequestId: doc._id, optOutIds: inserted, by: admin.user.id })
    }
    return decidedConflict(doc._id)
  }
  log.info('opt-out request approved', { optOutRequestId: doc._id, optOutIds, inserted: inserted.length, by: admin.user.id })
  return (await toApiOptOutRequests([decided]))[0]!
}

/** `rejectOptOutRequest`: a pending request becomes rejected; nothing is opted out. */
export async function rejectOptOutRequest(admin: UserPrincipal, doc: OptOutRequestDoc, body: RejectOptOutRequestBody): Promise<OptOutRequest> {
  if (doc.state !== 'pending') throw invalidState('opt-out request', doc.state, ['pending'])
  const now = new Date()
  const decided = await useCollections().optOutRequests.findOneAndUpdate(
    { _id: doc._id, state: 'pending' },
    { $set: { state: 'rejected', decidedAt: now, decidedBy: admin.user.id, note: body.note ?? null, updatedAt: now } },
    { returnDocument: 'after' },
  )
  if (!decided) return decidedConflict(doc._id)
  log.info('opt-out request rejected', { optOutRequestId: doc._id, by: admin.user.id })
  return (await toApiOptOutRequests([decided]))[0]!
}

/** `deleteOptOutRequest`: in any state; the opt-outs an approval created stay (their optOutRequestId dangles). */
export async function deleteOptOutRequest(doc: OptOutRequestDoc): Promise<void> {
  const { deletedCount } = await useCollections().optOutRequests.deleteOne({ _id: doc._id })
  if (deletedCount === 0) throw notFound('opt-out request')
}

/** `deleteOptOutRequests`: every pending request of one client block (a flood of the form from one network). */
export async function deleteOptOutRequests(query: DeleteOptOutRequestsQuery): Promise<{ deleted: number }> {
  const { deletedCount } = await useCollections().optOutRequests.deleteMany({ state: 'pending', clientBlock: query.clientBlock })
  log.info('pending opt-out requests of a client block deleted', { clientBlock: query.clientBlock, deleted: deletedCount })
  return { deleted: deletedCount }
}

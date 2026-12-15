import { randomUUID } from 'node:crypto'
import type { RestartScanBody, StartScanBody } from '#shared/schemas/scans'
import type { ValidationIssue } from '#shared/types/common'
import { formatQualifiedName, isUuid } from '#shared/utils/slug'
import type { DescriptionDoc, NodeAllocationDoc, RevisionDoc, ScanDoc, ScanSettingsDoc } from '../../types/documents'
import { resolveTargetSpace, type Space, spacesOf, type TargetSpace } from '../../utils/authz'
import type { Config } from '../../utils/config'
import { ApiError, apiError, validationError } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { expandPointer, parsePointer } from '../../utils/secrets'
import { estimateTemplate } from '../catalog/estimate'
import { mergeSettings, settingsIssues } from '../configs/settings'
import { type ConfigObject, rebindConfigSecrets, restoreConfigSecrets, type SecretBinding, validateConfigs } from '../configs/validate'
import { loadGroupRefs } from '../groups/refs'
import { resolveRevisionRef } from '../revisions/resolve'
import { assertPrivilegedAllowed, loadScanRevision } from './access'
import { assertNoBrokerAlarm } from './broker'
import { subjectOf, writeEvent } from './events'
import { revisionRef } from './mappers'
import { startNodeAllocations } from './node-allocations'
import { loadScanContext } from './queries'
import { decideTransition } from './state-machine'

/*
 * startScan and restartScan (docs/api.md §5.1, §4.13; docs/architecture.md §11.2 step 1, §11.3 "restart"). The
 * validation order of startScan is normative:
 *
 *   1 body schema (400, the route), node allocations only for admins (403 adminRequired)  2 revision reference (404)
 *   3 revision ready (409 revisionNotReady)  4 target space (404 for a group the caller cannot use)  5 privileged (403)
 *   6 broker alarm (503)  7 configs (422 configInvalid)  8 settings bounds, then the node allocations against the
 *   merged settings and the revision (400)  9 upload references in the scan's space (404)  10 estimate for template
 *   schedules (422)  11 insert `creating` (rolled back with 404 when the target group is being deleted meanwhile),
 *   event scan.created
 *
 * The scan's space (docs/data-model.md §2.2) is chosen by the three-state body field `group`: omitted = the space of
 * the revision's task (resolveRevisionRef accepts only revisions of the caller's personal space and of groups the
 * caller may create in, so creates never land in another user's personal space), null = the caller's personal space,
 * a group = that group (a member's group; admins: any live group). `userId` is the caller (the creator). Privileged
 * revisions need the scan space's flag; uploads must lie in the scan's space.
 *
 * A restart clones the original scan (same revision, effective configs and secrets, settings with workers/processes/
 * name overrides) into a new scan of the original's space that runs the normal start flow; templates resolve again.
 * The restarting user becomes the clone's creator and must still be able to access the revision's task. Node
 * allocations are never cloned: they are an admin's intent for one scan (docs/nodes.md §12.9).
 */

export const MAX_UPLOAD_IDS = 32

function scanBinding(scanId: string): SecretBinding {
  return { collection: 'scans', id: scanId }
}

/** JSON byte size of a config; task and scan configs are capped by SCANTOR_MAX_SCAN_CONFIG_BYTES each. */
export function configSizeIssues(body: Pick<StartScanBody, 'taskConfig' | 'scanConfig'>, maxBytes: number): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const kind of ['taskConfig', 'scanConfig'] as const) {
    const value = body[kind]
    if (value === undefined) continue
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
    if (bytes > maxBytes) issues.push({ path: kind, message: `must be at most ${maxBytes} bytes of JSON (got ${bytes})` })
  }
  return issues
}

/** Upload ids referenced by the effective configs at the `"x-scantor": "upload"` paths of describe. */
export function referencedUploadIds(description: Pick<DescriptionDoc, 'uploadPaths'>, configs: { taskConfig: ConfigObject; scanConfig: ConfigObject }): string[] {
  const ids = new Set<string>()
  for (const kind of ['taskConfig', 'scanConfig'] as const) {
    for (const pattern of description.uploadPaths?.[kind] ?? []) {
      for (const pointer of expandPointer(configs[kind], pattern)) {
        let node: unknown = configs[kind]
        for (const segment of parsePointer(pointer)) node = (node as Record<string, unknown> | null)?.[segment]
        if (typeof node === 'string' && node !== '') ids.add(node)
      }
    }
  }
  return [...ids]
}

/**
 * Step 9: every referenced upload exists in the scan's space (404 otherwise; the same-space rule of spaceRef, never
 * "any upload the caller can see" and never by admin power).
 */
async function assertUploadsInSpace(ids: string[], spaceId: string): Promise<void> {
  if (ids.length === 0) return
  if (ids.length > MAX_UPLOAD_IDS) throw validationError([{ path: 'scanConfig', message: `at most ${MAX_UPLOAD_IDS} uploads may be referenced` }])
  const malformed = ids.find((id) => !isUuid(id))
  if (malformed) throw apiError('notFound', `upload ${malformed} not found`)
  const { uploads } = useCollections()
  const found = await uploads.find({ _id: { $in: ids }, spaceId }, { projection: { _id: 1 } }).toArray()
  const known = new Set(found.map((upload) => upload._id))
  const missing = ids.find((id) => !known.has(id))
  if (missing) throw apiError('notFound', `upload ${missing} not found`)
  await uploads.updateMany({ _id: { $in: ids }, spaceId }, { $set: { lastUsedAt: new Date(), updatedAt: new Date() } })
}

/** Moves estimate issues below `/scanConfig` (the request body), whatever the estimator reported. */
function prefixEstimateIssues(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.code !== 'configInvalid') return error
  const issues = (error.details?.issues as ValidationIssue[] | undefined) ?? []
  const prefixed = issues.map((issue) => ({ ...issue, path: issue.path.startsWith('/scanConfig') ? issue.path : `/scanConfig${issue.path}` }))
  return apiError('configInvalid', error.message, { ...error.details, issues: prefixed })
}

interface EstimateOutcome {
  expectedTotal: number | null
}

/** Step 9 (template schedules only): scanTooLarge above the maximum, confirmationRequired above the threshold. */
async function estimate(
  schedule: DescriptionDoc['schedule'],
  scanConfig: ConfigObject,
  config: Pick<Config, 'maxAnalysesPerScan' | 'scanConfirmThreshold'>,
  confirm: boolean | 'notRequired',
): Promise<EstimateOutcome> {
  if (schedule.kind !== 'template' || !schedule.template) return { expectedTotal: null }
  let result: Awaited<ReturnType<typeof estimateTemplate>>
  try {
    result = await estimateTemplate(schedule.template, scanConfig)
  } catch (error) {
    throw prefixEstimateIssues(error)
  }
  const expectedTotal = result.expectedTotal
  if (expectedTotal !== null && (result.tooLarge || expectedTotal > config.maxAnalysesPerScan)) {
    throw apiError('scanTooLarge', `the scan would create about ${expectedTotal} analyses; the maximum is ${config.maxAnalysesPerScan}`, {
      expectedTotal,
      max: config.maxAnalysesPerScan,
    })
  }
  const needsConfirmation = expectedTotal !== null && (result.confirmationRequired || expectedTotal > config.scanConfirmThreshold)
  if (needsConfirmation && confirm === false) {
    throw apiError('confirmationRequired', `the scan would create about ${expectedTotal} analyses; repeat the request with confirm: true`, {
      expectedTotal,
      threshold: config.scanConfirmThreshold,
    })
  }
  return { expectedTotal }
}

interface ScanDocInput {
  id: string
  /** the creator */
  userId: string
  /** the scan's space */
  space: Space
  name: string | null
  task: ScanDoc['task']
  revision: ScanDoc['revision']
  taskConfig: ConfigObject
  scanConfig: ConfigObject
  secrets: ScanDoc['secrets']
  secretPaths: ScanDoc['secretPaths']
  uploadIds: string[]
  settings: ScanSettingsDoc
  /** admin-set node allocations (startScan only); none when empty */
  nodeAllocations?: NodeAllocationDoc[]
  expectedTotal: number | null
  clonedFrom: string | null
  now: Date
}

export function buildScanDoc(input: ScanDocInput): ScanDoc {
  return {
    _id: input.id,
    userId: input.userId,
    spaceId: input.space.spaceId,
    groupId: input.space.groupId,
    name: input.name,
    task: input.task,
    revision: input.revision,
    state: 'creating',
    stateReason: null,
    taskConfig: input.taskConfig,
    scanConfig: input.scanConfig,
    secrets: input.secrets,
    secretPaths: input.secretPaths,
    uploadIds: input.uploadIds,
    settings: input.settings,
    ...(input.nodeAllocations && input.nodeAllocations.length > 0 ? { nodeAllocations: input.nodeAllocations } : {}),
    round: 1,
    scheduling: {
      state: 'pending',
      confirmed: 0,
      tailHash: null,
      epoch: 0,
      restarts: 0,
      resolved: {},
      error: null,
      startedAt: null,
      checkpointAt: null,
      doneAt: null,
    },
    stats: { pending: 0, retrying: 0, succeeded: 0, failed: 0, lost: 0, cancelled: 0, expectedTotal: input.expectedTotal, ratePerMin: 0, recountedAt: null },
    conditions: [],
    breaker: null,
    clonedFrom: input.clonedFrom,
    createdAt: input.now,
    updatedAt: input.now,
    startedAt: null,
    pausedAt: null,
    completedAt: null,
    deletedAt: null,
  }
}

/** The denormalised revision of a scan (docs/data-model.md §4.5). */
export function scanRevisionOf(revision: RevisionDoc): ScanDoc['revision'] {
  const image = revision.image!
  return {
    id: revision._id,
    number: revision.number,
    language: revision.language ?? '',
    repository: image.repository,
    digest: image.digest,
    platform: { os: image.platform.os, arch: image.platform.arch },
    privileged: revision.privileged,
    schedule: { ...revision.description!.schedule },
  }
}

function assertSettings(settings: ScanSettingsDoc, config: Config): void {
  const issues = settingsIssues(settings, config)
  if (issues.length > 0) throw validationError(issues, 'scan settings out of bounds')
}

/**
 * Inserts a new scan. A scan inserted into a group space re-checks the group afterwards and is removed again (404)
 * when the group is being deleted meanwhile: deleteGroup marks the group before it counts the space's documents, so
 * either the count sees the scan or the scan sees the mark. `ref` is the qualified revision reference for the log
 * and the event.
 */
async function insertScan(scan: ScanDoc, ref: string): Promise<ScanDoc> {
  const { scans } = useCollections()
  await scans.insertOne(scan)
  if (scan.groupId !== null && !(await isLiveGroup(scan.groupId))) {
    await scans.deleteOne({ _id: scan._id })
    throw apiError('notFound', 'group not found')
  }
  useLogger('scans').info('scan created', {
    scanId: scan._id,
    userId: scan.userId,
    groupId: scan.groupId ?? undefined,
    revision: ref,
    clonedFrom: scan.clonedFrom ?? undefined,
  })
  await writeEvent({
    type: 'scan.created',
    level: 'info',
    ...subjectOf(scan),
    scanId: scan._id,
    taskId: scan.task.id,
    revisionId: scan.revision.id,
    message: `scan of ${ref} created${scan.clonedFrom ? ` (restart of ${scan.clonedFrom})` : ''}`,
    data: { revision: ref, settings: scan.settings },
  })
  return scan
}

/**
 * Step 4: the space of a new scan (`group` three-state, see the header). Omitted = the revision's task's space: its
 * group (re-checked: live, and a group of the caller or any group for admins), else the caller's personal space.
 */
async function scanTargetSpace(principal: UserPrincipal, group: string | null | undefined, revision: RevisionDoc): Promise<TargetSpace> {
  if (group !== undefined) return resolveTargetSpace(principal, group)
  return resolveTargetSpace(principal, revision.groupId)
}

/**
 * The reference of a revision for the scan's events (`team-a/echo@3` for a group task). The `scan.created` event is read
 * by the members of the scan's space, so a task group other than the scan's own stays unnamed (the bare `echo@3`), as in
 * the scan representation for viewers outside the task's group (docs/api.md §2).
 */
async function qualifiedRevisionRef(revision: RevisionDoc, target: TargetSpace): Promise<string> {
  let groupName: string | null = null
  if (revision.groupId !== null && revision.groupId === target.groupId) {
    groupName = target.group?.name ?? (await loadGroupRefs([revision.groupId])).get(revision.groupId)?.name ?? null
  }
  return `${formatQualifiedName(groupName, revision.taskName)}@${revision.number}`
}

/** POST /api/scans after the body passed its schema (step 1). Returns the inserted `creating` scan. */
export async function startScan(principal: UserPrincipal, body: StartScanBody, config: Config): Promise<ScanDoc> {
  const sizeIssues = configSizeIssues(body, config.maxScanConfigBytes)
  if (sizeIssues.length > 0) throw validationError(sizeIssues)
  if ((body.nodeAllocations?.length ?? 0) > 0 && !principal.isAdmin) throw apiError('adminRequired', 'node allocations require an admin') // 1

  const revision = await resolveRevisionRef(principal, body.revision) // 2, 3
  if (revision.state !== 'ready' || !revision.image || !revision.description) {
    throw apiError('revisionNotReady', `revision ${revision.taskName}@${revision.number} is ${revision.state}`, { state: revision.state })
  }
  const target = await scanTargetSpace(principal, body.group, revision) // 4
  await assertPrivilegedAllowed(revision.privileged, target) // 5
  await assertNoBrokerAlarm() // 6

  const scanId = randomUUID()
  const configs = await validateConfigs(revision.description, { taskConfig: body.taskConfig, scanConfig: body.scanConfig }, scanBinding(scanId)) // 7
  const settings = mergeSettings(revision.settingsDefaults, body.settings, revision.privileged)
  assertSettings(settings, config) // 8
  const scanRevision = scanRevisionOf(revision)
  const nodeAllocations = await startNodeAllocations(body.nodeAllocations, { settings, revision: scanRevision }) // 8
  const uploadIds = referencedUploadIds(revision.description, configs.effective)
  await assertUploadsInSpace(uploadIds, target.spaceId) // 9
  const { expectedTotal } = await estimate(revision.description.schedule, configs.effective.scanConfig, config, body.confirm === true) // 10

  return insertScan(
    buildScanDoc({
      id: scanId,
      userId: principal.user.id,
      space: { spaceId: target.spaceId, groupId: target.groupId },
      name: body.name ?? null,
      task: { id: revision.taskId, name: revision.taskName },
      revision: scanRevision,
      taskConfig: configs.masked.taskConfig,
      scanConfig: configs.masked.scanConfig,
      secrets: { taskConfig: configs.secrets.taskConfig, scanConfig: configs.secrets.scanConfig },
      secretPaths: revision.description.secretPaths,
      uploadIds,
      settings,
      nodeAllocations,
      expectedTotal,
      clonedFrom: null,
      now: new Date(),
    }),
    await qualifiedRevisionRef(revision, target),
  ) // 11
}

/**
 * A restart needs the acting user to access the revision's task now (its current space; admins any), not only the
 * scan: a task moved to a space the actor cannot access, or deleted, is 404 'revision not found'.
 */
async function assertRevisionAccessible(principal: UserPrincipal, revision: RevisionDoc): Promise<void> {
  const task = await useCollections().tasks.findOne({ _id: revision.taskId }, { projection: { _id: 1, spaceId: 1 } })
  if (!task || !(principal.isAdmin || spacesOf(principal).includes(task.spaceId))) throw apiError('notFound', 'revision not found')
}

/**
 * POST /api/scans/{scanId}/restart: a new scan cloned from `original` into the original's space; the acting user is
 * the clone's creator.
 */
export async function restartScan(principal: UserPrincipal, original: ScanDoc, body: RestartScanBody, config: Config): Promise<ScanDoc> {
  decideTransition('restart', original)
  const revision = await loadScanRevision(original)
  await assertRevisionAccessible(principal, revision)
  await assertPrivilegedAllowed(original.revision.privileged, original)
  await assertNoBrokerAlarm()

  const settings: ScanSettingsDoc = {
    ...original.settings,
    workers: body.settings?.workers ?? original.settings.workers,
    processes: body.settings?.processes ?? original.settings.processes,
  }
  assertSettings(settings, config)
  await assertUploadsInSpace(original.uploadIds, original.spaceId)

  const scanId = randomUUID()
  const plaintext = restoreConfigSecrets({ taskConfig: original.taskConfig, scanConfig: original.scanConfig }, original.secrets, scanBinding(original._id))
  const { expectedTotal } = await estimate(original.revision.schedule, plaintext.scanConfig, config, 'notRequired')
  const secrets = rebindConfigSecrets(original.secrets, scanBinding(original._id), scanBinding(scanId))

  const clone = await insertScan(
    buildScanDoc({
      id: scanId,
      userId: principal.user.id,
      space: { spaceId: original.spaceId, groupId: original.groupId },
      name: body.name ?? original.name ?? null,
      task: { ...original.task },
      revision: { ...original.revision },
      taskConfig: structuredClone(original.taskConfig),
      scanConfig: structuredClone(original.scanConfig),
      secrets: { taskConfig: secrets.taskConfig, scanConfig: secrets.scanConfig },
      secretPaths: structuredClone(original.secretPaths),
      uploadIds: [...original.uploadIds],
      settings,
      expectedTotal,
      clonedFrom: original._id,
      now: new Date(),
    }),
    revisionRef(original, await loadScanContext([original])),
  )
  await writeEvent({
    type: 'scan.restarted',
    level: 'info',
    ...subjectOf(original),
    scanId: original._id,
    message: `restarted as scan ${clone._id}`,
    data: { newScanId: clone._id, by: principal.user.id },
  })
  return clone
}

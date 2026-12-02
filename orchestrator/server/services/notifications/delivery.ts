import { randomUUID } from 'node:crypto'
import type { Collection } from 'mongodb'
import type { UserRole } from '#shared/utils/enums'
import { NOTIFICATION_TRIGGERS, type NotificationTrigger } from '#shared/utils/notifications'
import type { EventDoc, GroupDoc, NotificationSettingsDoc, RevisionDoc, ScanDoc, ScriptRunDoc } from '../../types/documents'
import type { Config } from '../../utils/config'
import type { EventSink } from '../../utils/event-sinks'
import { type CreateJobInput, createJob, FatalJobError, type JobKindDefinition } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { SecretDecryptionError } from '../../utils/secrets'
import { getCachedUser } from '../../utils/user-cache'
import { buildNotificationMessage, type NotificationEvent, type ScanSubject } from './messages'
import { type DeliveryOutcome, publishNtfy } from './ntfy'
import { cachedAdminSubscribers, cachedSubscription, ntfyToken, recordNtfyDelivery } from './settings'
import { isAdminOnlyTrigger, triggerOf } from './triggers'

/*
 * From events to pushes (docs/architecture.md §11.6): the event sink maps every written event onto its trigger
 * (without I/O); its consumer resolves the recipients, the users of the subject's space: the owner of a personal
 * space, or every current member of a group space (membership read fresh), and the subscribed admins for events
 * without a space (node events). Each recipient is checked against their own subscription (settings cache), and one
 * `notification` job is created per recipient, in the recipient's personal space. The job, run by the reconciler
 * component, reads the settings fresh (a channel disabled meanwhile skips), checks again that the recipient can still
 * access the subject (its current space: the recipient's personal space or a group the recipient is a member of right
 * now; admin power does not count), builds the message (prefixed with the group name for a group subject), publishes
 * it to ntfy and records the outcome; 408, 429, 5xx and unreachable servers are retried with backoff, other answers
 * fail the job at once. Jobs survive restarts and stop with the runner (the publish uses the job's signal).
 */

export interface NotificationJobParams {
  trigger: NotificationTrigger
  event: NotificationEvent
}

/** A space: a personal space (`spaceId` = the user id, `groupId` null) or a group space (both the group id). */
export interface SubjectSpace {
  spaceId: string
  groupId: string | null
}

/** The collections of the subjects of notifying events. */
export interface SubjectCollections {
  scans: Collection<ScanDoc>
  revisions: Collection<RevisionDoc>
  scriptRuns: Collection<ScriptRunDoc>
}

function spaceOfDoc(doc: { spaceId?: string | null; groupId?: string | null } | null): SubjectSpace | null {
  if (!doc?.spaceId) return null
  return { spaceId: doc.spaceId, groupId: doc.groupId ?? null }
}

/**
 * The CURRENT space of an event's subject (its script run, revision or scan, read fresh), so a subject that moved
 * after the event notifies its new space; null when the subject no longer exists.
 */
export async function subjectSpaceOf(
  event: Pick<NotificationEvent, 'scanId' | 'revisionId' | 'scriptRunId'>,
  collections: SubjectCollections,
): Promise<SubjectSpace | null> {
  const options = { projection: { spaceId: 1, groupId: 1 } }
  if (event.scriptRunId) return spaceOfDoc(await collections.scriptRuns.findOne({ _id: event.scriptRunId }, options))
  if (event.revisionId) return spaceOfDoc(await collections.revisions.findOne({ _id: event.revisionId }, options))
  if (event.scanId) return spaceOfDoc(await collections.scans.findOne({ _id: event.scanId }, options))
  return null
}

/** The space an event was written in (its subject's space then); events written before spaces fall back to the user. */
function eventSpace(event: Pick<EventDoc, 'spaceId' | 'groupId' | 'userId'>): SubjectSpace | null {
  if (event.spaceId) return { spaceId: event.spaceId, groupId: event.groupId ?? null }
  if (event.userId) return { spaceId: event.userId, groupId: null }
  return null
}

function eventSnapshot(event: EventDoc, space: SubjectSpace | null): NotificationEvent {
  const snapshot: NotificationEvent = { id: event._id, type: event.type, level: event.level, message: event.message }
  if (event.scanId) snapshot.scanId = event.scanId
  if (event.taskId) snapshot.taskId = event.taskId
  if (event.revisionId) snapshot.revisionId = event.revisionId
  if (event.scriptId) snapshot.scriptId = event.scriptId
  if (event.scriptRunId) snapshot.scriptRunId = event.scriptRunId
  if (event.nodeId) snapshot.nodeId = event.nodeId
  if (space) {
    snapshot.spaceId = space.spaceId
    snapshot.groupId = space.groupId
  }
  if (event.data) snapshot.data = event.data
  return snapshot
}

export interface EnqueueDeps {
  subscription(userId: string): Promise<{ enabled: boolean; triggers: readonly NotificationTrigger[] } | null>
  adminSubscribers(trigger: NotificationTrigger): Promise<string[]>
  /** the current space of the event's subject, or null when it no longer exists */
  subjectSpace(event: EventDoc): Promise<SubjectSpace | null>
  /** the current members of a live group, read fresh (none for a missing group or one being deleted) */
  groupMembers(groupId: string): Promise<string[]>
  createJob(input: CreateJobInput): Promise<unknown>
}

const defaultEnqueueDeps = (): EnqueueDeps => ({
  subscription: (userId) => cachedSubscription(userId),
  adminSubscribers: (trigger) => cachedAdminSubscribers(trigger),
  subjectSpace: (event) => subjectSpaceOf(event, useCollections()),
  groupMembers: async (groupId) =>
    (await useCollections().groups.findOne({ _id: groupId, deletingAt: null }, { projection: { memberIds: 1 } }))?.memberIds ?? [],
  createJob: (input) => createJob(input),
})

/**
 * The recipients of an event and the space they were chosen by: the subscribed admins for an admin-only trigger (node
 * events have no space), else the users of the subject's current space (the event's own space when the subject is
 * gone): the owner of a personal space, the current members of a group space.
 */
async function recipientsOf(event: EventDoc, trigger: NotificationTrigger, deps: EnqueueDeps): Promise<{ space: SubjectSpace | null; recipients: string[] }> {
  if (isAdminOnlyTrigger(trigger)) return { space: null, recipients: event.userId === null ? await deps.adminSubscribers(trigger) : [] }
  const space = (await deps.subjectSpace(event)) ?? eventSpace(event)
  if (!space) return { space, recipients: [] }
  if (space.groupId === null) return { space, recipients: [space.spaceId] }
  return { space, recipients: [...new Set(await deps.groupMembers(space.groupId))] }
}

/** Creates the notification jobs of written events; returns how many were created. */
export async function enqueueNotifications(events: readonly EventDoc[], deps: EnqueueDeps = defaultEnqueueDeps()): Promise<number> {
  let created = 0
  for (const event of events) {
    const trigger = triggerOf(event)
    if (trigger === null) continue
    const { space, recipients } = await recipientsOf(event, trigger, deps)
    for (const userId of recipients) {
      const subscription = await deps.subscription(userId)
      if (!subscription?.enabled || !subscription.triggers.includes(trigger)) continue
      const params: NotificationJobParams = { trigger, event: eventSnapshot(event, space) }
      // A notification job belongs to its recipient: it lives in the recipient's personal space.
      await deps.createJob({
        kind: 'notification',
        userId,
        spaceId: userId,
        groupId: null,
        subject: { kind: 'notification', id: randomUUID() },
        params: { ...params },
      })
      created++
    }
  }
  return created
}

/** The event sink of push notifications (registered by server/plugins/80.notifications.ts). */
export function notificationEventSink(enabled: () => boolean, deps?: EnqueueDeps): EventSink {
  return {
    name: 'notifications',
    accept: (event) => triggerOf(event) !== null && enabled(),
    async consume(events) {
      await enqueueNotifications(events, deps)
    },
  }
}

// ── delivery ────────────────────────────────────────────────────────────────

export interface DeliveryDeps extends SubjectCollections {
  config: Pick<Config, 'ntfyUrl' | 'publicUrl'>
  settings: Collection<NotificationSettingsDoc>
  groups: Collection<GroupDoc>
  userRole(userId: string): Promise<UserRole | null>
  publish: typeof publishNtfy
  signal?: AbortSignal
  now?: () => Date
}

export type DeliveryResult = { delivered: false; skipped: string } | ({ delivered: boolean; skipped?: undefined } & DeliveryOutcome)

function parseParams(raw: Record<string, unknown>): NotificationJobParams {
  const params = raw as Partial<NotificationJobParams>
  const event = params.event
  if (!params.trigger || !NOTIFICATION_TRIGGERS.includes(params.trigger) || !event || typeof event.id !== 'string' || typeof event.message !== 'string') {
    throw new FatalJobError('invalidParams', 'the notification job has no valid trigger and event')
  }
  return { trigger: params.trigger, event }
}

/** The space recorded in the job when the event was enqueued (jobs created before spaces carry none). */
function snapshotSpace(event: NotificationEvent): SubjectSpace | null {
  return typeof event.spaceId === 'string' ? { spaceId: event.spaceId, groupId: typeof event.groupId === 'string' ? event.groupId : null } : null
}

/**
 * Whether the recipient can still access the subject, read fresh: the subject's current space (the recorded one when
 * the subject is gone) must be the recipient's personal space or a live group the recipient is a member of now. Admin
 * power does not count: admins are notified of group subjects only as members. `space` null (an old job whose subject
 * is gone) cannot be checked and passes.
 */
async function subjectAccess(
  userId: string,
  event: NotificationEvent,
  deps: DeliveryDeps,
): Promise<{ allowed: false } | { allowed: true; space: SubjectSpace | null; groupName: string | null }> {
  const space = (await subjectSpaceOf(event, deps)) ?? snapshotSpace(event)
  if (!space) return { allowed: true, space, groupName: null }
  if (space.groupId === null) return space.spaceId === userId ? { allowed: true, space, groupName: null } : { allowed: false }
  const group = await deps.groups.findOne({ _id: space.groupId, deletingAt: null, memberIds: userId }, { projection: { _id: 1, name: 1 } })
  return group ? { allowed: true, space, groupName: group.name } : { allowed: false }
}

/** The event's scan for the message, read only within the space the recipient was just checked against. */
async function scanSubject(event: NotificationEvent, space: SubjectSpace | null, scans: Collection<ScanDoc>): Promise<ScanSubject | null> {
  if (!event.scanId || !space) return null
  const scan = await scans.findOne({ _id: event.scanId, spaceId: space.spaceId }, { projection: { name: 1, stats: 1 } })
  if (!scan) return null
  return {
    name: scan.name ?? null,
    stats: { succeeded: scan.stats?.succeeded ?? 0, failed: scan.stats?.failed ?? 0, lost: scan.stats?.lost ?? 0, cancelled: scan.stats?.cancelled ?? 0 },
  }
}

/** Delivers one notification job's message to the recipient's current ntfy channel. */
export async function deliverNotification(userId: string, rawParams: Record<string, unknown>, deps: DeliveryDeps): Promise<DeliveryResult> {
  const { trigger, event } = parseParams(rawParams)
  const server = deps.config.ntfyUrl
  if (server === null) return { delivered: false, skipped: 'notifications are disabled on this instance' }
  const settings = await deps.settings.findOne({ _id: userId })
  const ntfy = settings?.ntfy
  if (!ntfy?.enabled || ntfy.topic === null || !ntfy.triggers.includes(trigger))
    return { delivered: false, skipped: 'the channel is disabled or no longer subscribed' }
  const role = await deps.userRole(userId)
  if (role === null) return { delivered: false, skipped: 'the user no longer exists' }
  let access: { space: SubjectSpace | null; groupName: string | null } = { space: null, groupName: null }
  if (isAdminOnlyTrigger(trigger)) {
    if (role !== 'admin') return { delivered: false, skipped: 'the trigger is for admins only' }
  } else {
    const checked = await subjectAccess(userId, event, deps)
    if (!checked.allowed) return { delivered: false, skipped: 'the recipient no longer has access to the subject' }
    access = checked
  }
  let token: string | null
  try {
    token = ntfyToken(userId, ntfy)
  } catch (error) {
    if (!(error instanceof SecretDecryptionError)) throw error
    const outcome = { ok: false, status: null, message: 'the stored access token cannot be decrypted; save it again', retryable: false }
    await recordNtfyDelivery(userId, outcome, deps.now?.() ?? new Date(), deps.settings)
    return { delivered: false, ...outcome }
  }
  const message = buildNotificationMessage(trigger, event, {
    publicUrl: deps.config.publicUrl,
    scan: await scanSubject(event, access.space, deps.scans),
    groupName: access.groupName,
  })
  const outcome = await deps.publish({ server, topic: ntfy.topic, token }, message, { signal: deps.signal })
  await recordNtfyDelivery(userId, outcome, deps.now?.() ?? new Date(), deps.settings)
  return { delivered: outcome.ok, ...outcome }
}

/** The `notification` job kind (docs/data-model.md §4.12). */
export const notificationJobKind: JobKindDefinition = {
  component: 'reconciler',
  concurrency: 4,
  maxAttempts: 5,
  backoff: { initialMs: 10_000, maxMs: 600_000 },
  async handler(job, ctx) {
    if (job.userId === null) throw new FatalJobError('invalidParams', 'a notification job needs a recipient')
    const { notificationSettings, scans, revisions, scriptRuns, groups } = useCollections()
    const result = await deliverNotification(job.userId, job.params, {
      config: ctx.config,
      settings: notificationSettings,
      scans,
      revisions,
      scriptRuns,
      groups,
      userRole: async (userId) => (await getCachedUser(userId))?.role ?? null,
      publish: publishNtfy,
      signal: ctx.signal,
    })
    if (result.skipped !== undefined) {
      ctx.log.debug('notification skipped', { jobId: job._id, reason: result.skipped })
      return
    }
    if (result.ok) return
    if (result.retryable) throw new Error(result.message ?? 'the ntfy server did not accept the notification')
    throw new FatalJobError('notificationRejected', result.message ?? 'the ntfy server rejected the notification')
  },
}

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotificationTrigger } from '#shared/utils/notifications'
import type { EventDoc, GroupDoc, NotificationSettingsDoc, RevisionDoc, ScanDoc, ScriptRunDoc } from '../../../server/types/documents'
import type { CreateJobInput } from '../../../server/utils/jobs'
import { FakeCollection } from '../../helpers/fake-collection'

// From events to pushes (docs/architecture.md §11.6): the event sink creates one `notification` job per subscribed
// recipient (the owner of a personal space, the current members of a group space, the subscribed admins for node
// events), and the job delivers to the recipient's current channel, skipping what was disabled meanwhile and subjects
// the recipient can no longer access.

vi.mock('../../../server/utils/mongo', () => ({ useCollections: vi.fn() }))
vi.mock('../../../server/utils/user-cache', () => ({ getCachedUser: vi.fn() }))
vi.mock('../../../server/utils/keys', async (original) => {
  const actual = await original<typeof import('../../../server/utils/keys')>()
  const keyring = actual.createKeyring('test-secret-for-notification-delivery')
  return { ...actual, useKeys: () => keyring }
})

const { deliverNotification, enqueueNotifications, notificationEventSink } = await import('../../../server/services/notifications/delivery')
const { ntfyTokenAad } = await import('../../../server/services/notifications/settings')
const { encryptSecret } = await import('../../../server/utils/secrets')
const { FatalJobError } = await import('../../../server/utils/jobs')
type DeliveryDeps = import('../../../server/services/notifications/delivery').DeliveryDeps

const alice = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const admin = '1b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c12'
const carol = '3e9c9c3b-6f3b-4d9b-8c3b-8a4c1e3d0f44'
const dave = '4fad0d4c-7a4c-4e0c-9d4c-9b5d2f4e1a55'
const team = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const scanId = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'
const revisionId = '6f2a1d3e-9b8c-4d4e-8f2a-3b4c5d6e7f80'

function event(overrides: Partial<EventDoc>): EventDoc {
  return {
    _id: 'e1',
    at: new Date('2026-11-07T10:00:00.000Z'),
    type: 'scan.stateChanged',
    level: 'info',
    userId: alice,
    spaceId: alice,
    groupId: null,
    scanId,
    message: 'scan running → completed (completed)',
    data: { from: 'running', to: 'completed', reason: 'completed' },
    ...overrides,
  }
}

describe('enqueueNotifications', () => {
  const subscriptions = new Map<string, { enabled: boolean; triggers: NotificationTrigger[] }>()
  /** the current space of subjects by id (absent: the subject is gone) */
  const subjects = new Map<string, { spaceId: string; groupId: string | null }>()
  const members = new Map<string, string[]>()
  let jobs: CreateJobInput[]
  const deps = {
    subscription: async (userId: string) => subscriptions.get(userId) ?? null,
    adminSubscribers: async (trigger: NotificationTrigger) => (trigger === 'nodeAvailability' ? [admin] : []),
    subjectSpace: async (written: EventDoc) => subjects.get(written.scriptRunId ?? written.revisionId ?? written.scanId ?? '') ?? null,
    groupMembers: async (groupId: string) => members.get(groupId) ?? [],
    createJob: async (input: CreateJobInput) => {
      jobs.push(input)
    },
  }

  beforeEach(() => {
    jobs = []
    subscriptions.clear()
    subjects.clear()
    members.clear()
    subscriptions.set(alice, { enabled: true, triggers: ['scanFinished', 'revisionBuilt'] })
    subscriptions.set(admin, { enabled: true, triggers: ['nodeAvailability', 'scanFinished'] })
    subscriptions.set(carol, { enabled: true, triggers: ['scanFinished'] })
    subscriptions.set(dave, { enabled: true, triggers: ['revisionBuilt'] })
    subjects.set(scanId, { spaceId: alice, groupId: null })
    members.set(team, [alice, carol, dave, carol])
  })

  it('creates one job per subscribed recipient with the trigger and an event snapshot', async () => {
    const created = await enqueueNotifications(
      [
        event({}),
        event({ _id: 'e2', type: 'scan.conditionRaised', level: 'error', data: { type: 'crashLoop' } }), // not subscribed
        event({ _id: 'e3', type: 'worker.started' }), // no trigger
        event({
          _id: 'e4',
          type: 'node.offline',
          level: 'warning',
          userId: null,
          spaceId: null,
          scanId: undefined,
          nodeId: 'n1',
          message: 'node edge-1 offline',
          data: undefined,
        }),
      ],
      deps,
    )
    expect(created).toBe(2)
    expect(jobs.map((job) => [job.kind, job.userId, job.spaceId, job.groupId, job.subject.kind, (job.params as { trigger: string }).trigger])).toEqual([
      ['notification', alice, alice, null, 'notification', 'scanFinished'],
      ['notification', admin, admin, null, 'notification', 'nodeAvailability'],
    ])
    expect(jobs[0]!.params).toEqual({
      trigger: 'scanFinished',
      event: {
        id: 'e1',
        type: 'scan.stateChanged',
        level: 'info',
        message: 'scan running → completed (completed)',
        scanId,
        spaceId: alice,
        groupId: null,
        data: { from: 'running', to: 'completed', reason: 'completed' },
      },
    })
    // Every job gets its own subject, so two deliveries never collide in the one-active-job index.
    expect(jobs[0]!.subject.id).not.toBe(jobs[1]!.subject.id)
  })

  it('notifies every current member of a group subject once, each by their own subscriptions, and no non-member admin', async () => {
    subjects.set(scanId, { spaceId: team, groupId: team })
    expect(await enqueueNotifications([event({})], deps)).toBe(2)
    expect(jobs.map((job) => job.userId)).toEqual([alice, carol])
    expect(jobs[0]!.params).toMatchObject({ event: { spaceId: team, groupId: team } })
    // Recipients follow the subject's current space, not the creator: once the scan moved to Carol, only Carol.
    jobs = []
    subjects.set(scanId, { spaceId: carol, groupId: null })
    expect(await enqueueNotifications([event({})], deps)).toBe(1)
    expect(jobs.map((job) => job.userId)).toEqual([carol])
  })

  it('resolves revision and script-run subjects, and falls back to the event’s space when the subject is gone', async () => {
    subjects.set(revisionId, { spaceId: team, groupId: team })
    const built = event({ _id: 'e5', type: 'revision.ready', scanId: undefined, revisionId, data: { number: 3 } })
    expect(await enqueueNotifications([built], deps)).toBe(2)
    expect(jobs.map((job) => job.userId)).toEqual([alice, dave])
    jobs = []
    subjects.clear()
    expect(await enqueueNotifications([event({ spaceId: team, groupId: team })], deps)).toBe(2)
    expect(jobs.map((job) => job.userId)).toEqual([alice, carol])
    // An event without any space reaches nobody unless its trigger is for admins.
    jobs = []
    expect(await enqueueNotifications([event({ userId: null, spaceId: null })], deps)).toBe(0)
  })

  it('skips disabled channels and recipients without settings', async () => {
    subscriptions.set(alice, { enabled: false, triggers: ['scanFinished'] })
    expect(await enqueueNotifications([event({})], deps)).toBe(0)
    subscriptions.delete(alice)
    expect(await enqueueNotifications([event({})], deps)).toBe(0)
  })

  it('filters in the sink without I/O and only while notifications are on', async () => {
    let on = true
    const sink = notificationEventSink(() => on, deps)
    expect(sink.accept(event({}))).toBe(true)
    expect(sink.accept(event({ type: 'worker.started' }))).toBe(false)
    on = false
    expect(sink.accept(event({}))).toBe(false)
    await sink.consume([event({})])
    expect(jobs).toHaveLength(1)
  })
})

describe('deliverNotification', () => {
  const settings = new FakeCollection<NotificationSettingsDoc>('notificationSettings')
  const scans = new FakeCollection<ScanDoc>('scans')
  const revisions = new FakeCollection<RevisionDoc>('revisions')
  const scriptRuns = new FakeCollection<ScriptRunDoc>('scriptRuns')
  const groups = new FakeCollection<GroupDoc>('groups')
  const publish = vi.fn()
  const roles = new Map<string, 'admin' | 'user'>()
  const params = { trigger: 'scanFinished', event: { id: 'e1', type: 'scan.stateChanged', level: 'info', message: 'done', scanId, data: { to: 'completed' } } }

  function deps(overrides: Partial<DeliveryDeps> = {}): DeliveryDeps {
    return {
      config: { ntfyUrl: 'https://ntfy.example.com', publicUrl: 'https://scantor.example.com' },
      settings: settings.asCollection(),
      scans: scans.asCollection(),
      revisions: revisions.asCollection(),
      scriptRuns: scriptRuns.asCollection(),
      groups: groups.asCollection(),
      userRole: async (userId) => roles.get(userId) ?? null,
      publish,
      now: () => new Date('2026-11-07T10:00:00.000Z'),
      ...overrides,
    }
  }

  function channel(userId: string, overrides: Partial<NonNullable<NotificationSettingsDoc['ntfy']>> = {}) {
    const now = new Date()
    settings.docs.push({
      _id: userId,
      ntfy: {
        enabled: true,
        topic: 'alice-topic',
        tokenEnc: encryptSecret('tk_alice', 'credentials', ntfyTokenAad(userId)),
        triggers: ['scanFinished'],
        lastDelivery: null,
        ...overrides,
      },
      createdAt: now,
      updatedAt: now,
    })
  }

  beforeEach(() => {
    settings.docs.length = 0
    scans.docs.length = 0
    revisions.docs.length = 0
    scriptRuns.docs.length = 0
    groups.docs.length = 0
    publish.mockReset()
    publish.mockResolvedValue({ ok: true, status: 200, message: null, retryable: false })
    roles.clear()
    roles.set(alice, 'user')
    roles.set(admin, 'admin')
    roles.set(carol, 'user')
    scans.docs.push({ _id: scanId, userId: alice, spaceId: alice, groupId: null, name: 'nightly', stats: { succeeded: 5, failed: 1, lost: 0, cancelled: 0 } })
    groups.docs.push({ _id: team, name: 'team-a', memberIds: [alice, carol], deletingAt: null })
  })

  it('publishes to the current channel with the decrypted token and records the outcome', async () => {
    channel(alice)
    const result = await deliverNotification(alice, params, deps())
    expect(result).toEqual({ delivered: true, ok: true, status: 200, message: null, retryable: false })
    expect(publish).toHaveBeenCalledOnce()
    const [target, message] = publish.mock.calls[0]!
    expect(target).toEqual({ server: 'https://ntfy.example.com', topic: 'alice-topic', token: 'tk_alice' })
    expect(message).toMatchObject({
      title: 'Scan "nightly" completed',
      message: '5 succeeded, 1 failed.',
      click: `https://scantor.example.com/scans/${scanId}`,
    })
    expect((settings.docs[0] as unknown as NotificationSettingsDoc).ntfy!.lastDelivery).toEqual({
      at: new Date('2026-11-07T10:00:00.000Z'),
      ok: true,
      status: 200,
      message: null,
    })
  })

  it("skips a subject in another user's personal space, admins included", async () => {
    channel(admin, { triggers: ['scanFinished'] })
    expect(await deliverNotification(admin, params, deps())).toEqual({ delivered: false, skipped: 'the recipient no longer has access to the subject' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('delivers a group subject to a current member with the group name and the scan read for the member', async () => {
    scans.docs[0]!.spaceId = team
    scans.docs[0]!.groupId = team
    channel(carol)
    expect(await deliverNotification(carol, params, deps())).toMatchObject({ delivered: true })
    expect(publish.mock.calls[0]![1]).toMatchObject({ title: 'team-a: Scan "nightly" completed', message: '5 succeeded, 1 failed.' })
  })

  it('re-checks access at delivery: a member removed, a group being deleted, a subject moved away', async () => {
    scans.docs[0]!.spaceId = team
    scans.docs[0]!.groupId = team
    channel(carol)
    groups.docs[0]!.memberIds = [alice]
    expect(await deliverNotification(carol, params, deps())).toMatchObject({ skipped: 'the recipient no longer has access to the subject' })
    groups.docs[0]!.memberIds = [alice, carol]
    groups.docs[0]!.deletingAt = new Date()
    expect(await deliverNotification(carol, params, deps())).toMatchObject({ skipped: 'the recipient no longer has access to the subject' })
    groups.docs[0]!.deletingAt = null
    scans.docs[0]!.spaceId = alice
    scans.docs[0]!.groupId = null
    expect(await deliverNotification(carol, params, deps())).toMatchObject({ skipped: 'the recipient no longer has access to the subject' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('checks the recorded space when the subject is gone, and passes old jobs without one', async () => {
    scans.docs.length = 0
    channel(carol)
    const recorded = { ...params, event: { ...params.event, spaceId: team, groupId: team } }
    expect(await deliverNotification(carol, recorded, deps())).toMatchObject({ delivered: true })
    expect(publish.mock.calls[0]![1]).toMatchObject({ title: 'team-a: Scan 5e1f0c2d completed' })
    const personal = { ...params, event: { ...params.event, spaceId: alice, groupId: null } }
    expect(await deliverNotification(carol, personal, deps())).toMatchObject({ skipped: 'the recipient no longer has access to the subject' })
    expect(await deliverNotification(carol, params, deps())).toMatchObject({ delivered: true })
  })

  it('resolves the space of revision and script-run subjects', async () => {
    revisions.docs.push({ _id: revisionId, spaceId: team, groupId: team })
    channel(carol, { triggers: ['revisionBuilt'] })
    const built = {
      trigger: 'revisionBuilt',
      event: { id: 'e5', type: 'revision.ready', level: 'info', message: 'ready', revisionId, taskId: 't1', data: { number: 3 } },
    }
    expect(await deliverNotification(carol, built, deps())).toMatchObject({ delivered: true })
    expect(publish.mock.calls[0]![1]).toMatchObject({ title: 'team-a: Revision ready' })
    scriptRuns.docs.push({ _id: 'run-1', spaceId: alice, groupId: null })
    settings.docs.length = 0
    channel(carol, { triggers: ['scriptRunCompleted'] })
    const run = { trigger: 'scriptRunCompleted', event: { id: 'e6', type: 'scriptRun.completed', level: 'info', message: 'done', scriptRunId: 'run-1' } }
    expect(await deliverNotification(carol, run, deps())).toMatchObject({ skipped: 'the recipient no longer has access to the subject' })
  })

  it('skips what changed since the event: disabled channels, unsubscribed triggers, lost admin power, the feature off', async () => {
    channel(alice, { enabled: false })
    expect(await deliverNotification(alice, params, deps())).toMatchObject({ delivered: false, skipped: expect.any(String) })
    settings.docs.length = 0
    channel(alice, { triggers: ['revisionBuilt'] })
    expect(await deliverNotification(alice, params, deps())).toMatchObject({ skipped: expect.any(String) })
    settings.docs.length = 0
    channel(alice, { triggers: ['nodeAvailability'] })
    const nodeParams = { trigger: 'nodeAvailability', event: { id: 'e4', type: 'node.offline', level: 'warning', message: 'offline', nodeId: 'n1' } }
    expect(await deliverNotification(alice, nodeParams, deps())).toMatchObject({ skipped: 'the trigger is for admins only' })
    expect(await deliverNotification(alice, params, deps({ config: { ntfyUrl: null, publicUrl: 'https://scantor.example.com' } }))).toMatchObject({
      skipped: expect.any(String),
    })
    expect(await deliverNotification(admin, params, deps())).toMatchObject({ skipped: expect.any(String) })
    roles.delete(alice)
    settings.docs.length = 0
    channel(alice)
    expect(await deliverNotification(alice, params, deps())).toMatchObject({ skipped: 'the user no longer exists' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('records a rejection and an undecryptable token', async () => {
    channel(alice)
    publish.mockResolvedValue({ ok: false, status: 403, message: 'the ntfy server answered 403: forbidden', retryable: false })
    expect(await deliverNotification(alice, params, deps())).toMatchObject({ delivered: false, status: 403, retryable: false })
    expect((settings.docs[0] as unknown as NotificationSettingsDoc).ntfy!.lastDelivery).toMatchObject({ ok: false, status: 403 })

    settings.docs.length = 0
    channel(alice, { tokenEnc: encryptSecret('tk_alice', 'credentials', ntfyTokenAad(admin)) })
    publish.mockClear()
    expect(await deliverNotification(alice, params, deps())).toMatchObject({
      delivered: false,
      retryable: false,
      message: 'the stored access token cannot be decrypted; save it again',
    })
    expect(publish).not.toHaveBeenCalled()
  })

  it('fails jobs with broken params at once', async () => {
    await expect(deliverNotification(alice, { trigger: 'nope', event: {} }, deps())).rejects.toBeInstanceOf(FatalJobError)
  })
})

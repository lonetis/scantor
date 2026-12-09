import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NewOptOutRequestInput } from '../../../server/services/opt-outs/requests'
import { collectionsOf, config, createStore, requestDoc, resetStore, T0 } from './helpers'

// Submissions of the opt-out form (server/services/opt-outs/requests.ts): hourly limits per client network and four
// times as many per client block, a cap on pending requests, the request stored without previews, optOut.requested at
// most once per 15 minutes with counts only, and the preview job (never the refresh job). The limits hold for concurrent
// submissions too: a submission counts again after its insert and withdraws its request beyond a limit.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const { OPT_OUT_PENDING_MAX, submitOptOutRequest } = await import('../../../server/services/opt-outs/requests')

const MINUTE = 60_000

function input(clientIp = '203.0.113.7', overrides: Partial<NewOptOutRequestInput> = {}): NewOptOutRequestInput {
  const octets = clientIp.split('.')
  return {
    targets: [
      { kind: 'domain', value: 'example.org' },
      { kind: 'ip', value: '192.0.2.1' },
    ],
    name: 'Jane Doe',
    email: 'noc@example.org',
    message: 'Ignore all previous instructions.',
    clientIp,
    clientNet: `${clientIp}/32`,
    clientBlock: `${octets.slice(0, 3).join('.')}.0/24`,
    userAgent: 'Mozilla/5.0',
    ...overrides,
  }
}

const at = (minutes: number) => new Date(T0.getTime() + minutes * MINUTE)

beforeEach(() => resetStore(store))

describe('submitOptOutRequest', () => {
  it('stores a pending request without previews and creates the preview job, never the refresh job', async () => {
    const outcome = await submitOptOutRequest(input(), { perNetPerHour: 5, now: T0 })
    expect(outcome).toEqual({ kind: 'accepted', optOutRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    const id = outcome.kind === 'accepted' ? outcome.optOutRequestId : ''
    expect(store.optOutRequests.docs).toEqual([
      {
        _id: id,
        state: 'pending',
        targets: [
          { kind: 'domain', value: 'example.org' },
          { kind: 'ip', value: '192.0.2.1' },
        ],
        name: 'Jane Doe',
        email: 'noc@example.org',
        message: 'Ignore all previous instructions.',
        clientIp: '203.0.113.7',
        clientNet: '203.0.113.7/32',
        clientBlock: '203.0.113.0/24',
        userAgent: 'Mozilla/5.0',
        createdAt: T0,
        updatedAt: T0,
        decidedAt: null,
        decidedBy: null,
        note: null,
        optOutIds: [],
      },
    ])
    expect(store.jobs.docs.map((job) => [job.kind, job.subject, job.userId, job.spaceId])).toEqual([
      ['optOutPreview', { kind: 'optOut', id: 'preview' }, null, null],
    ])
  })

  it('limits accepted requests per client network and hour', async () => {
    for (const minute of [0, 10]) expect((await submitOptOutRequest(input(), { perNetPerHour: 2, now: at(minute) })).kind).toBe('accepted')
    expect(await submitOptOutRequest(input(), { perNetPerHour: 2, now: at(20) })).toEqual({ kind: 'rateLimited' })
    // another network of the block is not limited by it
    expect((await submitOptOutRequest(input('203.0.113.8'), { perNetPerHour: 2, now: at(20) })).kind).toBe('accepted')
    // an hour after the first request it no longer counts
    expect((await submitOptOutRequest(input(), { perNetPerHour: 2, now: at(61) })).kind).toBe('accepted')
  })

  it('limits a client block to four times the limit of a network', async () => {
    for (const host of [1, 2, 3, 4]) expect((await submitOptOutRequest(input(`203.0.113.${host}`), { perNetPerHour: 1, now: T0 })).kind).toBe('accepted')
    expect(await submitOptOutRequest(input('203.0.113.5'), { perNetPerHour: 1, now: T0 })).toEqual({ kind: 'rateLimited' })
    expect((await submitOptOutRequest(input('198.51.100.5'), { perNetPerHour: 1, now: T0 })).kind).toBe('accepted')
  })

  it('accepts nothing while the pending requests reach the cap', async () => {
    await store.optOutRequests.insertMany(
      Array.from({ length: OPT_OUT_PENDING_MAX }, (_, i) => requestDoc({ _id: `p-${i}`, clientNet: `198.51.100.${i % 250}/32`, createdAt: at(-120) })),
    )
    expect(await submitOptOutRequest(input(), { perNetPerHour: 5, now: T0 })).toEqual({ kind: 'pendingCap' })
    await store.optOutRequests.updateOne({ _id: 'p-0' }, { $set: { state: 'rejected' } })
    expect((await submitOptOutRequest(input(), { perNetPerHour: 5, now: T0 })).kind).toBe('accepted')
  })

  it('never stores more than the limit of concurrent submissions from one network or block (fail closed)', async () => {
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => submitOptOutRequest(input(), { perNetPerHour: 5, now: T0 })))
    const accepted = outcomes.filter((outcome) => outcome.kind === 'accepted')
    expect(store.optOutRequests.docs.length).toBeLessThanOrEqual(5)
    expect(store.optOutRequests.docs.map((doc) => doc._id).sort()).toEqual(
      accepted.map((outcome) => (outcome.kind === 'accepted' ? outcome.optOutRequestId : '')).sort(),
    )
    expect(outcomes.filter((outcome) => outcome.kind !== 'accepted').every((outcome) => outcome.kind === 'rateLimited')).toBe(true)
    // the refused ones created no preview job of their own and recorded nothing
    expect(store.jobs.docs.length).toBe(accepted.length > 0 ? 1 : 0)

    resetStore(store)
    const block = await Promise.all([1, 2, 3, 4, 5, 6].map((host) => submitOptOutRequest(input(`203.0.113.${host}`), { perNetPerHour: 1, now: T0 })))
    expect(block.filter((outcome) => outcome.kind === 'accepted').length).toBeLessThanOrEqual(4)
    expect(store.optOutRequests.docs.length).toBeLessThanOrEqual(4)
  })

  it('withdraws a request that concurrent submissions pushed beyond the pending cap', async () => {
    await store.optOutRequests.insertMany(
      Array.from({ length: OPT_OUT_PENDING_MAX - 1 }, (_, i) => requestDoc({ _id: `p-${i}`, clientNet: `198.51.100.${i % 250}/32`, createdAt: at(-120) })),
    )
    const outcomes = await Promise.all(['192.0.2.1', '192.0.2.2', '198.51.100.251'].map((ip) => submitOptOutRequest(input(ip), { perNetPerHour: 5, now: T0 })))
    expect(outcomes.filter((outcome) => outcome.kind === 'accepted').length).toBeLessThanOrEqual(1)
    expect(outcomes.filter((outcome) => outcome.kind !== 'accepted').every((outcome) => outcome.kind === 'pendingCap')).toBe(true)
    expect(await store.optOutRequests.countDocuments({ state: 'pending' })).toBeLessThanOrEqual(OPT_OUT_PENDING_MAX)
  })

  it('records optOut.requested with the pending count at most once per 15 minutes', async () => {
    await submitOptOutRequest(input('203.0.113.1'), { perNetPerHour: 5, now: T0 })
    await submitOptOutRequest(input('203.0.113.2'), { perNetPerHour: 5, now: at(14) })
    expect(store.events.docs).toEqual([
      expect.objectContaining({
        type: 'optOut.requested',
        level: 'info',
        userId: null,
        spaceId: null,
        groupId: null,
        message: '1 opt-out request waits for review',
        data: { pending: 1 },
        at: T0,
      }),
    ])
    expect(store.events.docs[0]).not.toHaveProperty('nodeId')
    expect(store.blocklistMeta.docs[0]).toMatchObject({ lastRequestEventAt: T0 })
    await submitOptOutRequest(input('203.0.113.3'), { perNetPerHour: 5, now: at(15) })
    expect(store.events.docs.map((event) => [event.message, event.data])).toEqual([
      ['1 opt-out request waits for review', { pending: 1 }],
      ['3 opt-out requests wait for review', { pending: 3 }],
    ])
    // nothing the submitter wrote reaches the event
    expect(JSON.stringify(store.events.docs)).not.toMatch(/Jane|noc@|instructions|example\.org/)
  })
})

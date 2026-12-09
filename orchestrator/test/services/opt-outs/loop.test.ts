import { beforeEach, describe, expect, it, vi } from 'vitest'
import { blocklistDoc, collectionsOf, config, createStore, optOutDoc, preview, requestDoc, resetStore, resolution } from './helpers'

// The opt-out refresh loop (server/services/opt-outs/loop.ts): every tick creates the refresh job when the daily full
// refresh is due (no blocklist yet, never refreshed, older than 24 h), when opt-outs changed since the last compile or
// are unresolved, or failed more than an hour ago; and the preview job while a pending request has a target without
// preview. Both jobs are singletons.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const { decideRefresh, optOutLoopTick, previewNeeded } = await import('../../../server/services/opt-outs/loop')

const NOW = new Date('2026-10-22T12:00:00.000Z')
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000)

beforeEach(() => resetStore(store))

describe('decideRefresh', () => {
  it('asks for a full refresh without a blocklist, before the first one and once a day', async () => {
    expect(await decideRefresh(NOW)).toEqual({ full: true })
    await store.blocklistMeta.insertOne(blocklistDoc({ refreshedAt: null, entriesRev: 0, compiledEntriesRev: 0 }))
    expect(await decideRefresh(NOW)).toEqual({ full: true })
    await store.blocklistMeta.updateOne({ _id: 'optOutBlocklist' }, { $set: { refreshedAt: hoursAgo(24) } })
    expect(await decideRefresh(NOW)).toEqual({ full: true })
    await store.blocklistMeta.updateOne({ _id: 'optOutBlocklist' }, { $set: { refreshedAt: hoursAgo(23) } })
    expect(await decideRefresh(NOW)).toBeNull()
  })

  it('asks for a partial refresh when opt-outs changed, are pending or failed more than an hour ago', async () => {
    await store.blocklistMeta.insertOne(blocklistDoc({ refreshedAt: hoursAgo(1), entriesRev: 4, compiledEntriesRev: 3 }))
    expect(await decideRefresh(NOW)).toEqual({ full: false })
    await store.blocklistMeta.updateOne({ _id: 'optOutBlocklist' }, { $set: { compiledEntriesRev: 4 } })
    expect(await decideRefresh(NOW)).toBeNull()

    await store.optOuts.insertOne(optOutDoc({ kind: 'domain', value: 'failed.example', resolution: resolution({ state: 'failed', at: hoursAgo(0.5) }) }))
    expect(await decideRefresh(NOW)).toBeNull()
    await store.optOuts.updateOne({ value: 'failed.example' }, { $set: { 'resolution.at': hoursAgo(1.5) } })
    expect(await decideRefresh(NOW)).toEqual({ full: false })
    store.optOuts.docs.splice(0)
    await store.optOuts.insertOne(optOutDoc({ kind: 'asn', value: 'AS64500', resolution: resolution({ state: 'pending', at: null }) }))
    expect(await decideRefresh(NOW)).toEqual({ full: false })
  })
})

describe('optOutLoopTick', () => {
  it('creates each due job once and the preview job while a pending request lacks previews', async () => {
    await store.optOutRequests.insertOne(requestDoc())
    await store.optOutRequests.insertOne(requestDoc({ _id: 'done', state: 'rejected', targets: [{ kind: 'domain', value: 'a.example' }] }))
    expect(await previewNeeded()).toBe(true)
    await optOutLoopTick(NOW)
    await optOutLoopTick(NOW)
    expect(store.jobs.docs.map((job) => [job.kind, job.params])).toEqual([
      ['optOutRefresh', { full: true }],
      ['optOutPreview', {}],
    ])

    resetStore(store)
    await store.blocklistMeta.insertOne(blocklistDoc({ refreshedAt: hoursAgo(1), entriesRev: 0, compiledEntriesRev: 0 }))
    await store.optOutRequests.insertOne(requestDoc({ targets: [{ kind: 'domain', value: 'example.org', preview: preview() }] }))
    expect(await previewNeeded()).toBe(false)
    await optOutLoopTick(NOW)
    expect(store.jobs.docs).toEqual([])
  })
})

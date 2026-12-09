import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDoc, NodeDoc, NodeOptOutDoc } from '../../../server/types/documents'
import { blocklistDoc, collectionsOf, config, createStore, EMPTY_SHA, requestDoc, resetStore, T0 } from './helpers'

// Enforcement (docs/nodes.md §9.4): the descriptor of the assignments (null while the blocklist is empty), the
// revision placement waits for in strict mode, the per-node verdict whatever the mode (a stale report still enforces
// its revision), the test-run gate on the built-in node's scantor-egress (only a current report of an online node
// counts), and the blocklist status of the admins.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const { builtInOptOutGate, nodeEnforcesOptOut, optOutGateMessage, requiredRevisionFor } = await import('../../../server/services/opt-outs/gate')
const { getBlocklistStatus, nodeOptOutList, optOutDescriptor } = await import('../../../server/services/opt-outs/blocklist')

const strict = { optOutEnforcement: 'strict' as const, nodeOfflineAfterMs: 60_000 }
const bestEffort = { optOutEnforcement: 'bestEffort' as const, nodeOfflineAfterMs: 60_000 }

function report(state: NodeOptOutDoc['state'], revision: number | null, overrides: Partial<NodeOptOutDoc> = {}): NodeOptOutDoc {
  return { state, revision, sha256: null, v4: 1, v6: 0, domains: 0, error: null, networks: ['scantor-egress', 'scantor-sandbox'], since: T0, ...overrides }
}

function node(name: string, overrides: Partial<NodeDoc> & { optOut?: NodeOptOutDoc | null } = {}): NodeDoc {
  const { optOut, ...rest } = overrides
  return {
    _id: `node-${name}`,
    name,
    builtIn: false,
    state: 'online',
    lastSeenAt: new Date(),
    info: { ...(optOut !== undefined ? { optOut } : {}), resolver: null },
    ...rest,
  } as unknown as NodeDoc
}

beforeEach(() => resetStore(store))

describe('requiredRevisionFor and nodeEnforcesOptOut', () => {
  it('gates only in strict mode with a required revision', () => {
    const descriptor = { revision: 7, requiredRevision: 6, sha256: EMPTY_SHA, enforcement: 'strict' as const }
    expect(requiredRevisionFor(strict, descriptor)).toBe(6)
    expect(requiredRevisionFor(bestEffort, descriptor)).toBeNull()
    expect(requiredRevisionFor(strict, null)).toBeNull()
    expect(requiredRevisionFor(strict, { ...descriptor, requiredRevision: null })).toBeNull()
  })

  it('enforces with an applied table at or above the required revision, also while a newer list is stale', () => {
    expect(nodeEnforcesOptOut(null, null)).toBe(true)
    expect(nodeEnforcesOptOut(undefined, 6)).toBe(false)
    expect(nodeEnforcesOptOut(report('applied', 6), 6)).toBe(true)
    expect(nodeEnforcesOptOut(report('applied', 7), 6)).toBe(true)
    expect(nodeEnforcesOptOut(report('applied', 5), 6)).toBe(false)
    expect(nodeEnforcesOptOut(report('applied', null), 6)).toBe(false)
    expect(nodeEnforcesOptOut(report('failed', 9), 6)).toBe(false)
    expect(nodeEnforcesOptOut(report('disabled', null), 6)).toBe(false)
    expect(nodeEnforcesOptOut(report('applied', 6, { error: 'fetchFailed' }), 6)).toBe(true)
  })
})

describe('optOutDescriptor and nodeOptOutList', () => {
  it('describe the compiled list; null while it is empty or was never compiled', async () => {
    expect(await optOutDescriptor(strict)).toBeNull()
    expect(await nodeOptOutList()).toEqual({ revision: 0, sha256: EMPTY_SHA, v4: [], v6: [], domains: [] })
    await store.blocklistMeta.insertOne(blocklistDoc({ revision: 3, sha256: EMPTY_SHA }))
    expect(await optOutDescriptor(strict)).toBeNull()
    store.blocklistMeta.docs.splice(0)
    await store.blocklistMeta.insertOne(
      blocklistDoc({
        revision: 7,
        requiredRevision: null,
        sha256: 'a'.repeat(64),
        domains: ['example.org'],
        counts: { optOuts: 1, v4: 0, v6: 0, domains: 1, ipv4Addresses: 0, excluded: 0 },
      }),
    )
    expect(await optOutDescriptor(bestEffort)).toEqual({ revision: 7, requiredRevision: null, sha256: 'a'.repeat(64), enforcement: 'bestEffort' })
    expect(await nodeOptOutList()).toEqual({ revision: 7, sha256: 'a'.repeat(64), v4: [], v6: [], domains: ['example.org'] })
  })
})

async function compiledList(requiredRevision: number | null, revision = 7): Promise<void> {
  await store.blocklistMeta.insertOne(
    blocklistDoc({
      revision,
      requiredRevision,
      sha256: 'b'.repeat(64),
      v4: ['192.0.2.0/24'],
      counts: { optOuts: 1, v4: 1, v6: 0, domains: 0, ipv4Addresses: 256, excluded: 0 },
    }),
  )
}

describe('builtInOptOutGate', () => {
  it('passes in bestEffort mode and while nothing is required', async () => {
    await store.nodes.insertOne(node('builtin', { builtIn: true, optOut: report('failed', null) }))
    expect(await builtInOptOutGate(strict)).toEqual({ ok: true })
    await compiledList(6)
    expect(await builtInOptOutGate(bestEffort)).toEqual({ ok: true })
  })

  it('waits for the built-in node to enforce the required revision on scantor-egress', async () => {
    await compiledList(6)
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'there is no built-in node' })
    await store.nodes.insertOne(node('builtin', { builtIn: true }))
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'its daemon does not report opt-out enforcement' })
    await store.nodes.updateOne({ builtIn: true }, { $set: { 'info.optOut': report('failed', 5, { error: 'noNft' }) } })
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'its opt-out table is failed: noNft' })
    await store.nodes.updateOne({ builtIn: true }, { $set: { 'info.optOut': report('applied', 5) } })
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'it enforces revision 5, revision 6 is required' })
    await store.nodes.updateOne({ builtIn: true }, { $set: { 'info.optOut': report('applied', 6, { networks: ['scantor-sandbox'] }) } })
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'its opt-out table does not cover scantor-egress' })
    await store.nodes.updateOne({ builtIn: true }, { $set: { 'info.optOut': report('applied', 7, { error: 'fetchFailed' }) } })
    expect(await builtInOptOutGate(strict)).toEqual({ ok: true })
    expect(optOutGateMessage('it enforces revision 5, revision 6 is required')).toBe(
      'the opt-out list is not enforced on the built-in node (it enforces revision 5, revision 6 is required); test runs wait for it in strict mode',
    )
  })

  it('trusts only a current report: the node is online and its daemon reported recently, since this process started', async () => {
    await compiledList(6)
    // a stopped or crashed daemon leaves its last applied report behind, while its table may be gone
    await store.nodes.insertOne(node('builtin', { builtIn: true, state: 'offline', optOut: report('applied', 7) }))
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'it is offline' })
    await store.nodes.updateOne({ builtIn: true }, { $set: { state: 'online', lastSeenAt: new Date(Date.now() - 61_000) } })
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'its daemon has not reported recently' })
    // a report of the previous boot (the master rebooted within SCANTOR_NODE_OFFLINE_AFTER)
    const loadedAt = Date.now()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(loadedAt + 30_000)
      vi.resetModules()
      const fresh = await import('../../../server/services/opt-outs/gate')
      await store.nodes.updateOne({ builtIn: true }, { $set: { lastSeenAt: new Date(loadedAt + 20_000) } })
      expect(await fresh.builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'its daemon has not reported recently' })
      await store.nodes.updateOne({ builtIn: true }, { $set: { lastSeenAt: new Date(loadedAt + 30_000) } })
      expect(await fresh.builtInOptOutGate(strict)).toEqual({ ok: true })
    } finally {
      vi.useRealTimers()
    }
    await store.nodes.updateOne({ builtIn: true }, { $set: { lastSeenAt: null } })
    expect(await builtInOptOutGate(strict)).toEqual({ ok: false, detail: 'its daemon has not reported recently' })
  })
})

describe('getBlocklistStatus', () => {
  it('reports the list, the mode, the gating, the pending requests, the refresh job and every node by name', async () => {
    await compiledList(6)
    await store.optOutRequests.insertMany([requestDoc(), requestDoc({ _id: 'r2', state: 'rejected' })])
    await store.jobs.insertOne({
      _id: 'job-1',
      kind: 'optOutRefresh',
      subject: { kind: 'optOut', id: 'refresh' },
      state: 'running',
      active: true,
    } as unknown as JobDoc)
    await store.nodes.insertMany([
      node('remote-2', { optOut: report('failed', 5, { error: 'nftFailed' }) }),
      node('builtin', {
        builtIn: true,
        optOut: report('applied', 7),
        info: { optOut: report('applied', 7), resolver: { stats: { optOutDomains: 3 } } } as never,
      }),
      node('old-daemon'),
      node('revoked', { state: 'revoked', optOut: report('applied', 7) }),
      node('remote-1', { optOut: report('applied', 6) }),
    ])
    const status = await getBlocklistStatus(strict)
    expect(status).toMatchObject({
      revision: 7,
      requiredRevision: 6,
      sha256: 'b'.repeat(64),
      enforcement: 'strict',
      gating: true,
      empty: false,
      counts: { optOuts: 1, v4: 1, v6: 0, domains: 0, ipv4Addresses: 256, excluded: 0 },
      pendingRequests: 1,
      refresh: { id: 'job-1', kind: 'optOutRefresh', state: 'running' },
      error: null,
    })
    expect(status).not.toHaveProperty('prefixes')
    expect(status.nodes.map((entry) => [entry.name, entry.enforcing, entry.current, entry.optOut?.state ?? null, entry.dnsDomains])).toEqual([
      ['builtin', true, true, 'applied', 3],
      ['old-daemon', false, false, null, null],
      ['remote-1', true, false, 'applied', null],
      ['remote-2', false, false, 'failed', null],
    ])
    expect(status.nodes[0]!.optOut).toEqual({ ...report('applied', 7), since: T0.toISOString() })
    expect((await getBlocklistStatus(strict, { prefixes: true })).prefixes).toEqual({ v4: ['192.0.2.0/24'], v6: [], domains: [] })
  })

  it('keeps the per-node verdict in bestEffort mode, where nothing gates', async () => {
    await compiledList(6)
    await store.nodes.insertOne(node('remote-2', { optOut: report('failed', 5) }))
    const status = await getBlocklistStatus(bestEffort)
    expect(status).toMatchObject({ enforcement: 'bestEffort', gating: false })
    expect(status.nodes[0]).toMatchObject({ name: 'remote-2', enforcing: false })
  })

  it('reads a missing blocklist as the empty one before the first compile', async () => {
    expect(await getBlocklistStatus(strict)).toMatchObject({
      revision: 0,
      requiredRevision: null,
      sha256: EMPTY_SHA,
      gating: false,
      empty: true,
      counts: { optOuts: 0, v4: 0, v6: 0, domains: 0, ipv4Addresses: 0, excluded: 0 },
      compiledAt: null,
      refreshedAt: null,
      refresh: null,
      nodes: [],
    })
  })
})

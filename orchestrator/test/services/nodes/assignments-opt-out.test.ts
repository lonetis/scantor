import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeDoc, OptOutBlocklistDoc, WorkerDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'
import { NODE_ID, nodeDoc, T0 } from './helpers'

// The opt-out descriptor of the assignments (docs/api.md §7.2, docs/nodes.md §9.4): always present, null while the
// blocklist is empty or was never compiled, read fresh on every poll; and the wake of every node that is not revoked
// when a new blocklist revision was compiled.

const nodes = new FakeCollection<NodeDoc>('nodes')
const workers = new FakeCollection<WorkerDoc>('workers')
const blocklistMeta = new FakeCollection<OptOutBlocklistDoc>('meta')
vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({ nodes: nodes.asCollection(), workers: workers.asCollection(), blocklistMeta: blocklistMeta.asCollection() }),
}))

const { buildNodeAssignments, notifyAllAssignmentsChanged, waitForAssignments } = await import('../../../server/services/nodes/assignments')

const config = {
  internalUrl: 'http://orchestrator:3000',
  publicUrl: 'https://scantor.example.com',
  amqpInternalUrl: 'amqp://rabbitmq:5672',
  amqpPublicUrl: 'amqps://amqp.scantor.example.com:443',
  registryPort: 5000,
  registryPublicHost: 'registry.example.com',
  workerCapAdd: [],
  optOutEnforcement: 'strict' as 'strict' | 'bestEffort',
}

function blocklist(overrides: Partial<OptOutBlocklistDoc>): OptOutBlocklistDoc {
  return {
    _id: 'optOutBlocklist',
    revision: 7,
    requiredRevision: 6,
    sha256: '952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d',
    v4: ['192.0.2.0/24', '198.51.100.7/32'],
    v6: ['2001:db8::/32'],
    domains: ['example.org'],
    counts: { optOuts: 4, v4: 2, v6: 1, domains: 1, ipv4Addresses: 257, excluded: 0 },
    compiledAt: T0,
    refreshedAt: T0,
    entriesRev: 3,
    compiledEntriesRev: 3,
    error: null,
    lastRequestEventAt: null,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  }
}

beforeEach(() => {
  for (const collection of [nodes, workers, blocklistMeta]) collection.docs.splice(0)
})

describe('the optOut descriptor of the assignments', () => {
  it('is null while the blocklist was never compiled or is empty', async () => {
    expect((await buildNodeAssignments(nodeDoc(), config, T0)).optOut).toBeNull()
    await blocklistMeta.insertOne(
      blocklist({
        revision: 9,
        requiredRevision: null,
        v4: [],
        v6: [],
        domains: [],
        counts: { optOuts: 0, v4: 0, v6: 0, domains: 0, ipv4Addresses: 0, excluded: 0 },
      }),
    )
    const response = await buildNodeAssignments(nodeDoc(), config, T0)
    expect(response).toHaveProperty('optOut', null)
  })

  it('names the revision, the required revision, the sha256 and the enforcement mode, read fresh', async () => {
    await blocklistMeta.insertOne(blocklist({}))
    expect((await buildNodeAssignments(nodeDoc(), config, T0)).optOut).toEqual({
      revision: 7,
      requiredRevision: 6,
      sha256: '952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d',
      enforcement: 'strict',
    })
    await blocklistMeta.updateOne({ _id: 'optOutBlocklist' }, { $set: { revision: 8, requiredRevision: null } })
    expect((await buildNodeAssignments(nodeDoc(), { ...config, optOutEnforcement: 'bestEffort' }, T0)).optOut).toMatchObject({
      revision: 8,
      requiredRevision: null,
      enforcement: 'bestEffort',
    })
  })
})

describe('notifyAllAssignmentsChanged', () => {
  it('bumps the assignments revision of every node that is not revoked', async () => {
    await nodes.insertMany([
      nodeDoc({ _id: NODE_ID, assignmentsRev: 4 }),
      nodeDoc({ _id: 'node-2', name: 'remote-2', assignmentsRev: 0 }),
      nodeDoc({ _id: 'node-3', name: 'gone', state: 'revoked', assignmentsRev: 2 }),
    ])
    await notifyAllAssignmentsChanged()
    expect(nodes.docs.map((node) => [node._id, node.assignmentsRev])).toEqual([
      [NODE_ID, 5],
      ['node-2', 1],
      ['node-3', 2],
    ])
    expect(nodes.docs[0]!.updatedAt).not.toEqual(T0)
    // without nodes it does nothing
    nodes.docs.splice(0)
    await expect(notifyAllAssignmentsChanged()).resolves.toBeUndefined()
  })

  it('wakes the waiting long-polls at once', async () => {
    await nodes.insertOne(nodeDoc({ _id: NODE_ID, assignmentsRev: 4 }))
    const started = Date.now()
    // Without a change stream (the fake store has none) a wait re-reads the revision only every second.
    const waiting = waitForAssignments(NODE_ID, { rev: 4, waitMs: 5000, signal: new AbortController().signal })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await notifyAllAssignmentsChanged()
    expect((await waiting)?.assignmentsRev).toBe(5)
    expect(Date.now() - started).toBeLessThan(900)
  })
})

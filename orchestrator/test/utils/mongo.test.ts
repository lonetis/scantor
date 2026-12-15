import { describe, expect, it, vi } from 'vitest'
import type { Db, MongoClient } from 'mongodb'
import {
  collectionsOf,
  DROP_WHEN_UNDEFINED,
  ensureIndexes,
  ensureReadOnlyUsers,
  indexDefinitions,
  QUERY_USER,
  runMigrations,
  SCHEMA_VERSION,
  SPACE_COLLECTIONS,
  spacesMigration,
} from '../../server/utils/mongo'
import { useLogger } from '../../server/utils/logger'
import { FakeCollection } from '../helpers/fake-collection'

// Indexes of docs/data-model.md §4, the idempotent ensure logic and the schema migrations (§2.3).

const INDEX_CONFIG = { eventsTtlDays: 30, optOutRequestRetentionDays: 90, nodeMetricsRetentionMs: 86_400_000 }

describe('indexDefinitions', () => {
  const definitions = indexDefinitions(INDEX_CONFIG)
  const keys = (collection: string) => definitions.filter((d) => d.collection === collection).map((d) => ({ key: d.key, options: d.options ?? {} }))

  it('declares the unique and TTL indexes of the data model', () => {
    expect(keys('tasks')).toContainEqual({ key: { spaceId: 1, name: 1 }, options: { unique: true } })
    expect(keys('revisions')).toContainEqual({ key: { taskId: 1, number: 1 }, options: { unique: true } })
    expect(keys('analyses')).toContainEqual({ key: { scanId: 1, seq: 1 }, options: { unique: true } })
    expect(keys('testRunAnalyses')).toContainEqual({ key: { testRunId: 1, seq: 1 }, options: { unique: true } })
    expect(keys('scans')).toContainEqual({ key: { purgeAfter: 1 }, options: { expireAfterSeconds: 0 } })
    expect(keys('events')).toContainEqual({ key: { at: 1 }, options: { expireAfterSeconds: 30 * 86_400 } })
    expect(keys('jobs')).toContainEqual({ key: { kind: 1, 'subject.id': 1 }, options: { unique: true, partialFilterExpression: { active: true } } })
    expect(keys('nodes')).toContainEqual({
      key: { tokenHash: 1 },
      options: { unique: true, partialFilterExpression: { tokenHash: { $type: 'string' } } },
    })
    expect(keys('nodes')).toContainEqual({ key: { builtIn: 1 }, options: { unique: true, partialFilterExpression: { builtIn: true } } })
    expect(keys('uploads')).toContainEqual({ key: { spaceId: 1, sha256: 1 }, options: { unique: true } })
    expect(keys('credentials')).toContainEqual({ key: { spaceId: 1, name: 1 }, options: { unique: true } })
    expect(keys('scripts')).toContainEqual({ key: { spaceId: 1, name: 1 }, options: { unique: true } })
    expect(keys('groups')).toContainEqual({ key: { name: 1 }, options: { unique: true } })
    expect(keys('scriptRunLogs')).toContainEqual({ key: { scriptRunId: 1, chunk: 1 }, options: { unique: true } })
  })

  it('keeps one bundle per revision and expires bundles by TTL', () => {
    expect(keys('bundles')).toEqual([
      { key: { revisionId: 1 }, options: { unique: true } },
      { key: { taskId: 1 }, options: {} },
      { key: { spaceId: 1, createdAt: -1 }, options: {} },
      { key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } },
    ])
  })

  it('keys names, lists and purges on the space, never on the creator (data-model §2.3)', () => {
    const userKeyed = definitions.filter((d) => 'userId' in d.key)
    expect(userKeyed).toEqual([])
    for (const collection of ['tasks', 'scripts', 'scans', 'exports', 'uploads', 'scriptRuns', 'testRuns', 'jobs']) {
      expect(keys(collection), collection).toContainEqual({ key: { spaceId: 1, createdAt: -1, _id: -1 }, options: {} })
    }
    expect(keys('workers')).toContainEqual({ key: { spaceId: 1, state: 1 }, options: {} })
    expect(keys('events')).toContainEqual({ key: { spaceId: 1, at: -1 }, options: {} })
  })

  it('indexes the move marker of tasks and scripts partially, for the usage count of deleteGroup and the GC', () => {
    for (const field of ['moving.from.spaceId', 'moving.at']) {
      const moving = { key: { [field]: 1 }, options: { partialFilterExpression: { [field]: { $exists: true } } } }
      expect(keys('tasks'), field).toContainEqual(moving)
      expect(keys('scripts'), field).toContainEqual(moving)
    }
  })

  it('indexes the nodes of the scans’ node allocations (multikey), for the cascade of deleteNode', () => {
    expect(keys('scans')).toContainEqual({ key: { 'nodeAllocations.nodeId': 1 }, options: {} })
  })

  it('indexes groups by unique name, by member (the per-request membership lookup) and for the list', () => {
    expect(keys('groups')).toEqual([
      { key: { name: 1 }, options: { unique: true } },
      { key: { memberIds: 1 }, options: {} },
      { key: { createdAt: -1, _id: -1 }, options: {} },
    ])
  })

  it('indexes script runs for their lists, scan deletion, the GC and the retention sweep, without a TTL', () => {
    expect(keys('scripts')).toContainEqual({ key: { spaceId: 1, createdAt: -1, _id: -1 }, options: {} })
    expect(keys('scriptRuns')).toEqual([
      { key: { scriptId: 1, createdAt: -1 }, options: {} },
      { key: { spaceId: 1, createdAt: -1, _id: -1 }, options: {} },
      { key: { scanIds: 1, state: 1 }, options: {} },
      { key: { state: 1 }, options: {} },
      // the retention GC deletes S3 objects and log chunks first, so expiresAt must not be a TTL index
      { key: { expiresAt: 1 }, options: {} },
    ])
  })

  it('indexes opt-outs by unique target and for the list', () => {
    expect(keys('optOuts')).toEqual([
      { key: { kind: 1, value: 1 }, options: { unique: true } },
      { key: { createdAt: -1, _id: -1 }, options: {} },
      { key: { kind: 1, createdAt: -1, _id: -1 }, options: {} },
    ])
  })

  it('indexes opt-out requests for the lists, the submission limits and the retention of decided requests', () => {
    expect(keys('optOutRequests')).toEqual([
      { key: { state: 1, createdAt: -1, _id: -1 }, options: {} },
      { key: { createdAt: -1, _id: -1 }, options: {} },
      { key: { clientNet: 1, createdAt: 1 }, options: {} },
      { key: { clientBlock: 1, createdAt: 1 }, options: {} },
      {
        key: { decidedAt: 1 },
        options: { expireAfterSeconds: 90 * 86_400, partialFilterExpression: { state: { $in: ['approved', 'rejected'] } } },
      },
    ])
    // a retention of 0 keeps decided requests: no TTL index, and ensureIndexes drops an existing one
    const forever = indexDefinitions({ ...INDEX_CONFIG, optOutRequestRetentionDays: 0 })
    expect(forever.filter((d) => d.collection === 'optOutRequests').map((d) => d.key)).not.toContainEqual({ decidedAt: 1 })
    expect(DROP_WHEN_UNDEFINED).toEqual([{ collection: 'optOutRequests', key: { decidedAt: 1 } }])
  })

  it('indexes the node metrics history by node and time and expires it after the retention', () => {
    expect(keys('nodeMetrics')).toEqual([
      { key: { nodeId: 1, at: -1 }, options: {} },
      { key: { at: 1 }, options: { expireAfterSeconds: 86_400 } },
    ])
    const ttl = (nodeMetricsRetentionMs: number) =>
      indexDefinitions({ ...INDEX_CONFIG, nodeMetricsRetentionMs }).find((d) => d.collection === 'nodeMetrics' && !('nodeId' in d.key))?.options
    // 0 keeps no history: leftovers expire at once
    expect(ttl(0)).toEqual({ expireAfterSeconds: 0 })
    expect(ttl(1500)).toEqual({ expireAfterSeconds: 2 })
  })

  it('has no standalone userId index on analyses (data-model decision 2)', () => {
    expect(keys('analyses').map((d) => d.key)).toEqual([
      { scanId: 1, seq: 1 },
      { scanId: 1, status: 1, seq: 1 },
    ])
  })

  it('indexes every scantor collection except locks and meta', () => {
    const indexed = new Set(definitions.map((d) => d.collection))
    for (const name of [
      'tasks',
      'revisions',
      'testRuns',
      'testRunAnalyses',
      'scans',
      'analyses',
      'workers',
      'nodes',
      'nodeMetrics',
      'credentials',
      'uploads',
      'events',
      'jobs',
      'exports',
      'bundles',
      'editors',
      'notificationSettings',
      'scripts',
      'scriptRuns',
      'scriptRunLogs',
      'groups',
      'optOuts',
      'optOutRequests',
    ]) {
      expect(indexed.has(name as never), name).toBe(true)
    }
    // the typed views of meta have no indexes of their own
    expect(indexed.has('disclaimerMeta')).toBe(false)
    expect(indexed.has('blocklistMeta')).toBe(false)
  })
})

describe('ensureIndexes', () => {
  type ExistingIndex = { name?: string; key: Record<string, number>; expireAfterSeconds?: number }

  function fakeDb(existing: Record<string, ExistingIndex[]>) {
    const created: Record<string, unknown[]> = {}
    const commands: unknown[] = []
    const dropped: string[] = []
    const db = {
      collection: (name: string) => ({
        collectionName: name,
        listIndexes: () => ({
          toArray: async () => {
            if (!(name in existing)) throw Object.assign(new Error('ns not found'), { code: 26 })
            return existing[name]
          },
        }),
        createIndexes: vi.fn(async (specs: unknown[]) => {
          created[name] = specs
        }),
        dropIndex: vi.fn(async (index: string) => {
          dropped.push(`${name}.${index}`)
        }),
      }),
      command: vi.fn(async (command: unknown) => {
        commands.push(command)
      }),
    }
    return { db: db as unknown as Db, created, commands, dropped }
  }

  /** The indexes of optOutRequests ensureIndexes creates, with the retention TTL as given. */
  const requestIndexes = (retention: ExistingIndex[]): ExistingIndex[] => [
    { name: '_id_', key: { _id: 1 } },
    { name: 'state_1_createdAt_-1__id_-1', key: { state: 1, createdAt: -1, _id: -1 } },
    { name: 'createdAt_-1__id_-1', key: { createdAt: -1, _id: -1 } },
    { name: 'clientNet_1_createdAt_1', key: { clientNet: 1, createdAt: 1 } },
    { name: 'clientBlock_1_createdAt_1', key: { clientBlock: 1, createdAt: 1 } },
    ...retention,
  ]

  it('creates missing indexes and updates changed TTLs with collMod', async () => {
    const { db, created, commands } = fakeDb({
      events: [
        { key: { _id: 1 } },
        { key: { at: 1 }, expireAfterSeconds: 7 * 86_400 },
        { key: { scanId: 1, at: -1 } },
        { key: { spaceId: 1, at: -1 } },
        { key: { nodeId: 1, at: -1 } },
      ],
    })
    await ensureIndexes(db, INDEX_CONFIG, useLogger('test'))
    expect(commands).toEqual([{ collMod: 'events', index: { keyPattern: { at: 1 }, expireAfterSeconds: 30 * 86_400 } }])
    expect(created.events).toBeUndefined()
    expect(created.tasks).toEqual([
      { key: { spaceId: 1, name: 1 }, unique: true },
      { key: { spaceId: 1, createdAt: -1, _id: -1 } },
      { key: { 'moving.from.spaceId': 1 }, partialFilterExpression: { 'moving.from.spaceId': { $exists: true } } },
      { key: { 'moving.at': 1 }, partialFilterExpression: { 'moving.at': { $exists: true } } },
      { key: { 'source.git.credentialId': 1 }, partialFilterExpression: { 'source.git.credentialId': { $type: 'string' } } },
    ])
  })

  it('applies a changed node metrics retention to the existing TTL with collMod', async () => {
    const { db, created, commands } = fakeDb({
      nodeMetrics: [{ key: { _id: 1 } }, { key: { nodeId: 1, at: -1 } }, { key: { at: 1 }, expireAfterSeconds: 86_400 }],
    })
    await ensureIndexes(db, { ...INDEX_CONFIG, nodeMetricsRetentionMs: 7 * 86_400_000 }, useLogger('test'))
    expect(commands).toEqual([{ collMod: 'nodeMetrics', index: { keyPattern: { at: 1 }, expireAfterSeconds: 7 * 86_400 } }])
    expect(created.nodeMetrics).toBeUndefined()
  })

  it('creates the retention TTL of decided opt-out requests', async () => {
    const { db, created, commands, dropped } = fakeDb({ optOutRequests: requestIndexes([]) })
    await ensureIndexes(db, INDEX_CONFIG, useLogger('test'))
    expect(created.optOutRequests).toEqual([
      { key: { decidedAt: 1 }, expireAfterSeconds: 90 * 86_400, partialFilterExpression: { state: { $in: ['approved', 'rejected'] } } },
    ])
    expect(commands).toEqual([])
    expect(dropped).toEqual([])
  })

  it('applies a changed retention to the existing TTL with collMod', async () => {
    const { db, created, commands, dropped } = fakeDb({
      optOutRequests: requestIndexes([{ name: 'decidedAt_1', key: { decidedAt: 1 }, expireAfterSeconds: 90 * 86_400 }]),
    })
    await ensureIndexes(db, { ...INDEX_CONFIG, optOutRequestRetentionDays: 7 }, useLogger('test'))
    expect(commands).toEqual([{ collMod: 'optOutRequests', index: { keyPattern: { decidedAt: 1 }, expireAfterSeconds: 7 * 86_400 } }])
    expect(created.optOutRequests).toBeUndefined()
    expect(dropped).toEqual([])
  })

  it('drops the TTL while the retention is 0, and tolerates a missing collection', async () => {
    const { db, created, commands, dropped } = fakeDb({
      optOutRequests: requestIndexes([{ name: 'decidedAt_1', key: { decidedAt: 1 }, expireAfterSeconds: 90 * 86_400 }]),
    })
    await ensureIndexes(db, { ...INDEX_CONFIG, optOutRequestRetentionDays: 0 }, useLogger('test'))
    expect(dropped).toEqual(['optOutRequests.decidedAt_1'])
    expect(commands).toEqual([])
    expect(created.optOutRequests).toBeUndefined()

    const fresh = fakeDb({})
    await ensureIndexes(fresh.db, { ...INDEX_CONFIG, optOutRequestRetentionDays: 0 }, useLogger('test'))
    expect(fresh.dropped).toEqual([])
    expect(fresh.created.optOutRequests).toHaveLength(4)
  })

  it('maps collections to their documented names', () => {
    const names = Object.fromEntries(
      Object.entries(collectionsOf({ collection: (name: string) => ({ name }) } as unknown as Db)).map(([key, value]) => [key, (value as unknown as { name: string }).name]),
    )
    expect(names).toMatchObject({
      testRunAnalyses: 'testRunAnalyses',
      bundles: 'bundles',
      scripts: 'scripts',
      scriptRuns: 'scriptRuns',
      scriptRunLogs: 'scriptRunLogs',
      groups: 'groups',
      optOuts: 'optOuts',
      optOutRequests: 'optOutRequests',
      nodeMetrics: 'nodeMetrics',
      authUsers: 'user',
      authApiKeys: 'apikey',
      meta: 'meta',
      // typed views of the singleton documents of meta
      disclaimerMeta: 'meta',
      blocklistMeta: 'meta',
    })
  })
})

describe('migration 2 (spaces)', () => {
  interface FakeIndex {
    name: string
    key: Record<string, number>
    unique?: boolean
  }

  /** A database of FakeCollections whose indexes are listed and dropped by name; `dropFails` names throw IndexNotFound. */
  function migrationDb(indexes: Record<string, FakeIndex[]>, dropFails: string[] = []) {
    const collections = new Map<string, FakeCollection>()
    const dropped: string[] = []
    const collection = (name: string) => {
      let fake = collections.get(name)
      if (!fake) {
        fake = Object.assign(new FakeCollection(name), {
          listIndexes: () => ({
            toArray: async () => {
              if (!(name in indexes)) throw Object.assign(new Error('ns not found'), { code: 26 })
              return indexes[name]
            },
          }),
          dropIndex: async (index: string) => {
            if (dropFails.includes(index)) throw Object.assign(new Error('index not found'), { code: 27 })
            indexes[name] = indexes[name]!.filter((candidate) => candidate.name !== index)
            dropped.push(`${name}.${index}`)
          },
        })
        collections.set(name, fake)
      }
      return fake
    }
    return { db: { collection } as unknown as Db, collection, dropped, indexes }
  }

  const USER = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
  const GROUP = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

  it('backfills the creator’s personal space on every space collection, once', async () => {
    const { db, collection } = migrationDb({})
    await collection('tasks').insertMany([
      { _id: 't1', userId: USER, name: 'echo' },
      { _id: 't2', userId: USER, spaceId: GROUP, groupId: GROUP, name: 'echo' },
    ])
    await collection('jobs').insertMany([
      { _id: 'j1', userId: USER, kind: 'export' },
      { _id: 'j2', userId: null, kind: 'notification' },
    ])
    await collection('events').insertOne({ _id: 'e1', userId: null, type: 'node.offline' })
    // a document without any userId field (an old system job) gets spaceId null, never a missing field
    await collection('jobs').insertOne({ _id: 'j3', kind: 'nodeCleanup' })
    await spacesMigration.up(db, useLogger('test'))
    expect(collection('tasks').docs).toEqual([
      { _id: 't1', userId: USER, spaceId: USER, groupId: null, name: 'echo' },
      { _id: 't2', userId: USER, spaceId: GROUP, groupId: GROUP, name: 'echo' },
    ])
    expect(collection('jobs').docs).toEqual([
      { _id: 'j1', userId: USER, spaceId: USER, groupId: null, kind: 'export' },
      { _id: 'j2', userId: null, spaceId: null, groupId: null, kind: 'notification' },
      { _id: 'j3', spaceId: null, groupId: null, kind: 'nodeCleanup' },
    ])
    const withoutUser = collection('jobs').docs.find((doc) => doc._id === 'j3')!
    expect('spaceId' in withoutUser && withoutUser.spaceId === null).toBe(true)
    expect(collection('events').docs[0]).toMatchObject({ spaceId: null, groupId: null })
    // only documents without the fields are touched; a second run changes nothing
    expect(collection('tasks').filters.at(-1)).toEqual({ spaceId: { $exists: false } })
    const before = JSON.stringify(collection('tasks').docs)
    await spacesMigration.up(db, useLogger('test'))
    expect(JSON.stringify(collection('tasks').docs)).toBe(before)
    const derived = ['bundles', 'events', 'exports', 'jobs', 'revisions', 'scriptRuns', 'testRuns', 'workers']
    expect([...SPACE_COLLECTIONS].sort()).toEqual([...derived, 'credentials', 'scans', 'scripts', 'tasks', 'uploads'].sort())
  })

  it('drops the superseded userId indexes by key pattern, whatever their names, and tolerates missing ones', async () => {
    const { db, dropped, indexes } = migrationDb(
      {
        tasks: [
          { name: '_id_', key: { _id: 1 } },
          { name: 'custom_unique_name', key: { userId: 1, name: 1 }, unique: true },
          { name: 'userId_1_createdAt_-1__id_-1', key: { userId: 1, createdAt: -1, _id: -1 } },
          { name: 'spaceId_1_name_1', key: { spaceId: 1, name: 1 }, unique: true },
        ],
        uploads: [
          { name: '_id_', key: { _id: 1 } },
          { name: 'userId_1_sha256_1', key: { userId: 1, sha256: 1 }, unique: true },
        ],
        // dropped concurrently by another orchestrator
        scripts: [{ name: 'userId_1_name_1', key: { userId: 1, name: 1 }, unique: true }],
        // analyses keep their own indexes
        analyses: [{ name: 'scanId_1_seq_1', key: { scanId: 1, seq: 1 }, unique: true }],
      },
      ['userId_1_name_1'],
    )
    await spacesMigration.up(db, useLogger('test'))
    expect(dropped.sort()).toEqual(['tasks.custom_unique_name', 'tasks.userId_1_createdAt_-1__id_-1', 'uploads.userId_1_sha256_1'])
    expect(indexes.tasks!.map((index) => index.name)).toEqual(['_id_', 'spaceId_1_name_1'])
    expect(indexes.analyses).toHaveLength(1)
  })

  it('runs under the migrations lock and records schema version 2', async () => {
    expect(SCHEMA_VERSION).toBe(2)
    const { db, collection } = migrationDb({})
    await collection('meta').insertOne({ _id: 'schema', version: 1 })
    await collection('tasks').insertOne({ _id: 't1', userId: USER, name: 'echo' })
    expect(await runMigrations(db, useLogger('test'))).toBe(2)
    expect(collection('meta').docs[0]).toMatchObject({ _id: 'schema', version: 2 })
    expect(collection('tasks').docs[0]).toMatchObject({ spaceId: USER, groupId: null })
    expect(collection('locks').docs).toEqual([])
    expect(await runMigrations(db, useLogger('test'))).toBe(2)
  })
})

describe('ensureReadOnlyUsers', () => {
  /** A client whose admin database knows `existing` users and records every command. */
  function fakeClient(existing: string[] = []) {
    const commands: Record<string, unknown>[] = []
    const client = {
      db: (name: string) => {
        expect(name).toBe('admin')
        return {
          command: async (command: Record<string, unknown>) => {
            commands.push(command)
            if ('usersInfo' in command) return { users: existing.includes(command.usersInfo as string) ? [{}] : [] }
            return { ok: 1 }
          },
        }
      },
    }
    return { client: client as unknown as MongoClient, commands }
  }

  const base = { mongoDb: 'scantor', mongoAnalyticsUser: 'scantor_analytics', mongoAnalyticsPassword: 'analytics-password' }
  const writes = (commands: Record<string, unknown>[]) => commands.filter((command) => !('usersInfo' in command))

  it('creates the analytics user with role read for a read-only mongo-express, without the MongoDB router', async () => {
    const { client, commands } = fakeClient()
    const result = await ensureReadOnlyUsers(client, { ...base, exposeMongo: false, mongoExpressReadonly: true }, 'query-password')
    expect(result).toEqual({ query: 'created', analytics: 'created' })
    expect(writes(commands)).toEqual([
      { createUser: QUERY_USER, pwd: 'query-password', roles: [{ role: 'read', db: 'scantor' }] },
      { createUser: 'scantor_analytics', pwd: 'analytics-password', roles: [{ role: 'read', db: 'scantor' }] },
    ])
  })

  it('updates an existing analytics user while the MongoDB router is exposed', async () => {
    const { client, commands } = fakeClient([QUERY_USER, 'scantor_analytics'])
    const result = await ensureReadOnlyUsers(client, { ...base, exposeMongo: true, mongoExpressReadonly: false }, 'query-password')
    expect(result).toEqual({ query: 'updated', analytics: 'updated' })
    expect(writes(commands).map((command) => command.updateUser)).toEqual([QUERY_USER, 'scantor_analytics'])
  })

  it('ensures only the query user when nothing connects as the analytics user', async () => {
    const { client, commands } = fakeClient()
    const result = await ensureReadOnlyUsers(client, { ...base, exposeMongo: false, mongoExpressReadonly: false }, 'query-password')
    expect(result).toEqual({ query: 'created', analytics: null })
    expect(writes(commands).map((command) => command.createUser)).toEqual([QUERY_USER])
  })
})

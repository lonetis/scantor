import { type Collection, type CreateIndexesOptions, type Db, type IndexSpecification, MongoClient } from 'mongodb'
import type {
  AnalysisDoc,
  AuthApiKeyDoc,
  AuthUserDoc,
  BundleDoc,
  CredentialDoc,
  DisclaimerDoc,
  EditorDoc,
  EventDoc,
  ExportDoc,
  GroupDoc,
  JobDoc,
  LockDoc,
  MetaDoc,
  NodeDoc,
  NodeMetricsSampleDoc,
  NotificationSettingsDoc,
  OptOutBlocklistDoc,
  OptOutDoc,
  OptOutRequestDoc,
  RevisionDoc,
  ScanDoc,
  ScriptDoc,
  ScriptRunDoc,
  ScriptRunLogChunkDoc,
  TaskDoc,
  TestRunAnalysisDoc,
  TestRunDoc,
  UploadDoc,
  WorkerDoc,
} from '../types/documents'
import { analyticsUserEnabled, type Config, useConfig } from './config'
import { useKeys } from './keys'
import { withLock } from './locks'
import { type Logger, useLogger } from './logger'

// MongoDB access (docs/data-model.md): one MongoClient on the replica set `rs0`, shared by better-auth and scantor;
// typed accessors for every collection; the exact indexes of the data model, ensured at boot; schema migrations
// under the `migrations` lock; and the read-only user `scantor_query` plus its own client for user queries
// (docs/api.md §5.2). Boot step 2 of docs/architecture.md §4.1 is `connectMongo` + `prepareDatabase`.

export const QUERY_USER = 'scantor_query'
export const SCHEMA_VERSION = 2

export interface ScantorCollections {
  tasks: Collection<TaskDoc>
  revisions: Collection<RevisionDoc>
  testRuns: Collection<TestRunDoc>
  testRunAnalyses: Collection<TestRunAnalysisDoc>
  scans: Collection<ScanDoc>
  analyses: Collection<AnalysisDoc>
  workers: Collection<WorkerDoc>
  nodes: Collection<NodeDoc>
  /** the node metrics history (admin data, no space) */
  nodeMetrics: Collection<NodeMetricsSampleDoc>
  credentials: Collection<CredentialDoc>
  uploads: Collection<UploadDoc>
  events: Collection<EventDoc>
  jobs: Collection<JobDoc>
  locks: Collection<LockDoc>
  exports: Collection<ExportDoc>
  bundles: Collection<BundleDoc>
  editors: Collection<EditorDoc>
  notificationSettings: Collection<NotificationSettingsDoc>
  scripts: Collection<ScriptDoc>
  scriptRuns: Collection<ScriptRunDoc>
  scriptRunLogs: Collection<ScriptRunLogChunkDoc>
  groups: Collection<GroupDoc>
  optOuts: Collection<OptOutDoc>
  optOutRequests: Collection<OptOutRequestDoc>
  meta: Collection<MetaDoc>
  /** `meta` typed as its `disclaimer` document */
  disclaimerMeta: Collection<DisclaimerDoc>
  /** `meta` typed as its `optOutBlocklist` document */
  blocklistMeta: Collection<OptOutBlocklistDoc>
  /** better-auth `user`, read directly for listings only */
  authUsers: Collection<AuthUserDoc>
  /** better-auth `apikey`, read directly for listings only */
  authApiKeys: Collection<AuthApiKeyDoc>
}

/**
 * MongoDB collection names: scantor's plural camelCase names and the singular better-auth models it reads.
 * `disclaimerMeta` and `blocklistMeta` are typed views of the singleton documents of `meta` (no collection of their own).
 */
export const COLLECTION_NAMES = {
  tasks: 'tasks',
  revisions: 'revisions',
  testRuns: 'testRuns',
  testRunAnalyses: 'testRunAnalyses',
  scans: 'scans',
  analyses: 'analyses',
  workers: 'workers',
  nodes: 'nodes',
  nodeMetrics: 'nodeMetrics',
  credentials: 'credentials',
  uploads: 'uploads',
  events: 'events',
  jobs: 'jobs',
  locks: 'locks',
  exports: 'exports',
  bundles: 'bundles',
  editors: 'editors',
  notificationSettings: 'notificationSettings',
  scripts: 'scripts',
  scriptRuns: 'scriptRuns',
  scriptRunLogs: 'scriptRunLogs',
  groups: 'groups',
  optOuts: 'optOuts',
  optOutRequests: 'optOutRequests',
  meta: 'meta',
  disclaimerMeta: 'meta',
  blocklistMeta: 'meta',
  authUsers: 'user',
  authApiKeys: 'apikey',
} as const satisfies Record<keyof ScantorCollections, string>

export function collectionsOf(db: Db): ScantorCollections {
  return {
    tasks: db.collection<TaskDoc>(COLLECTION_NAMES.tasks),
    revisions: db.collection<RevisionDoc>(COLLECTION_NAMES.revisions),
    testRuns: db.collection<TestRunDoc>(COLLECTION_NAMES.testRuns),
    testRunAnalyses: db.collection<TestRunAnalysisDoc>(COLLECTION_NAMES.testRunAnalyses),
    scans: db.collection<ScanDoc>(COLLECTION_NAMES.scans),
    analyses: db.collection<AnalysisDoc>(COLLECTION_NAMES.analyses),
    workers: db.collection<WorkerDoc>(COLLECTION_NAMES.workers),
    nodes: db.collection<NodeDoc>(COLLECTION_NAMES.nodes),
    nodeMetrics: db.collection<NodeMetricsSampleDoc>(COLLECTION_NAMES.nodeMetrics),
    credentials: db.collection<CredentialDoc>(COLLECTION_NAMES.credentials),
    uploads: db.collection<UploadDoc>(COLLECTION_NAMES.uploads),
    events: db.collection<EventDoc>(COLLECTION_NAMES.events),
    jobs: db.collection<JobDoc>(COLLECTION_NAMES.jobs),
    locks: db.collection<LockDoc>(COLLECTION_NAMES.locks),
    exports: db.collection<ExportDoc>(COLLECTION_NAMES.exports),
    bundles: db.collection<BundleDoc>(COLLECTION_NAMES.bundles),
    editors: db.collection<EditorDoc>(COLLECTION_NAMES.editors),
    notificationSettings: db.collection<NotificationSettingsDoc>(COLLECTION_NAMES.notificationSettings),
    scripts: db.collection<ScriptDoc>(COLLECTION_NAMES.scripts),
    scriptRuns: db.collection<ScriptRunDoc>(COLLECTION_NAMES.scriptRuns),
    scriptRunLogs: db.collection<ScriptRunLogChunkDoc>(COLLECTION_NAMES.scriptRunLogs),
    groups: db.collection<GroupDoc>(COLLECTION_NAMES.groups),
    optOuts: db.collection<OptOutDoc>(COLLECTION_NAMES.optOuts),
    optOutRequests: db.collection<OptOutRequestDoc>(COLLECTION_NAMES.optOutRequests),
    meta: db.collection<MetaDoc>(COLLECTION_NAMES.meta),
    disclaimerMeta: db.collection<DisclaimerDoc>(COLLECTION_NAMES.disclaimerMeta),
    blocklistMeta: db.collection<OptOutBlocklistDoc>(COLLECTION_NAMES.blocklistMeta),
    authUsers: db.collection<AuthUserDoc>(COLLECTION_NAMES.authUsers),
    authApiKeys: db.collection<AuthApiKeyDoc>(COLLECTION_NAMES.authApiKeys),
  }
}

// ── indexes ─────────────────────────────────────────────────────────────────

export interface IndexSpec {
  key: IndexSpecification & Record<string, 1 | -1>
  options?: CreateIndexesOptions
}

export interface IndexDefinition extends IndexSpec {
  collection: keyof ScantorCollections
}

const TTL_NOW = { expireAfterSeconds: 0 }
const OPT_OUT_REQUEST_RETENTION_KEY = { decidedAt: 1 } as const

/** The settings the index definitions depend on. */
export type IndexConfig = Pick<Config, 'eventsTtlDays' | 'optOutRequestRetentionDays' | 'nodeMetricsRetentionMs'>
/**
 * Partial indexes over the move marker of tasks and scripts (docs/data-model.md §2.3): only documents that are being
 * moved are indexed (`moving` is null otherwise), and an equality or range query on the field implies the filter, so
 * the planner uses them.
 */
function movingOnly(field: 'moving.from.spaceId' | 'moving.at'): IndexSpec {
  return { key: { [field]: 1 }, options: { partialFilterExpression: { [field]: { $exists: true } } } }
}

/**
 * Every scantor index of docs/data-model.md §4 (better-auth creates its own indexes lazily). Names are unique per space
 * and lists and purges select by space (`spaceId`); `userId` (the creator) is never a query key (§2.2).
 */
export function indexDefinitions(config: IndexConfig): IndexDefinition[] {
  return [
    { collection: 'tasks', key: { spaceId: 1, name: 1 }, options: { unique: true } },
    { collection: 'tasks', key: { spaceId: 1, createdAt: -1, _id: -1 } },
    // tasks moving out of a space (deleteGroup's usage count, a name still taken by a moving folder) and stale moves (GC)
    { collection: 'tasks', ...movingOnly('moving.from.spaceId') },
    { collection: 'tasks', ...movingOnly('moving.at') },
    // moveCredential: tasks outside the target space whose git source uses the credential
    {
      collection: 'tasks',
      key: { 'source.git.credentialId': 1 },
      options: { partialFilterExpression: { 'source.git.credentialId': { $type: 'string' } } },
    },

    { collection: 'revisions', key: { taskId: 1, number: 1 }, options: { unique: true } },
    { collection: 'revisions', key: { taskId: 1, state: 1, number: -1 } },
    { collection: 'revisions', key: { taskId: 1, 'source.packSha256': 1 } },
    { collection: 'revisions', key: { spaceId: 1, createdAt: -1 } },

    { collection: 'testRuns', key: { taskId: 1, createdAt: -1 } },
    { collection: 'testRuns', key: { spaceId: 1, createdAt: -1, _id: -1 } },
    // moveUpload: unfinished test runs outside the target space that reference the upload
    { collection: 'testRuns', key: { uploadIds: 1 }, options: { partialFilterExpression: { uploadIds: { $type: 'array' } } } },
    { collection: 'testRuns', key: { expiresAt: 1 }, options: TTL_NOW },

    { collection: 'testRunAnalyses', key: { testRunId: 1, seq: 1 }, options: { unique: true } },
    { collection: 'testRunAnalyses', key: { expiresAt: 1 }, options: TTL_NOW },

    { collection: 'scans', key: { spaceId: 1, createdAt: -1, _id: -1 } },
    { collection: 'scans', key: { state: 1, updatedAt: 1 } },
    { collection: 'scans', key: { 'task.id': 1, state: 1 } },
    { collection: 'scans', key: { 'revision.id': 1 } },
    { collection: 'scans', key: { uploadIds: 1 } },
    // the scans with a node allocation or scan node limit on a node (deleteNode's cascade, the node overview)
    { collection: 'scans', key: { 'nodeAllocations.nodeId': 1 } },
    { collection: 'scans', key: { purgeAfter: 1 }, options: TTL_NOW },

    { collection: 'analyses', key: { scanId: 1, seq: 1 }, options: { unique: true } },
    { collection: 'analyses', key: { scanId: 1, status: 1, seq: 1 } },

    { collection: 'workers', key: { scanId: 1, role: 1, state: 1 } },
    { collection: 'workers', key: { nodeId: 1, state: 1 } },
    // placement caps the active workers of a space
    { collection: 'workers', key: { spaceId: 1, state: 1 } },
    { collection: 'workers', key: { expiresAt: 1 }, options: TTL_NOW },

    { collection: 'nodes', key: { name: 1 }, options: { unique: true } },
    {
      collection: 'nodes',
      key: { tokenHash: 1 },
      options: { unique: true, partialFilterExpression: { tokenHash: { $type: 'string' } } },
    },
    { collection: 'nodes', key: { builtIn: 1 }, options: { unique: true, partialFilterExpression: { builtIn: true } } },
    { collection: 'nodes', key: { state: 1 } },

    // the history of a node, newest first (getNodeMetrics, getNodeOverview; deleteNode); samples expire after
    // SCANTOR_NODE_METRICS_RETENTION (0 keeps none: nothing is written, and leftovers expire at once)
    { collection: 'nodeMetrics', key: { nodeId: 1, at: -1 } },
    { collection: 'nodeMetrics', key: { at: 1 }, options: { expireAfterSeconds: Math.ceil(config.nodeMetricsRetentionMs / 1000) } },

    { collection: 'credentials', key: { spaceId: 1, name: 1 }, options: { unique: true } },

    { collection: 'uploads', key: { spaceId: 1, sha256: 1 }, options: { unique: true } },
    { collection: 'uploads', key: { spaceId: 1, createdAt: -1, _id: -1 } },

    { collection: 'events', key: { scanId: 1, at: -1 }, options: { partialFilterExpression: { scanId: { $exists: true } } } },
    { collection: 'events', key: { spaceId: 1, at: -1 } },
    { collection: 'events', key: { nodeId: 1, at: -1 }, options: { partialFilterExpression: { nodeId: { $exists: true } } } },
    { collection: 'events', key: { at: 1 }, options: { expireAfterSeconds: config.eventsTtlDays * 86_400 } },

    { collection: 'jobs', key: { state: 1, kind: 1, notBefore: 1, createdAt: 1 } },
    { collection: 'jobs', key: { state: 1, 'lease.expiresAt': 1 } },
    { collection: 'jobs', key: { kind: 1, 'subject.id': 1 }, options: { unique: true, partialFilterExpression: { active: true } } },
    { collection: 'jobs', key: { spaceId: 1, createdAt: -1, _id: -1 } },
    // move cascades: every job of a subject, active or finished
    { collection: 'jobs', key: { 'subject.id': 1 } },
    { collection: 'jobs', key: { expiresAt: 1 }, options: TTL_NOW },

    { collection: 'exports', key: { spaceId: 1, createdAt: -1, _id: -1 } },
    { collection: 'exports', key: { scanId: 1 } },
    { collection: 'exports', key: { expiresAt: 1 }, options: TTL_NOW },

    // One bundle per revision; expired bundles go by TTL (the S3 lifecycle rule uses the same retention).
    { collection: 'bundles', key: { revisionId: 1 }, options: { unique: true } },
    { collection: 'bundles', key: { taskId: 1 } },
    { collection: 'bundles', key: { spaceId: 1, createdAt: -1 } },
    { collection: 'bundles', key: { expiresAt: 1 }, options: TTL_NOW },

    { collection: 'editors', key: { state: 1, lastActivityAt: 1 } },

    // admins subscribed to a trigger (node events have no owner)
    { collection: 'notificationSettings', key: { 'ntfy.triggers': 1 }, options: { partialFilterExpression: { 'ntfy.enabled': true } } },

    { collection: 'scripts', key: { spaceId: 1, name: 1 }, options: { unique: true } },
    { collection: 'scripts', key: { spaceId: 1, createdAt: -1, _id: -1 } },
    { collection: 'scripts', ...movingOnly('moving.from.spaceId') },
    { collection: 'scripts', ...movingOnly('moving.at') },

    { collection: 'scriptRuns', key: { scriptId: 1, createdAt: -1 } },
    { collection: 'scriptRuns', key: { spaceId: 1, createdAt: -1, _id: -1 } },
    { collection: 'scriptRuns', key: { scanIds: 1, state: 1 } },
    { collection: 'scriptRuns', key: { state: 1 } },
    // A plain index, not a TTL: the retention GC deletes a run's S3 objects and log chunks before its document.
    { collection: 'scriptRuns', key: { expiresAt: 1 } },

    { collection: 'scriptRunLogs', key: { scriptRunId: 1, chunk: 1 }, options: { unique: true } },

    { collection: 'groups', key: { name: 1 }, options: { unique: true } },
    // multikey: the memberships of a user, read on every request (docs/auth.md §5.5)
    { collection: 'groups', key: { memberIds: 1 } },
    { collection: 'groups', key: { createdAt: -1, _id: -1 } },

    { collection: 'optOuts', key: { kind: 1, value: 1 }, options: { unique: true } },
    { collection: 'optOuts', key: { createdAt: -1, _id: -1 } },
    { collection: 'optOuts', key: { kind: 1, createdAt: -1, _id: -1 } },

    { collection: 'optOutRequests', key: { state: 1, createdAt: -1, _id: -1 } },
    { collection: 'optOutRequests', key: { createdAt: -1, _id: -1 } },
    // the submission limits count the last hour of a client network and block; the bulk delete selects a block
    { collection: 'optOutRequests', key: { clientNet: 1, createdAt: 1 } },
    { collection: 'optOutRequests', key: { clientBlock: 1, createdAt: 1 } },
    // decided requests expire after SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS; 0 keeps them (the index is dropped)
    ...(config.optOutRequestRetentionDays > 0
      ? [
          {
            collection: 'optOutRequests' as const,
            key: OPT_OUT_REQUEST_RETENTION_KEY,
            options: {
              expireAfterSeconds: config.optOutRequestRetentionDays * 86_400,
              partialFilterExpression: { state: { $in: ['approved', 'rejected'] } },
            },
          },
        ]
      : []),
  ]
}

/**
 * Indexes that exist only while a setting asks for them: an index with one of these keys and no definition in
 * indexDefinitions is dropped by ensureIndexes (a retention of 0 drops the retention TTL of opt-out requests).
 */
export const DROP_WHEN_UNDEFINED: { collection: keyof ScantorCollections; key: Record<string, 1 | -1> }[] = [
  { collection: 'optOutRequests', key: OPT_OUT_REQUEST_RETENTION_KEY },
]

function sameKey(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Creates the indexes of one collection idempotently. An index whose key pattern already exists is kept (its name
 * may differ); TTL durations that come from the environment are applied with `collMod` when they changed
 * (docs/data-model.md §1).
 */
export async function ensureCollectionIndexes(db: Db, name: string, specs: IndexSpec[], log: Logger = useLogger('mongo')): Promise<void> {
  const collection = db.collection(name)
  const existing = await collection
    .listIndexes()
    .toArray()
    .catch((error: unknown) => {
      if ((error as { code?: number }).code === 26) return [] // NamespaceNotFound: collection not created yet
      throw error
    })
  const toCreate: IndexSpec[] = []
  for (const spec of specs) {
    const ttl = spec.options?.expireAfterSeconds
    const current = existing.find((index) => sameKey(index.key as Record<string, unknown>, spec.key))
    if (current && ttl !== undefined && current.expireAfterSeconds !== ttl) {
      await db.command({ collMod: name, index: { keyPattern: spec.key, expireAfterSeconds: ttl } })
      log.info('updated TTL index', { collection: name, key: spec.key, expireAfterSeconds: ttl })
      continue
    }
    if (!current) toCreate.push(spec)
  }
  if (toCreate.length > 0) await collection.createIndexes(toCreate.map((spec) => ({ key: spec.key, ...spec.options })))
}

/**
 * Creates every scantor index of docs/data-model.md §4 idempotently, and drops the indexes of DROP_WHEN_UNDEFINED that
 * the current configuration does not define.
 */
export async function ensureIndexes(db: Db, config: IndexConfig, log: Logger = useLogger('mongo')): Promise<void> {
  const definitions = indexDefinitions(config)
  const byCollection = new Map<string, IndexSpec[]>()
  for (const { collection, ...spec } of definitions) {
    const name = COLLECTION_NAMES[collection]
    byCollection.set(name, [...(byCollection.get(name) ?? []), spec])
  }
  for (const [name, specs] of byCollection) await ensureCollectionIndexes(db, name, specs, log)
  for (const { collection, key } of DROP_WHEN_UNDEFINED) {
    if (definitions.some((definition) => definition.collection === collection && sameKey(definition.key, key))) continue
    await dropIndexesByKey(db, COLLECTION_NAMES[collection], key, log, 'dropped TTL index')
  }
}

// ── migrations ──────────────────────────────────────────────────────────────

export interface Migration {
  /** the schema version this migration produces */
  version: number
  name: string
  up(db: Db, log: Logger): Promise<void>
}

/** The collections whose documents live in a space (docs/data-model.md §2.2). */
export const SPACE_COLLECTIONS = [
  'tasks',
  'revisions',
  'testRuns',
  'bundles',
  'scans',
  'workers',
  'exports',
  'uploads',
  'credentials',
  'scripts',
  'scriptRuns',
  'jobs',
  'events',
] as const satisfies readonly (keyof ScantorCollections)[]

/**
 * The userId-keyed indexes the space indexes replace. ensureIndexes never drops an index, so migration 2 drops them
 * itself, found by key pattern (their names may differ): an old unique `{userId, name}` would otherwise refuse a
 * personal and a group task of the same name by the same creator.
 */
export const SUPERSEDED_USER_INDEXES: { collection: keyof ScantorCollections; key: Record<string, 1 | -1> }[] = [
  { collection: 'tasks', key: { userId: 1, name: 1 } },
  { collection: 'tasks', key: { userId: 1, createdAt: -1, _id: -1 } },
  { collection: 'revisions', key: { userId: 1, createdAt: -1 } },
  { collection: 'testRuns', key: { userId: 1, createdAt: -1 } },
  { collection: 'scans', key: { userId: 1, createdAt: -1, _id: -1 } },
  { collection: 'workers', key: { userId: 1, state: 1 } },
  { collection: 'credentials', key: { userId: 1, name: 1 } },
  { collection: 'uploads', key: { userId: 1, sha256: 1 } },
  { collection: 'uploads', key: { userId: 1, createdAt: -1 } },
  { collection: 'events', key: { userId: 1, at: -1 } },
  { collection: 'jobs', key: { userId: 1, createdAt: -1 } },
  { collection: 'exports', key: { userId: 1, createdAt: -1 } },
  { collection: 'bundles', key: { userId: 1, createdAt: -1 } },
  { collection: 'scripts', key: { userId: 1, name: 1 } },
  { collection: 'scripts', key: { userId: 1, createdAt: -1, _id: -1 } },
  { collection: 'scriptRuns', key: { userId: 1, createdAt: -1 } },
]

/** Drops every index of `name` whose key equals `key`; a missing collection or index is fine. */
async function dropIndexesByKey(db: Db, name: string, key: Record<string, unknown>, log: Logger, message = 'dropped superseded index'): Promise<void> {
  const collection = db.collection(name)
  const existing = await collection
    .listIndexes()
    .toArray()
    .catch((error: unknown) => {
      if ((error as { code?: number }).code === 26) return [] // NamespaceNotFound
      throw error
    })
  for (const index of existing) {
    if (!sameKey(index.key as Record<string, unknown>, key)) continue
    try {
      await collection.dropIndex(String(index.name))
      log.info(message, { collection: name, index: index.name, key })
    } catch (error) {
      // IndexNotFound / NamespaceNotFound: another orchestrator dropped it first
      if ((error as { code?: number }).code !== 27 && (error as { code?: number }).code !== 26) throw error
    }
  }
}

/**
 * The backfill of migration 2: the personal space of the creator (`spaceId = userId`, `groupId = null`); a document
 * without a user (system jobs and events, where `userId` is null or absent) gets `spaceId: null`, never a missing field.
 */
const SPACE_BACKFILL = [{ $set: { spaceId: { $ifNull: ['$userId', null] }, groupId: null } }]

/**
 * Schema version 2 (docs/data-model.md §2.3): every document of a space collection gets the space fields of its
 * creator's personal space (SPACE_BACKFILL), and the superseded userId-keyed indexes are dropped; ensureIndexes then
 * creates the space indexes. Idempotent. There is no downgrade: an older build would recreate the unique
 * `{userId, name}` indexes, which a creator's personal and group task of the same name violate. Every component of a
 * deployment must be upgraded together: a document an older component writes after the migration has no space fields.
 */
export const spacesMigration: Migration = {
  version: 2,
  name: 'spaces',
  async up(db, log) {
    for (const collection of SPACE_COLLECTIONS) {
      const result = await db.collection(COLLECTION_NAMES[collection]).updateMany({ spaceId: { $exists: false } }, SPACE_BACKFILL)
      if (result.modifiedCount > 0) log.info('backfilled space fields', { collection, documents: result.modifiedCount })
    }
    for (const { collection, key } of SUPERSEDED_USER_INDEXES) await dropIndexesByKey(db, COLLECTION_NAMES[collection], key, log)
  },
}

const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    // The initial schema needs no data changes: collections and indexes are created by ensureIndexes.
    async up() {},
  },
  spacesMigration,
]

/** Adds a migration; versions must be strictly increasing (register at module load or in a boot plugin). */
export function registerMigration(migration: Migration): void {
  const last = migrations.at(-1)
  if (last && migration.version <= last.version) {
    throw new Error(`migration ${migration.version} (${migration.name}) must follow version ${last.version}`)
  }
  migrations.push(migration)
}

/** Runs pending migrations under the `migrations` lock and records the schema version in `meta`. */
export async function runMigrations(db: Db, log: Logger = useLogger('mongo')): Promise<number> {
  const { locks, meta } = collectionsOf(db)
  return withLock(
    locks,
    'migrations',
    async () => {
      const current = (await meta.findOne({ _id: 'schema' }))?.version ?? 0
      let version = current
      for (const migration of migrations) {
        if (migration.version <= version) continue
        log.info('running migration', { version: migration.version, name: migration.name })
        await migration.up(db, log)
        version = migration.version
        await meta.updateOne({ _id: 'schema' }, { $set: { version, updatedAt: new Date() } }, { upsert: true })
      }
      if (version > SCHEMA_VERSION && version !== current) log.warn('schema version is newer than this build expects', { version })
      return version
    },
    { logger: log },
  )
}

// ── users ───────────────────────────────────────────────────────────────────

/** Creates or updates a MongoDB user with role `read` on the application database (in the `admin` database). */
async function ensureReadOnlyUser(client: MongoClient, appDb: string, user: string, password: string): Promise<'created' | 'updated'> {
  const admin = client.db('admin')
  const info = (await admin.command({ usersInfo: user })) as { users: unknown[] }
  const roles = [{ role: 'read', db: appDb }]
  if (info.users.length === 0) {
    await admin.command({ createUser: user, pwd: password, roles })
    return 'created'
  }
  await admin.command({ updateUser: user, pwd: password, roles })
  return 'updated'
}

type UserConfig = Pick<Config, 'mongoDb' | 'mongoAnalyticsUser' | 'mongoAnalyticsPassword' | 'exposeMongo' | 'mongoExpressReadonly'>

/**
 * The read-only users of boot step 2: `scantor_query` always, and the analytics user while `analyticsUserEnabled`,
 * because the MongoDB TCP router or a read-only mongo-express connects with it (docs/deployment.md §4.3, §4.7).
 * Both passwords are applied at every boot.
 */
export async function ensureReadOnlyUsers(
  client: MongoClient,
  config: UserConfig,
  queryPassword: string,
): Promise<{ query: 'created' | 'updated'; analytics: 'created' | 'updated' | null }> {
  const query = await ensureReadOnlyUser(client, config.mongoDb, QUERY_USER, queryPassword)
  const analytics = analyticsUserEnabled(config)
    ? await ensureReadOnlyUser(client, config.mongoDb, config.mongoAnalyticsUser, config.mongoAnalyticsPassword)
    : null
  return { query, analytics }
}

// ── process state ───────────────────────────────────────────────────────────

interface MongoState {
  client: MongoClient
  db: Db
  collections: ScantorCollections
}

let state: MongoState | null = null
let queryState: Promise<{ client: MongoClient; db: Db }> | null = null

function createClient(config: Config, username: string, password: string): MongoClient {
  return new MongoClient(config.mongoUrl, {
    auth: { username, password },
    appName: 'scantor-orchestrator',
    serverSelectionTimeoutMS: 10_000,
  })
}

/** Connects the shared client and waits until the replica set has a writable primary (boot step 2). */
export async function connectMongo(options: { timeoutMs?: number; log?: Logger } = {}): Promise<MongoState> {
  if (state) return state
  const config = useConfig()
  const log = options.log ?? useLogger('mongo')
  const client = createClient(config, config.mongoUser, config.mongoPassword)
  const deadline = Date.now() + (options.timeoutMs ?? 120_000)
  for (let attempt = 1; ; attempt++) {
    try {
      await client.connect()
      const hello = (await client.db('admin').command({ hello: 1 })) as { isWritablePrimary?: boolean; setName?: string }
      if (hello.isWritablePrimary) break
      throw new Error(`connected, but not a writable primary (replica set ${hello.setName ?? 'unknown'})`)
    } catch (error) {
      if (Date.now() > deadline) {
        await client.close().catch(() => undefined)
        throw new Error(`MongoDB is not available: ${(error as Error).message}`, { cause: error })
      }
      log.warn('waiting for MongoDB primary', { attempt, err: error })
      await new Promise((resolve) => setTimeout(resolve, Math.min(5000, 500 * attempt)))
    }
  }
  const db = client.db(config.mongoDb)
  state = { client, db, collections: collectionsOf(db) }
  return state
}

/**
 * Boot step 2 after connecting: migrations under the `migrations` lock, every index and the read-only users
 * (`ensureReadOnlyUsers`).
 */
export async function prepareDatabase(log: Logger = useLogger('mongo')): Promise<void> {
  const { client, db } = useMongo()
  const config = useConfig()
  const version = await runMigrations(db, log)
  await ensureIndexes(db, config, log)
  const users = await ensureReadOnlyUsers(client, config, useKeys().mongoQueryPassword())
  log.info('database ready', { schemaVersion: version, queryUser: users.query })
  if (users.analytics) {
    log.info('analytics user ensured', {
      user: config.mongoAnalyticsUser,
      result: users.analytics,
      exposeMongo: config.exposeMongo,
      mongoExpressReadonly: config.mongoExpressReadonly,
    })
  }
}

/** The shared client and database. Throws before boot step 2 has connected. */
export function useMongo(): MongoState {
  if (!state) throw new Error('MongoDB is not connected yet')
  return state
}

/** Typed accessors of every scantor collection. */
export function useCollections(): ScantorCollections {
  return useMongo().collections
}

/** The client of the read-only `scantor_query` user, used only for user queries and exports (docs/api.md §5.2). */
export function useQueryMongo(): Promise<{ client: MongoClient; db: Db }> {
  queryState ??= (async () => {
    const config = useConfig()
    const client = createClient(config, QUERY_USER, useKeys().mongoQueryPassword())
    await client.connect()
    return { client, db: client.db(config.mongoDb) }
  })().catch((error: unknown) => {
    queryState = null
    throw error
  })
  return queryState
}

/** True when MongoDB answers a ping within a short timeout. */
export async function mongoReachable(): Promise<boolean> {
  if (!state) return false
  try {
    await state.db.command({ ping: 1 }, { timeoutMS: 3000 })
    return true
  } catch {
    return false
  }
}

export async function closeMongo(): Promise<void> {
  const query = queryState
  queryState = null
  if (query) await (await query.catch(() => null))?.client.close()
  if (state) {
    const { client } = state
    state = null
    await client.close()
  }
}

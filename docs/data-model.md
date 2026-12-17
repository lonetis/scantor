# Data model

This document defines every piece of persistent state in scantor: the spaces documents live in, each MongoDB
collection (fields, types, meaning, example document, exact indexes and ownership rules), the state machines stored
in those documents and who may move them, the invariants and limits that implementations must uphold, the S3 bucket
layout, and a summary of the RabbitMQ objects. The REST representation of these documents is defined in
[api](api.md); the message formats on the broker are defined in [queue](queue.md); the system context is in
[architecture](architecture.md).

## 1. Conventions

| Topic | Rule |
|---|---|
| Database | One MongoDB 9.0 replica set (`rs0`), database `SCANTOR_MONGO_DB`, one `MongoClient` shared by better-auth and scantor. Connection: `SCANTOR_MONGO_URL` (no credentials) with `SCANTOR_MONGO_USER` / `SCANTOR_MONGO_PASSWORD`. User queries run on a second client logged in as the read-only user `scantor_query` ([api](api.md) §5.2). |
| Collection names | scantor collections: plural camelCase (`tasks`, `testRunAnalyses`). better-auth collections: the singular model names its Mongo adapter creates (`user`, `apikey`, …). No name collides. |
| Ids | uuid v4 strings (`crypto.randomUUID()` / `uuid.NewString()`) stored as strings in `_id`. Exceptions: `analyses._id = "<scanId>-<seq>"`, `testRunAnalyses._id = "<testRunId>-<seq>"`, `scriptRunLogs._id = "<scriptRunId>-<chunk>"`, `editors._id` and `notificationSettings._id = <userId>`, `locks._id` and `meta._id` are fixed names (`meta`: `schema`, `disclaimer`, `optOutBlocklist`, §4.16). better-auth is configured with `advanced.database.generateId: () => crypto.randomUUID()`, so its ids are plain strings too. |
| Field and enum casing | camelCase for field names and for enum string values (`taskError`, `workersPending`). Event types are dotted camelCase (`scan.stateChanged`). |
| Timestamps | BSON `Date` in MongoDB, ISO 8601 UTC strings with milliseconds in the REST API. Every scantor document has `createdAt` and `updatedAt` unless stated otherwise. |
| Units | Durations are integer milliseconds with suffix `Ms`; memory is integer MiB with suffix `MiB`; byte counts are integers with suffix `Bytes` or the field name `bytes`/`size`. |
| Spaces and creators | Every task, script, scan, upload and credential lives in one space (§2.1): `spaceId` (*internal*; the user id of a personal space, the group id of a group space) and `groupId` (`spaceId` for a group space, else null). Documents derived from them copy their parent's space and follow it when it moves (§2.2). `userId` (string, the better-auth `user._id`) is the **creator**: the user whose request created the document, set from the principal, or copied from the parent for documents the system derives (analyses, workers, events); it never changes. Access, caps, quotas, job concurrency, notifications and purges key on the space, never on `userId`. A request never supplies `spaceId`, `groupId` or `userId`; it names a target group, which the server resolves. |
| Representation | The API maps `_id` → `id`, omits fields marked *internal* below (among them `spaceId`), adds `group` (`{id, name}` or null) and `ownerId` (the user of a personal space, else null) next to `groupId` on the representations of documents of a space (§2.2; workers and events carry none, [api](api.md) §2), and masks secrets. |
| Encrypted values | Format `enc:v1:<base64url(iv, 12 bytes)>:<base64url(ciphertext ‖ tag)>`, AES-256-GCM with an HKDF key ([architecture](architecture.md) §9), AAD = `<collection>:<_id>:<field or JSON pointer>`. Used for git credentials, ntfy access tokens, `writeOnly` config values and script-run secrets. |
| Index management | The orchestrator creates every index at boot with `createIndexes` (idempotent) and never drops one: a migration that supersedes an index drops it by key pattern (§2.3), and the index sync drops the TTL index of `optOutRequests` while its retention is 0 (§4.24). TTL durations that come from env are applied with `collMod` when they differ. Boot step 3 creates the indexes better-auth declares (field `unique`/`index` attributes and table indexes of `$context.tables`; unique only for required fields) under better-auth's own index names, because the MongoDB adapter creates only the table-level ones, lazily and by name (§3, [auth](auth.md) §2.1). |
| Schema version | `meta` document `schema` holds the data-model version (2, §2.3). Migrations run at boot under the `migrations` lock, before the indexes are ensured. |
| Writes to better-auth data | Only through better-auth (`auth.api.*`, `ctx.internalAdapter`, `ctx.adapter`). Scantor reads `user` and `apikey` directly only for listings. |

## 2. Collection overview

| Collection | Space (§2.2) | Purpose | Retention |
|---|---|---|---|
| better-auth (`user`, `session`, `account`, `verification`, `passkey`, `jwks`, `apikey`, `oauth*`) | – (per user) | identities, sessions, API keys, OAuth/MCP | better-auth |
| `tasks` | own, chosen at create | task identity, workspace cache, revision pointers | until task delete |
| `revisions` | the task's | immutable numbered builds of a task | until task delete |
| `testRuns` | the task's | test-run state and summary | TTL `expiresAt` |
| `testRunAnalyses` | – (via `testRunId`) | per-analysis output of test runs | TTL `expiresAt` |
| `scans` | own, chosen at start | scan intent, effective configs, settings, scheduling, stats, conditions | tombstone TTL `purgeAfter` |
| `analyses` | – (via `scanId`) | one doc per analysis | deleted with the scan |
| `workers` | the scan's | desired and actual worker containers | TTL `expiresAt` after stop |
| `nodes` | – (admin) | node identity, token hash, capacity, liveness, latest node metrics | until node delete |
| `nodeMetrics` | – (admin) | the node metrics history: one sample per node and new node metrics sample | TTL `at` (`SCANTOR_NODE_METRICS_RETENTION`); deleted with the node |
| `credentials` | own, chosen at create | encrypted git credentials | until deleted |
| `uploads` | own, chosen at create | uploaded list files for templates | until deleted |
| `events` | the subject's (nullable) | timeline of scans, workers, nodes, revisions, moves | TTL `at` |
| `jobs` | the subject's (nullable) | resumable background work | TTL `expiresAt` after finish |
| `locks` | – | lease locks for singleton loops | renewed leases |
| `exports` | the scan's | background exports: one JSONL or CSV object, or a parquet export's parts, totals and final objects | TTL `expiresAt` |
| `editors` | – (`_id` = userId) | per-user editor container state | permanent (small) |
| `notificationSettings` | – (`_id` = userId) | per-user push notification channels (ntfy) | until the user is purged |
| `scripts` | own, chosen at create | script identity, workspace cache, describe, latest run | until script delete |
| `scriptRuns` | the script's | one doc per script run: input, sealed secrets, source, image, container, outcome, outputs, log state | `scripts-gc` sweep after `expiresAt` |
| `scriptRunLogs` | – (via `scriptRunId`) | log chunks of script runs | deleted with the run |
| `bundles` | the task's | one bundle per revision: state, image name, platform, archive key, size and hash | TTL `expiresAt` |
| `groups` | – (admin; it defines a group space) | admin-managed sets of users that share a group space | until group delete |
| `optOuts` | – (admin) | the opt-out list: one opt-out target per document, with its resolution | until deleted |
| `optOutRequests` | – (admin) | submissions of the opt-out form with their previews and decision | pending: until decided; decided: TTL `decidedAt` (`SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS`) |
| `meta` | – | schema version, disclaimer content, compiled blocklist | permanent |

### 2.1 Spaces and groups

Every task, script, scan, upload and credential lives in exactly one **space**: the **personal space** of one user
or the **group space** of a **group** (§4.22), an admin-managed set of users (its **members**, without roles). The
space decides who may access a document (the user of a personal space or the current members of a group, plus
admins), which limits apply to it (§2.2) and in which workspace its folder lies: a personal workspace is the subpath
`<userId>` of the volume `scantor-workspaces`, the **group workspace** of a group space is `groups/<groupId>`
([editor](editor.md) §3). A group's task or script is addressed by its **qualified name** `<group>/<name>`
(`team-a/echo`, `team-a/echo@3`); a bare name always means the caller's personal space. "Owner" in the ownership
rules (§5) and in the ownership helpers ([auth](auth.md) §9) means the space. Account-level documents have no space
and stay per user: API keys, the editor (`editors`), notification settings.

### 2.2 Space fields

Every document of the collections below has both fields, always written explicitly (never missing after the
migration of §2.3):

| Field | Type | Meaning |
|---|---|---|
| `spaceId` | uuid (nullable only on `jobs` and `events`) | *internal*; the user id of a personal space or the group id of a group space; null only for events and jobs without a space (node and security events, system jobs migrated without a user) |
| `groupId` | uuid \| null | `spaceId` when the space is a group, else null. Invariant: `groupId ∈ {null, spaceId}` |

| Collection | Space | Changed by |
|---|---|---|
| `tasks`, `scripts`, `uploads`, `credentials` | chosen at create: the caller's personal space, or the request's `group` (a group the caller is a member of; admins any group) | `moveTask`, `moveScript`, `moveUpload`, `moveCredential` |
| `scans` | chosen at start: omitted `group` = the group of the revision's task (the caller's personal space for a personal task), null = the caller's personal space, a group = that group; a restart clone stays in the original's space | `moveScan` |
| `revisions`, `testRuns`, `bundles` | copied from the task at create, then following the task right after the insert (`followTaskSpace`) | cascade of a task move |
| `scriptRuns` | copied from the script at start | cascade of a script move |
| `workers`, `exports` | copied from the scan at insert, then following the scan right after the insert (`followScanSpace`); placement also realigns every worker whose space differs from its scan's in each pass, and the export job aligns the export with the scan's space before marking it ready | cascade of a scan move |
| `jobs` | copied from the subject (`userPurge`: the purged user's personal space; `notification`: the recipient's personal space; `groupDelete`: the group); the jobs of revisions, test runs, bundles, scans and exports follow their subject like it | cascade of a move of the subject or its parent |
| `events` | copied from the subject (null for node and security events) | cascade of a scan move (events with that `scanId`) |

`analyses`, `testRunAnalyses` and `scriptRunLogs` have no space fields: they are reached only through their scan,
test run or script run. The cascades are not transactional; each touches only documents that are still elsewhere, so
repeating it finishes one an earlier call left behind, and the move marker of tasks and scripts (§6.14) lets the GC
finish an interrupted one.

A derived document is inserted from a parent read a moment earlier, so a move that cascades between that read and the
insert would leave it in the old space. Every such insert therefore follows its parent afterwards: it writes the
parent's current space onto the new document (and its job) and reads the parent again until the space it wrote is
still the parent's (`followTaskSpace` in `services/tasks/follow.ts` for revisions, test runs and bundles,
`followScanSpace` in `services/scans/follow.ts` for workers, exports and the jobs of a scan and its exports). Moves
and their rollbacks update the parent first and cascade after, so the parent document is authoritative: a move whose
cascade a concurrent move overtakes cascades again to the parent's current space, and a rolled-back move cascades the
derived documents back.

`userId` names the **creator**, not the space: the acting user of the request that created the document (the creator
of a task, script, upload or credential, the starter of a scan or test run, the restarter of a restart clone, the
publisher of a revision, the starter of a script run, the requester of an export, bundle or job). Documents the system
derives from a parent copy the parent's `userId` (analyses and workers from the scan, test-run analyses from the test
run, events from their subject). It never changes, also not when the document moves, and it may name a user who was
deleted meanwhile (group resources outlive their creator). Analyses keep `userId = scan.userId`, so the analysis query
scope `{scanId, userId: scan.userId}` ([api](api.md) §5.2) holds across moves.

What keys on the space:

| Concern | Per space |
|---|---|
| access | members of the space and admins ([auth](auth.md) §9); a user's list covers every space the user can access, an admin's every space, unless the request selects one (`group`, `userId` = that user's personal space, or `mine` = the caller's personal space and groups) |
| uniqueness | task, script and credential names, upload content hashes (unique indexes `{spaceId, …}`) |
| privileged revisions | the space's flag: `user.canRunPrivileged` (never while the user is banned) or `group.canRunPrivileged` ([auth](auth.md) §6.2) |
| worker cap | active workers of the space (counted by the space of each worker's scan, which `workers.spaceId` follows) against `user.maxWorkers` or `group.maxWorkers`; pending reasons `userMaxWorkers` / `groupMaxWorkers` ([nodes](nodes.md) §12.8). A purged user's space and a missing or deleting group are not placeable |
| storage quota | `SCANTOR_USER_STORAGE_QUOTA_BYTES` per space: files of the space's scans, stored test-run files and script-run outputs |
| workspace size | `SCANTOR_WORKSPACE_MAX_BYTES` per workspace (personal or group) |
| job concurrency | `perUserConcurrency` of a job kind counts per `jobs.spaceId` (exports, script runs, bundles), whoever started the jobs |
| notifications | the subject's space: its user, or every current member of the group, each under their own settings |
| lockout and purge | a ban or a deletion stops only the scans and script runs of the user's personal space, and a deletion deletes only that space (§5) |

Two concerns stay per acting user: helper slots (`SCANTOR_HELPER_CONCURRENCY_PER_USER`) and query slots
(`SCANTOR_USER_MAX_CONCURRENT_QUERIES` for queries, aggregations and inline exports).

### 2.3 Schema version 2: the `spaces` migration

Migration `{version: 2, name: "spaces"}` (`orchestrator/server/utils/mongo.ts`) introduced the space fields. It is
idempotent and runs once under the `migrations` lock:

1. Backfill: in `tasks`, `revisions`, `testRuns`, `bundles`, `scans`, `workers`, `exports`, `uploads`,
   `credentials`, `scripts`, `scriptRuns`, `jobs` and `events`, every document without `spaceId` gets the personal
   space of its creator: `updateMany({spaceId: {$exists: false}}, [{$set: {spaceId: {$ifNull: ["$userId", null]},
   groupId: null}}])`. Jobs and events without a user (null or absent `userId`) get `spaceId: null`.
2. Index drops: `ensureIndexes` never drops an index, so the migration drops the superseded `userId` indexes itself,
   found by key pattern (their names may differ): `tasks {userId, name}` (unique) and `{userId, createdAt, _id}`,
   `scripts {userId, name}` (unique) and `{userId, createdAt, _id}`, `credentials {userId, name}` (unique),
   `uploads {userId, sha256}` (unique) and `{userId, createdAt}`, `revisions`, `testRuns`, `jobs`, `exports`,
   `bundles` and `scriptRuns` `{userId, createdAt}`, `scans {userId, createdAt, _id}`, `workers {userId, state}`,
   `events {userId, at}`. A unique `{userId, name}` would otherwise refuse a personal and a group task of the same
   name by the same creator.
3. `ensureIndexes` then creates the space indexes of §4: unique `{spaceId, name}` on `tasks`, `scripts` and
   `credentials`, unique `{spaceId, sha256}` on `uploads`, `{spaceId, createdAt: -1, …}` list indexes, `workers
   {spaceId, state}` (placement caps), `events {spaceId, at}`, `jobs {"subject.id"}` (move cascades), `testRuns
   {uploadIds}` and `tasks {"source.git.credentialId"}` (the checks of `moveUpload` and `moveCredential`), the
   partial move-marker indexes `{"moving.from.spaceId"}` and `{"moving.at"}` on `tasks` and `scripts` (only
   documents being moved are indexed: the deletion count of a group, a name still held by a folder moving out, the
   GC's stale moves), and the `groups` indexes (§4.22).

S3 keys are not rewritten: uploads and exports created before the migration keep their stored `key`
(`uploads/<userId>/<sha256>`, `exports/<userId>/<exportId>.<format>`), new ones are keyed per document (§9).

There is no downgrade: an older build would recreate the unique `{userId, name}` indexes, which a creator's personal
and group task of the same name violate. Every component of a deployment is upgraded together, because a document an
older component writes after the migration has no space fields and nothing backfills it later.

### 2.4 Memberships and freshness

The membership of a user is `groups.memberIds` (§4.22), read fresh for every user request: the auth middleware loads
the ids of the live groups (`deletingAt: null`) the user is a member of (index `{memberIds: 1}`) and puts them on the
principal (`groupIds`, [auth](auth.md) §5.5). They never come from the 30 s user cache or from the snapshot of an MCP
capability; a failing lookup answers 503 `unavailable`, never 401. A removed member therefore loses access with the
next request. Bounded windows remain: a long-poll (`wait`) or stream already in flight may still serve an ex-member
until it ends, and an editor that mounts the group stops synchronously through the membership hook, with the reaper as
backstop ([editor](editor.md) §6.5). Notification deliveries re-check the recipient's access when they run.

## 3. better-auth collections

Adapter: `mongodbAdapter(db, { client, usePlural: false })` from `better-auth/adapters/mongodb` (transactions
on, which needs the replica set). The adapter maps `id` ↔ `_id`. Collections are created lazily; their
indexes (for example `session.token`, `user.email`, `apikey.key`) are created at boot by the orchestrator
from better-auth's table metadata under better-auth's own names, because the adapter creates only the
table-level ones, lazily ([auth](auth.md) §2.1).

| Collection | Added by | Purpose | Notable fields |
|---|---|---|---|
| `user` | core + `admin()` + scantor `user.additionalFields` | accounts | `name`, `email` (unique), `emailVerified`, `image`, `role` (`admin`\|`user`), `banned`, `banReason`, `banExpires`, `canRunPrivileged`, `maxWorkers`, `createdAt`, `updatedAt` |
| `session` | core + `admin()` | browser sessions (cookie `scantor.session_token`, named `__Secure-scantor.session_token` on https; 7 days, refreshed daily) | `token`, `userId`, `expiresAt`, `ipAddress`, `userAgent`, `impersonatedBy` |
| `account` | core | credential accounts (`providerId: "credential"` holds the password hash) | `accountId`, `providerId`, `userId`, `password` |
| `verification` | core | short-lived values; also OAuth state and DPoP replay reservations (`identifier: "dpop-proof:<key>"`) | `identifier`, `value`, `expiresAt` |
| `passkey` | `@better-auth/passkey` | WebAuthn credentials | `name`, `publicKey`, `userId`, `credentialID`, `counter`, `deviceType`, `backedUp`, `transports`, `aaguid` |
| `jwks` | `jwt()` | signing keys of OAuth access tokens for MCP (private key encrypted by better-auth); keys that cannot be decrypted with the current `SCANTOR_SECRET` are deleted at boot | `publicKey`, `privateKey`, `alg`, `crv`, `expiresAt` |
| `apikey` | `@better-auth/api-key` | user API keys (stored hashed) | `configId` (`default` = CLI/MCP-client keys, `editor` = per-user editor key), `name`, `start`, `prefix`, `key` (base64url SHA-256), `referenceId` (= userId), `enabled`, `expiresAt`, `lastRequest`, `requestCount`, `rateLimitEnabled` (false), `metadata`. `prefix` is `sk_scantor_` for configId `default` and `sk_scantor_editor_` for configId `editor` (key = prefix + 64 letters); `start` stores the first 15 (`default`) or 22 (`editor`) characters for display ([auth](auth.md) §8.1) |
| `oauthClient`, `oauthConsent`, `oauthAccessToken`, `oauthRefreshToken`, `oauthResource`, `oauthClientResource`, `oauthClientAssertion` | `@better-auth/oauth-provider` (used by `@better-auth/mcp`; `@better-auth/cimd` registers metadata-document clients in `oauthClient`) | OAuth 2.1 authorization server for MCP clients | `clientId`, `redirectUris`, `userId`, `scopes`, … |

Scantor additional user fields (declared with `input: false`, so only server code sets them):

| Field | Type | Default | Meaning |
|---|---|---|---|
| `canRunPrivileged` | boolean | `false` | admin-set; the privileged flag of the user's personal space: required to publish or start privileged (DinD) tasks there (never honoured while the user is banned); group spaces use `groups.canRunPrivileged` |
| `maxWorkers` | integer ≥ 0 | `SCANTOR_USER_MAX_WORKERS` at user creation | admin-set cap on the active workers of the user's personal space across all its scans; `0` = unlimited; group spaces use `groups.maxWorkers` |

```json
{
  "_id": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "name": "Louis",
  "email": "louis@example.com",
  "emailVerified": false,
  "role": "admin",
  "banned": false,
  "canRunPrivileged": false,
  "maxWorkers": 0,
  "createdAt": { "$date": "2026-10-21T08:00:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T08:00:00.000Z" }
}
```

## 4. Scantor collections

Field tables use: **Req** ✓ = always present; – = optional or nullable. *internal* = never returned by the
API. The examples are documents of a personal space (`spaceId` = `userId`, `groupId` null) unless they show a group
space.

### 4.1 `tasks`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | task id |
| `userId` | uuid | ✓ | creator (§2.2) |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the task's space (§2.2): chosen at create, changed only by `moveTask`; `spaceId` *internal* |
| `name` | slug | ✓ | `^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$`, must not match the uuid pattern or a reserved name (`upload`, `import-git`, `new`, `latest`), unique per space (also against tasks being deleted or moved in), immutable. Workspace folder name (`<name>/` in the space's workspace); a group task's qualified name is `<group>/<name>`. At publish, manifest `name` must equal it. |
| `language` | `python`\|`typescript`\|`javascript`\|`go` | ✓ | from the creating request or manifest; updated from the manifest of every successful publish |
| `description` | string ≤ 500 | – | from the manifest |
| `source` | object | ✓ | `{kind: "scaffold"\|"upload"\|"git", template?: string, git?: GitSource}` — how the workspace was created |
| `source.git` | GitSource | – | `{url, ref, path, credentialId?, commit, packSha256, pulledAt}`; `packSha256` = workspace pack hash right after the last import/pull (local-change detection for pull); `credentialId` names a credential of the task's space at import and is kept by a move, but a pull uses it only while it is in the task's current space |
| `workspace` | object | ✓ | cache, updated whenever a helper computes a summary: `{packSha256: string\|null, fileCount, bytes, checkedAt, lastSyncSha256: string\|null}` |
| `workspace.lastSyncSha256` | string \| null | ✓ | workspace pack hash right after the last upload, git import or git pull (set by those operations only; editor and file-route writes never set it); lets repeated uploads of the same folder pass the conflict check ([tasks](tasks.md) §13) |
| `revisionSeq` | int ≥ 0 | ✓ | last allocated revision number; incremented atomically by publish |
| `latestRevision` | RevisionPointer \| null | ✓ | highest-numbered revision: `{id, number, state, packSha256, createdAt}` |
| `latestReadyRevision` | RevisionPointer \| null | ✓ | highest-numbered `ready` revision; target of `@latest` |
| `privileged` | boolean | ✓ | `settingsDefaults.privileged` of `latestReadyRevision` |
| `deletingAt` | Date \| null | – | set by `deleteTask` before it checks for scans (rolled back on 409 `taskInUse`) and before its `taskDelete` job is created; the task then behaves as not found, and so do its revisions, also when a create body addresses one by id |
| `moving` | MoveMarker \| null | – | *internal*; `{from: {spaceId, groupId}, to: {spaceId, groupId}, at}` while `moveTask` runs (§6.14): set together with the new `spaceId`/`groupId` before the folder moves, null again once the folder and the derived documents followed. While it is set, deletion, an upload into the task, file writes, publishes and another move are refused (409 `invalidState`), and a new task of the same name in the source space never takes over the folder ([tasks](tasks.md) §13.1 "Moving a task") |
| `createdAt`, `updatedAt` | Date | ✓ | |

Derived (API only): `workspace.dirty = workspace.packSha256 != latestRevision.packSha256` (the last
published content, whatever its build outcome; true when there is no revision yet). All pack hashes are
SHA-256 of the uncompressed deterministic tar ([tasks](tasks.md) §9.2).

```json
{
  "_id": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "name": "echo",
  "language": "python",
  "description": "Echo a greeting",
  "source": { "kind": "scaffold", "template": "single" },
  "workspace": { "packSha256": "a3f1…9c", "fileCount": 9, "bytes": 14336, "checkedAt": { "$date": "2026-10-21T09:00:00.000Z" }, "lastSyncSha256": null },
  "revisionSeq": 3,
  "latestRevision": { "id": "c1d2…", "number": 3, "state": "ready", "packSha256": "a3f1…9c", "createdAt": { "$date": "2026-10-21T09:01:00.000Z" } },
  "latestReadyRevision": { "id": "c1d2…", "number": 3, "state": "ready", "packSha256": "a3f1…9c", "createdAt": { "$date": "2026-10-21T09:01:00.000Z" } },
  "privileged": false,
  "deletingAt": null,
  "moving": null,
  "createdAt": { "$date": "2026-10-21T08:30:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T09:02:10.000Z" }
}
```

Indexes:

| Keys | Options | Serves |
|---|---|---|
| `{spaceId: 1, name: 1}` | unique | name lookup (bare and qualified names), uniqueness per space |
| `{spaceId: 1, createdAt: -1, _id: -1}` | | list |
| `{"moving.from.spaceId": 1}` | `partialFilterExpression: {"moving.from.spaceId": {$exists: true}}` | tasks moving out of a space: the usage count of `deleteGroup`, a name still held by a folder moving out |
| `{"moving.at": 1}` | `partialFilterExpression: {"moving.at": {$exists: true}}` | stale moves (tasks GC) |
| `{"source.git.credentialId": 1}` | `partialFilterExpression: {"source.git.credentialId": {$type: "string"}}` | `moveCredential`: tasks of other spaces that pull with the credential |

### 4.2 `revisions`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | revision id; also the image tag |
| `userId` | uuid | ✓ | creator: the publisher (the acting user of `publishRevision` or `uploadTask`) |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the task's space, copied at create and cascaded by a task move; `spaceId` *internal* |
| `taskId`, `taskName` | uuid, slug | ✓ | parent task (name denormalised for `name@N` display; a group task's ref is qualified at read time, `team-a/echo@3`) |
| `number` | int ≥ 1 | ✓ | per-task sequence, never reused (failed builds consume numbers) |
| `state` | `queued`\|`building`\|`ready`\|`failed` | ✓ | §6.4 |
| `message` | string ≤ 500 | – | user note |
| `source` | object | ✓ | `{kind: "workspace"\|"upload"\|"git", packSha256, packBytes, fileCount, git?: {url, ref, path, commit, dirty}}`; `packBytes` = size of the stored tar.gz, `packSha256` = hash of the uncompressed tar; kind rules in [tasks](tasks.md) §10 |
| `snapshotKey` | string | ✓ | `snapshots/<taskId>/<packSha256>.tar.gz` |
| `manifest` | object | – | parsed, normalised `scantor.yaml` (set after `check-static`) |
| `language` | enum | – | from the manifest |
| `baseImage` | `{ref, digest}` | – | `SCANTOR_BASE` pinned by digest |
| `image` | object \| null | – | after push: `{repository: "tasks/<taskId>", tag: "<revisionId>", digest: "sha256:…", bytes, platform: {os, arch}}` |
| `description` | Description \| null | – | describe output, below |
| `settingsDefaults` | ScanSettings (without `nodeSelector`) | – | manifest `defaults` normalised (§4.5) |
| `privileged` | boolean | ✓ | manifest `defaults.privileged` |
| `buildLogKey` | string | ✓ | `build-logs/<revisionId>.ndjson` |
| `errors` | BuildError[] | ✓ | `[{phase, file?, line?, column?, message}]`, empty unless failed (warnings live in `description.warnings`). `phase` ∈ `pack`, `static`, `build`, `describe`, `check`, `push`, `platform` (task-pipeline phases); test runs additionally use `config` (input validation) and `schedule` (scheduling failure in local mode). `file` relative to the task root, `line`/`column` 1-based, `message` ≤ 4 KiB |
| `jobId` | uuid | ✓ | the `revisionBuild` job |
| `createdAt`, `startedAt`, `finishedAt`, `updatedAt` | Date | ✓/– | |

Description (also used by `testRuns.description`):

| Field | Type | Meaning |
|---|---|---|
| `protocolVersion` | int | negotiated connector protocol version |
| `connector` | `{language, version}` | from `hello` |
| `schemas` | `{taskConfig, scanConfig, analysisConfig, result}` | JSON Schema draft 2020-12; configs in input mode, result in output mode |
| `schedule` | `{kind: "template", template: "<name>"}` \| `{kind: "custom"}` | how scheduling runs |
| `secretPaths` | `{taskConfig, scanConfig, analysisConfig, result}`: JSON pointer arrays | paths of `writeOnly: true` values; `*` matches any array index or property name |
| `uploadPaths` | `{taskConfig, scanConfig}`: JSON pointer arrays | paths of `"x-scantor": "upload"` string fields (upload ids) |
| `fileRefPaths` | JSON pointer array | paths of `"x-scantor": "file"` objects in the Result schema |
| `warnings` | string[] | schema subset warnings and similar |

```json
{
  "_id": "c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "taskId": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c",
  "taskName": "echo",
  "number": 3,
  "state": "ready",
  "message": "add greeting option",
  "source": { "kind": "workspace", "packSha256": "a3f1…9c", "packBytes": 4211, "fileCount": 9 },
  "snapshotKey": "snapshots/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c/a3f1…9c.tar.gz",
  "manifest": { "scantor": 1, "name": "echo", "language": "python", "entry": "main.py", "defaults": { "processes": 2 } },
  "language": "python",
  "baseImage": { "ref": "ghcr.io/lonetis/scantor-base-python:1.4.0", "digest": "sha256:0d1e…" },
  "image": { "repository": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "tag": "c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "digest": "sha256:4e5f…", "bytes": 187654321, "platform": { "os": "linux", "arch": "amd64" } },
  "description": {
    "protocolVersion": 1,
    "connector": { "language": "python", "version": "1.4.0" },
    "schemas": { "taskConfig": { "type": "object" }, "scanConfig": { "type": "object" }, "analysisConfig": { "type": "object" }, "result": { "type": "object" } },
    "schedule": { "kind": "template", "template": "single" },
    "secretPaths": { "taskConfig": [], "scanConfig": [], "analysisConfig": [], "result": [] },
    "uploadPaths": { "taskConfig": [], "scanConfig": [] },
    "fileRefPaths": [],
    "warnings": []
  },
  "settingsDefaults": { "workers": 1, "processes": 2, "timeoutMs": 300000, "maxAttempts": 3, "backoff": { "initialMs": 5000, "factor": 2, "maxMs": 600000, "jitter": true }, "resources": { "cpus": 1, "memoryMiB": 512 }, "maxAnalysesPerProcess": 1000, "privileged": false },
  "privileged": false,
  "buildLogKey": "build-logs/c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f.ndjson",
  "errors": [],
  "jobId": "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d",
  "createdAt": { "$date": "2026-10-21T09:01:00.000Z" },
  "startedAt": { "$date": "2026-10-21T09:01:01.000Z" },
  "finishedAt": { "$date": "2026-10-21T09:01:48.000Z" },
  "updatedAt": { "$date": "2026-10-21T09:01:48.000Z" }
}
```

Indexes:

| Keys | Options | Serves |
|---|---|---|
| `{taskId: 1, number: 1}` | unique | `name@N`, uniqueness |
| `{taskId: 1, state: 1, number: -1}` | | `@latest`, list by state |
| `{taskId: 1, "source.packSha256": 1}` | | publish de-duplication |
| `{spaceId: 1, createdAt: -1}` | | per-space listing |

### 4.3 `testRuns`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | test run id |
| `userId` | uuid | ✓ | creator: the user who started the test run |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the task's space, copied at create and cascaded by a task move; `spaceId` *internal* |
| `taskId`, `taskName` | uuid, slug | ✓ | |
| `state` | `queued`\|`building`\|`running`\|`completed`\|`failed`\|`cancelled` | ✓ | §6.5. `completed` = ran to the end (analyses may have failed); `failed` = platform, build, describe, config or schedule failure |
| `input` | object | ✓ | `{taskConfig?, scanConfig?, analysisConfig?, limit, maxAttempts, timeoutMs}`: the configs as requested (secrets masked, no defaults filled, see `secrets`), `timeoutMs` as used (the request value, else the described manifest default) |
| `secrets` | object | – | *internal*; encrypted `writeOnly` input values, as on scans. Until the draft image is described the secret paths are unknown, so the requested configs are held encrypted as a whole under `secrets.request`. Validation adds the per-pointer encrypted values next to it (`secrets.taskConfig`, `scanConfig`, `analysisConfig`); `secrets.request` stays until the test run is terminal, so a job attempt that restarts (lost lease, orchestrator stop) validates the requested configs again, and it is removed when the run ends, is cancelled or its job fails |
| `uploadIds` | uuid[] | – | *internal*; the uploads the effective configs reference, recorded by the `testRun` job after it found them all in the task's space (an upload of another space counts as not found); `moveUpload` refuses an upload that an unfinished test run outside the target space references |
| `packSha256` | string | – | workspace pack hash used |
| `draftImage` | `{ref, digest, cached}` | – | `tasks/<taskId>:draft-<packSha256>`; `cached` = reused |
| `description` | Description | – | describe output of the draft image |
| `errors` | BuildError[] | ✓ | pipeline errors (`pack` … `platform`), input validation errors (phase `config`, one per issue: `"taskConfig /greeting: must be string"`) and scheduling failures (phase `schedule`) |
| `summary` | `{analyses, succeeded, failed}` | ✓ | |
| `buildLogKey`, `logKey` | string | ✓ | `test-runs/<id>/build.ndjson`, `test-runs/<id>/log.ndjson` |
| `jobId` | uuid | ✓ | |
| `createdAt`, `startedAt`, `finishedAt`, `updatedAt` | Date | ✓/– | |
| `expiresAt` | Date | ✓ | `createdAt + SCANTOR_TEST_RUN_RETENTION_DAYS` (TTL) |

```json
{
  "_id": "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "taskId": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c",
  "taskName": "echo",
  "state": "completed",
  "input": { "taskConfig": { "greeting": "Hi" }, "limit": 5, "maxAttempts": 1, "timeoutMs": 300000 },
  "packSha256": "b7c2…01",
  "draftImage": { "ref": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c:draft-b7c2…01", "digest": "sha256:aa01…", "cached": true },
  "description": { "protocolVersion": 1, "schedule": { "kind": "template", "template": "single" } },
  "errors": [],
  "summary": { "analyses": 1, "succeeded": 1, "failed": 0 },
  "buildLogKey": "test-runs/3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d/build.ndjson",
  "logKey": "test-runs/3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d/log.ndjson",
  "jobId": "b1c2d3e4-f5a6-4b7c-9d8e-0f1a2b3c4d5e",
  "createdAt": { "$date": "2026-10-21T09:10:00.000Z" },
  "startedAt": { "$date": "2026-10-21T09:10:00.500Z" },
  "finishedAt": { "$date": "2026-10-21T09:10:02.100Z" },
  "updatedAt": { "$date": "2026-10-21T09:10:02.100Z" },
  "expiresAt": { "$date": "2026-10-28T09:10:00.000Z" }
}
```

Indexes: `{taskId: 1, createdAt: -1}`, `{spaceId: 1, createdAt: -1, _id: -1}` (list),
`{uploadIds: 1}` with `partialFilterExpression: {uploadIds: {$type: "array"}}` (`moveUpload`), `{expiresAt: 1}` with
`expireAfterSeconds: 0`.

### 4.4 `testRunAnalyses`

Same field shapes as `analyses` (§4.6) with `_id = "<testRunId>-<seq>"`, `testRunId` instead of `scanId`, `userId`
copied from the test run (no space fields: they are reached through the test run),
`status ∈ {succeeded, failed}`, no `round`, `workerId`, `nodeId` or `executionId`, and `expiresAt` copied
from the test run. File keys are `test-runs/<testRunId>/files/<seq>/<fileId>/<safeName>`. The container's output is
untrusted, so the job keeps a file of a `result` event only when its `fileId` is a uuid v4 (unique within the
analysis), its name, size, hash and content type are well-formed and its path below the output directory is exactly
`files/<seq>/<fileId>/<safeName>`, and at most `SCANTOR_MAX_FILES_PER_ANALYSIS` per analysis.

```json
{
  "_id": "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d-0",
  "testRunId": "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "seq": 0,
  "status": "succeeded",
  "attempt": 1,
  "config": {},
  "result": { "text": "Hi" },
  "attempts": [],
  "files": [],
  "logTail": "",
  "timings": { "scheduledAt": { "$date": "2026-10-21T09:10:02.000Z" }, "startedAt": { "$date": "2026-10-21T09:10:02.000Z" }, "finishedAt": { "$date": "2026-10-21T09:10:02.040Z" }, "durationMs": 40 },
  "createdAt": { "$date": "2026-10-21T09:10:02.050Z" },
  "updatedAt": { "$date": "2026-10-21T09:10:02.050Z" },
  "expiresAt": { "$date": "2026-10-28T09:10:00.000Z" }
}
```

Indexes: `{testRunId: 1, seq: 1}` unique, `{expiresAt: 1}` with `expireAfterSeconds: 0`.

### 4.5 `scans`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | scan id; also names the queue `scantor.scan.<id>` and RabbitMQ user `scan-<id>` |
| `userId` | uuid | ✓ | creator: the caller of `startScan`, or of `restartScan` for a clone |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the scan's space (§2.2): the start's target (`group` omitted: the group of the revision's task, or the caller's personal space for a personal task; null: the caller's personal space; a group: that group); a clone stays in the original's space; changed only by `moveScan`; `spaceId` *internal* |
| `name` | string ≤ 100 | – | free-text label |
| `task` | `{id, name}` | ✓ | denormalised; survives task deletion. The task may live in another space than the scan (a scan started into a group from a personal revision, a moved scan or task) |
| `revision` | object | ✓ | `{id, number, language, repository: "tasks/<taskId>", digest, platform: {os, arch}, privileged, schedule: {kind, template?}}` |
| `state` | ScanState | ✓ | §6.1 |
| `stateReason` | `{code, message, at}` \| null | ✓ | why the last transition happened: `user`, `failureRate`, `schedulingFailed`, `completed`, `stalled`, `revisionUnavailable` |
| `taskConfig` | object | ✓ | effective task config; `writeOnly` values replaced by `"***"` |
| `scanConfig` | object | ✓ | effective scan config as requested (before template resolution); secrets `"***"` |
| `secrets` | object | ✓ | *internal*; `{taskConfig: {"<pointer>": "enc:v1:…"}, scanConfig: {…}}` |
| `secretPaths` | object | ✓ | copied from `revision.description.secretPaths`; drives masking of configs, analysis configs and results |
| `uploadIds` | uuid[] | ✓ | uploads referenced by configs; at start all in the scan's space. The runtime bootstrap loads them by these ids, so they keep working after a move of the scan or the upload |
| `settings` | ScanSettings | ✓ | effective settings (below) |
| `nodeAllocations` | `{nodeId, workers, maxWorkers}[]` (≤ 64) | – | node allocations and scan node limits, set by admins ([nodes](nodes.md) §12.9): `workers` (int ≥ 1 or null) keeps at least that many of the scan's runners on the node, `maxWorkers` (int ≥ 0 or null) is the most runners of the scan on the node. One entry per node, sorted by `nodeId`, each with at least one value, `workers ≤ maxWorkers` when both are set, Σ `workers` ≤ `settings.workers`; absent = none (an emptied list is unset). Written by `updateScanNodeAllocations`, `startScan` (admins), and the `deleteNode` cascade (every scan but `deleting` and `deleted` ones: a retry of failed analyses runs a terminal scan again); never copied by `restartScan`. Not part of `settings`: members cannot set it, a restart does not clone it, manifests and bundles never carry it |
| `round` | int ≥ 1 | ✓ | current retry-failed round |
| `scheduling` | Scheduling | ✓ | below |
| `stats` | Stats | ✓ | below |
| `conditions` | Condition[] (≤ 16) | ✓ | active conditions only, §4.5.4 |
| `breaker` | `{trippedAt, ratio, attempts, windowMs}` \| null | ✓ | last circuit-breaker trip |
| `clonedFrom` | uuid \| null | ✓ | source scan of a restart |
| `createdAt`, `updatedAt` | Date | ✓ | |
| `startedAt`, `pausedAt`, `completedAt`, `deletedAt` | Date \| null | ✓ | `completedAt` = time the scan last entered a terminal state |
| `purgeAfter` | Date | – | set when `deleted`; TTL purges the tombstone |

#### 4.5.1 ScanSettings

| Field | Type | Bounds | Live-mutable | Meaning |
|---|---|---|---|---|
| `workers` | int | 1 … `SCANTOR_MAX_WORKERS_PER_SCAN`, at least the sum of the node allocations | yes (`scaleScan`, `updateScanNodeAllocations`) | runner workers |
| `processes` | int | 1 … `SCANTOR_MAX_PROCESSES_PER_WORKER` | yes (`scaleScan`) | connector processes per worker |
| `timeoutMs` | int | 1000 … 86 400 000 | no (queue argument) | per-analysis timeout |
| `maxAttempts` | int | 1 … 20 | no | attempts per analysis per round |
| `backoff` | `{initialMs, factor, maxMs, jitter}` | `initialMs` ≥ 1000, `factor` 1 … 10, `initialMs` ≤ `maxMs` ≤ 86 400 000 | no | delay after failed attempt n = `min(maxMs, initialMs × factor^(n−1))`; with `jitter` a uniform value in [delay/2, delay] |
| `resources` | `{cpus, memoryMiB}` | `cpus` 0.1 … 64, `memoryMiB` 64 … 65 536 | no | **per process**; container = processes × value (+ 256 MiB memory overhead) |
| `maxAnalysesPerProcess` | int | 1 … 1 000 000 | no | recycle a process after this many analyses |
| `nodeSelector` | `{pool, labels}` | `pool` slug, `labels` ≤ 16 entries | no | placement filter; `pool` defaults to `shared` |
| `privileged` | boolean | – | no | copied from the revision; never user-supplied |

Fallbacks when the manifest omits a default (the manifest schema in [tasks](tasks.md) uses the same values):
`workers` 1, `processes` 1, `timeoutMs` 300000, `maxAttempts` 3,
`backoff` `{initialMs: 5000, factor: 2, maxMs: 600000, jitter: true}`, `resources` `{cpus: 1, memoryMiB: 512}`,
`maxAnalysesPerProcess` 1000.

The manifest (`schemas/task-manifest.schema.json`) writes durations and memory as strings; `check-static`
normalises them into `settingsDefaults`: `defaults.timeout` (`5m`) → `timeoutMs`, `defaults.backoff.initial` /
`defaults.backoff.max` (`5s` / `10m`) → `backoff.initialMs` / `backoff.maxMs`, `defaults.resources.memory`
(`512MiB`) → `resources.memoryMiB`. Every other field keeps its name. ScanSettings wherever they appear
(`settingsDefaults`, `scans.settings`, `StartScan.settings`, bootstrap) use only the normalised names;
`revisions.manifest` keeps the manifest's own names.

#### 4.5.2 Scheduling

| Field | Type | Meaning |
|---|---|---|
| `state` | `pending`\|`running`\|`done`\|`retrying`\|`failed` | §6.2 |
| `confirmed` | int ≥ 0 | contiguous published-and-confirmed prefix; only increases |
| `tailHash` | string \| null | `sha256:<hex>` of the canonical JSON of analysis config `confirmed − 1` |
| `epoch` | int ≥ 0 | incremented for every new scheduler worker |
| `restarts` | int ≥ 0 | scheduler crashes and retryable scheduler errors; > `SCANTOR_SCHEDULER_MAX_RESTARTS` fails scheduling |
| `resolved` | map key → Resolution | template resolutions; key `schedule` for an unwrapped template, `call:<n>` for the n-th wrapped template call (0-based) |
| `error` | ScantorError \| null | set when scheduling fails; once set, the scan ends `failed` |
| `startedAt`, `checkpointAt`, `doneAt` | Date \| null | |

Resolution: `{template, scanConfig, provenance: {…template-specific, e.g. listId, month, country, sourceUrl,
sha256, fetchedAt}, expectedTotal: int | null, at}`.

#### 4.5.3 Stats

| Field | Meaning |
|---|---|
| `pending`, `retrying`, `succeeded`, `failed`, `lost`, `cancelled` | analysis counts by status; exact after a recount, otherwise live `$inc` hints. For `cancelled` scans, `cancelled = scheduling.confirmed − succeeded − failed − lost` (never-run seqs are implicitly cancelled). |
| `expectedTotal` | int \| null; from the `schedule` resolution or the start-time estimate |
| `ratePerMin` | completions per minute over the ingestor's 5-minute window; decays to 0 once no results arrived for five minutes, and is 0 after an ingestor restart until the scan's next result ([queue](queue.md) §6.8) |
| `recountedAt` | Date \| null of the last authoritative recount (running scans every 60 s and on triggers; paused scans every 60 s while their hints changed since the last recount; terminal scans once more 2 minutes after entering the terminal state) |

#### 4.5.4 Conditions

Condition: `{type, severity: "info"|"warning"|"error", reason, message, since, updatedAt, details?}`; at most
one entry per type; removed when cleared.

| Type | Severity | Set by | Cleared when | `details` |
|---|---|---|---|---|
| `workersPending` | warning | reconciler | all desired workers placed | `{count, reasons: {<reason>: n}}`; reasons `noNodes`, `archMismatch`, `selectorMismatch`, `insufficientCapacity`, `userMaxWorkers` (personal space), `groupMaxWorkers` (group space), `dindUnavailable`, `diskLow`, `pullLimit`, `optOutNotApplied`, `nodeAllocation` (allocated runners whose nodes cannot take them now; the worker's `stateReason.message` names the filter), `scanNodeLimit` (every matching node holds the scan's node limit) ([nodes](nodes.md) §12.3, §12.9) |
| `crashLoop` | error | reconciler (node status), only when a worker reports `backoff` with a new `lastExit.at` and `exitCode ≠ 0` or `oomKilled`; exit code 0 (the runtime stopping after drain, stop or 401) never raises it | no worker of the scan in `backoff` for 5 min | `{workerId, nodeId, exitCode, oomKilled, restarts, logTail}` |
| `imagePullFailed` | error | reconciler (node status) | a pull of the image succeeds | `{nodeId, message}` |
| `workerErrors` | warning | runtime error reports | no report for 10 min | `{workerId, error}` (latest) |
| `schedulerRestarting` | warning | API (`POST /api/runtime/errors`, an in-process restart) / reconciler (a restarted scheduler of the current epoch that is not running) | a state poll of the current scheduler reports a schedule run in progress (`processes.busy: 1`, at least 1 s after the condition was raised), or scheduling ends | `{restarts, error}` |
| `schedulingFailed` | error | API (`scheduler/done` failed) / reconciler | never (scan ends `failed`) | `{error}` |
| `topologyFailed` | error | reconciler | topology ensured | `{message}` |
| `brokerAlarm` | error | reconciler (RabbitMQ health checks) | alarm gone | `{alarms}` |
| `breakerTripped` | error | ingestor | `resumeScan` | `{ratio, attempts, windowMs}` |
| `stalled` | warning | reconciler | never (informational on the finished scan) | `{lost}` |
| `clockSkew` | warning | reconciler | offsets back under 2 s | `{nodeId, offsetMs}` |

```json
{
  "_id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "name": "tranco top 100k",
  "task": { "id": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "name": "origins" },
  "revision": { "id": "c1d2e3f4-…", "number": 3, "language": "typescript", "repository": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "digest": "sha256:4e5f…", "platform": { "os": "linux", "arch": "amd64" }, "privileged": false, "schedule": { "kind": "template", "template": "tranco" } },
  "state": "running",
  "stateReason": null,
  "taskConfig": { "expectedStatus": 200, "apiKey": "***" },
  "scanConfig": { "list": "latest", "subdomains": false, "offset": 0, "limit": 100000 },
  "secrets": { "taskConfig": { "/apiKey": "enc:v1:q8Zk…:Xc0…" }, "scanConfig": {} },
  "secretPaths": { "taskConfig": ["/apiKey"], "scanConfig": [], "analysisConfig": [], "result": [] },
  "uploadIds": [],
  "settings": { "workers": 4, "processes": 2, "timeoutMs": 300000, "maxAttempts": 3, "backoff": { "initialMs": 5000, "factor": 2, "maxMs": 600000, "jitter": true }, "resources": { "cpus": 1, "memoryMiB": 512 }, "maxAnalysesPerProcess": 1000, "nodeSelector": { "pool": "shared", "labels": {} }, "privileged": false },
  "round": 1,
  "scheduling": { "state": "running", "confirmed": 42000, "tailHash": "sha256:9b1c…", "epoch": 1, "restarts": 0, "resolved": { "schedule": { "template": "tranco", "scanConfig": { "list": "262W9", "subdomains": false, "offset": 0, "limit": 100000 }, "provenance": { "listId": "262W9", "date": "2026-10-20", "sourceUrl": "https://tranco-list.eu/download/262W9/100000", "sha256": "77aa…", "fetchedAt": "2026-10-21T10:00:03.120Z" }, "expectedTotal": 100000, "at": { "$date": "2026-10-21T10:00:03.500Z" } } }, "error": null, "startedAt": { "$date": "2026-10-21T10:00:02.000Z" }, "checkpointAt": { "$date": "2026-10-21T10:05:00.000Z" }, "doneAt": null },
  "stats": { "pending": 0, "retrying": 17, "succeeded": 39811, "failed": 102, "lost": 0, "cancelled": 0, "expectedTotal": 100000, "ratePerMin": 8100, "recountedAt": { "$date": "2026-10-21T10:05:00.000Z" } },
  "conditions": [],
  "breaker": null,
  "clonedFrom": null,
  "createdAt": { "$date": "2026-10-21T10:00:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T10:05:00.000Z" },
  "startedAt": { "$date": "2026-10-21T10:00:01.000Z" },
  "pausedAt": null, "completedAt": null, "deletedAt": null
}
```

Indexes:

| Keys | Options | Serves |
|---|---|---|
| `{spaceId: 1, createdAt: -1, _id: -1}` | | list, storage quota, user purge |
| `{state: 1, updatedAt: 1}` | | reconciler (non-terminal scans), ingestor cache warm-up |
| `{"task.id": 1, state: 1}` | | `taskInUse` checks |
| `{"revision.id": 1}` | | revision usage |
| `{uploadIds: 1}` | | `uploadInUse` checks, `moveUpload`, the upload step of the user purge |
| `{"nodeAllocations.nodeId": 1}` | multikey | the `deleteNode` cascade, the scans with a node allocation on one node |
| `{purgeAfter: 1}` | `expireAfterSeconds: 0` | tombstone purge (only docs with the field) |

### 4.6 `analyses`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | string | ✓ | `"<scanId>-<seq>"`, built by the ingestor from the AMQP `user_id` scan and the message `seq` |
| `scanId` | uuid | ✓ | |
| `userId` | uuid | ✓ | copied from the scan, the scan's creator (defence in depth in query filters; a scan move changes neither). Analyses have no space fields: every access goes through the scan |
| `seq` | int | ✓ | 0 ≤ seq < 2^53 |
| `round` | int ≥ 1 | ✓ | round of the latest write |
| `status` | `pending`\|`retrying`\|`succeeded`\|`failed`\|`lost`\|`cancelled` | ✓ | §6.3 |
| `attempt` | int ≥ 0 | ✓ | latest attempt number in `round` (0 after a retry-failed reset) |
| `config` | object | – | analysis config (≤ `SCANTOR_MAX_ANALYSIS_CONFIG_BYTES`); absent for gap-filled `lost`/`cancelled` docs |
| `result` | object | – | only when `succeeded` (≤ `SCANTOR_MAX_RESULT_BYTES`) |
| `error` | ScantorError | – | final error (`failed`, `lost`) or latest error (`retrying`) |
| `attempts` | Attempt[] (≤ 10) | ✓ | most recent attempts across rounds (`$push` with `$slice: -10`) |
| `files` | FileRef[] | ✓ | files of the execution that produced the final status |
| `logTail` | string ≤ 32 KiB | – | captured stdout/stderr of the final attempt |
| `timings` | `{scheduledAt, startedAt, finishedAt, durationMs}` | – | of the final (or latest) attempt |
| `workerId`, `nodeId`, `executionId` | uuid | – | of the final (or latest) attempt |
| `createdAt`, `updatedAt` | Date | ✓ | first and last ingest write |

ScantorError (the unified, runtime-owned error model):

| Field | Type | Meaning |
|---|---|---|
| `type` | `taskError`\|`fatal`\|`retry`\|`timeout`\|`crash`\|`validation`\|`platform`\|`cancelled` | classification ([runtime](runtime.md)) |
| `message` | string ≤ 4 KiB | |
| `retryable` | boolean | |
| `phase` | `bootstrap`\|`schedule`\|`run`\|`validate`\|`upload`\|`publish`\|`platform`\|`ingest` | where it happened |
| `attempt` | int | |
| `stack` | string ≤ 16 KiB | optional |
| `details` | object ≤ 4 KiB | optional, type-specific: `{exitCode, signal, oomKilled}` for a `crash` of a connector process; `{deathReason, deathQueue, deliveryCount, acquiredCount}` for a dead-lettered analysis (values of the broker headers `x-first-death-reason`, `x-first-death-queue`, `x-delivery-count`, `x-acquired-count`, [queue](queue.md) §7) |
| `at` | Date | |

Attempt: `{attempt, round, executionId, workerId, nodeId, startedAt, finishedAt, durationMs, error: ScantorError | null, logTail}`
(`logTail` ≤ 4 KiB for non-final attempts).

FileRef: `{id: uuid, name: string, size: int, sha256: hex, contentType: string}`. `name` has 1–255 characters
and contains no NUL, `/` or `\` ([protocol](protocol.md) §5.6). The S3 `key` is stored as an *internal* extra
field on entries of `files[]` only.

```json
{
  "_id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f-1234",
  "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "seq": 1234,
  "round": 1,
  "status": "succeeded",
  "attempt": 2,
  "config": { "origin": "https://example.org" },
  "result": { "status": 200, "title": "Example", "screenshot": { "id": "e0c4…", "name": "screenshot.png", "size": 48213, "sha256": "9f86…", "contentType": "image/png" } },
  "attempts": [
    { "attempt": 1, "round": 1, "executionId": "a1…", "workerId": "w1…", "nodeId": "n1…", "startedAt": { "$date": "2026-10-21T10:01:00.000Z" }, "finishedAt": { "$date": "2026-10-21T10:01:30.000Z" }, "durationMs": 30000, "error": { "type": "timeout", "message": "run exceeded 30000 ms", "retryable": true, "phase": "run", "attempt": 1, "at": { "$date": "2026-10-21T10:01:30.000Z" } }, "logTail": "…" },
    { "attempt": 2, "round": 1, "executionId": "b2…", "workerId": "w2…", "nodeId": "n1…", "startedAt": { "$date": "2026-10-21T10:01:36.000Z" }, "finishedAt": { "$date": "2026-10-21T10:01:37.200Z" }, "durationMs": 1200, "error": null, "logTail": "" }
  ],
  "files": [ { "id": "e0c4…", "name": "screenshot.png", "size": 48213, "sha256": "9f86…", "contentType": "image/png", "key": "files/5e1f…/1234/b2…/e0c4…/screenshot.png" } ],
  "logTail": "fetching https://example.org\n",
  "timings": { "scheduledAt": { "$date": "2026-10-21T10:00:05.000Z" }, "startedAt": { "$date": "2026-10-21T10:01:36.000Z" }, "finishedAt": { "$date": "2026-10-21T10:01:37.200Z" }, "durationMs": 1200 },
  "workerId": "w2…", "nodeId": "n1…", "executionId": "b2…",
  "createdAt": { "$date": "2026-10-21T10:01:30.100Z" },
  "updatedAt": { "$date": "2026-10-21T10:01:37.400Z" }
}
```

Indexes:

| Keys | Options | Serves |
|---|---|---|
| `{scanId: 1, seq: 1}` | unique | pagination, exports, gap scans, batched deletes |
| `{scanId: 1, status: 1, seq: 1}` | | recount (`$group` by status), status filters, retry-failed cursor |

### 4.7 `workers`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | worker id; container `scantor-w-<id>`; token subject |
| `userId`, `scanId` | uuid | ✓ | `userId` copied from the scan (its creator) |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the scan's space, copied at creation and cascaded by a scan move; placement counts the active workers of a space against its worker cap (§2.2); `spaceId` *internal* |
| `role` | `scheduler`\|`runner` | ✓ | |
| `nodeId` | uuid \| null | ✓ | set once at assignment, never changes |
| `epoch` | int | ✓ | scheduler: the scan epoch it was created with; runners 0 |
| `state` | WorkerState | ✓ | §6.6 |
| `stateReason` | `{code, message, at}` \| null | ✓ | pending reasons (§4.5.4 `workersPending`), `backoff` cause, `lost` cause (`nodeOffline`, `nodeRevoked`, `nodeDeleted`) |
| `spec` | object | ✓ | `{repository, digest, resources: {cpus, memoryMiB}, privileged, dindMode: null\|"sysbox"\|"privileged", specHash}` |
| `processes` | object | ✓ | `{desired, assigned, applied, running}`: desired = `settings.processes` of the scan for runners, always 1 for the scheduler (at most one connector process); assigned = value sent to the node; applied = node-reported limits; running = runtime-reported open slots |
| `container` | object \| null | ✓ | `{id, name, startedAt, restarts, lastExit: {exitCode, oomKilled, at, logTail} \| null, nextRestartAt}` |
| `runtime` | object \| null | ✓ | `{version, protocolVersion, bootstrappedAt, lastSeenAt, lastError: ScantorError \| null, scheduler}`; `scheduler` is `{published, confirmed, nacked, backpressure}` from the latest state poll of a scheduler (its last poll follows its final confirms), null for runners |
| `logs` | object \| null | ✓ | on-demand tail: `{requestId, requestedAt, tailBytes, text, collectedAt, truncated}` |
| `createdAt`, `assignedAt`, `startedAt`, `stoppedAt`, `updatedAt` | Date \| null | ✓ | |
| `expiresAt` | Date | – | set on `stopped`/`lost` to `stoppedAt + 7 days` (TTL) |

The busy list of each worker (`busy[]` from state polls) is kept **in memory only** and served by
`listInflightAnalyses`.

```json
{
  "_id": "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "role": "runner",
  "nodeId": "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
  "epoch": 0,
  "state": "running",
  "stateReason": null,
  "spec": { "repository": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "digest": "sha256:4e5f…", "resources": { "cpus": 1, "memoryMiB": 512 }, "privileged": false, "dindMode": null, "specHash": "sha256:5d41…" },
  "processes": { "desired": 2, "assigned": 2, "applied": 2, "running": 2 },
  "container": { "id": "f1e2d3c4b5a6", "name": "scantor-w-9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", "startedAt": { "$date": "2026-10-21T10:00:20.000Z" }, "restarts": 0, "lastExit": null, "nextRestartAt": null },
  "runtime": { "version": "1.4.0", "protocolVersion": 1, "bootstrappedAt": { "$date": "2026-10-21T10:00:21.000Z" }, "lastSeenAt": { "$date": "2026-10-21T10:05:00.000Z" }, "lastError": null },
  "logs": null,
  "createdAt": { "$date": "2026-10-21T10:00:01.000Z" },
  "assignedAt": { "$date": "2026-10-21T10:00:01.200Z" },
  "startedAt": { "$date": "2026-10-21T10:00:20.000Z" },
  "stoppedAt": null,
  "updatedAt": { "$date": "2026-10-21T10:05:00.000Z" }
}
```

Indexes: `{scanId: 1, role: 1, state: 1}`, `{nodeId: 1, state: 1}`, `{spaceId: 1, state: 1}` (worker cap per
space), `{expiresAt: 1}` with `expireAfterSeconds: 0`.

### 4.8 `nodes`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | node id |
| `name` | slug | ✓ | unique; the built-in node record is named `builtin` |
| `builtIn` | boolean | ✓ | the master's node (exactly one; upserted at every boot) |
| `state` | `pending`\|`online`\|`offline`\|`revoked` | ✓ | §6.7 |
| `endpointProfile` | `internal`\|`public` | ✓ | `internal` only for the built-in node |
| `tokenHash` | hex SHA-256 \| null | ✓ | *internal*; null when revoked. For the built-in node it is the hash of the HKDF-derived token, rewritten at every boot |
| `tokenPrefix` | string | – | first 8 characters of the token (`snt_ab12`) for display |
| `tokenRotatedAt` | Date \| null | ✓ | |
| `pool` | slug | ✓ | default `shared` |
| `labels` | map string → string | ✓ | ≤ 32 entries; keys `^[a-z0-9]([a-z0-9._-]{0,61}[a-z0-9])?$`, values ≤ 63 chars |
| `maxWorkers` | int \| null | ✓ | the **admin worker limit** (persistent, set by `createNode`/`updateNode`); placement capacity = min(`info.maxWorkers`, `maxWorkers`) ([nodes](nodes.md) §12.2) |
| `cordoned` | boolean | ✓ | no new placements; existing workers stay |
| `instance` | `{id, version, startedAt, lastSeenAt}` \| null | ✓ | lease holder; the lease is live while `lastSeenAt > now − SCANTOR_NODE_OFFLINE_AFTER` |
| `info` | object \| null | ✓ | last report: `{version, hostname, os, arch, kernel, dockerVersion, cpus, memoryBytes, diskFreeBytes, dindMode: "disabled"\|"sysbox"\|"privileged", maxWorkers, egressDenyApplied, networkIsolated?, clockOffsetMs, resolver?, optOut?}`. `dindMode` is the **effective** mode (daemon `SCANTOR_NODE_DIND`, but a node configured for `sysbox` without the `sysbox-runc` runtime reports `disabled`); `maxWorkers` is the daemon's value: `SCANTOR_NODE_MAX_WORKERS` or its `maxWorkers` daemon override (0 → number of CPUs); `resolver` is the node resolver's report `{mode, state, address?, kept, error, detail?, since, spec?, ipv6, upstreamOk, stats}` ([nodes](nodes.md) §6.11.5), absent until a daemon that runs a node resolver reported it (a hello replaces `info`, so a hello without one leaves none) and null when its report failed validation; its `stats` carry `optOutDomains` (opted-out names the serving resolver refuses) and `blocked` (queries it refused). `optOut` is the opt-out table's report `{state: "applied"\|"failed"\|"disabled", revision, sha256, v4, v6, domains, error, networks, since}` ([nodes](nodes.md) §9.4): `revision` and `sha256` of the blocklist the kernel table enforces (null before this daemon process applied one), the counts of the held list, `error` a fixed code (with `applied`, `fetchFailed` or `tooLarge` mean a newer list could not be fetched and the previous one is still enforced), `networks` the worker networks whose bridges the applied table matches (sorted; `scantor-egress` gates test runs), `since` the time `state` or `error` last changed. It is parsed apart like `resolver`: absent until a daemon that enforces opt-outs reported it (a previous-minor daemon never does; a new daemon process omits it until its first assignments response), replaced by a hello, merged by a status only when sent, null when invalid (never refused) |
| `daemonConfig` | `{instanceId, values, sources, warnings, appliedOverridesRev, rejected, reportedAt}` \| null | – | the daemon configuration last reported by the daemon instance `instanceId` ([nodes](nodes.md) §6.12.1); `sources` and `rejected` mirror the structure of `values` (`{dns: {mode: "override"}}`, never dotted keys). Replaced by every hello (null without a report) and by every status of the current instance that carries one; null when the report failed validation. Absent in documents written before daemon overrides existed: absent = null |
| `daemonOverrides` | `{instanceId, values, rev, updatedAt, updatedBy}` \| null | – | the daemon overrides set for the daemon instance `instanceId` ([nodes](nodes.md) §6.12.3): `values` holds only the overridden keys (`dns` nested), `rev` counts the writes for this instance (from 1), `updatedBy` is the admin's user id. Written only by `updateNodeDaemonOverrides`/`deleteNodeDaemonOverrides` with a conditional update on `rev`; set to null by a hello of a new instance. Absent = null |
| `metrics` | object \| null | – | the node metrics of the latest status that carried them ([nodes](nodes.md) §6.13, [api](api.md) §7.3): `{at, receivedAt, windowMs?, cpu?: {cores?, usage?, user?, system?, iowait?, steal?}, load?: {load1?, load5?, load15?}, memory?: {totalBytes?, availableBytes?, usedBytes?, swapTotalBytes?, swapUsedBytes?}, disk?: {totalBytes?, freeBytes?, availBytes?}, network?: {rxBytesPerSec?, txBytesPerSec?, interfaces: [{name, default, rxBytesPerSec?, txBytesPerSec?}]}, workers?: {count?, cpuCores?, memoryBytes?, rxBytesPerSec?, txBytesPerSec?}, helper?: {state, error?}}`, the report without its version `v`: `at` (Date) the sample time on the daemon's clock (the receive time when the daemon sent none), `receivedAt` (Date) the master's; an unmeasured section or key is absent; ratios lie in [0, 1], byte counts are whole bytes, `windowMs` is the span of the CPU shares, and every rate is per second (network rates between two samples of the metrics helper, worker rates between two stats samples of a container); with `workers.count` 0 every sum of `workers` is 0. Top level, not in `info`, which a hello replaces: only a status writes it (in its lease-conditional update), an absent report keeps it, an invalid one sets null. Absent on documents of nodes that never reported any = null |
| `resolverFailedState` | `failed`\|`degraded`\|`unreachable` \| null | – | *internal*, never in the API: the failing state the node resolver last entered and has not been reported `ready` after. Written by hello and status in the same update as the report: a failing report sets it, a `ready` report clears it, and `starting`, `disabled`, absent and invalid reports leave it alone; it outlives a hello, which replaces `info`. A `ready` report while it is set records `node.resolverReady` (§4.11, [nodes](nodes.md) §6.11.5). Absent = null |
| `assignmentsRev` | int ≥ 0 | ✓ | desired-state revision; incremented on every change of the node's desired set, log requests or daemon overrides |
| `lastSeenAt` | Date \| null | ✓ | last hello/status |
| `createdBy` | uuid \| null | ✓ | admin who created it (null for built-in) |
| `createdAt`, `updatedAt` | Date | ✓ | |

```json
{
  "_id": "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
  "name": "scan-eu-1",
  "builtIn": false,
  "state": "online",
  "endpointProfile": "public",
  "tokenHash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "tokenPrefix": "snt_3q8Z",
  "tokenRotatedAt": null,
  "pool": "shared",
  "labels": { "region": "eu" },
  "maxWorkers": null,
  "cordoned": false,
  "instance": { "id": "4c6f2b1e-9a8d-4e7f-b6c5-3d2e1f0a9b8c:7d1e", "version": "1.4.0", "startedAt": { "$date": "2026-10-21T07:00:00.000Z" }, "lastSeenAt": { "$date": "2026-10-21T10:05:10.000Z" } },
  "info": { "version": "1.4.0", "hostname": "scan-eu-1", "os": "linux", "arch": "amd64", "kernel": "6.8.0-48-generic", "dockerVersion": "29.9.2", "cpus": 16, "memoryBytes": 68719476736, "diskFreeBytes": 409600000000, "dindMode": "disabled", "maxWorkers": 8, "egressDenyApplied": true, "clockOffsetMs": -8 },
  "daemonConfig": null,
  "daemonOverrides": null,
  "metrics": {
    "at": { "$date": "2026-10-21T10:05:09.000Z" }, "receivedAt": { "$date": "2026-10-21T10:05:10.000Z" }, "windowMs": 10000,
    "cpu": { "cores": 16, "usage": 0.42, "user": 0.3, "system": 0.1, "iowait": 0.01, "steal": 0 },
    "load": { "load1": 6.2, "load5": 5.8, "load15": 5.1 },
    "memory": { "totalBytes": 68719476736, "availableBytes": 41231686042, "usedBytes": 27487790694, "swapTotalBytes": 0, "swapUsedBytes": 0 },
    "disk": { "totalBytes": 1000204886016, "freeBytes": 409600000000, "availBytes": 358400000000 },
    "network": { "rxBytesPerSec": 1250000, "txBytesPerSec": 640000, "interfaces": [{ "name": "eth0", "default": true, "rxBytesPerSec": 1250000, "txBytesPerSec": 640000 }] },
    "workers": { "count": 8, "cpuCores": 5.5, "memoryBytes": 6442450944, "rxBytesPerSec": 1100000, "txBytesPerSec": 600000 },
    "helper": { "state": "ready" }
  },
  "assignmentsRev": 43,
  "lastSeenAt": { "$date": "2026-10-21T10:05:10.000Z" },
  "createdBy": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "createdAt": { "$date": "2026-10-20T12:00:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T10:05:10.000Z" }
}
```

Indexes: `{name: 1}` unique; `{tokenHash: 1}` unique with `partialFilterExpression: {tokenHash: {$type: "string"}}`;
`{builtIn: 1}` unique with `partialFilterExpression: {builtIn: true}`; `{state: 1}`.

`createNode` and the built-in node's boot upsert set `daemonConfig`, `daemonOverrides` and `metrics` to null on insert
(`$setOnInsert`); older documents without them need no migration, because every reader treats an absent field as
null. Daemon overrides belong to one instance: the representation ([api](api.md) §2 `NodeDaemonConfig`) and the
assignments use `daemonOverrides` and `daemonConfig` only while their `instanceId` equals `instance.id`.

### 4.9 `credentials`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id`, `userId` | uuid | ✓ | `userId` = creator |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the credential's space: chosen at create, changed only by `moveCredential` (metadata only; the token stays sealed as it is). Only tasks of the same space import or pull with it, so a member never pulls with another member's personal token; `spaceId` *internal* |
| `kind` | `gitToken` | ✓ | HTTPS token for git import/pull |
| `name` | string ≤ 64 | ✓ | unique per space |
| `host` | string | ✓ | lowercase `host[:port]` the token is sent to (exact match) |
| `username` | string ≤ 128 | ✓ | Basic username (default `x-access-token`) |
| `secretEnc` | encrypted string | ✓ | *internal*; the token (HKDF label `credentials`) |
| `last4` | string | ✓ | last 4 characters for display |
| `lastUsedAt` | Date \| null | ✓ | |
| `createdAt`, `updatedAt` | Date | ✓ | |

```json
{
  "_id": "6f5e4d3c-2b1a-4f0e-9d8c-7b6a5f4e3d2c",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "6c1e9a4f-2d3b-4e5f-8a7b-9c0d1e2f3a4b",
  "groupId": "6c1e9a4f-2d3b-4e5f-8a7b-9c0d1e2f3a4b",
  "kind": "gitToken",
  "name": "github",
  "host": "github.com",
  "username": "x-access-token",
  "secretEnc": "enc:v1:3sK9qZ1mX0bVn4Tc:Q2lwaGVydGV4dEFuZFRhZw…",
  "last4": "9fQz",
  "lastUsedAt": null,
  "createdAt": { "$date": "2026-10-21T08:00:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T08:00:00.000Z" }
}
```

The example is a credential of the group space of §4.22, created by one of its members.

Indexes: `{spaceId: 1, name: 1}` unique (also the order of `listCredentials`, which lists one space).

### 4.10 `uploads`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id`, `userId` | uuid | ✓ | `userId` = creator |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the upload's space: chosen at create, changed only by `moveUpload` (metadata only); the user purge never rebinds an upload (§5, step 90); `spaceId` *internal* |
| `kind` | `list` | ✓ | newline-separated items for the `list` template (future kinds possible) |
| `name` | string ≤ 255 | ✓ | original file name (metadata only) |
| `contentType` | string | ✓ | |
| `bytes` | int | ✓ | ≤ `SCANTOR_MAX_UPLOAD_BYTES` |
| `sha256` | hex | ✓ | content hash; unique per space (an identical upload into the same space returns the existing doc) |
| `lines` | int | ✓ | non-empty lines (list kind): each line is trimmed of ASCII whitespace (space, `\t`, `\n`, `\v`, `\f`, `\r`); empty results do not count (the rule of [templates](templates.md) §9.2) |
| `key` | string | ✓ | *internal*; `uploads/<uploadId>`: one object per document, independent of space and creator. Uploads created before schema version 2 keep `uploads/<userId>/<sha256>` (§9) |
| `lastUsedAt` | Date \| null | ✓ | |
| `createdAt`, `updatedAt` | Date | ✓ | |

```json
{
  "_id": "4e3d2c1b-0a9f-4e8d-8c7b-6a5f4e3d2c1b",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "kind": "list",
  "name": "targets.txt",
  "contentType": "text/plain",
  "bytes": 182044,
  "sha256": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
  "lines": 10000,
  "key": "uploads/4e3d2c1b-0a9f-4e8d-8c7b-6a5f4e3d2c1b",
  "lastUsedAt": null,
  "createdAt": { "$date": "2026-10-21T08:10:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T08:10:00.000Z" }
}
```

Indexes: `{spaceId: 1, sha256: 1}` unique (de-duplication per space); `{spaceId: 1, createdAt: -1, _id: -1}` (list).

### 4.11 `events`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | |
| `at` | Date | ✓ | event time (TTL field) |
| `type` | string | ✓ | catalog below |
| `level` | `info`\|`warning`\|`error` | ✓ | |
| `userId` | uuid \| null | ✓ | creator of the subject (a scan's starter, a revision's publisher, a script run's starter, …); null for node, security and opt-out events |
| `spaceId`, `groupId` | uuid \| null, uuid \| null | ✓ | the subject's space at write time; null = admin-only (node, security and opt-out events). A scan move cascades it to the scan's events; a move event is written into the new space. `spaceId` *internal* |
| `scanId`, `taskId`, `revisionId`, `workerId`, `nodeId`, `scriptId`, `scriptRunId` | uuid | – | subject references |
| `message` | string ≤ 1 KiB | ✓ | human-readable |
| `data` | object ≤ 8 KiB | – | type-specific |

| Type | Level | Data |
|---|---|---|
| `scan.created` | info | `{revision, settings}` |
| `scan.stateChanged` | info/warning/error | `{from, to, reason}` |
| `scan.scaled` | info | `{workers, processes}`: written by `scaleScan`, and by `updateScanNodeAllocations` when it changes `workers` |
| `scan.nodeAllocationsChanged` | info | `{nodes: [{nodeId, workers, maxWorkers}], workers, by, reason?}`: the scan's node allocations and `settings.workers` after an admin's change (`by`); the `deleteNode` cascade adds `reason: "nodeDeleted"` and the event's `nodeId` |
| `scan.retryFailed` | info | `{round, count}` |
| `scan.restarted` | info | `{newScanId}` |
| `scan.conditionRaised` / `scan.conditionCleared` | per condition | `{type, reason}` |
| `scan.schedulingResolved` | info | `{key, template, provenance}` |
| `scan.schedulingDone` | info | `{confirmed}` |
| `scan.schedulingFailed` | error | `{error}` |
| `scan.lostAnalyses` | warning | `{count}` |
| `worker.placed` / `worker.pending` / `worker.started` / `worker.stopped` | info/warning | `{nodeId, reason?}` |
| `worker.crashed` | error | `{exitCode, oomKilled, restarts}` |
| `worker.error` | warning | `{error}` |
| `worker.lost` | warning | `{reason}` |
| `revision.ready` / `revision.failed` | info/error | `{number, errors?}` |
| `scriptRun.completed` / `scriptRun.failed` | info/error | `{scriptName, durationMs, error?: {type, message}}` (a failed build reports `{type: "build", message}`); a cancelled run writes none |
| `task.moved` / `script.moved` / `scan.moved` | info | `{from: {groupId}, to: {groupId}, by}` with the subject reference (`taskId`, `scriptId`, `scanId`); `by` is the moving user, null when the GC finished an interrupted task or script move |
| `upload.moved` / `credential.moved` | info | `{uploadId \| credentialId, from: {groupId}, to: {groupId}, by}` |
| `node.online` / `node.offline` / `node.revoked` / `node.tokenRotated` / `node.instanceConflict` | info/warning | `{instanceId?}` |
| `node.daemonOverridesChanged` | info | `{by, keys, cleared}`: the admin's user id, the dotted keys the request changed, `cleared: true` for `deleteNodeDaemonOverrides` |
| `node.daemonOverridesCleared` | info | `{instanceId, keys}`: the hello of the new daemon instance `instanceId` ended the overrides that the previous instance held for `keys` |
| `node.resolverFailed` | warning | `{state, previousState, mode, error, detail?}`: the node resolver's state entered `failed`, `degraded` or `unreachable` from `previousState` (the previous report's state, null without one) ([nodes](nodes.md) §6.11.5) |
| `node.resolverReady` | info | `{state, previousState, mode}`: the node resolver is `ready` (`state`) again after the failing state `previousState` it last entered (`resolverFailedState`), also when other states, absent reports or a new daemon instance came in between |
| `node.optOutFailed` | warning | `{state, error, revision}`: the node's `info.optOut.state` became `failed` (from any other state or none); `revision` is the revision its table still enforces, null when none ([nodes](nodes.md) §9.4) |
| `node.optOutApplied` | info | `{revision, v4, v6, domains}`: the node's `info.optOut.state` became `applied` again after `failed`. Transitions key on `state` only: an `error` next to `applied` (a stale list) records nothing, and a recovery across a daemon restart records nothing |
| `optOut.requested` | info | `{pending}`: an opt-out request was submitted through the disclaimer page; `pending` counts the pending requests (counts only, never submitter text, targets or ids). No subject reference, `userId` and space null; written through `recordEvents` at most once per 15 min (`optOutBlocklist.lastRequestEventAt`, §4.16), notifies admins (trigger `optOutRequested`) |
| `security.ingestRejected` | warning | `{reason, routingKey, userIdProperty}` |

```json
{
  "_id": "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d",
  "at": { "$date": "2026-10-21T10:04:58.100Z" },
  "type": "worker.crashed",
  "level": "error",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "workerId": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  "nodeId": "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
  "message": "worker exited with code 137 (OOM killed), restart 3",
  "data": { "exitCode": 137, "oomKilled": true, "restarts": 3 }
}
```

Indexes: `{scanId: 1, at: -1}` (partial: `scanId` exists), `{spaceId: 1, at: -1}` (user purge, group deletion),
`{nodeId: 1, at: -1}` (partial: `nodeId` exists), `{at: 1}` with `expireAfterSeconds = SCANTOR_EVENTS_TTL_DAYS ×
86400`. Users read events only through their scan (members of the scan's space); admins read all, including those
without a space.

### 4.12 `jobs`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | |
| `kind` | JobKind | ✓ | below |
| `userId` | uuid \| null | ✓ | creator: the user whose request created the job (the publisher, the requester of a deletion, export or bundle, the starter of a test run or script run, the admin who deleted a user or group, the recipient of a notification); null for a job the system creates (a `scanDelete` the reconciler recreates) |
| `spaceId`, `groupId` | uuid \| null, uuid \| null | ✓ | the subject's space (§2.2), copied at create and cascaded by moves of the subject or its parent: `userPurge` lives in the purged user's personal space, `notification` in the recipient's, `groupDelete` in the group's. Visibility and the per-space concurrency key on it; null only for jobs without a space (migrated system jobs, `optOutRefresh`, `optOutPreview`), which only admins see. `spaceId` *internal* |
| `subject` | `{kind: "revision"\|"testRun"\|"scan"\|"export"\|"task"\|"user"\|"notification"\|"scriptRun"\|"script"\|"bundle"\|"group"\|"optOut", id}` | ✓ | `notification`: a fresh delivery id per job, so deliveries never meet in the one-active-job index; `optOut`: the fixed ids `refresh` and `preview`, so each opt-out job kind has at most one active job |
| `state` | `queued`\|`running`\|`succeeded`\|`failed`\|`cancelled` | ✓ | §6.8 |
| `active` | boolean | ✓ | true while `queued` or `running` (partial unique index) |
| `params` | object | ✓ | kind-specific input |
| `cursor` | object | ✓ | kind-specific resume position, persisted after every batch |
| `progress` | `{done, total}` | ✓ | `total` may be null |
| `attempts`, `maxAttempts` | int | ✓ | |
| `lease` | `{owner, expiresAt}` \| null | ✓ | owner = orchestrator instance id `<hostname>:<pid>:<bootNonce>`; renewed every 10 s, 30 s lease |
| `notBefore` | Date | ✓ | earliest (re)start |
| `error` | `{code, message}` \| null | ✓ | |
| `createdAt`, `startedAt`, `finishedAt`, `updatedAt` | Date \| null | ✓ | |
| `expiresAt` | Date | – | `finishedAt + 7 days` (TTL) |

| Kind | Component | Subject | `params` | `cursor` | Concurrency |
|---|---|---|---|---|---|
| `revisionBuild` | api | revision | `{revisionId}` | `{phase: "build"\|"push"\|"waitRegistry"\|"finalize"}`, set as in [tasks](tasks.md) §9.7; registry GC waits while any job has `phase: "push"` ([deployment](deployment.md) §14.1); restarts from scratch (from the stored snapshot) after a lease expiry | `SCANTOR_BUILD_CONCURRENCY` (shared with test-run builds), FIFO |
| `testRun` | api | testRun | `{testRunId}` | `{phase, optOutWaitSince?}`; `optOutWaitSince` (ms) is when the job first deferred itself because the built-in node did not enforce the opt-out list in strict mode (deferrals every 5 s, then a `platform` failure after 120 s, [architecture](architecture.md) §11.11) | `SCANTOR_TEST_RUN_CONCURRENCY` |
| `scanDelete` | reconciler | scan | `{}` | `{phase: "scriptRuns"\|"exportJobs"\|"broker"\|"workers"\|"analyses"\|"files"\|"exports"\|"events"\|"settle"\|"sweep"\|"finish", afterSeq, settleUntil}`; `broker` sets `settleUntil` (ms) to the ingestor's settle delay after the broker objects are gone, and `settle` defers the job until then, so the wait holds no slot; after 10 s of `analyses` batches the job defers itself to now while another `scanDelete` job is due, so the waiting deletions run first and a large scan holds no slot for minutes ahead of them; `finish` first deletes the uploads a user purge kept for the scan (in the personal space of a user who is gone or being deleted, §5 step 90) once no other live scan references them, then writes the tombstone | 2 |
| `scanRetryFailed` | reconciler | scan | `{round, materialize, cancelledAt?}` (`materialize`: the scan was cancelled, so the job lets the cancelled round settle from `cancelledAt`, then inserts never-run seqs as `cancelled`, [queue](queue.md) §8) | `{phase: "materialize"\|"reset"\|"publish"\|"finish", afterSeq}` | 2 |
| `export` | reconciler | export | `{exportId}` | `{afterSeq, part}`: JSONL and CSV write their object again from the start after a lease expiry (`part` stays 0); for a parquet export the cursor is advisory, because the document's `parquet.parts` is the truth: a new attempt resumes at part `parquet.partCount` after `parquet.lastSeq` (§4.14). JSONL and CSV `maxAttempts` 3, parquet 8 (`PARQUET_EXPORT_MAX_ATTEMPTS`); `refundAttemptOnStop`, so orchestrator restarts never use up the attempts of a long export; a parquet export without a free export writer slot saves its cursor, keeps its place in a FIFO of the waiting exports and defers itself by 15 s; a released slot goes to the export that waited longest, whose job is woken (`notBefore` = now), so the parts of different exports interleave ([architecture](architecture.md) §11.12) | `SCANTOR_EXPORT_PARQUET_WRITERS` + 4 per process (a parquet export runs only while it holds a writer slot, so JSONL and CSV keep 4) and `SCANTOR_USER_MAX_CONCURRENT_QUERIES` per space; each part of a parquet export also takes one of `SCANTOR_EXPORT_PARQUET_WRITERS` writer slots per process |
| `taskDelete` | reconciler | task | `{}` | `{phase: "stop"\|"testRuns"\|"images"\|"storage"\|"revisions"\|"workspace"\|"task"}`; `images` sweeps the registry for untracked manifests of builds that the deletion stopped after they started (read from the revisions failed with "the task was deleted", so a restarted job and userPurge step 60 still know them); before `images` and `revisions` it defers itself (60 s) while a non-terminal or deleting scan uses the task, which only a start that resolved its revision just before `deletingAt` can create | 2 |
| `scriptRun` | api | scriptRun | `{scriptRunId}` | none: the handler resumes from the run's state (`queued`/`building` → build, `running` → adopt the recorded container, [scripts](scripts.md) §6); `maxAttempts` 10, backoff 5 s … 30 s, `refundAttemptOnStop` (§6.8); `onFailed` fails the run (`platform`) and removes its container | `SCANTOR_SCRIPT_RUN_CONCURRENCY` per process, `SCANTOR_SCRIPT_RUN_CONCURRENCY_PER_USER` per space |
| `scriptDelete` | reconciler | script | `{}` | `{phase: "stop"\|"runs"\|"images"\|"workspace"\|"script"}`; `stop` cancels the active runs and defers itself (20 s after cancelling, then every 5 s while a run job of the script is active); a run inserted after `stop` sends the job back to it before the document goes | 2 |
| `userPurge` | reconciler | user | `{}` | `{step}`: the next purge step (§5); every step deletes only the user's personal space and is idempotent | 1 |
| `groupDelete` | reconciler | group | `{}` | `{phase: "check"\|"editors"\|"workspace"\|"history"\|"group"}`: `check` fails for good (`groupInUse`) when the space holds documents again; `editors` runs the membership hooks of every member (their editors stop when they mount the group); `workspace` purges `groups/<groupId>` with a helper; `history` deletes the space's finished jobs and its events; `group` deletes the document only while `deletingAt` is still set; `maxAttempts` 10, backoff 10 s … 5 min; `onFailed` clears `deletingAt`, so the group reappears | 1 |
| `notification` | reconciler | notification | `{trigger, event: {id, type, level, message, scanId?, taskId?, revisionId?, nodeId?, data?}}`; `userId` = the recipient, in the recipient's personal space; created by the notifications event sink, one per subscribed recipient: the user of a personal space, or every current member of a group ([architecture](architecture.md) §11.6) | `{}`; delivers to the recipient's current channel or succeeds as skipped (channel disabled, trigger unsubscribed, admin power lost, no access to the subject's current space any more); 408, 429, 5xx and unreachable servers retry with backoff 10 s … 10 min (5 attempts), other answers fail at once with `notificationRejected` | 4 |
| `bundle` | api | bundle | `{bundleId}` | none: the handler restarts the bundle step from scratch ([tasks](tasks.md) §9.11, §4.21); `maxAttempts` 3, backoff 10 s … 60 s; a content error (exit 2, phase `build`) fails at once with `bundleFailed`, a gone revision or a task being deleted with `revisionUnavailable`; `onFailed` fails the bundle with the job's error, `onRequeued` puts a `running` bundle back to `queued` | `SCANTOR_BUILD_CONCURRENCY` (the job holds one of the build slots shared with revision and test-run builds while the step runs), 1 per space |
| `optOutRefresh` | reconciler | optOut (`id: "refresh"`) | `{full}`: `true` resolves every domain and AS-number opt-out (daily and `refreshOptOuts`), `false` only those with a `pending` resolution or a `failed` one older than 1 h (after a change) | `{}`; created by the opt-out refresh loop and by every change of an opt-out with `userId`, `spaceId`, `groupId` null; resolves (domains with concurrency 16, AS numbers with 2), compiles the blocklist with a conditional update on its `revision` (a concurrent compile defers the job by 1 s) and wakes every node on a change ([architecture](architecture.md) §11.11); never computes previews; `maxAttempts` 3, backoff 30 s … 5 min | 1 |
| `optOutPreview` | reconciler | optOut (`id: "preview"`) | `{}` | `{}`; previews of pending requests (oldest first) within a budget per run of 256 domain lookups, 16 AS-number lookups and 60 s, stopping RIPEstat calls at the first 429; targets the budget did not reach get no preview and the loop creates the job again; `maxAttempts` 3, backoff 30 s … 5 min | 1 |

A kind's per-space limit counts the running jobs of each `spaceId` in one orchestrator process, whoever started them
(a job without a space counts per `userId`).

```json
{
  "_id": "d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f7a",
  "kind": "scanRetryFailed",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "subject": { "kind": "scan", "id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f" },
  "state": "running",
  "active": true,
  "params": { "round": 2, "materialize": false },
  "cursor": { "phase": "publish", "afterSeq": 41211 },
  "progress": { "done": 37, "total": 102 },
  "attempts": 1,
  "maxAttempts": 5,
  "lease": { "owner": "orchestrator-7f9c:1:5b2e", "expiresAt": { "$date": "2026-10-21T11:00:30.000Z" } },
  "notBefore": { "$date": "2026-10-21T11:00:00.000Z" },
  "error": null,
  "createdAt": { "$date": "2026-10-21T11:00:00.000Z" },
  "startedAt": { "$date": "2026-10-21T11:00:00.200Z" },
  "finishedAt": null,
  "updatedAt": { "$date": "2026-10-21T11:00:10.000Z" }
}
```

Indexes: `{state: 1, kind: 1, notBefore: 1, createdAt: 1}`, `{state: 1, "lease.expiresAt": 1}`,
`{kind: 1, "subject.id": 1}` unique with `partialFilterExpression: {active: true}` (one active job per
kind and subject), `{spaceId: 1, createdAt: -1, _id: -1}` (list, user purge, group deletion), `{"subject.id": 1}`
(move cascades: every job of a subject, active or finished), `{expiresAt: 1}` with `expireAfterSeconds: 0`.

### 4.13 `locks`

| Field | Type | Meaning |
|---|---|---|
| `_id` | string | lock name: `reconciler`, `gc`, `bootSweep`, `migrations`, `registryGc`, `scriptsGc`, `optOutRefresh` (the opt-out refresh loop, which creates the `optOutRefresh` and `optOutPreview` jobs) |
| `owner` | string | orchestrator instance id |
| `acquiredAt`, `expiresAt` | Date | lease (30 s, renewed every 10 s) |

```json
{ "_id": "reconciler", "owner": "orchestrator-7f9c:1:5b2e", "acquiredAt": { "$date": "2026-10-21T07:00:00.000Z" }, "expiresAt": { "$date": "2026-10-21T11:00:30.000Z" } }
```

Acquire or renew: `findOneAndUpdate({_id, $or: [{expiresAt: {$lt: now}}, {owner: me}]}, {$set: {owner: me,
expiresAt: now + 30s}, $setOnInsert: {acquiredAt: now}}, {upsert: true})`; an E11000 means another owner
holds it. Release: `deleteOne({_id, owner: me})`. No extra indexes.

### 4.14 `exports`

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id`, `userId`, `scanId` | uuid | ✓ | `userId` = creator: the user who requested the export |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the scan's space, copied at create and cascaded by a scan move; `spaceId` *internal* |
| `format` | `jsonl`\|`csv`\|`parquet` | ✓ | `parquet` only through `exportScan` (background) |
| `filter` | object | ✓ | validated query filter (same allowlist as `queryAnalyses`); `{}` = all |
| `fields` | string[] \| null | ✓ | dot paths to include; null = whole docs (jsonl) / default columns (csv); always null for parquet (refused at create) |
| `afterSeq` | int \| null | ✓ | start after this seq |
| `state` | `queued`\|`running`\|`ready`\|`failed` | ✓ | §6.9 |
| `key` | string | ✓ | *internal*; jsonl and csv: the object `exports/<scanId>/<exportId>.<format>`, independent of space and creator (exports created before schema version 2 keep `exports/<userId>/<exportId>.<format>`, §9); parquet: the export's own prefix `exports/<scanId>/<exportId>/` (always ends with `/`) |
| `bytes`, `rows` | int | ✓ | jsonl and csv: set when `ready`; parquet: grown with every committed part (`rows` = analyses rows, `bytes` = the export's own objects: tables and lists, then the four final objects; the schema snapshot not counted) |
| `error` | `{code, message}` \| null | ✓ | |
| `jobId` | uuid | ✓ | |
| `linkEpoch` | int | – | *internal*; parquet only: 0 at insert, incremented by `revokeExportLinks`; part of every export link, so an increment ends every link issued before ([architecture](architecture.md) §11.12) |
| `parquet` | object | – | *internal*; parquet only, initialised at insert with nulls, zeros and no parts (below) |
| `createdAt`, `finishedAt`, `updatedAt` | Date \| null | ✓ | |
| `expiresAt` | Date | ✓ | `createdAt + SCANTOR_EXPORT_RETENTION_DAYS` (TTL; the S3 lifecycle rule uses the same days, counted from the objects' creation, so every object outlives its document); `/dl` compares it itself, because the TTL monitor deletes late |

`parquet` (the state of a parquet export, [architecture](architecture.md) §11.12; representations and the ownership
reads of the export routes project out `parquet.parts` and `parquet.columnTree`, and `/dl` reads none of it):

| Field | Type | Meaning |
|---|---|---|
| `source` | `ObjectRef` \| null | `source-<id>.json`, the schema snapshot (§4.14.3), written at the first start under a key of its own per write (`<id>` 8 random lowercase hex characters) and committed with a guarded update (`parquet.source: null`); a handler that loses the commit deletes its own key and uses the winner's. Later starts read it back and compare its SHA-256 (a mismatch fails the export with `internal`) |
| `snapshotAt` | Date \| null | the first start |
| `scanStateAtStart` | scan state \| null | the scan's state at the first start (the export manifest's `completeness`) |
| `untilSeq` | int \| null | the scan's highest seq at the first start; `-1` when it had none. No analysis above it is exported |
| `schemaSource` | `revision`\|`none` \| null | `none`: the revision or its describe output was gone at the first start, so `config` and `result` are JSON columns |
| `columns` | `{config, result, configJsonPaths, resultJsonPaths}` \| null | the column modes (`typed`\|`json`) and the sorted JSON paths inside typed roots, from part 0 (§4.14.2) |
| `columnTree` | `{structFieldOrder, analyses: ColumnNode[], files: ColumnNode[]}` \| null | the column tree of both tables, from part 0; every later part must report the same tree, else the export fails with `internal` |
| `partCount` | int | committed parts |
| `lastSeq` | int \| null | the seq the next part starts after: the last part's `lastSeq`, or the end of the seq range it read when it closed at its feed budget (§8) |
| `parts` | `ExportPart[]` | the committed parts in order, at most `EXPORT_MAX_PARTS` (10 000, about 1 KB each); never in representations |
| `totals` | object | sums over the committed parts: `analysesBytes`, `filesTableBytes`, `listsBytes`, `filesRows`, `fileCount`, `fileBytes`, `listed`, `listedBytes`, `unlisted`, `unverifiable`, `nonconformingConfig`, `nonconformingResult`, `statuses {<status>: n}` |
| `manifestInputs` | object \| null | *frozen by the first finalize step* with a guarded write (`parquet.manifestInputs: null`): what the export manifest takes from outside the document, i.e. its `scan` block (picked from the masked Scan representation), the scan's `scheduling.confirmed`, `scantorVersion`, the part bounds and `filesOrigin`; every later finalize builds the manifest from it, so a rerun writes the same bytes. Projected out of representations |
| `final` | `{manifest, sums, index, indexAria2}` of `ObjectRef` \| null | the objects of the finalize step, set together with `ready` |
| `complete` | bool \| null | set when `ready`: the selection is the whole scan, the scan was terminal at the first start, the rows equal the scan's confirmed analyses and the seqs are dense (§4.14.3) |

`ObjectRef` = `{path, bytes, sha256}` with `path` relative to the prefix and `sha256` lowercase hex. `ExportPart` =
`{n, writeId, firstSeq, lastSeq, rows, inputBytes, statuses, nonconforming {config, result}, analyses: ObjectRef,
files: ObjectRef + {rows, fileBytes, listed, listedBytes, unlisted, unverifiable}, lists: {txt, aria2, sha256} |
null, writtenAt}`: `n` is 0-based, `writeId` 8 lowercase hex characters drawn per write attempt (it is in every
object name of the part), `firstSeq`/`lastSeq` are null only for an empty part 0, `inputBytes` counts the UTF-8 row
lines fed to the writer, `files.rows` every `files[]` entry of the part's analyses, and each list `ObjectRef` adds
`lines`, the files it names; `lists` is null for a part without listed files.

A part is committed with one conditional update that only the handler holding the job can win:
`updateOne({_id, state: "running", "parquet.parts": {$size: n}}, {$push: {"parquet.parts": part}, $inc: {rows, bytes,
"parquet.partCount": 1, "parquet.totals.<field>": …, "parquet.totals.statuses.<status>": …}, $set: {"parquet.lastSeq",
updatedAt, and for part 0 "parquet.columns", "parquet.columnTree"}})`. A handler whose update matches nothing (a newer
handler committed part `n`, or the export was deleted or failed) deletes the objects of its own `writeId`, checks its
lease (a lost lease ends the attempt) and reads the export again: it stops when the export is no longer `running`,
continues after the parts another handler committed, and otherwise retries.
More than `EXPORT_MAX_PARTS` parts fail the export with `exportTooLarge`.

```json
{
  "_id": "e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "format": "jsonl",
  "filter": { "status": "succeeded" },
  "fields": null,
  "afterSeq": null,
  "state": "ready",
  "key": "exports/5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f/e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b.jsonl",
  "bytes": 734003200,
  "rows": 99811,
  "error": null,
  "jobId": "f6a7b8c9-d0e1-4f2a-9b3c-4d5e6f7a8b9c",
  "createdAt": { "$date": "2026-10-21T12:00:00.000Z" },
  "finishedAt": { "$date": "2026-10-21T12:03:10.000Z" },
  "updatedAt": { "$date": "2026-10-21T12:03:10.000Z" },
  "expiresAt": { "$date": "2026-10-28T12:00:00.000Z" }
}
```

A ready parquet export (one part shown, `totals` abbreviated):

```json
{
  "_id": "0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "format": "parquet",
  "filter": {},
  "fields": null,
  "afterSeq": null,
  "state": "ready",
  "key": "exports/5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/",
  "bytes": 48213977,
  "rows": 1000000,
  "error": null,
  "jobId": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  "linkEpoch": 0,
  "parquet": {
    "source": { "path": "source-7c41d0e2.json", "bytes": 18211, "sha256": "c0de…41" },
    "snapshotAt": { "$date": "2026-12-17T10:00:02.000Z" },
    "scanStateAtStart": "completed",
    "untilSeq": 999999,
    "schemaSource": "revision",
    "columns": { "config": "typed", "result": "typed", "configJsonPaths": [], "resultJsonPaths": ["/methods/*/details"] },
    "columnTree": { "structFieldOrder": "schema", "analyses": ["…"], "files": ["…"] },
    "partCount": 41,
    "lastSeq": 999999,
    "parts": [
      {
        "n": 0,
        "writeId": "3f2a9c1e",
        "firstSeq": 0,
        "lastSeq": 24999,
        "rows": 25000,
        "inputBytes": 401234567,
        "statuses": { "succeeded": 24800, "failed": 200 },
        "nonconforming": { "config": 0, "result": 3 },
        "analyses": { "path": "tables/analyses/part-00000-3f2a9c1e.parquet", "bytes": 981234, "sha256": "9e1d…07" },
        "files": { "path": "tables/files/part-00000-3f2a9c1e.parquet", "bytes": 151234, "sha256": "41aa…d2", "rows": 99998, "fileBytes": 5123456789, "listed": 99998, "listedBytes": 5123456789, "unlisted": 0, "unverifiable": 0 },
        "lists": {
          "txt": { "path": "lists/files-00000-3f2a9c1e.txt", "bytes": 15899682, "sha256": "77b0…3c", "lines": 99998 },
          "aria2": { "path": "lists/files-00000-3f2a9c1e.aria2", "bytes": 31899362, "sha256": "e3f9…8a", "lines": 99998 },
          "sha256": { "path": "lists/files-00000-3f2a9c1e.sha256", "bytes": 12699746, "sha256": "08c2…5f", "lines": 99998 }
        },
        "writtenAt": { "$date": "2026-12-17T10:01:10.000Z" }
      }
    ],
    "totals": { "analysesBytes": 40123456, "filesTableBytes": 6123456, "listsBytes": 1967065, "filesRows": 4012345, "fileCount": 4012345, "fileBytes": 201234567890, "listed": 4012345, "listedBytes": 201234567890, "unlisted": 0, "unverifiable": 0, "nonconformingConfig": 0, "nonconformingResult": 12, "statuses": { "succeeded": 990000, "failed": 10000 } },
    "final": {
      "manifest": { "path": "manifest.json", "bytes": 81234, "sha256": "4f1c…a9" },
      "sums": { "path": "SHA256SUMS", "bytes": 21877, "sha256": "b7e2…04" },
      "index": { "path": "index.txt", "bytes": 6912, "sha256": "2d4e…90" },
      "indexAria2": { "path": "index.aria2", "bytes": 18877, "sha256": "a1b3…6e" }
    },
    "complete": true
  },
  "createdAt": { "$date": "2026-12-17T10:00:00.000Z" },
  "finishedAt": { "$date": "2026-12-17T10:41:12.000Z" },
  "updatedAt": { "$date": "2026-12-17T10:41:12.000Z" },
  "expiresAt": { "$date": "2026-12-24T10:00:00.000Z" }
}
```

Indexes: `{spaceId: 1, createdAt: -1, _id: -1}` (list), `{scanId: 1}` (also the per-scan cap of parquet exports),
`{expiresAt: 1}` with `expireAfterSeconds: 0`. Parquet exports add no index and need no migration: their fields are
optional, and no document written before them has `format: "parquet"`.

#### 4.14.1 Export tables

A part of a parquet export is one file of each export table, sorted by `seq`, written by one run of the export
writer (`scantor exports write-parquet`, `internal/exporttables`) from row lines the job built: the masked `Analysis`
representation (secret paths as `"***"`, [security](security.md) SEC-2) without `userId`, with a `path` on every
file. Part *n* of both tables covers the same seq range, so the tables join part by part.

`tables/analyses/part-<n5>-<writeId>.parquet`, one row per analysis, top-level columns in this order (names are
scantor's camelCase JSON keys, so `error.type` or `timings.durationMs` are the same paths in DuckDB, the query API,
CSV `fields` and JSONL):

| Column | Parquet type | Nullable |
|---|---|---|
| `id` | STRING (`<scanId>-<seq>`) | no |
| `seq` | INT64 | no |
| `scanId` | STRING, dictionary | no |
| `status` | STRING, dictionary | no |
| `round`, `attempt` | INT32 | no |
| `config` | §4.14.2 | yes |
| `configJson` | JSON (typed mode only) | yes |
| `result` | §4.14.2 | yes |
| `resultJson` | JSON (typed mode only) | yes |
| `error` | `STRUCT{type STRING dictionary, message STRING, retryable BOOLEAN, phase STRING dictionary, attempt INT32, stack STRING, details JSON, at TIMESTAMP}` | yes |
| `attempts` | `LIST<STRUCT{attempt INT32, round INT32, executionId STRING, workerId STRING, nodeId STRING, startedAt TIMESTAMP, finishedAt TIMESTAMP, durationMs INT64, error <error struct>, logTail STRING}>` | yes |
| `files` | `LIST<STRUCT{id STRING, name STRING, size INT64, sha256 STRING, contentType STRING dictionary, path STRING}>` | yes |
| `logTail` | STRING | yes |
| `timings` | `STRUCT{scheduledAt TIMESTAMP, startedAt TIMESTAMP, finishedAt TIMESTAMP, durationMs INT64}` | yes |
| `workerId`, `nodeId` | STRING, dictionary | yes |
| `executionId` | STRING | yes |
| `createdAt`, `updatedAt` | TIMESTAMP | no |

TIMESTAMP is `TIMESTAMP(MILLIS, isAdjustedToUTC=true)` (DuckDB `TIMESTAMP WITH TIME ZONE`), parsed from the ISO strings
of the representation. Inside `error`, `attempts` elements and `timings` every field is optional; list elements are
required; in a `files` element `id`, `name`, `size`, `sha256` and `contentType` are required and `path` is optional.
`userId` (the scan's creator, constant per scan) is omitted; `workerId`, `nodeId` and `executionId` stay.

`tables/files/part-<n5>-<writeId>.parquet`, one row per `files[]` entry of the part's analyses, listed or not, ordered
by `seq` and then by array position; every column is required except `path`:

| `seq` INT64 | `analysisId` STRING | `fileId` STRING | `name` STRING | `size` INT64 | `sha256` STRING | `contentType` STRING, dictionary | `path` STRING |
|---|---|---|---|---|---|---|---|

`name` is the original name: untrusted text, never a path. Join `files.fileId` to a FileRef's `id` (for example
`result.gallery[1].id`) and `files.seq` to `analyses.seq`.

**Listed files.** A `files[]` entry is *listed* when its stored `key` equals the key the server derives for it
(`analysisFileKey`, [architecture](architecture.md) §11.5), the analysis' `executionId` is a lowercase uuid, the file
id a lowercase uuid v4, and the id occurs first at this position of the analysis. A listed file has `path` =
`files/<seq>/<fileId>/<safeName>` (§9), a file seal and lines in the part's download lists (§4.14.3); every other
entry is *unlisted* (`path` null, no list line), so a forged or duplicate FileRef never puts a path into a list. A
listed file whose stored `sha256` is not 64 lowercase hex digits is *unverifiable*: it is listed without a checksum.

**Writer settings** (both tables): zstd at the default level, column chunk statistics and the page index on, no
statistics in page headers, and no min/max (`SkipPageBounds`) for JSON columns, free text (R3 strings, `error.message`,
`error.stack`, `logTail`, the same fields of `attempts[]`) and map keys, whose bounds parquet-go would copy whole into
the footer of every row group; dictionary encoding
only on the columns marked above (plus string enums of the schemas, R4), split-block bloom filters (10 bits per value)
on `files.fileId` and `files.sha256`, and `sorting_columns = [seq ASC]` in both tables (parquet-go records it without
sorting or buffering). Struct fields keep the order of the schema's `properties` (`structFieldOrder: "schema"`, through
an ordered group node). Row groups close after 65 536 rows or 32 MiB of input row lines (`analyses`) and after 262 144
rows (`files`, exactly at the bound, even when one analysis's files cross it). The footer's key-value metadata holds `scantor.export` = `{formatVersion, exportId, scanId, table,
part, writeId}` (in this key order) and `scantor.columns` = the table's `ColumnNode` list. An empty part 0 is a valid
file with no rows, so a glob over the parts always matches.

**Writer input.** stdin line 1 is the header (`schemas/export-writer.schema.json`: `v`, export and scan id, part,
`writeId`, the snapshot's schemas and secret paths, and the bounds: row groups, `maxLeafColumns` 1 024, `maxDepth` 16,
`maxLineBytes` 8 MiB); then one row per line with `seq` strictly increasing. The writer exits 2 (invalid input, the
export fails) for a bad header, a malformed or over-long line, a decreasing `seq`, a `scanId` other than the header's,
an `id` other than `<scanId>-<seq>`, an envelope value of the wrong type or a `files[]` entry without `id`, `name`,
`size`, `sha256` or `contentType`; unknown envelope keys are ignored. A panic of the writer is a platform failure (exit
3, its stack on stderr), and so is an exit 2 without a result event (a crash of the Go runtime): the job retries both. Its final `result` event carries `rows`, `files`
(every `files[]` entry), `nonconforming`, `columns`, `tree` and `warnings` (`{column, pointer, reason}` of every JSON node,
`column` `config` or `result`), and
the job checks `rows` and `files` against what it sent.

#### 4.14.2 Column mapping

The writer maps `schemas.analysisConfig` (input mode) to the `config` column and `schemas.result` (output mode) to
`result`, with the snapshot's secret pointers of that root (`internal/exporttables/plan.go`). Rules apply in order at
every node after `$ref` resolution. A *path* is an RFC 6901 pointer relative to the root with `*` for array items and
map values (the notation of `secretPaths` and `fileRefPaths`); "JSON" is a `BYTE_ARRAY` leaf with the Parquet `JSON`
logical type holding the raw JSON text of the masked value. Every schema-derived node is optional (absent and `null`
both read as NULL).

| Rule | Schema node | Parquet node | `reason` when JSON |
|---|---|---|---|
| R0 secrets | node at a secret pointer of the root (`*` matches any property, item or map value) | replaced by `{type: string}` before mapping (the masked `"***"` fits); the pointer `""` makes the whole root JSON | `secretRoot` |
| R1 FileRef | `x-scantor: "file"`, directly or through `$ref` (checked before other keywords next to the `$ref`) | fixed `STRUCT{id STRING, name STRING, size INT64, sha256 STRING, contentType STRING}`, `fileRef: true`; exempt from the depth limit | |
| R2 nullable | `type: [X, "null"]`; `anyOf`/`oneOf: [S, {type: "null"}]` | the mapping of X or S; `type: "null"` alone → JSON | `nullOnly` |
| R3 scalars | `string` (any `format`; `date-time` stays text) / `integer` / `number` / `boolean`; `type: [integer, number]` | STRING / INT64 / DOUBLE / BOOLEAN; DOUBLE | |
| R4 enum, const | all strings / all integers within ±2^63 / all numbers / all booleans (a `null` member ignored) | STRING (dictionary) / INT64 / DOUBLE / BOOLEAN; mixed → JSON | `mixedEnum` |
| R5 object | non-empty `properties`, `additionalProperties` absent, `true` or `false` | STRUCT of the properties in declaration order | |
| R6 object with extras | non-empty `properties` plus an `additionalProperties` schema, `patternProperties`, `propertyNames`, `dependentSchemas` or `unevaluatedProperties` | JSON | `openObject` |
| R7 map | no `properties` (an empty `properties: {}` counts as none), `additionalProperties: S` that does not map to JSON, optionally `propertyNames` (zod records emit it) | `MAP<STRING, map(S)>` (3-level) | |
| R8 open object | no `properties` and no map per R7 (`additionalProperties` absent, `true`, `false`, `{}` or JSON-mapped; or `patternProperties`, `dependentSchemas`, `unevaluatedProperties`) | JSON | `openObject` |
| R9 array | `items: S` | `LIST<map(S)>` (3-level); `prefixItems`, `items: true`/`false`, a missing `items` or `contains` alone → JSON | `tuple` |
| R10 union | `anyOf`/`oneOf` with ≥ 2 non-null branches | all STRUCT → one merged STRUCT (fields in first-seen order, merged recursively; a field whose types cannot merge becomes JSON `mixedUnion`; two JSON nodes of the same reason merge into that node (both branches' `details: {type: object}` stay `openObject`)); LISTs and MAPs merge their element or value; all one scalar kind → that kind; INT64 + DOUBLE → DOUBLE; merged field names equal ignoring case, or anything else → JSON | `mixedUnion` |
| R11 `allOf`, `not`, `if` | `allOf` with one element → that element; more → JSON; `not`, `if`/`then`/`else` next to a type are ignored, alone → JSON | | `unsupported` |
| R12 `$ref` | a local `#/…` is resolved (`internal/schema.ResolveLocalRef`; an unresolvable one → JSON `unsupported`); a ref already on the resolution stack → JSON; a remote ref → JSON; sibling keywords next to a `$ref` are ignored (except R1) | | `recursive`, `remoteRef` |
| R13 anything else | `{}`, `true`, `false`, a multi-type `type: [A, B]` (non-null), no `type` and no structural keyword | JSON | `unsupported` |
| R14 limits | depth > 16 → that node JSON; an object, list or map whose property, item or value pointer would exceed 1 024 bytes (the `maxLength` of a pointer) → that node JSON (`tooDeep`); > 1 024 leaves under the root, or more than 64 × 1 024 schema nodes visited (fan-out without recursion), or a column tree that would add more than 1 MiB to the writer result (tree, warnings and jsonPaths, JSON-encoded) → the whole root JSON (`tooManyLeaves`); a STRUCT with no field → JSON; property names equal ignoring case, or an empty name → that object JSON | | `tooDeep`, `tooManyLeaves`, `emptyStruct`, `caseCollision`, `emptyName` |
| no schema | schema null (`schemaSource: none`) | the whole root JSON | `noSchema` |

**Column modes.** A root that maps to JSON as a whole has mode `json`, and its table has no overflow column;
otherwise the mode is `typed`, and the table also has the overflow column `configJson` or `resultJson` (JSON).
`jsonPaths` lists every path inside a typed root that became JSON (sorted). Modes, paths and the whole tree are
deterministic for a given schema snapshot (`source-<id>.json`), so all parts of an export have the same Parquet schema.

**Value conversion** (plan-driven, decoded with `encoding/json/jsontext`):
- A value *conforms* when every present leaf fits its node: a string a STRING; an integral number within int64 (also
  written as `1.0` or `1e3`, exponents beyond ±1000 never count) an INT64; any finite number a DOUBLE; a boolean a
  BOOLEAN; an object with only declared keys and no duplicate key a STRUCT; an array a LIST; an object a MAP; `null`
  or absent anywhere.
- A nonconforming value is written typed with the non-fitting leaves NULL (unknown STRUCT keys dropped), **and** its
  whole masked value goes into `configJson`/`resultJson`; the part's `nonconforming` counter grows. For conforming
  values the overflow column is NULL. `COALESCE(resultJson, to_json(result))` therefore reproduces every masked result,
  up to `null` = absent and number formatting (DuckDB prints DOUBLE `120` as `120.0`).
- JSON nodes accept anything and are never nonconforming; their text is the raw JSON span of the input line (key order
  and number text kept; invalid UTF-8 becomes U+FFFD).

**`ColumnNode`** (the writer's result, stored once in `parquet.columnTree`, copied into the export manifest and into
each table's `scantor.columns` footer): `{name, type, nullable, source, pointer?, reason?, fileRef?, fields?, element?,
value?}` with `type` one of `string`, `int32`, `int64`, `double`, `boolean`, `timestamp`, `json`, `struct`, `list`,
`map`, `source` one of `envelope`, `schema`, `secret`, `fallback`, `pointer` the path of a config or result node,
`reason` one of the reasons above (JSON nodes from a schema only), `fileRef: true` on R1 structs, and the children
`fields` (STRUCT), `element` (LIST) and `value` (MAP; keys are always strings). Root nodes are named `config` and
`result`, list children `element` and map children `value`.

Examples (DuckDB `DESCRIBE` of the analyses table, nested parts only):

1. The `tasks/files` result (`item: str`, `length: int`, `data|image|notes: FileRef`, `nested: {data, image: FileRef}`,
   `gallery: list[FileRef]`) → `result STRUCT(item VARCHAR, length BIGINT, data STRUCT(id VARCHAR, name VARCHAR, size
   BIGINT, sha256 VARCHAR, contentType VARCHAR), image STRUCT(…), notes STRUCT(…), nested STRUCT(data STRUCT(…), image
   STRUCT(…)), gallery STRUCT(id VARCHAR, …)[])`, `resultJson JSON`; mode typed, `jsonPaths: []`. `config` of the
   `list` template: `STRUCT(item VARCHAR, index BIGINT)`.
2. A result with `methods: array of {kind: enum, confidence: number, details: record<string, unknown>}`,
   `attributes: record<string, string>`, `steps: array of oneOf[{action: const 'goto', url: string}, {action: const
   'click', locator: {…}}]`, `status: integer | null`, `value: string | integer` (zod emits `anyOf`) → `methods
   STRUCT(kind VARCHAR, confidence DOUBLE, details JSON)[]`, `attributes MAP(VARCHAR, VARCHAR)`, `steps STRUCT(action
   VARCHAR, url VARCHAR, locator STRUCT(…))[]`, `status BIGINT`, `value JSON`; `jsonPaths: ["/methods/*/details",
   "/value"]` with the reasons `openObject` and `mixedUnion`.
3. The secret pointer `/auth/*/password` on `auth: {additionalProperties: {type: object, properties: {password: {type:
   integer}}}}` → `auth MAP(VARCHAR, STRUCT(password VARCHAR))`, values `***`.
4. The value `{"length": "12", "extra": 1}` against example 1 → `result.length` NULL, the row is nonconforming, and
   `resultJson` holds `{"item":…,"length":"12","extra":1,…}`.
5. A revision deleted before the first start → `config JSON`, `result JSON`, no `configJson`/`resultJson` columns,
   `schemaSource: "none"`.

A breaking change of the tables, the mapping or the export manifest increments `formatVersion` (export manifest,
footer metadata).

#### 4.14.3 Download lists, export manifest and snapshot

Every object of a parquet export lies below its prefix ([architecture](architecture.md) §11.12, layout in §9). The
lists are ASCII with LF line endings and a final newline, served as `text/plain; charset=utf-8` without
`Content-Encoding`; their lines are relative to an export link and hold no secret. `<P>` is a file path
`files/<seq>/<fileId>/<safeName>`, `<S>` its 44-character file seal. Every byte of a list line is in `[A-Za-z0-9._/-]`
(plus `=`, `:` and the two leading spaces of the fixed aria2 option lines), and every line is checked against the
grammar of `shared/utils/export-paths.ts` before it is written, so no list can carry a URL, an option or a dot segment.

| Object | Content |
|---|---|
| `lists/files-<n5>-<writeId>.txt` | one line `<S>/<P>` per listed file of part *n*, in files-table order (wget `-i`) |
| `lists/files-<n5>-<writeId>.aria2` | per listed file the line `<S>/<P>`, then `  out=<P>` and `  checksum=sha-256=<sha256>` (the checksum line omitted for an unverifiable file; aria2c `-i`) |
| `lists/files-<n5>-<writeId>.sha256` | `<sha256>  <P>` per verifiable listed file (GNU `sha256sum -c`) |
| `SHA256SUMS` | `<sha256>  <path>` of `manifest.json`, every table part and every list, sorted by path; neither itself nor the index lists |
| `index.txt` | one line `o/<path>` per own object: `manifest.json`, `SHA256SUMS`, then per part its analyses table, files table and `.txt`, `.aria2`, `.sha256` lists |
| `index.aria2` | the same entries, each followed by `  out=<path>` and `  checksum=sha-256=<sha256>` (every entry has one: the index lists are written last) |
| `manifest.json` | the export manifest (below), `application/json` |
| `source-<id>.json` | the schema snapshot (below), `application/json`; never served |

A list's `lines` counts the files it names: one per listed file in `.txt` and `.aria2` (the option lines not counted),
one per verifiable listed file in `.sha256`. wget saves a remote `-i` list into the download tree; `index.txt` holds
only relative paths of objects that `SHA256SUMS` covers, so that is harmless. The chain of trust is
`getExportLinks.sums.sha256` (authenticated API) → `SHA256SUMS` → everything else; `getExport.parquet.manifest.sha256`
anchors the manifest too.

**`source-<id>.json`**, the schema snapshot (committed once at the first start, sha256-checked by every later start): `{formatVersion: 1,
schemaSource, revision: {id, number}, capturedAt, schemas: {analysisConfig, result}, secretPaths: {analysisConfig,
result}, fileRefPaths}`. The schemas come from the revision's `description` (`schemas.analysisConfig`,
`schemas.result`, `fileRefPaths`); a missing revision or description gives `schemaSource: none`, both schemas null
and no FileRef paths. `secretPaths` are the scan's own copy, never the revision's, and the rows are masked with the same
patterns.

**The export manifest** (`manifest.json`, canonical `schemas/export-manifest.schema.json`, `formatVersion` 1, built in
`services/exports/manifest.ts`, pretty-printed with a final newline) is deterministic for a given export document: it
is built only from the document (with the inputs the first finalize froze into `parquet.manifestInputs`) and the
schema snapshot, so a finalize that runs again after a crash writes the same bytes; it holds no time of the finalize step, no export link, file seal or secret, and no URL but `downloads.filesOrigin`. Its
keys:

| Key | Content |
|---|---|
| `formatVersion`, `kind`, `scantorVersion` | 1, `scantor-parquet-export`, the orchestrator's build version |
| `export` | `{id, createdAt, expiresAt, snapshotAt, filter, afterSeq, untilSeq, complete, completeness}`; `completeness` = `{selection: "all"\|"filtered", scanStateAtStart, scanTerminal, confirmed, rows, seqDense}` |
| `scan` | picked from the `Scan` representation, so masking follows the API: `{id, name, state, round, createdAt, startedAt, completedAt, task {id, name}, revision {id, number, ref, language}, scanConfig, settings, scheduling {confirmed, resolved}, stats}`; `ref` is always the bare `<task>@<n>`, `settings` lack `nodeSelector`, `stats` are the six counters and `recountedAt`; the task config, node allocations, conditions, user, space and node data are left out |
| `schemas` | `{source, analysisConfig, result, fileRefPaths, secretPaths}` of the schema snapshot |
| `layout` | `{sortedBy: ["seq"], compression: "zstd", structFieldOrder, rowGroup {analysesMaxRows, analysesMaxInputBytes, filesMaxRows}, part {maxRows, maxFiles, maxInputBytes}, filePath: "files/{seq}/{fileId}/{safeName}", omittedColumns: ["userId"]}`; `part` records the bounds configured when the export was finalized |
| `columns` | `{config {mode, jsonPaths}, result {mode, jsonPaths}, analyses: ColumnNode[], files: ColumnNode[]}` |
| `tables` | `analyses` `{rows, bytes, nonconforming, parts: [{part, path, rows, bytes, sha256, firstSeq, lastSeq, statuses, nonconforming}]}` and `files` `{rows, bytes, parts: [{part, path, rows, bytes, sha256, firstSeq, lastSeq, fileBytes, listed, unlisted, unverifiable}]}` |
| `statuses`, `files` | the analyses by status; `{count, bytes, listed, listedBytes, unlisted, unverifiable}` of the scan files |
| `lists` | `[{part, kind: "txt"\|"aria2"\|"sha256", path, lines, bytes, sha256}]` of the parts with listed files |
| `downloads` | `{filesOrigin, cutDirs: 4, index: "index.txt", indexAria2: "index.aria2"}`; `filesOrigin` is the origin of `SCANTOR_S3_PUBLIC_URL`, where every link redirects to |

`complete` is true when `selection` is `all` (filter `{}` and `afterSeq` null), the scan was terminal at the first start
(`completed`, `failed` or `cancelled`), `rows` equals the scan's `scheduling.confirmed` when the export was finalized,
and the seqs are dense (no rows, or the first part starts at seq 0 and the last ends at `rows − 1`).

### 4.15 `editors`

| Field | Type | Meaning |
|---|---|---|
| `_id` | uuid | the user id |
| `state` | `starting`\|`running`\|`stopping`\|`stopped` | §6.10 |
| `containerId`, `containerName` | string \| null | `scantor-editor-<userId>` |
| `image` | string | editor image reference (`<SCANTOR_IMAGE_PREFIX>scantor-editor:<SCANTOR_IMAGE_TAG>` at start) |
| `apiKeyId` | string \| null | *internal*; current better-auth `apikey` id (`configId: editor`) |
| `apiKeyExpiresAt` | Date \| null | *internal*; expiry of the current editor key (start time + `SCANTOR_EDITOR_API_KEY_TTL`; a new key is minted at every start and revoked at every stop); the reaper stops the editor 5 minutes before it ([editor](editor.md) §6.4) |
| `startedAt` | Date \| null | set on entering `starting`; binds `scantor_editor` cookies, so stopping or restarting an editor invalidates all its cookies |
| `lastActivityAt`, `stoppedAt`, `updatedAt` | Date \| null | `lastActivityAt` is written at most once per 60 s from proxied requests and open WebSockets |
| `error` | string \| null | last start failure |
| `groups` | `[{id, name}]` \| absent | the groups whose group workspaces the current start mounts (at `/home/coder/groups/<name>`): removed by every transition to `starting`, written after the start read the user's live memberships and before the container exists, so it is exactly what the container mounts. Kept after a stop but read only while the editor is `starting` or `running`: `getEditor` (`restartRequired` when it differs from the current memberships), the membership hook and the reaper ([editor](editor.md) §6.5) |

```json
{
  "_id": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "state": "running",
  "containerId": "c0d1e2f3a4b5",
  "containerName": "scantor-editor-0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "image": "ghcr.io/lonetis/scantor-editor:1.4.0",
  "apiKeyId": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "apiKeyExpiresAt": { "$date": "2026-10-28T09:00:00.000Z" },
  "startedAt": { "$date": "2026-10-21T09:00:00.000Z" },
  "lastActivityAt": { "$date": "2026-10-21T09:40:00.000Z" },
  "stoppedAt": null,
  "updatedAt": { "$date": "2026-10-21T09:40:00.000Z" },
  "error": null,
  "groups": [{ "id": "6c1e9a4f-2d3b-4e5f-8a7b-9c0d1e2f3a4b", "name": "team-a" }]
}
```

Indexes: `{state: 1, lastActivityAt: 1}` (idle reaper).

### 4.16 `meta`

Singleton documents with fixed `_id` values. The orchestrator reads them through typed views of the one collection
(`meta`, `disclaimerMeta`, `blocklistMeta` in `server/utils/mongo.ts`); no migration created them.

**`schema`**: `{_id: "schema", version: 2, updatedAt}` (§2.3).

**`disclaimer`**: the disclaimer content (D29, [architecture](architecture.md) §11.11). Absent until the first save;
a missing document reads as disabled, `markdown`, empty title and content, revision 0.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | `"disclaimer"` | ✓ | |
| `enabled` | boolean | ✓ | the admin's switch; the page is **published** while it is true, `SCANTOR_DISCLAIMER_URL` is set and `content` is not empty after trimming (derived on read, never stored) |
| `format` | `markdown`\|`html` | ✓ | `markdown`: rendered inside the built-in layout with `title`; `html`: served as the complete document |
| `title` | string ≤ 200 | ✓ | the page title of the Markdown layout |
| `content` | string ≤ 128 KiB (UTF-8) | ✓ | the disclaimer content with the placeholders `{{optOutForm}}`, `{{disclaimerUrl}}`, `{{visitorIp}}`; the opt-out form is **active** while the page is published and the content contains `{{optOutForm}}` (derived) |
| `revision` | int ≥ 1 | ✓ | +1 per save; `updateDisclaimer` writes with a conditional update on it (optimistic concurrency) |
| `createdAt`, `updatedAt` | Date | ✓ | |
| `updatedBy` | uuid \| null | ✓ | the admin who saved last: a plain id, kept when that user is purged (§5) |

```json
{
  "_id": "disclaimer",
  "enabled": true,
  "format": "markdown",
  "title": "Research scans by Example University",
  "content": "# About these connections\n\nWe scan public services for research.\n\n{{optOutForm}}\n",
  "revision": 3,
  "createdAt": { "$date": "2026-10-20T08:00:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T09:00:00.000Z" },
  "updatedBy": "2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33"
}
```

**`optOutBlocklist`**: the compiled blocklist (D30). Written only by the `optOutRefresh` job (lists, revisions,
counts) and by the mutations of opt-outs (`entriesRev`) and the opt-out form (`lastRequestEventAt`), all upserting the
defaults first; a missing document reads as revision 0, `requiredRevision` null, the `sha256` of the empty list and no
entries.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | `"optOutBlocklist"` | ✓ | |
| `revision` | int ≥ 0 | ✓ | +1 whenever `sha256` changes; 0 before the first compile |
| `requiredRevision` | int \| null | ✓ | the last revision whose address set (v4 ∪ v6) was not a subset of the previous one: placement in strict mode waits for nodes that enforce at least this revision. Domain-only changes and removals never advance it; null while no address is compiled (also when domains remain) |
| `sha256` | hex | ✓ | lowercase SHA-256 of `JSON.stringify({v4, v6, domains})` (key order exactly `v4`, `v6`, `domains`); the empty list's is `f157046c146e7b8dc389556c5fcff45f260ecffc419e98b180366d1967ccb1bf` |
| `v4`, `v6` | string[] | ✓ | canonical CIDRs, always with a length (`/32`, `/128` included), aggregated (adjacent and overlapping prefixes merged), sorted by address, the master hosts' addresses subtracted; together at most 100 000 |
| `domains` | string[] | ✓ | sorted lowercase domain names without a trailing dot, without a domain another entry covers; at most 10 000 names and 262 144 bytes (Σ length + 1) |
| `counts` | `{optOuts, v4, v6, domains, ipv4Addresses, excluded}` | ✓ | the opt-outs compiled, the list lengths, the IPv4 addresses `v4` covers, and the domain and AS-number opt-outs a cap excluded |
| `compiledAt` | Date \| null | ✓ | the last successful compile |
| `refreshedAt` | Date \| null | ✓ | the last full refresh (daily) |
| `entriesRev` | int | ✓ | +1 on every change of an opt-out (create, approve, update of `blockAddresses`, delete) |
| `compiledEntriesRev` | int | ✓ | the `entriesRev` the last compile read (−1 before the first); the loop compiles while it differs from `entriesRev` |
| `error` | `{code: "tooManyPrefixes"\|"tooManyDomains"\|"domainsTooLarge", message, at}` \| null | ✓ | why the last compile kept the previous lists (`tooManyPrefixes`: ip and cidr opt-outs alone exceed 100 000 prefixes, since domains and AS numbers are excluded instead; the domain caps otherwise); cleared by the next successful compile |
| `lastRequestEventAt` | Date \| null | ✓ | when `optOut.requested` was last recorded; the form records it only when this is null or at least 15 min old (one conditional update) |
| `createdAt`, `updatedAt` | Date | ✓ | |

```json
{
  "_id": "optOutBlocklist",
  "revision": 7,
  "requiredRevision": 6,
  "sha256": "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d",
  "v4": ["192.0.2.0/24", "198.51.100.7/32"],
  "v6": ["2001:db8::/32"],
  "domains": ["example.org"],
  "counts": { "optOuts": 4, "v4": 2, "v6": 1, "domains": 1, "ipv4Addresses": 257, "excluded": 0 },
  "compiledAt": { "$date": "2026-10-21T09:10:04.000Z" },
  "refreshedAt": { "$date": "2026-10-21T03:00:00.000Z" },
  "entriesRev": 12,
  "compiledEntriesRev": 12,
  "error": null,
  "lastRequestEventAt": { "$date": "2026-10-21T09:00:00.000Z" },
  "createdAt": { "$date": "2026-10-01T08:00:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T09:10:04.000Z" }
}
```

### 4.17 `notificationSettings`

One document per user who saved push notification settings ([api](api.md) §4.3, [architecture](architecture.md)
§11.6). Every channel kind is one field; `ntfy` is the only kind today, others (webhook, email) become sibling
fields with their own shape.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | the user id |
| `ntfy` | object \| null | ✓ | the ntfy channel on the operator's server (`SCANTOR_NTFY_URL`) |
| `ntfy.enabled` | boolean | ✓ | deliveries happen only while true; true needs a topic |
| `ntfy.topic` | string \| null | ✓ | `^[A-Za-z0-9_-]{1,64}$` |
| `ntfy.tokenEnc` | encrypted string \| null | ✓ | *internal*; the ntfy access token (HKDF label `credentials`, AAD `notificationSettings:<userId>:/ntfy/token`) |
| `ntfy.triggers` | string[] | ✓ | subscribed triggers ([api](api.md) §4.3): `scanFinished`, `scanPaused`, `scanProblem`, `revisionBuilt`, `scriptRunCompleted`, `scriptRunFailed`, `nodeAvailability` and `optOutRequested` (admins only) |
| `ntfy.lastDelivery` | `{at, ok, status, message}` \| null | ✓ | outcome of the last delivery or test message; reset when the topic or token changes |
| `createdAt`, `updatedAt` | Date | ✓ | `updatedAt` changes with saves, not with deliveries |

```json
{
  "_id": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "ntfy": {
    "enabled": true,
    "topic": "scantor-k3v9q2m7x1c8p4w6z0r5",
    "tokenEnc": null,
    "triggers": ["scanFinished", "scanPaused", "scanProblem", "revisionBuilt"],
    "lastDelivery": { "at": { "$date": "2026-11-07T10:00:00.000Z" }, "ok": true, "status": 200, "message": null }
  },
  "createdAt": { "$date": "2026-11-01T08:00:00.000Z" },
  "updatedAt": { "$date": "2026-11-01T08:00:00.000Z" }
}
```

Indexes: `{"ntfy.triggers": 1}` with `partialFilterExpression: {"ntfy.enabled": true}` (the admins subscribed to
a trigger without a space, such as node availability and opt-out requests).

### 4.18 `scripts`

One document per script ([scripts](scripts.md)): a folder `.scripts/<name>/` in the workspace of its space
(`<userId>/.scripts/<name>/` or `groups/<groupId>/.scripts/<name>/`). Scripts have no revisions; `latestRun` and
`describe` are written by the script-run lifecycle.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | |
| `userId` | uuid | ✓ | creator (§2.2) |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the script's space: chosen at create, changed only by `moveScript`; its runs read only scans of this space; `spaceId` *internal* |
| `name` | slug | ✓ | task-name rules; unique per space among scripts; immutable (rule S6); a group script's qualified name is `<group>/<name>` |
| `language` | string | ✓ | a `languages.json` row with a `script` object (copied from the manifest at every upload) |
| `description` | string ≤ 1024 \| null | ✓ | from `createScript` or the uploaded manifest |
| `source` | `{kind: "scaffold"\|"upload"}` | ✓ | how the script was created |
| `workspace` | `{packSha256, fileCount, bytes, checkedAt, lastSyncSha256}` | ✓ | cached folder status, refreshed by every helper summary; `lastSyncSha256` (*internal*) = the hash of the last upload (the upload conflict rule, [api](api.md) §5.3) |
| `describe` | `{packSha256, configSchema, resultSchema, at}` \| null | ✓ | the JSON Schemas the newest run of `packSha256` reported (`scriptRuntimeDescribe`); configs are validated against `configSchema` only while it matches the folder |
| `latestRun` | `{id, state, createdAt, finishedAt}` \| null | ✓ | the newest run, updated on its state changes while it is the newest; when retention (or a failed start) deletes the run it names, it moves to the newest remaining run, or null |
| `deletingAt` | Date \| null | – | *internal*; set by `deleteScript`: the script is invisible from then on (lookups, starts, the editor) until `scriptDelete` removes it |
| `moving` | MoveMarker \| null | – | *internal*; `{from: {spaceId, groupId}, to: {spaceId, groupId}, at}` while `moveScript` runs (§6.14), as on tasks (§4.1). While it is set, run starts, uploads, file writes, deletion and another move are refused (409 `invalidState`) ([scripts](scripts.md) §6.10 "Moving a script") |
| `createdAt`, `updatedAt` | Date | ✓ | |

```json
{
  "_id": "5b1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "name": "csp-stats",
  "language": "python",
  "description": "Share of origins that send a CSP",
  "source": { "kind": "scaffold" },
  "workspace": { "packSha256": "9c0d…", "fileCount": 7, "bytes": 6123, "checkedAt": { "$date": "2026-11-08T09:59:00.000Z" }, "lastSyncSha256": null },
  "describe": { "packSha256": "9c0d…", "configSchema": { "type": "object" }, "resultSchema": { "type": "object" }, "at": { "$date": "2026-11-08T10:00:07.000Z" } },
  "latestRun": { "id": "8d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a", "state": "running", "createdAt": { "$date": "2026-11-08T10:00:00.000Z" }, "finishedAt": null },
  "deletingAt": null,
  "moving": null,
  "createdAt": { "$date": "2026-11-08T09:58:00.000Z" },
  "updatedAt": { "$date": "2026-11-08T10:00:05.000Z" }
}
```

Indexes: `{spaceId: 1, name: 1}` unique, `{spaceId: 1, createdAt: -1, _id: -1}`, and the partial move-marker indexes
`{"moving.from.spaceId": 1}` and `{"moving.at": 1}` as on tasks (§4.1; the scripts GC finds stale moves with the
second).

### 4.19 `scriptRuns`

One document per script run. A run lives in its script's space; its creator is the user who started it.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | |
| `userId` | uuid | ✓ | creator: the user who started (or restarted) the run, admins included; part of the run token's MAC |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the script's space, copied at start and cascaded by a script move (which waits until no run of the script has an active job); `spaceId` *internal* |
| `scriptId`, `scriptName` | uuid, slug | ✓ | |
| `scanIds` | uuid[] (1–20) | ✓ | live scans of the run's space that the run reads, in request order |
| `state` | `queued`\|`building`\|`running`\|`completed`\|`failed`\|`cancelled` | ✓ | §6.11 |
| `input` | `{config, settings: {timeoutMs, resources: {cpus, memoryMiB}, limit}}` | ✓ | the effective config; `settings` hold the explicit request (null = not given) until the build merges the manifest defaults (explicit > manifest > `SCANTOR_SCRIPT_RUN_TIMEOUT`, fallbacks 1 CPU and 1024 MiB); `limit` null = all analyses |
| `secrets` | `{names: string[], enc}` \| null | ✓ | `enc` *internal*: the NAME → value map sealed (HKDF label `config-secrets`, AAD `scriptRuns:<id>:secrets`); only `names` leave the server |
| `source` | `{key, packSha256, packBytes, fileCount}` | ✓ | the snapshot taken at start; `key` *internal* = `script-runs/<id>/source.tar.gz` |
| `restartedFrom` | `{id, resume}` \| null | ✓ | set by `restartScriptRun`; `resume: true` hands the original's checkpoint and outputs to bootstrap |
| `image` | `{ref, id, cached}` \| null | ✓ | `ref` = `scripts/<scriptId>:<packSha256>`; `id` *internal* |
| `entry` | string \| null | ✓ | *internal*; the manifest entry from the build |
| `container` | `{id, name, createdAt}` \| null | ✓ | *internal*; recorded in the same update that sets `running` |
| `errors` | BuildError[] (≤ 200) | ✓ | phases `pack`, `static`, `build`, `config`, `platform` |
| `error` | `{type: "scriptError"\|"validation"\|"timeout"\|"crash"\|"platform", message, stack?}` \| null | ✓ | the run's error ([scripts](scripts.md) §6.6) |
| `exitCode` | int \| null | ✓ | the container's exit code |
| `cancelRequest` | `{at: Date, reason: string \| null}` \| null | – | *internal*; a cancel of a `running` run whose container is still stopping: the run is represented `cancelled` (with `error` from `reason`), its job writes `cancelled` once the container stopped ([scripts](scripts.md) §6.7) |
| `progress` | `{done, total, message, updatedAt}` \| null | ✓ | written at most once per second |
| `checkpoint` | `{state, savedAt, bytes}` \| null | ✓ | `state` any JSON ≤ 1 MiB (*internal* except through bootstrap of a resumed run), written at most once per 10 s |
| `result` | any JSON \| null | ✓ | ≤ `SCANTOR_MAX_RESULT_BYTES`, from `scriptRuntimeFinish` |
| `outputs` | `[{id, name, key, contentType, state: "pending"\|"stored", uploadId, reservedBytes, size, sha256, createdAt, storedAt}]` (≤ `SCANTOR_SCRIPT_RUN_MAX_OUTPUTS`) | ✓ | `key`, `uploadId`, `reservedBytes` *internal*; pending outputs are not represented |
| `log` | `{lines, bytes, firstLine, droppedLines, nextChunk, cursor: {ts, countAtTs} \| null}` | ✓ | log bookkeeping (§4.20); `bytes`, `nextChunk`, `cursor` *internal* |
| `jobId` | uuid | ✓ | *internal*; the `scriptRun` job |
| `createdAt`, `updatedAt` | Date | ✓ | |
| `startedAt`, `finishedAt` | Date \| null | ✓ | `startedAt`: the first transition to `running` (the timeout counts from it); `finishedAt` is also set by a cancel request |
| `expiresAt` | Date \| null | ✓ | `finishedAt + SCANTOR_SCRIPT_RUN_RETENTION_DAYS` days, set at finish or by a cancel request; null while active or when the variable is 0 |

```json
{
  "_id": "8d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "scriptId": "5b1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
  "scriptName": "csp-stats",
  "scanIds": ["5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f"],
  "state": "running",
  "input": { "config": { "minBytes": 0 }, "settings": { "timeoutMs": 86400000, "resources": { "cpus": 2, "memoryMiB": 2048 }, "limit": null } },
  "secrets": { "names": ["API_TOKEN"], "enc": "enc:v1:…" },
  "source": { "key": "script-runs/8d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a/source.tar.gz", "packSha256": "9c0d…", "packBytes": 2211, "fileCount": 7 },
  "restartedFrom": null,
  "image": { "ref": "scripts/5b1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f:9c0d…", "id": "sha256:77ab…", "cached": false },
  "entry": "main.py",
  "container": { "id": "f00dfeed…", "name": "scantor-s-8d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a", "createdAt": { "$date": "2026-11-08T10:00:04.000Z" } },
  "errors": [],
  "error": null,
  "exitCode": null,
  "progress": { "done": 40000, "total": 99811, "message": null, "updatedAt": { "$date": "2026-11-08T10:20:00.000Z" } },
  "checkpoint": { "state": { "after_seq": 40211, "done": 40000 }, "savedAt": { "$date": "2026-11-08T10:19:55.000Z" }, "bytes": 31 },
  "result": null,
  "outputs": [],
  "log": { "lines": 812, "bytes": 51234, "firstLine": 1, "droppedLines": 0, "nextChunk": 2, "cursor": { "ts": "2026-11-08T10:19:59.123456789Z", "countAtTs": 1 } },
  "jobId": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  "createdAt": { "$date": "2026-11-08T10:00:00.000Z" },
  "startedAt": { "$date": "2026-11-08T10:00:05.000Z" },
  "finishedAt": null,
  "updatedAt": { "$date": "2026-11-08T10:20:00.000Z" },
  "expiresAt": null
}
```

Indexes: `{scriptId: 1, createdAt: -1}` (history), `{spaceId: 1, createdAt: -1, _id: -1}` (list), `{scanIds: 1,
state: 1}` (scan deletion cancels the runs reading a scan; `moveScan` refuses while an unfinished run reads it),
`{state: 1}` (GC, active runs), `{expiresAt: 1}`. Retention is a sweep of
the `scripts-gc` task, never a TTL index, because a run's S3 objects and log chunks must be deleted first.

**Writes.** Every state transition is one conditional update on the expected state(s) ([scripts](scripts.md) §6).
Progress and checkpoint writes are ordered by acceptance time (`progress.updatedAt`, `checkpoint.savedAt` must be
older than the new value), so two orchestrator processes can never move them backwards. Output changes are single
conditional updates (`$push` with a name and count guard, `$inc` of `reservedBytes` guarded by the per-run byte cap
as an `$expr`, `$set` to `stored`, `$pull` of pending outputs).

### 4.20 `scriptRunLogs`

The log of a script run in chunks of at most 500 lines ([scripts](scripts.md) §7). Chunks carry no `createdAt` or
`updatedAt`; every line has its own `at`.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | string | ✓ | `<scriptRunId>-<chunk>` |
| `scriptRunId` | uuid | ✓ | |
| `chunk` | int | ✓ | 0-based, increasing |
| `firstLine` | int | ✓ | number of the chunk's first line (lines are numbered from 1) |
| `lines` | `[{at: Date, stream: "build"\|"stdout"\|"stderr"\|"system", text}]` | ✓ | `text` ≤ 16 KiB, redacted, the run's secret values masked |
| `bytes` | int | ✓ | UTF-8 bytes of the chunk's texts |
| `retentionMarker` | `true` | – | set only on the chunk that holds the retention marker line ([scripts](scripts.md) §7.1) |

Index: `{scriptRunId: 1, chunk: 1}` unique. Chunk writes are idempotent (`replaceOne` upsert by `_id`). The run
keeps the head chunks (the first 1 MiB) and the newest ones up to `SCANTOR_SCRIPT_RUN_MAX_LOG_BYTES`; chunks in
between are deleted and counted in `scriptRuns.log.droppedLines`. Chunks are deleted with their run (retention,
`scriptDelete`, user purge).

### 4.21 `bundles`

One bundle per revision ([architecture](architecture.md) §11.8): the gzip `docker save` archive of the revision
image plus the runtime and the bundle info, stored in S3 by the `bundle` job.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id`, `userId`, `taskId`, `revisionId` | uuid | ✓ | `userId` = creator: the user who requested the bundle; `taskId` copied from the revision |
| `spaceId`, `groupId` | uuid, uuid \| null | ✓ | the task's space, copied at create and cascaded by a task move; `spaceId` *internal* |
| `taskName`, `revisionNumber` | string, int | ✓ | the revision's ref `<taskName>@<revisionNumber>`; `image` and `fileName` never carry a group name |
| `state` | `queued`\|`running`\|`ready`\|`failed` | ✓ | §6.12 |
| `image` | string | ✓ | `localhost/scantor/<taskName>:<revisionNumber>`, the name `docker load` gives the image |
| `platform` | `{os, arch, variant?}` | ✓ | the revision image's platform; `variant` once the archive reported one |
| `key` | string | ✓ | *internal*; `bundles/<taskId>/<bundleId>.tar.gz` |
| `fileName` | string | ✓ | `<taskName>-<revisionNumber>-<os>-<arch>.bundle.tar.gz`, the download's attachment name |
| `bytes`, `sha256` | int \| null, string \| null | ✓ | size and SHA-256 (hex) of the archive; set when `ready` |
| `scantorVersion` | string \| null | ✓ | version of the runtime baked into the image; set when `ready` |
| `jobId` | uuid \| null | ✓ | *internal*; set right after the job is created |
| `error` | `{code, message}` \| null | ✓ | set when `failed` (the job's error) |
| `createdAt`, `updatedAt`, `startedAt`, `finishedAt` | Date \| null | ✓ | `startedAt` when the job got a build slot, `finishedAt` when ready or failed |
| `expiresAt` | Date | ✓ | `createdAt + SCANTOR_BUNDLE_RETENTION_DAYS` on insert, `finishedAt + SCANTOR_BUNDLE_RETENTION_DAYS` once ready (TTL; the `bundles/` lifecycle rule uses the same days) |

```json
{
  "_id": "5d0c7a4e-2b1f-4c3d-9e8a-7f6b5c4d3e2f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "spaceId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "taskId": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c",
  "taskName": "echo",
  "revisionId": "c2a9e4b1-7d3f-4e5a-9b8c-1d2e3f4a5b6c",
  "revisionNumber": 3,
  "state": "ready",
  "image": "localhost/scantor/echo:3",
  "platform": { "os": "linux", "arch": "amd64" },
  "key": "bundles/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c/5d0c7a4e-2b1f-4c3d-9e8a-7f6b5c4d3e2f.tar.gz",
  "fileName": "echo-3-linux-amd64.bundle.tar.gz",
  "bytes": 61234567,
  "sha256": "9f2c…e1",
  "scantorVersion": "1.6.0",
  "jobId": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  "error": null,
  "createdAt": { "$date": "2026-11-20T09:00:00.000Z" },
  "updatedAt": { "$date": "2026-11-20T09:01:12.000Z" },
  "startedAt": { "$date": "2026-11-20T09:00:01.000Z" },
  "finishedAt": { "$date": "2026-11-20T09:01:12.000Z" },
  "expiresAt": { "$date": "2026-11-27T09:01:12.000Z" }
}
```

Indexes: `{revisionId: 1}` unique (one bundle per revision; a duplicate key on create means a concurrent request
won and its bundle is returned), `{taskId: 1}`, `{spaceId: 1, createdAt: -1}`, `{expiresAt: 1}` with
`expireAfterSeconds: 0`. A document whose `expiresAt` passed counts as absent before the TTL monitor removes it
(`getRevisionBundle` answers 404, a create replaces it).

Bundles are not counted toward `SCANTOR_USER_STORAGE_QUOTA_BYTES`, like exports. A create replaces an existing
bundle that is `failed`, expired, `ready` with another `scantorVersion` than the orchestrator's, or `ready` with
`rebuild=true`, and a `queued` or `running` one without an active job that was not updated for 5 minutes: its job is cancelled and
its object and document are deleted before the new document is inserted ([api](api.md) §4.10).

### 4.22 `groups`

One document per group: an admin-managed set of users (its members) that share a group space (§2.1). All members have
identical access; there are no roles. Admins create, update and delete groups and manage members ([api](api.md) §4,
[auth](auth.md) §6.5); members read their own groups. The group's id is the `spaceId` and `groupId` of every document
of its space.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | group id |
| `name` | slug | ✓ | task-name rules (§4.1: slug of 1–64 characters, not uuid-shaped, not a reserved name); unique among groups; immutable. First part of qualified names (`team-a/echo`) and the folder name of the group workspace in editors (`/home/coder/groups/<name>`) |
| `description` | string ≤ 500 \| null | ✓ | admin-editable |
| `memberIds` | uuid[] | ✓ | the members, at most `GROUP_MAX_MEMBERS` (500, part of the add's update filter); a user is a member of at most `USER_MAX_GROUPS` (100) groups, checked before every membership write and again after it, rolling the write back on overflow, which bounds the `$in` of every access filter |
| `canRunPrivileged` | boolean | ✓ | admin-set; the group space's privileged flag (like `user.canRunPrivileged`); default false |
| `maxWorkers` | int 0 … 100 000 | ✓ | admin-set cap on the group space's active workers across all its scans; `0` = unlimited; default `SCANTOR_USER_MAX_WORKERS` read at creation |
| `deletingAt` | Date \| null | ✓ | set by `deleteGroup` after a first count found the space empty and before it counts again (§6.13); from then on the group is 404 to everyone but admins (`listGroups`, `getGroup`, `deleteGroup`), it is no member's space, and nothing can land in it; cleared again when the deletion is refused or fails |
| `createdBy` | uuid \| null | ✓ | the admin who created it |
| `createdAt`, `updatedAt` | Date | ✓ | `updatedAt` also changes with membership writes |

```json
{
  "_id": "6c1e9a4f-2d3b-4e5f-8a7b-9c0d1e2f3a4b",
  "name": "team-a",
  "description": "Web measurement group",
  "memberIds": ["0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11", "3d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a"],
  "canRunPrivileged": false,
  "maxWorkers": 16,
  "deletingAt": null,
  "createdBy": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "createdAt": { "$date": "2026-11-30T09:00:00.000Z" },
  "updatedAt": { "$date": "2026-11-30T09:05:00.000Z" }
}
```

Indexes: `{name: 1}` unique (lookup by name, name prefix search of `listGroups`), `{memberIds: 1}` (multikey: the
memberships of a user, read on every user request, §2.4), `{createdAt: -1, _id: -1}` (list).

Membership changes are single updates of `memberIds` (`$addToSet` / `$pull` of one user id; `createGroup` inserts its
initial members). A removal and a group deletion run the **membership hooks** registered by other areas: the editor
stops when it mounts the group's workspace ([editor](editor.md) §6.5). The user purge pulls the user from every group
first (step 5, §5); a user who is being deleted (an active `userPurge` job) cannot join a group.

### 4.23 `optOuts`

One document per opt-out ([architecture](architecture.md) §2.8, §11.11): a target no worker may reach. Admin-only, no
space (like `nodes`); created by approving an opt-out request or by an admin directly (one at a time, or an import of
up to 10 000 targets, [api](api.md) §4.25), never by the public form.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | opt-out id |
| `kind` | `ip`\|`cidr`\|`domain`\|`asn` | ✓ | |
| `value` | string | ✓ | the canonical target (`shared/utils/opt-out-targets.ts`): an IPv4 address, an IPv6 address in RFC 5952 form (an IPv4-mapped address unmapped), a masked CIDR (a /32 or /128 becomes kind `ip`), a lowercase A-label domain without a trailing dot, or `AS<n>` without leading zeros; unique with `kind` |
| `blockAddresses` | boolean | ✓ | domains: also block the addresses the domain resolves to (else DNS refusal only); always true for the other kinds |
| `note` | string ≤ 1000 \| null | ✓ | admin note (the approval note for opt-outs of a request) |
| `optOutRequestId` | uuid \| null | ✓ | the opt-out request whose approval created it; may dangle after the request was deleted or expired |
| `createdAt`, `updatedAt` | Date | ✓ | |
| `createdBy`, `updatedBy` | uuid \| null | ✓ | the admins who created and last changed it: plain ids, kept when those users are purged (§5) |
| `resolution` | object \| null | ✓ | null for `ip` and `cidr`; for `domain` and `asn` the result of the opt-out refresh (below) |

`resolution`:

| Field | Type | Meaning |
|---|---|---|
| `state` | `pending`\|`resolved`\|`failed` | `pending` until the first refresh; `failed` keeps the previous data |
| `at` | Date \| null | the last attempt |
| `addresses` | string[] \| null | domain: the addresses it resolves to (CNAMEs followed, private and special addresses dropped, at most 64, IPv4 first); kept per family on failure |
| `prefixes` | string[] \| null | asn: the announced prefixes (private and special ranges and prefixes shorter than /8 or /16 dropped, at most 50 000); kept on failure. *Internal* in lists (projected away); returned by `getOptOut` |
| `prefixCount` | int \| null | asn: `prefixes.length`; written with every resolution, so no list aggregates prefixes |
| `ipv4Addresses` | int \| null | domain: its IPv4 addresses (whatever `blockAddresses`); asn: the IPv4 addresses its prefixes cover |
| `changedAt` | Date \| null | the last time a refresh changed the kept addresses or prefixes (as sets), the first successful resolution included; null until then. Shows automatic changes, since resolved data is compiled without an admin step |
| `cname` | string[] \| null | domain: the CNAME chain when it leaves the opted-out domain (a hop's target the domain does not cover), else null |
| `emptySince` | `{v4: Date \| null, v6: Date \| null}` | *internal*: since when an empty answer (NXDOMAIN or NODATA per family; an empty AS-number answer sets both) over non-empty data was observed without being accepted yet (§7, invariant 16) |
| `error` | string \| null | why the last resolution failed (`state` `failed`; the kept data stays in use), a fixed code: `dnsFailed`, `dnsTimeout`, `asnUnreachable`, `asnTimeout`, `asnHttpError`, `asnRateLimited`, `asnInvalidResponse`, `asnTooManyPrefixes` (RIPEstat announced more than 50 000 prefixes); never upstream text, never a cap of the compile |
| `excluded` | `tooManyPrefixes`\|`tooManyAddresses` \| null | set and cleared by every successful compile, whatever `state`: the cap that left this domain or AS number out of the blocklist (`tooManyPrefixes`: beyond 100 000 prefixes; `tooManyAddresses`: beyond 67 108 864 IPv4 addresses or 16 IPv6 prefixes shorter than /32 after aggregation), null while it is compiled; absent on documents written before the field (read as null). `counts.excluded` of the blocklist counts the opt-outs where it is set |

```json
{
  "_id": "0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d",
  "kind": "domain",
  "value": "example.org",
  "blockAddresses": true,
  "note": "approved after a mail from the operator",
  "optOutRequestId": "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
  "createdAt": { "$date": "2026-10-21T09:10:00.000Z" },
  "createdBy": "2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33",
  "updatedAt": { "$date": "2026-10-21T09:10:00.000Z" },
  "updatedBy": null,
  "resolution": {
    "state": "resolved",
    "at": { "$date": "2026-10-21T09:10:03.000Z" },
    "addresses": ["192.0.2.10", "2001:db8::10"],
    "prefixes": null,
    "prefixCount": null,
    "ipv4Addresses": 1,
    "changedAt": { "$date": "2026-10-21T09:10:03.000Z" },
    "cname": null,
    "emptySince": { "v4": null, "v6": null },
    "error": null,
    "excluded": null
  }
}
```

The API adds `optOutRequestState`, the state of the request `optOutRequestId` names (null without one or once it was
deleted), with one read of `optOutRequests` per page or document ([api](api.md) §2).

Indexes: `{kind: 1, value: 1}` unique (one opt-out per canonical target; a create of an existing one is 409
`alreadyExists`, an approval reuses it), `{createdAt: -1, _id: -1}` and `{kind: 1, createdAt: -1, _id: -1}` (list,
filter by kind).

Every change of an opt-out increments `optOutBlocklist.entriesRev` and creates an `optOutRefresh` job (§4.12); so do
a create that finds the target already opted out (409) and an update that names `blockAddresses`, so a retry compiles
a change whose increment failed. An approval upserts its opt-outs before it marks the request approved, so an
interruption leaves more enforced, never less; an approval that loses the race against another decision deletes
nothing (the opt-outs it inserted keep its `optOutRequestId`).

### 4.24 `optOutRequests`

One document per submission of the opt-out form ([architecture](architecture.md) §11.11). Admin-only, no space. It
holds personal data of the submitter (contact data, address, user agent), so decided requests expire.

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | the opt-out request id (`optOutRequestId`), shown to the submitter as the reference |
| `state` | `pending`\|`approved`\|`rejected` | ✓ | §6.15 |
| `targets` | `[{kind, value, preview?}]` | ✓ | 1–32 canonical targets in submission order (at most 4 `asn`), duplicates dropped |
| `targets[].preview` | object | – | set by the `optOutPreview` job: `{addresses, prefixCount, ipv4Addresses, shortIpv6Prefixes, cname, masterHost, error, at}`, counts only, never an AS number's prefixes (the job holds them in memory while it computes the counts and the master host); `addresses` (domain, ≤ 64), `prefixCount` (asn, the announced prefixes), `ipv4Addresses` (null for IPv6 ranges), `shortIpv6Prefixes` (asn: its IPv6 prefixes shorter than /32 after aggregation, else null; *internal*, for the short-IPv6 cap check at approval), `cname` (the chain when it leaves the domain), `masterHost` (a master host the target or its addresses or prefixes cover, computed once per value and run; the approval's master-host check of an AS number reads only this field; admins only), `error` (the resolution codes of §4.23; `budgetExhausted` is reserved: a target the per-run budget did not reach keeps no preview until a later run) |
| `name` | string ≤ 200 \| null | ✓ | optional, as entered |
| `email` | string ≤ 254 \| null | ✓ | optional, a valid address |
| `message` | string ≤ 2000 \| null | ✓ | optional |
| `clientIp` | string | ✓ | the client address (from the socket or the trusted proxies' `X-Forwarded-For`, [auth](auth.md) §4.3) |
| `clientNet`, `clientBlock` | string | ✓ | the client network (IPv4 /32, IPv6 /64) and block (IPv4 /24, IPv6 /48) as canonical CIDRs; the submission limits count on them, and admins bulk-delete a block's pending requests |
| `userAgent` | string ≤ 512 \| null | ✓ | the `User-Agent` header without control characters |
| `createdAt`, `updatedAt` | Date | ✓ | |
| `decidedAt` | Date \| null | ✓ | set by the approval or rejection; the TTL index keys on it |
| `decidedBy` | uuid \| null | ✓ | the deciding admin: a plain id, kept when that user is purged (§5) |
| `note` | string ≤ 1000 \| null | ✓ | the decision note |
| `optOutIds` | uuid[] | ✓ | the opt-outs the approval created or matched |

The API adds `expiresAt` = `decidedAt + SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS` (null while pending or while the
retention is 0) and `optOuts` (`{id, kind, value}` of the opt-outs in `optOutIds` that still exist, in that order, one
read of `optOuts` per page or document), and never returns `targets[].preview.shortIpv6Prefixes` ([api](api.md) §2).
The preview job reads requests with a projection of `_id`, `createdAt`, `targets.kind`, `targets.value` and
`targets.preview.at` only.

```json
{
  "_id": "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
  "state": "pending",
  "targets": [
    { "kind": "domain", "value": "example.org", "preview": { "addresses": ["192.0.2.10", "2001:db8::10"], "prefixCount": null, "ipv4Addresses": 1, "shortIpv6Prefixes": null, "cname": null, "masterHost": null, "error": null, "at": { "$date": "2026-10-21T09:00:05.000Z" } } },
    { "kind": "cidr", "value": "198.51.100.0/24" },
    { "kind": "asn", "value": "AS64500" }
  ],
  "name": "Jane Doe",
  "email": "noc@example.org",
  "message": "Please exclude our network.",
  "clientIp": "203.0.113.7",
  "clientNet": "203.0.113.7/32",
  "clientBlock": "203.0.113.0/24",
  "userAgent": "Mozilla/5.0 (X11; Linux x86_64)",
  "createdAt": { "$date": "2026-10-21T09:00:00.000Z" },
  "updatedAt": { "$date": "2026-10-21T09:00:05.000Z" },
  "decidedAt": null,
  "decidedBy": null,
  "note": null,
  "optOutIds": []
}
```

Indexes: `{state: 1, createdAt: -1, _id: -1}` (list by state, pending count), `{createdAt: -1, _id: -1}` (list),
`{clientNet: 1, createdAt: 1}` and `{clientBlock: 1, createdAt: 1}` (the hourly submission limits; the bulk delete of
a block), and, while `SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS` is greater than 0, `{decidedAt: 1}` with
`expireAfterSeconds = days × 86400` and `partialFilterExpression: {state: {$in: ["approved", "rejected"]}}`. A
changed retention is applied with `collMod` like the other TTL indexes, so it applies to the requests already decided;
at 0 the index sync drops this one index (the one exception to "never drops an index", §1) and decided requests are
kept until an admin deletes them.

### 4.25 `nodeMetrics`

The node metrics history ([nodes](nodes.md) §7.2): one document per node and node metrics sample, the numbers the node
canvas and the node's metrics card chart. Admin data, no space; written only by `POST /api/node/status` and read only
through `getNodeMetrics` and `getNodeOverview` ([api](api.md) §4.17).

| Field | Type | Req | Meaning |
|---|---|---|---|
| `_id` | uuid | ✓ | |
| `nodeId` | uuid | ✓ | the node |
| `at` | Date | ✓ | the sample time on the master's clock: the daemon's `metrics.at` plus the node's `clockOffsetMs`, never later than the status that carried it; the status's receive time when the daemon sent no `at` |
| `cpuUsage` | number \| null | ✓ | `metrics.cpu.usage` (0–1) |
| `load1` | number \| null | ✓ | `metrics.load.load1` |
| `memoryTotalBytes`, `memoryUsedBytes` | int \| null | ✓ | `metrics.memory.totalBytes`; `usedBytes`, else total − available |
| `diskTotalBytes`, `diskUsedBytes` | int \| null | ✓ | `metrics.disk.totalBytes`; total − free |
| `rxBytesPerSec`, `txBytesPerSec` | number \| null | ✓ | the host network rates (`metrics.network`) |
| `workersCpuCores`, `workersMemoryBytes` | number \| null | ✓ | the node's worker containers (`metrics.workers`) |
| `activeWorkers` | int \| null | ✓ | the node's workers in `assigned` … `draining` when the status arrived |

A value the daemon did not measure is null. A status inserts one document only when its `metrics` are valid and their
`at` is later than the stored `nodes.metrics.at` (a status repeats the latest sample until the daemon takes a new one,
and a late report adds nothing), and only while `SCANTOR_NODE_METRICS_RETENTION` is above 0. The insert is not part of
the node's update: a failed insert is logged and never fails the status. `deleteNode` deletes the node's documents.

```json
{
  "_id": "8d3c2b1a-0f9e-4d8c-b7a6-5e4d3c2b1a09",
  "nodeId": "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
  "at": { "$date": "2026-10-21T10:05:09.000Z" },
  "cpuUsage": 0.42,
  "load1": 6.2,
  "memoryTotalBytes": 68719476736,
  "memoryUsedBytes": 27487790694,
  "diskTotalBytes": 1000204886016,
  "diskUsedBytes": 590604886016,
  "rxBytesPerSec": 1250000,
  "txBytesPerSec": 640000,
  "workersCpuCores": 5.5,
  "workersMemoryBytes": 6442450944,
  "activeWorkers": 8
}
```

Indexes: `{nodeId: 1, at: -1}` (the history of a node, `deleteNode`) and `{at: 1}` with `expireAfterSeconds` =
`SCANTOR_NODE_METRICS_RETENTION` in seconds, applied with `collMod` when it changes like the other TTL indexes. At 0
nothing is inserted and the index keeps `expireAfterSeconds: 0`, so samples left from before expire at once. TTL
deletes run about once a minute, so reads filter by `at`. One document per node and status interval (or live interval
while an admin watches) is the size to plan for: a node reporting every 10 s writes 8640 documents a day.

## 5. Ownership rules

"Owner" means the space (§2.1): the user of a personal space, or the current members of a group. Admins (effective
admin power) access every space.

| Collection | Visible to | Mutable by |
|---|---|---|
| `tasks`, `revisions`, `testRuns`, `testRunAnalyses`, `scans`, `analyses`, `workers`, `uploads`, `exports`, `credentials`, `scripts`, `scriptRuns`, `bundles` | the members of the document's space (for documents without space fields: of its parent's) and admins (`credentials` and `scriptRuns` never expose secrets) | the members of the space and admins through the API; system components; a script run's own container through the script runtime API (its run only) |
| `scriptRunLogs` | through the run | the run's job |
| `events` | through their scan (the members of the scan's space) and admins (all, including those without a space) | system only |
| `jobs` | the members of the job's space (`listJobs`, `GET /api/jobs/{id}`) and admins (all, including those without a space) | system only |
| `groups` | members (their own live groups) and admins (every group, also one being deleted) | admins (API); the `groupDelete` job; the user purge (memberships) |
| `nodes` | admins | admins (API), nodes (their own record through `/api/node/*`) |
| `nodeMetrics` | admins (`getNodeMetrics`, `getNodeOverview`) | node status (insert), the TTL index, `deleteNode` |
| `optOuts` | admins | admins (API: create, update, delete, approve); the `optOutRefresh` job (`resolution`) |
| `optOutRequests` | admins | the disclaimer listener (insert only, anonymous, [architecture](architecture.md) §11.11); admins (approve, reject, delete); the `optOutPreview` job (`targets[].preview`); the TTL index |
| `editors` | the user it belongs to | editor manager |
| `notificationSettings` | the user it belongs to (`GET /api/account/notifications`; never the token) | the user (`PATCH`), deliveries (`lastDelivery`) |
| `locks`, `meta` | – (`meta` `disclaimer` and `optOutBlocklist`: admins through their routes) | system only; `meta` `disclaimer`: admins (`updateDisclaimer`) |

- Not accessible → 404, never 403 ([api](api.md) §1.3): a document of another space and a group the caller is not a
  member of look exactly like unknown ones.
- Access follows the current membership, read fresh per request (§2.4); documents outlive their creator, and
  `userId` grants nothing.
- Top-level creates (`tasks`, `scripts`, `scans`, `uploads`, `credentials`) land in the caller's personal space or in
  the group the request names (a group the caller is a member of; admins any group); `startScan` without `group`
  lands in the group of the revision's task, or in the caller's personal space for a personal task. A create into a group re-checks `deletingAt` after its insert and rolls
  back (404), so a group being deleted never gains documents. API keys, the editor and notification settings stay
  personal.
- Derived documents copy the space of their parent (§2.2) and name the acting user as `userId`; documents the system
  derives copy the parent's `userId`.
- References are same-space: a create may reference only documents of the space it creates in: a scan's and a test
  run's uploads, an import's git credential, a script run's scans (no admin bypass). A revision reference only has to
  be accessible to the caller, so a scan may run a revision of a task in another of the caller's spaces. The runtime
  bootstrap loads a scan's uploads by its server-written `uploadIds`, never by space, so a scan keeps them when it or
  an upload moves; the test-run job resolves them in the task's space and records them (`testRuns.uploadIds`).
- Lockout (ban or deletion, [auth](auth.md) §5.7) cancels only the scans and script runs of the user's personal space;
  group work the user started continues.

**Moves** (`moveTask`, `moveScript`, `moveScan`, `moveUpload`, `moveCredential`) rebind a document to another space
the caller may create in (a group the caller is a member of, admins any group, or the caller's own personal space).
`userId` never changes, and every move writes a `<kind>.moved` event (§4.11) into the new space. A task or script
being deleted is 404, like an unknown one.

| Kind | Follows | Refused (409) while |
|---|---|---|
| task | revisions, test runs, bundles and the jobs of all of them; the folder `<name>/` moves with the workspace helper `move` (§6.14, [tasks](tasks.md) §13.1) | the task is being moved, the name is taken in the target, or a folder of that name exists in the target workspace |
| script | script runs and the jobs of the script and its runs; the folder `.scripts/<name>/` (§6.14, [scripts](scripts.md) §6.10) | the script is being moved, a run of it has an active job, the name or the folder is taken in the target |
| scan | workers, exports, the jobs of the scan and its exports, the scan's events; analyses, S3 files, export objects and RabbitMQ objects are keyed by scan id and stay. Export links follow the new space at their next request: a holder who cannot read it gets 410 ([architecture](architecture.md) §11.12) | the scan is `deleting` or `deleted`, or an unfinished script run reads it (counted before the scan's space changes and again after it: a run inserted meanwhile rolls the move back, and a run created at the same time re-checks its scans after its insert, so one of the two always sees the other) |
| upload | – (metadata only) | the target holds the same content, or a scan that is not `deleted` or an unfinished test run outside the target references it (`uploadInUse`) |
| credential | – (metadata only) | the name is taken in the target, or a task outside the target pulls with it |

Scans of a moved task stay in their spaces; snapshots, images and bundle archives are keyed by task id and never
move.

**User deletion** (`userPurge` job) deletes only the user's personal space (`{spaceId: userId, groupId: null}`) and
what is derived from it, selecting derived documents by their parent's id, whoever created them. S3 objects go per
document by their stored key, never by a prefix that names the user. Group documents the user created, group
workspaces and the jobs and events of group spaces stay. The steps run in order, each idempotent:

| Step | Effect |
|---|---|
| 5 | the user leaves every group |
| 10, 15 | cancels the personal space's scans and active script runs |
| 20 | deletes the editor, its API key and its `editors` document |
| 30 | first stops the writes of the personal exports (queued and running ones become `failed` with `exportDeleted`, their jobs are cancelled), then deletes the exports by their stored key (the object of a JSONL or CSV export, the prefix of a parquet export after the exact-prefix guard of §9), then the documents |
| 40 | marks the personal scans `deleting` first, then reads them (`moveScan` refuses deleting scans, so no scan leaves the space between the read and the deletion); stops the writes of their exports (`scanUnavailable`, jobs cancelled) before any of their analyses go; deletes them with the scan-delete logic (broker objects, workers, analyses, files, exports, events); before deleting the scan documents (no tombstone) it deletes the uploads of deleted users that only these scans still referenced (step 90) |
| 50 | deletes the test runs of the personal tasks |
| 60 | deletes their revisions, bundles, task images, snapshots and build logs. It first defers itself (`JobDeferredError`, rechecked every 60 s, not counted as an attempt) while a scan that is not finished or is being deleted uses a personal task (a scan started into a group from a personal revision, or moved there), then resumes at step 60. A paused group scan of a personal revision therefore holds the purge until a member or an admin cancels it or it finishes |
| 65 | deletes the scripts with their runs (S3 `script-runs/<id>/`, log chunks, documents) and script images |
| 70 | deletes the tasks |
| 80 | deletes the workspace and editor-home directories `<userId>` (helper `purge`); group workspaces are never touched |
| 90 | deletes the uploads (object by key, then document). An upload that a live scan (any state but `deleting` or `deleted`) of another space still references stays in the deleted user's personal space, where only admins reach it, and is never handed to another space: the scan keeps running and retrying (workers load uploads by id), a restart answers 404. Once no live scan references it, the `scanDelete` job (`finish` phase) or step 40 of the purge of the scan's space deletes it (object by key, then document) |
| 100, 105 | deletes the credentials and the notification settings |
| 110, 120 | deletes the events of the personal space that belong to no scan, and its jobs (never the purge job itself) |
| last | deletes the better-auth user |

Admin actor ids on admin-only documents (`nodes.createdBy`, `groups.createdBy`, `optOuts.createdBy`/`updatedBy`,
`optOutRequests.decidedBy`, `meta.disclaimer.updatedBy`, `daemonOverrides.updatedBy`) are plain ids: the purge keeps
them, so the audit trail of opt-outs and the disclaimer page outlives the admin who made a change.

**Group deletion** (`deleteGroup`, §6.13) is refused with 409 `groupInUse` (counts per kind) while the space holds
tasks or scripts (also those being deleted or moving out), scans that are not `deleted`, uploads or credentials;
otherwise the `groupDelete` job (§4.12) stops the members' editors that mount the group, purges the group workspace
`groups/<groupId>`, deletes the space's finished jobs and its events, and deletes the group document.

## 6. State machines

Unlisted transitions are forbidden. API attempts at forbidden transitions return 409 `invalidState` with
`details: {state, allowed}`.

### 6.1 Scan state

```
creating ──topology──► running ──pause / breaker──► paused
    │                   │  ▲                          │
    │                   │  └──────────resume──────────┘
    │                   ├──completion──► completed | failed
    │                   │
    └──────cancel───────┴──────cancel (also from paused)──► cancelled

completed | failed | cancelled ──retry-failed──► running
running (scheduling done | failed) ──retry-failed──► running (round + 1)
completed | failed | cancelled ──delete──► deleting ──job──► deleted ──TTL purgeAfter──► (purged)
```

| From | To | Trigger | Actor |
|---|---|---|---|
| – | `creating` | `startScan`, `restartScan` | API |
| `creating` | `running` | topology ensured | reconciler |
| `creating`, `running`, `paused` | `cancelled` | `cancelScan` | API |
| `running` | `paused` | `pauseScan` (`stateReason.code=user`) or breaker (`failureRate`) | API / ingestor |
| `paused` | `running` | `resumeScan` | API |
| `running` | `completed` | completion function with `scheduling.error == null` | ingestor / reconciler |
| `running` | `failed` | completion function with `scheduling.error != null` | ingestor / reconciler |
| `completed`, `failed`, `cancelled`; `running` with `scheduling.state ∈ {done, failed}` | `running` (round + 1, `scheduling.state=retrying`) | `retryFailedAnalyses` | API |
| `completed`, `failed`, `cancelled` | `deleting` | `deleteScan` | API |
| `deleting` | `deleted` | `scanDelete` job finished | jobs runner |

Completion function (the only path to `completed`/`failed`, idempotent):
1. Recount: `aggregate([{$match: {scanId}}, {$group: {_id: "$status", n: {$sum: 1}}}])`; write `stats` and
   `recountedAt` only while `stats.succeeded`, `stats.failed` and `stats.retrying` still hold the values read before
   the aggregation, so a concurrent hint increment of the ingestor is not lost; otherwise read and count again (the
   third attempt writes unconditionally, [queue](queue.md) §6.9).
2. If `succeeded + failed + lost + cancelled ≥ scheduling.confirmed`:
   `findOneAndUpdate({_id, state: "running", round: R, "scheduling.state": {$in: ["done", "failed"]}},
   {$set: {state: <"failed" if scheduling.error else "completed">, stateReason, stats, completedAt}})`.

### 6.2 `scan.scheduling.state`

| From | To | Trigger | Actor |
|---|---|---|---|
| – | `pending` | scan created | API |
| `pending` | `running` | first scheduler bootstrap | API (bootstrap) |
| `pending`, `running` | `done` | `scheduler/done` with `outcome: "done"` | API |
| `pending`, `running` | `failed` | `scheduler/done` with `outcome: "failed"` (non-deterministic schedule, validation, `SCANTOR_MAX_ANALYSES_PER_SCAN`); `restarts > SCANTOR_SCHEDULER_MAX_RESTARTS` | API / reconciler |
| `done`, `failed` | `retrying` | `retryFailedAnalyses` | API |
| `retrying` | `done` (no `error`) or `failed` (`error` set) | retry-failed job finished | jobs runner |

A scheduler worker exists only while the state is `pending` or `running`.

### 6.3 Analysis status and guarded upserts

| From | To | Trigger |
|---|---|---|
| (none), `pending`, `retrying` (same round, lower attempt), any doc of an older round | `retrying` | attempt event |
| (none), `pending`, `retrying`, `failed`, `lost`, `cancelled` (same round), any older round | `succeeded` | success result |
| (none), `pending`, `retrying`, `lost`, `cancelled` (same round), any older round | `failed` | failed result, dead-lettered analysis (`crash`), ingest error (`platform`, phase `ingest`) |
| `failed` or `lost` (with `config`) | `pending` (round + 1, attempt 0) | retry-failed job; `cancelled` documents and gap-filled `lost` documents (no `config`) are never reset |
| `pending`, `retrying` | `cancelled` | scan cancel (reconciler) |
| (none) | `lost` | stall detection gap fill (no `config`) |
| `pending`, `retrying` | `lost` | stall detection gap fill by the reconciler ([queue](queue.md) §9; for example analyses reset by retry-failed whose messages vanished); the documents keep their `config` |
| (none) | `cancelled` | retry-failed on a cancelled scan materialises never-run seqs |

The ingestor writes every result and attempt event as an upsert with `_id` and `scanId` in the filter. With
`R` = message round and `n` = message attempt:

| Message | Filter (besides `{_id, scanId}`) |
|---|---|
| succeeded(R) | `$or: [{round: {$lt: R}}, {round: R, status: {$in: ["pending", "retrying", "failed", "lost", "cancelled"]}}]` |
| failed(R) | `$or: [{round: {$lt: R}}, {round: R, status: {$in: ["pending", "retrying", "lost", "cancelled"]}}]` |
| retrying(R, n) | `$or: [{round: {$lt: R}}, {round: R, status: {$in: ["pending", "retrying"]}, attempt: {$lt: n}}]` |

If the document exists but the filter does not match, the upsert raises E11000 on `_id` for that one
operation: the message is a duplicate or was superseded; it is acked. Consequences: a later success beats a
failure in the same round; otherwise the first terminal result wins; older rounds never overwrite newer
ones. Results with `round` greater than `scan.round` are rejected as invalid.

### 6.4 Revision state

| From | To | Trigger | Actor |
|---|---|---|---|
| – | `queued` | `publishRevision`, `uploadTask` | API |
| `queued` | `building` | job claimed | jobs runner |
| `building` | `ready` | push succeeded, digest recorded | jobs runner |
| `queued`, `building` | `failed` | pipeline error, timeout, task deleted, job attempts exhausted | jobs runner |
| `building` | `queued` | job back to `queued` without finishing: the orchestrator stopped (the runner requeues its jobs), the job lease expired (orchestrator crash) or a retryable pipeline failure; the kind's `onRequeued` hook resets the revision (and `tasks.latestRevision.state`); rebuild from the snapshot | jobs runner |

### 6.5 Test-run state

| From | To | Trigger |
|---|---|---|
| – | `queued` | `testTask` |
| `queued` | `building` | job claimed (static checks and describe always run; only the image build is skipped when the draft image is cached) |
| `building` | `running` | draft image ready, described, configs valid |
| `running` | `completed` | runtime finished (any analysis outcome) |
| `queued`, `building`, `running` | `failed` | build/describe/config/schedule/platform error, total timeout |
| `queued`, `building`, `running` | `cancelled` | `cancelTestRun`, task deletion |

### 6.6 Worker state

| From | To | Trigger | Actor |
|---|---|---|---|
| – | `pending` | placement needs a worker | reconciler |
| `pending` | `assigned` | node chosen, `nodeId` set | reconciler |
| `assigned` | `pulling` | node reports pulling | node status |
| `assigned`, `pulling` | `starting` | node reports container created/started | node status |
| `starting`, `backoff` | `running` | first successful `runtimeBootstrap` | API |
| `starting`, `running` | `backoff` | node reports exit and restart backoff | node status |
| `backoff` | `starting` | node restarted the container | node status |
| `assigned` … `backoff` | `draining` | removed from the desired set (scale-in, pause, scheduling done, scan terminal, cancel) | reconciler |
| `draining` | `stopped` | node reports the container `removed`, or the worker is absent from two consecutive status reports (status `workers` is a complete snapshot, [api](api.md) §7.3) | node status |
| `pending` | `stopped` | no longer needed before placement | reconciler |
| `assigned` … `draining` | `lost` | node offline, node revoked or deleted | reconciler / API |

Active states (count against node capacity and the worker cap of the scan's space, `user.maxWorkers` or
`group.maxWorkers`; token valid): `assigned`, `pulling`, `starting`, `running`, `backoff`, `draining`. Terminal:
`stopped`, `lost`.

### 6.7 Node state

| From | To | Trigger |
|---|---|---|
| – | `pending` | `createNode` (built-in: boot upsert) |
| `pending`, `offline` | `online` | successful hello or status |
| `online` | `offline` | no status for `SCANTOR_NODE_OFFLINE_AFTER` (reconciler); workers → `lost` |
| any | `revoked` | `revokeNodeToken`; workers → `lost` |
| `revoked` | `pending` | `rotateNodeToken` (new token) |

`cordoned` is an independent flag.

### 6.8 Job state

| From | To | Trigger |
|---|---|---|
| – | `queued` | created by an API handler (`active: true`) |
| `queued` | `running` | claimed with a lease (`attempts += 1`) |
| `running` | `succeeded` / `failed` | finished / non-retryable error or `attempts == maxAttempts` (`active: false`, `expiresAt` set) |
| `running` | `queued` | the runner stopped, the lease expired or a retryable error (`notBefore` = backoff); the kind's `onRequeued` hook resets the subject; a kind with `refundAttemptOnStop` (`scriptRun`, `export`) gets the attempt back when the runner stopped (`attempts = max(0, attempts − 1)`), so orchestrator restarts never use up its attempts |
| `running` | `queued` | the handler deferred itself (`JobDeferredError`, for example the settle delay of `scanDelete`): `notBefore` = the time it waits for, the cursor stays, the attempt is given back (`attempts -= 1`) and `onRequeued` does not run, so a waiting job holds no concurrency slot |
| `queued`, `running` | `cancelled` | subject deleted or cancelled |

### 6.9 Export state

`queued → running → ready | failed`; `ready` documents disappear by TTL (`expiresAt`) together with the S3
object (lifecycle rule).

A parquet export stays `running` while its parts are committed one by one: `rows`, `bytes`, `parquet.partCount`,
`parquet.lastSeq` and `parquet.totals` grow with each commit, which is the progress the API reports. A part is
committed only with the `$size` guard of §4.14, so a handler that lost its lease never commits; a deferral (no free
export writer slot) and a retry keep `running`, and the next attempt resumes at the next part. A handler whose commit is
refused deletes its own write, checks its lease and reads the export again: it stops when the export is no longer
`running`, continues after the parts another handler committed, and retries otherwise. The finalize step freezes
`parquet.manifestInputs` once, checks its lease and then sets `ready`, `parquet.final`, `parquet.complete`, the final
`bytes` and `finishedAt` in one update conditional on `running`. `failed` comes from the job's `onFailed`, whose
`error.code` is the job's (`exportWriterFailed`, `exportTooLarge`, `queryRejected`, …); the objects of a failed parquet
export are deleted when it fails (`onFailed`; the lifecycle rule is the backstop). `deleteExport`, `scanDelete` (phases
`exportJobs` and `exports`) and `userPurge` first stop an export's writes (`stopExportWrites`: `queued` and `running`
become `failed` with `exportDeleted` or `scanUnavailable`, their jobs are cancelled) and only then delete its objects,
so a late handler's commit or `ready` update, which require `running`, is refused and it deletes its own write.
`expiresAt` counts from `createdAt`, aligned with the lifecycle rule.

### 6.10 Editor state

`stopped → starting → running → stopping → stopped`; a failed start passes through `stopping` while its cleanup runs (`starting → stopping → stopped`, with `error`), so a concurrent stop or a reaper in another process never tears down twice.
`startedAt` is set on entering `starting`. At most `SCANTOR_EDITOR_MAX_RUNNING` editors are `starting` or
`running` at once (429 `tooManyRequests`). Idle for `SCANTOR_EDITOR_IDLE_TIMEOUT`, `apiKeyExpiresAt` less
than 5 minutes away, ban, user deletion or `stopEditor` trigger `stopping`, and so does losing a group whose
workspace the editor mounts (stop reason `groupsChanged`): a removal from the group or the group's deletion stops it
synchronously through the membership hook, and the reaper stops a `starting` or `running` editor whose recorded
`groups` are not all current memberships. Joining a group never restarts an editor. The editor API key is deleted on
every stop, and every start mints a new one.

### 6.11 Script-run state

| From | To | Trigger |
|---|---|---|
| – | `queued` | `startScriptRun` / `restartScriptRun` after every check ([scripts](scripts.md) §5) |
| `queued` | `building` | the `scriptRun` job claims the run |
| `building` | `running` | one conditional update with `container` and `startedAt`, before the container starts (the token is valid from then on); `running → running` only for a recreate of a never-started container |
| `building` | `failed` | BuildErrors (`pack`, `static`, `build`, `config`), a platform failure |
| `running` | `completed` | the container exited with 0 |
| `running` | `failed` | exit ≠ 0 (the reported error or `crash`), OOM kill (`crash`), timeout (`timeout`), a vanished container (`crash`), a platform failure, the job failing for good, the GC (stale run, hard limit) |
| `queued`, `building`, `running` | `cancelled` | `cancelScriptRun`, scan or script deletion, lockout or purge of the user whose personal space holds the run (the cascades set `error {type: platform, message: <reason>}`); a group run continues when its starter is banned or deleted |

Terminal states are final; each sets `finishedAt` and `expiresAt` and updates `scripts.latestRun`.

### 6.12 Bundle state

| From | To | Trigger |
|---|---|---|
| – | `queued` | `createRevisionBundle` inserted it and created its `bundle` job |
| `queued` | `running` | the job got a build slot (`startedAt`) |
| `running` | `queued` | the job was requeued (the orchestrator stopped, the lease expired or a retryable error; `onRequeued`) |
| `running` | `ready` | the step succeeded and the stored archive's size and SHA-256 equal its result (`bytes`, `sha256`, `platform`, `scantorVersion`, `finishedAt`, `expiresAt = finishedAt + retention`) |
| `queued`, `running` | `failed` | the job failed for good (`onFailed`: `error {code, message}`, the object deleted), or the task is being deleted (`stopTaskWork`: "the task was deleted") |

`ready` and `failed` are final; a create replaces such a bundle with a new document (§4.21). Every bundle
disappears by TTL (`expiresAt`), its object by the `bundles/` lifecycle rule, or both with the task or the user.

### 6.13 Group state

A group is live while `deletingAt` is null and deleting while it is set; there is no other state.

| From | To | Trigger | Actor |
|---|---|---|---|
| – | live | `createGroup` | API |
| live | deleting | `deleteGroup` counted the documents of its space and found none; it marks the group, then counts again | API |
| deleting | live | the second count found documents (409 `groupInUse`), counting or creating the job failed (unless a `groupDelete` job exists by then), or the `groupDelete` job failed for good (`onFailed`) | API / jobs runner |
| deleting | (deleted) | the `groupDelete` job's last phase, only while `deletingAt` is still set | jobs runner |

A `deleteGroup` whose first count finds documents answers 409 `groupInUse` without touching the group, so a refused
request never marks it, not even briefly. A deleting group is 404 to its members everywhere and is in nobody's
`groupIds`; admins see it in `listGroups` and `getGroup` (`deleting: true`), and a repeated `deleteGroup` answers with
the active `groupDelete` job or, when there is none, counts again and either creates the job or clears the mark. Every
create into a group and every move into one re-checks `deletingAt` after its write and rolls back (404): the deletion
counts again after it marked, so either that count sees the new document or the document sees the mark.

### 6.14 Task and script moves

`moveTask` and `moveScript` change the space of a document that owns a workspace folder ([tasks](tasks.md) §13.1
"Moving a task", [scripts](scripts.md) §6.10 "Moving a script"). The `moving` marker (§4.1, §4.18) makes the move
recoverable:

| From | To | Trigger | Actor |
|---|---|---|---|
| space A, no marker | space B, `moving: {from: A, to: B, at}` | one conditional update on space A without a marker and not being deleted; the unique `{spaceId, name}` index reserves the name in B (409 `alreadyExists`) | API |
| space B with marker | space B, no marker | the helper moved the folder from A's workspace to B's (or there was none), and the derived documents followed (§5); the `<kind>.moved` event is written | API |
| space B with marker | space A, no marker | a refusal that guarantees the folder did not move: B is a group being deleted (404), a folder of that name exists in B (409 `alreadyExists`), B's workspace is full (413), a path is a symlink or no directory (422 `invalidPath`), the mover has no free helper slot (429), or (scripts) a run got an active job (409); the derived documents are cascaded back to A, since one inserted meanwhile may have followed B | API |
| space B with marker | space B with marker (unchanged) | any other failure of the folder move (a helper timeout, lost helper output, Docker failing after the start): the rename may have happened, so the request answers with the error (a 5xx) and leaves the marker for the GC | API |
| space B with marker, older than the helper timeout plus a margin | either of the first two | the tasks GC or scripts GC takes the marker over (one conditional update sets `moving.at` to the takeover time, so the request that set it can neither finish nor roll back any more), repeats the idempotent helper move (source gone and target present counts as moved), then finishes the move, or rolls it back when the helper refuses it; any other failure leaves the renewed marker, retried once it is stale again | reconciler |

While the marker is set, a deletion or another move of the document is refused (409 `invalidState`), also a move to
the current space, and a new document of the same name in space A never takes over the folder that is still moving
out of it, not even an upload with `force`. A request or GC run that finds the marker no longer its own (a rollback,
or a GC that took it over) makes the derived documents follow the document's current space and writes no
`<kind>.moved` event.

### 6.15 Opt-out request state

| From | To | Trigger | Actor |
|---|---|---|---|
| – | `pending` | a submission of the opt-out form passed the checks and limits ([architecture](architecture.md) §11.11); the limits are counted before the insert and again after it, and a submission the recount puts over a limit deletes its own request (concurrent submissions may all be refused, never all accepted) | disclaimer listener (anonymous) |
| `pending` | `approved` | `approveOptOutRequest`: the selected targets' opt-outs are upserted first (an existing one is reused, a DNS-only domain upgraded to address blocking when requested), then one conditional update `{_id, state: "pending"}` sets `state`, `decidedAt`, `decidedBy`, `note` and `optOutIds`; when it matches nothing (a concurrent decision) the call deletes nothing (a concurrent approval may have reused its opt-outs; the ones it inserted keep its `optOutRequestId`) and answers 409 | API (admin) |
| `pending` | `rejected` | `rejectOptOutRequest`, a conditional update from `pending` | API (admin) |
| any | (deleted) | `deleteOptOutRequest`, `deleteOptOutRequests` (pending requests of one client block); for `approved` and `rejected` also the TTL index on `decidedAt` | API (admin) / MongoDB |

Decided requests never change state again; their opt-outs are independent documents that stay when the request is
deleted or expires (`optOuts.optOutRequestId` then dangles). The `optOutPreview` job writes previews only while a
request is `pending` (conditional on the state).

## 7. Invariants

1. `analyses._id == scanId + "-" + seq`, with `scanId` taken only from the AMQP `user_id` (`scan-<scanId>`)
   and `seq` an integer 0 ≤ seq < 2^53. The ingestor builds documents field by field; it never spreads or
   `$set`s a message body.
2. Worker identity comes only from the worker token; node identity only from the node token. Request bodies
   never carry authoritative `scanId`, `workerId`, `nodeId`, `userId` or `spaceId`; a target group in a body is
   resolved against the caller's memberships. This is about identity: an admin's node allocations name nodes as
   placement targets (`nodeAllocations[].nodeId`), which the server checks against the node records and never takes
   as the caller's or a worker's identity.
3. `scheduling.confirmed` and `scan.round` only increase. Checkpoints are written with a conditional update
   (`"scheduling.epoch": epoch, "scheduling.confirmed": {$lt: confirmed}`).
4. At most one scheduler worker per scan is active, and only the one with the current epoch can checkpoint
   or finish.
5. For `completed` and `failed` scans: `succeeded + failed + lost + cancelled == scheduling.confirmed` after
   the final recount. For `cancelled` scans, seqs without a document count as cancelled.
6. Revision numbers per task strictly increase and are never reused; ready revisions are immutable;
   scans reference images by digest.
7. A scan document holds only scalars and bounded maps/arrays (`conditions` ≤ 16, `uploadIds` ≤ 32,
   `scheduling.resolved` ≤ 16 keys, `nodeAllocations` ≤ 64); unbounded data lives in `workers`, `events`,
   `analyses` or S3.
8. No plaintext secret is stored, with one exception: API keys and node tokens are hashes, and so are
   passwords (scrypt) and, by `@better-auth/oauth-provider`'s defaults, OAuth access and refresh tokens,
   authorization codes and client secrets; worker tokens, AMQP passwords and the built-in node token are
   derived; git tokens, `writeOnly` config values and the JWKS private keys are encrypted. The exception is
   `session.token`: better-auth stores the opaque session token in clear and looks sessions up by it, and it
   has no option to store a hash (its `list-sessions` and `revoke-session` endpoints work with the raw token).
   A stored token alone is not a usable credential, because the session cookie is the token plus an HMAC
   signature under the better-auth secret (HKDF `better-auth` of `SCANTOR_SECRET`, [auth](auth.md) §3) and no
   bearer plugin accepts the bare token; with that secret it is a session for up to 7 days. Everything that
   can read the `session` collection is therefore kept as private as `SCANTOR_SECRET`: the MongoDB root and
   analytics users (direct access, the exposed TCP router and mongo-express are for admins only,
   [deployment](deployment.md) §4.3), the MongoDB log, which keeps no slow operations
   ([security](security.md) MC-11), and backups, which are written with mode 0600 ([deployment](deployment.md)
   §12).
9. After `deleted`: no analyses, workers, files, exports, events, RabbitMQ queue or user exist for the scan;
   only the tombstone, until `purgeAfter`.
10. `userId` on a document never changes, also not when the document moves; it names the creator (§2.2) and grants
    nothing. A derived document created by a user action names its acting user, who may differ from the creator of
    its parent (another member's revision of a group task); only documents the system derives (analyses, workers,
    events) copy the parent's `userId`.
11. Every container scantor creates carries managed labels; the node daemon identifies its containers only
    by labels it set plus the name prefix.
12. A script run's space equals its script's space, and every id in `scanIds` was a live scan of that space when
    the run was created; the script runtime API re-checks both on every request (and that the space may still run
    code: a personal space's user exists and is not banned, a group exists and is not being deleted). A script with
    a run whose job is active never moves. The run's token is derived from its id, script id and `userId` (the
    starter), never stored, and valid only while `state` is `running`; its secrets are sealed with an AAD bound to
    the run id.
13. Every document of §2.2 has `spaceId` and `groupId`, with `groupId ∈ {null, spaceId}`; a non-null `groupId` names
    a group, except on the two kinds of documents that outlive a deleted group: `deleted` scan tombstones (until
    `purgeAfter`) and the `groupDelete` job (until its TTL). A derived document is in its parent's space, except while
    a move's cascade is in flight (§2.2, §6.14). Names (tasks, scripts, credentials) and upload hashes are unique per
    space.
14. A group has at most `GROUP_MAX_MEMBERS` members and a user is a member of at most `USER_MAX_GROUPS` groups, so a
    user's spaces (`[userId, ...groupIds]`) never exceed 101 ids. A group being deleted holds no tasks, scripts,
    scans (other than `deleted` tombstones), uploads or credentials, and nothing is created in or moved into it.
15. `optOuts` holds one document per canonical `{kind, value}` (unique index). Every channel (the opt-out form, the
    admin API, the CLI, MCP) parses targets with the one parser of `shared/utils/opt-out-targets.ts`, and every value
    respects the bounds of §8: no private or special-purpose range, no prefix shorter than /8 (IPv4) or /16 (IPv6),
    no local or special-use name, no public suffix, no reserved AS number.
16. The blocklist never shrinks on a failure: a failed lookup keeps the previous data of its address family (domain)
    or its prefixes (AS number); an empty answer replaces non-empty data only once it persisted (20 h per domain
    family, 1 h for an AS number, `resolution.emptySince`); a compile that exceeds a domain cap keeps the previous
    lists (`error`); and the prefix and address caps exclude the largest domain and AS-number contributors instead
    of failing the compile (`resolution.excluded`). ip and cidr opt-outs are never excluded: when they alone exceed
    100 000 prefixes, the compile keeps the previous lists (`error` `tooManyPrefixes`).
17. The compile never blocks a master address: it subtracts the current addresses of the master hosts (the hosts of
    `SCANTOR_PUBLIC_URL`, `SCANTOR_EDITOR_URL`, `SCANTOR_TUNNEL_URL`, `SCANTOR_DISCLAIMER_URL`, the S3, AMQP and
    registry public endpoints, and `SCANTOR_INTERNAL_URL` when its host has a dot) from the compiled prefixes,
    whatever the opt-outs say.
18. The blocklist's `revision` increases by one with every change of `sha256`; `requiredRevision` is null or at most
    `revision`, advances only when the compiled address set is not a subset of the previous one, and is null exactly
    while no address is compiled. A node that enforces revision r therefore enforces every address of
    `requiredRevision` ≤ r.
19. An opt-out request is decided at most once (conditional updates from `pending`), and an approval writes its
    opt-outs before the decision, so an interruption leaves more enforced and the request still `pending`.

## 8. Limits

All limits are enforced at the earliest point listed. Values come from the named env variable (documented in
`.env.example`) or are fixed by this spec.

| Limit | Value | Enforced by |
|---|---|---|
| analysis config size | `SCANTOR_MAX_ANALYSIS_CONFIG_BYTES` | runtime (schedule `validation` error) |
| result size | `SCANTOR_MAX_RESULT_BYTES` | runtime (non-retryable `validation`), ingestor |
| result message size | 2 MiB; RabbitMQ `max_message_size` 4 MiB | runtime, broker |
| log tail per analysis | 32 KiB final attempt, 4 KiB earlier attempts | runtime |
| error stack | 16 KiB; message 4 KiB; details 4 KiB | runtime |
| attempts kept | 10 | ingestor (`$slice: -10`) |
| analyses per scan | `SCANTOR_MAX_ANALYSES_PER_SCAN` | API (estimate), runtime (schedule `validation`) |
| messages per scan queue (ready and delayed) | `SCANTOR_SCAN_QUEUE_MAX_READY` | broker (`x-max-length`, reject-publish); the scheduler and the retry-failed publisher fill at most half of it, leaving the rest to retries ([runtime](runtime.md) §11.4, [queue](queue.md) §8) |
| delivery limit | `SCANTOR_DELIVERY_LIMIT` | broker |
| file size / files per analysis | `SCANTOR_MAX_FILE_BYTES` / `SCANTOR_MAX_FILES_PER_ANALYSIS` | runtime, presign |
| storage per space | `SCANTOR_USER_STORAGE_QUOTA_BYTES` (0 = unlimited) for each personal and each group space: files of the space's scans, stored test-run files of its test runs, and outputs of its script runs (stored sizes plus the `reservedBytes` of pending outputs) | presign, `testRun` job (a test-run file beyond it is not stored), script-run part presign (403 `quotaExceeded`) |
| task/scan config size | `SCANTOR_MAX_SCAN_CONFIG_BYTES` each | API |
| request body | `SCANTOR_MAX_REQUEST_BYTES` | API middleware |
| task upload (compressed) | `SCANTOR_TASK_MAX_PACK_BYTES` | API (streaming), `task pack` |
| task files / uncompressed bytes | `SCANTOR_TASK_MAX_FILES` / `SCANTOR_TASK_MAX_BYTES` | workspace helpers, `task pack` |
| workspace per space | `SCANTOR_WORKSPACE_MAX_BYTES` for each workspace (personal or group) | workspace helpers (also the target of a move) |
| list upload | `SCANTOR_MAX_UPLOAD_BYTES` | API (streaming) |
| workers per scan / processes per worker | `SCANTOR_MAX_WORKERS_PER_SCAN` / `SCANTOR_MAX_PROCESSES_PER_WORKER` | API, task pipeline (manifest defaults), runtime (clamps `processes` to bootstrap `limits.maxProcessesPerWorker`) |
| node allocations per scan | `NODE_ALLOCATIONS_MAX` (64) nodes; `workers` 1 … 100 000, `maxWorkers` 0 … 100 000; their `workers` sum to at most `settings.workers` | API (`startScan`, `updateScanNodeAllocations`, `scaleScan`) |
| minimum free work space per worker | `SCANTOR_WORKER_MIN_FREE_TMP_BYTES` | runtime (stops consuming below it, worker unhealthy) |
| minimum free disk per node | `SCANTOR_NODE_MIN_FREE_DISK` | placement (`diskLow`), node daemon (emergency image GC) |
| active workers per space | `user.maxWorkers` (personal space) or `group.maxWorkers` (group space, 0 … 100 000) | placement (`userMaxWorkers`, `groupMaxWorkers`) |
| image size | `SCANTOR_MAX_IMAGE_BYTES` | task pipeline |
| query time / documents | `SCANTOR_QUERY_MAX_TIME` / `SCANTOR_QUERY_MAX_DOCS` | query API |
| concurrent queries and exports | `SCANTOR_USER_MAX_CONCURRENT_QUERIES` per acting user for queries, aggregations and inline exports; per space for `export` jobs | query/export API, jobs runner |
| concurrent `wait` requests per user | `SCANTOR_MAX_CONCURRENT_WAITS` (open test-run streams count as waits) | API |
| running editors | `SCANTOR_EDITOR_MAX_RUNNING` | editor manager (429) |
| concurrent workspace helpers | `SCANTOR_HELPER_CONCURRENCY` (a request waits ≤ 30 s for a slot, then 503); per acting user `SCANTOR_HELPER_CONCURRENCY_PER_USER` across the personal and every group workspace (≤ 30 s, then 429) | helper runner |
| inline export size | `SCANTOR_EXPORT_INLINE_MAX` analyses | export API |
| parquet exports per scan | `SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN` queued, running or ready; counted before the insert, so concurrent creates may exceed it by one (the cap bounds storage, not access) | `exportScan` (409 `exportLimitReached`) |
| part of a parquet export | closes after the analysis at which `SCANTOR_EXPORT_PARQUET_PART_ROWS` rows, `EXPORT_PART_MAX_INPUT_BYTES` (1 GiB) of row lines or `SCANTOR_EXPORT_PARQUET_PART_FILES` (1 … 200 000) listed files are reached, or at the end of a seq range once it has read analyses for `EXPORT_PART_FEED_BUDGET_MS` (30 minutes, half its hour), and the next part starts after that range; at most `EXPORT_MAX_PARTS` (10 000) parts (`exportTooLarge`); one hour of wall clock per part, reading the analyses included | `export` job |
| export writers | `SCANTOR_EXPORT_PARQUET_WRITERS` subprocesses per orchestrator process (a parquet export without a free one keeps its place in a FIFO and defers itself by 15 s; a released slot wakes the job of the export that waited longest), `SCANTOR_EXPORT_PARQUET_WRITERS` + 4 export jobs per process, each with `GOMEMLIMIT` `SCANTOR_EXPORT_PARQUET_WRITER_MEMORY` and `GOMAXPROCS` 2; row groups 65 536 rows or 32 MiB of input (analyses), 262 144 rows (files); schema limits depth 16 and 1 024 leaves per root, pointers of at most 1 024 bytes and at most 1 MiB of column tree per root; input lines ≤ 8 MiB | `export` job, export writer |
| export links | decisions cached 5 s per export, user, link epoch and admin power (at most 4 096); 60 failed `/dl` requests (404, 410) per client network (IPv4 address, IPv6 /64) per minute, then 429; presigned redirects valid 10 minutes | `/dl` ([api](api.md) §9) |
| test run | `limit` ≤ 50, `maxAttempts` ≤ 5, total `SCANTOR_TEST_RUN_TIMEOUT` (API, job); the job keeps one result per seq `0 … limit-1` and bounds each stored analysis (result `SCANTOR_MAX_RESULT_BYTES`, else failed; config `SCANTOR_MAX_ANALYSIS_CONFIG_BYTES`, else left out; log tail 64 KiB, attempt log tails 4 KiB, error details 16 KiB, files §4.4), since the container's output is untrusted | API, job |
| names | task/script/group/node slugs ≤ 64, qualified names `<group>/<name>` ≤ 129, scan name ≤ 100, credential name ≤ 64, upload name ≤ 255, group description ≤ 500 | API |
| conditions per scan | 16 | reconciler |
| group members | `GROUP_MAX_MEMBERS` (500) per group | `createGroup` (body), `addGroupMember` (update filter) |
| groups per user | `USER_MAX_GROUPS` (100); bounds the `$in` of every access filter | `createGroup`, `addGroupMember` (checked before the write and again after it; an add that overflowed is rolled back) |
| event message / data | 1 KiB / 8 KiB | event writer |
| node labels | 32 | API |
| daemon-reported sub-reports (`daemonConfig`, `info.resolver`, `info.optOut`, `metrics`) | 64 KiB of JSON each (the daemon caps its configuration report below it, [nodes](nodes.md) §6.12.1); larger or invalid ones are stored as null, never a refused heartbeat | node API ([api](api.md) §7.3) |
| node metrics of a status | at most 16 network interfaces with names of 1–15 characters of `[A-Za-z0-9_.:@-]`; `workerMetrics` at most 10 000 entries and 1 MiB of JSON (larger or invalid lists are dropped) | node API ([api](api.md) §7.3) |
| node metrics history | kept `SCANTOR_NODE_METRICS_RETENTION` (at most 366 days; 0 keeps none); at most 180 points per `getNodeMetrics` window and 90 per node in `getNodeOverview` (15 minutes) | TTL index, API |
| node overview | at most 200 listed active workers per node (`workersOmitted` counts the rest); master services cached 10 s; worker metrics expire three status intervals after their status | `getNodeOverview` |
| daemon overrides | the keys and bounds of `schemas/daemon-overrides.json`; at most 16 upstream servers, 16 root servers, 64 local domains | API (`updateNodeDaemonOverrides`), node daemon |
| script runs | scans per run 1–20; config `SCANTOR_MAX_SCAN_CONFIG_BYTES`; secrets ≤ 32 of ≤ 8 KiB; `timeoutMs` ≤ `SCANTOR_SCRIPT_RUN_TIMEOUT`, CPUs ≤ `SCANTOR_SCRIPT_RUN_MAX_CPUS`, memory ≤ `SCANTOR_SCRIPT_RUN_MAX_MEMORY` | API, again after the build (manifest defaults) |
| concurrent script runs | `SCANTOR_SCRIPT_RUN_CONCURRENCY` per orchestrator process, `SCANTOR_SCRIPT_RUN_CONCURRENCY_PER_USER` per space | jobs runner |
| script-run log | `SCANTOR_SCRIPT_RUN_MAX_LOG_BYTES` (head 1 MiB + tail); lines ≤ 16 KiB; ingestion ≤ 1 MiB/s and 2000 lines/s per 10 s window | log writer |
| script-run outputs | `SCANTOR_SCRIPT_RUN_MAX_OUTPUTS` files, `SCANTOR_SCRIPT_RUN_MAX_OUTPUT_BYTES` in total; parts 1 B–5 GiB, ≤ 10 000 | script runtime API |
| script-run checkpoint / result | 1 MiB of JSON / `SCANTOR_MAX_RESULT_BYTES`; nesting ≤ 64 levels | script runtime API |
| bundles | one per revision; one `bundle` job per space at a time, in the shared build slots (`SCANTOR_BUILD_CONCURRENCY`); the bundle image ≤ `SCANTOR_MAX_IMAGE_BYTES`; the step's wall-clock limit `SCANTOR_BUILD_TIMEOUT` + 30 min; kept `SCANTOR_BUNDLE_RETENTION_DAYS`; not counted toward `SCANTOR_USER_STORAGE_QUOTA_BYTES`; bundle info ≤ 4 MiB | `createRevisionBundle`, `bundle` job, task pipeline |
| opt-out request | 1–32 targets, at most 4 AS numbers; targets textarea 8192 characters; one target input 300 characters; name 200, email 254, message 2000, user agent 512 characters; form body 64 KiB | disclaimer listener (form), approve body (targets) |
| decision and opt-out notes | 1000 characters | API |
| opt-out import | 1–10 000 entries (entries of one target merge; the CLI sends a longer file in parts); at most 100 issues in a refusal (`details.issueCount` counts all); body 16 MiB, or `SCANTOR_MAX_REQUEST_BYTES` when that is larger (the dashboard reads files up to 16 MiB) | `importOptOuts` (400, 413), dashboard, CLI |
| disclaimer content | title 200 characters, content 128 KiB (UTF-8) | API (`updateDisclaimer`, `previewDisclaimer`) |
| accepted opt-out requests per hour | `SCANTOR_OPT_OUT_SUBMISSION_LIMIT` per client network (IPv4 /32, IPv6 /64), four times as many per client block (IPv4 /24, IPv6 /48); counted before and after the insert, so it holds under concurrency (failing closed) | `submitOptOutRequest` (429) |
| opt-out form POSTs | `max(10, 2 × SCANTOR_OPT_OUT_SUBMISSION_LIMIT)` per client network per 60 s, before any other work; at most 100 000 tracked networks (a new one evicts the network seen least recently) | disclaimer listener (429) |
| disclaimer page GET and HEAD | 600 per client network per 60 s; at most 100 000 tracked networks (a new one evicts the network seen least recently) | disclaimer listener (429) |
| pending opt-out requests | 1000; counted before and after the insert | `submitOptOutRequest` (503) |
| `optOut.requested` events | at most one per 15 min | `submitOptOutRequest` |
| opt-out target breadth | IPv4 prefixes at least /8, IPv6 at least /16; private and special-purpose ranges, local and special-use names, single labels, public suffixes and reserved AS numbers refused | parser (every channel), AS-number expansion |
| compiled IPv4 addresses | 2^26 (67 108 864) | create, approve, import, update (400); compile (exclusion) |
| compiled IPv6 prefixes shorter than /32 | 16, counted after aggregation (an AS number at approval: the short prefixes of its preview on top) | create, approve, import, update (400); compile (exclusion, also for prefixes that only merging makes short) |
| confirmation (`confirm: true`) | a selection that adds more than 65 536 IPv4 addresses, an IPv6 prefix shorter than /32, or any AS number (an import: its new targets) | approve, create, import (422 `confirmationRequired`) |
| addresses per domain / prefixes per AS number / CNAME hops | 64 / 50 000 / 8 | refresh and preview jobs |
| AS-number answer body | 32 MiB | refresh and preview jobs |
| preview budget per run | 256 domain lookups, 16 AS-number lookups, 60 s; RIPEstat calls stop at the first 429 | `optOutPreview` job |
| empty answer accepted over non-empty data | after 20 h (per domain family), after 1 h (AS number) | `optOutRefresh` job |
| blocklist | 100 000 prefixes (compile: exclusion of domain and AS-number contributions; a compile error that keeps the previous lists when ip and cidr opt-outs alone exceed it, which create, approve and import do not check), 10 000 domains and 262 144 domain bytes (compile error, create, approve and import refuse) | compile, API |
| node-side bounds | the daemon accepts at most 200 000 prefixes, 20 000 domains and 262 144 domain bytes; the netpol helper reads at most 64 MiB of stdin with at most 200 000 prefixes and 1024 exempt entries per family; the node resolver takes at most 20 000 domains and 262 144 bytes, passed as argv chunks of at most 60 000 bytes | node daemon, netpol helper, node resolver |
| test-run wait for opt-out enforcement | 120 s (strict mode) | `testRun` job |
| opt-out refresh cadence | a full refresh daily; the loop ticks every 15 s; failed resolutions are retried after 1 h | opt-out refresh loop |

## 9. S3 layout

One private bucket `SCANTOR_S3_BUCKET`. Keys are generated by the server only; user-supplied names appear only
as a sanitised last segment (`safeName`: NFC, characters outside `[A-Za-z0-9._-]` replaced by `_`, at most
128 characters, never `.` or `..`, no empty segments) and as object metadata. Keys never name a space or a creator:
they are keyed by the document they belong to (or its scan, task or run), so moves never touch S3 and objects are
deleted per document by their stored key (a parquet export's stored key is its own prefix) or by a prefix of their
parent, never by a prefix that names a user.
Objects written before schema version 2 keep their stored keys (§2.3), which the per-document deletes still reach.

| Prefix / key | Content | Written by | Deleted by |
|---|---|---|---|
| `snapshots/<taskId>/<packSha256>.tar.gz` | deterministic task pack (immutable, content-addressed per task) | `publishRevision` / `uploadTask` (synchronously, before the revision is inserted; [architecture](architecture.md) §11.1 step 6) | `taskDelete` |
| `tmp/snapshots/<uuid>.tar.gz` | snapshot being streamed before its pack hash is known | `publishRevision` / `uploadTask` | the same request after the copy; lifecycle rule after 1 day for leftovers |
| `build-logs/<revisionId>.ndjson` | task-pipeline NDJSON events | `revisionBuild` job | `taskDelete` |
| `files/<scanId>/<seq>/<executionId>/<fileId>/<safeName>` | analysis files; metadata `x-amz-meta-file-id`, `x-amz-meta-name` (`encodeURIComponent` of the name), signed as headers of the presigned PUT and returned in its `headers` ([api](api.md) §8.3) | runtime via presigned PUT | `scanDelete` (whole `files/<scanId>/` prefix) |
| `test-runs/<testRunId>/build.ndjson`, `test-runs/<testRunId>/log.ndjson`, `test-runs/<testRunId>/files/<seq>/<fileId>/<safeName>` | test-run logs and files | `testRun` job | lifecycle rule after `SCANTOR_TEST_RUN_RETENTION_DAYS` |
| `exports/<scanId>/<exportId>.<jsonl\|csv>` (legacy `exports/<userId>/<exportId>.<format>`) | background JSONL and CSV exports | `export` job | lifecycle rule after `SCANTOR_EXPORT_RETENTION_DAYS`, `deleteExport`, `scanDelete` and `userPurge` (each by the export's stored key) |
| `exports/<scanId>/<exportId>/` with `source-<id>.json`, `manifest.json`, `SHA256SUMS`, `index.txt`, `index.aria2`, `tables/analyses/part-<n5>-<writeId>.parquet`, `tables/files/part-<n5>-<writeId>.parquet`, `lists/files-<n5>-<writeId>.{txt,aria2,sha256}` | a parquet export (§4.14): the schema snapshot (never served), the export manifest, the checksums, the index lists, both export tables per part and the download lists of the parts with listed files; parquet `application/vnd.apache.parquet`, JSON `application/json`, the rest `text/plain; charset=utf-8`, never `Content-Encoding`. The scan's files stay under `files/<scanId>/` and are only linked | `export` job (tables streamed from the export writer, lists and final objects with `putObject`); a write that lost its fence deletes its own objects by exact key | lifecycle rule after `SCANTOR_EXPORT_RETENTION_DAYS`; `deleteExport`, `scanDelete` and `userPurge` by the stored key, which for a parquet export is its prefix, deleted only after it matched `exports/<uuid>/<exportId>/` with the export's own id. Objects of uncommitted writes are never listed and go with the prefix |
| `uploads/<uploadId>` (legacy `uploads/<userId>/<sha256>`) | uploaded list files (immutable, one object per upload document) | `createUpload` | `deleteUpload`, `userPurge` (step 90, and step 40 for the uploads an earlier purge kept), `scanDelete` (`finish`: the uploads a purge kept for the scan); each by the upload's stored key |
| `script-runs/<scriptRunId>/source.tar.gz` | the script folder's pack at run start | `startScriptRun` / `restartScriptRun` (copied from `tmp/snapshots/`) | `scripts-gc` after `expiresAt`, `scriptDelete`, `userPurge` |
| `script-runs/<scriptRunId>/outputs/<outputId>/<safeName>` | outputs; metadata `output-id`, `name` (`encodeURIComponent` of the name) | the script through presigned UploadPart URLs (multipart) | same as the source (whole `script-runs/<id>/` prefix) |
| `bundles/<taskId>/<bundleId>.tar.gz` | bundle archives (gzip `docker save` of the bundle image), downloaded through presigned `application/gzip` attachments named `fileName` | `bundle` job (multipart upload of the step's fd 3) | lifecycle rule after `SCANTOR_BUNDLE_RETENTION_DAYS`; a create that replaces the bundle; a failed job attempt; `taskDelete` (whole `bundles/<taskId>/` prefix) |

Bucket configuration (ensured at boot): private ACL, CORS allowing `GET`/`HEAD` from the dashboard origin
only, lifecycle rules for `test-runs/`, `exports/` and `bundles/` (their retention days), `tmp/` (1 day), and
`AbortIncompleteMultipartUpload` after 1 day (which also cleans output uploads whose abort failed). `script-runs/` has no lifecycle rule: its
retention is the run's `expiresAt`.

## 10. RabbitMQ objects (summary)

Details, arguments and message schemas are in [queue](queue.md).

| Object | Name | Notes |
|---|---|---|
| vhost | `scantor` | `default_queue_type: quorum` |
| exchange | `scantor.analyses` (topic) | analysis messages, routing key `<scanId>` |
| exchange | `scantor.results` (topic) | result and attempt messages, routing key `<scanId>`, `user_id` = `scan-<scanId>` |
| exchange | `scantor.dead` (topic) | dead letters, original routing key kept |
| queue | `scantor.scan.<scanId>` (quorum, per scan) | bound to `scantor.analyses` with `<scanId>`; delivery limit, DLX `scantor.dead` (at-least-once), `x-overflow=reject-publish`, `x-max-length`, `x-consumer-timeout`; deleted in terminal states, recreated by retry-failed |
| queue | `scantor.results.ingest` (quorum) | bound `#` on `scantor.results`; `x-delivery-limit: 3`; DLX `scantor.dead` with `x-dead-letter-strategy: at-least-once` and `x-overflow: reject-publish` (required for at-least-once dead-lettering; no `x-max-length`, so it never refuses results) |
| queue | `scantor.dead.ingest` (quorum) | bound `#` on `scantor.dead`; `x-delivery-limit: 20`, no DLX; consumed by the ingestor's dead-letter consumer (dead analyses → `failed`/`crash`; poison results → `security.ingestRejected` event) |
| user | orchestrator admin user | management API and AMQP for the orchestrator |
| user | `scan-<scanId>` (per scan) | password `HMAC(HKDF(SCANTOR_SECRET, "amqp"), scanId)`, never stored; configure `^$`, write `^scantor\.(analyses\|results)$`, read `^scantor\.scan\.<scanId>$`; topic write `^<scanId>$` on both exchanges; `max-connections` / `max-channels` limits; deleting it is the cancel kill switch |

Message bodies (camelCase JSON, `v: 1`): analysis `{v, analysisId, scanId, seq, round, attempt, config,
scheduledAt}`; result and attempt messages add `kind`, `executionId`, `workerId`, `nodeId`, timings, and
`status`/`result`/`error`/`files`/`logTail` as applicable. AMQP bodies use epoch-millisecond integers for
times.

## 11. Decisions made in this document

The lead's round-1 rulings accepted items 1, 3, 4, 5, 7, 9 and 12 explicitly; the other items stand as
written. Item 14 records a round-1 ruling.

1. **Analysis statuses `lost` and `cancelled`** are first-class (instead of `failed` with a `lost` error).
   Never-run seqs of a cancelled scan are implicitly cancelled (no gap fill on cancel); retry-failed on a
   cancelled scan materialises them first.
2. **No standalone `userId` index on `analyses`.** Every analysis access is scoped by `scanId` after the scan's
   ownership check; at 20 M documents an extra index costs about a third more index memory for no query.
   User purge deletes per scan.
3. **`testRunAnalyses`** collection holds test-run outputs (same shape as analyses), keeping test-run
   documents small.
4. **`uploads`** collection for list-template inputs, de-duplicated per space by SHA-256; configs reference
   uploads through fields annotated `"x-scantor": "upload"`.
5. **`writeOnly` config values are encrypted at rest** (`scans.secrets`, `testRuns.secrets`) and stored masked
   in the config fields.
6. **`scheduling.resolved` is a keyed map** (`schedule`, `call:<n>`) so wrapped template calls resolve and
   resume independently.
7. **Scheduling after retry-failed** returns to `failed` iff `scheduling.error` is set; the completion outcome
   is `failed` iff `scheduling.error` is set.
8. **Jobs carry an `active` flag** for the partial unique index (one active job per kind and subject).
9. **`editors` and `meta` collections**; task names are immutable and must equal the manifest name.
10. **Worker docs expire** 7 days after stopping (TTL), so scale churn on long scans stays bounded.
11. **File keys include the file id** (`files/<scanId>/<seq>/<executionId>/<fileId>/<safeName>`), so
    sanitised names can never collide; the original name is kept as metadata and in the FileRef. The
    `fileId` is generated by the runtime when the connector registers the file (the FileRef must exist
    during `run`, uploads happen after it); the server validates it and builds the key itself.
12. **`tasks.workspace.lastSyncSha256`** and **dirty against `latestRevision`** (any state) are adopted from
    [tasks](tasks.md) §13/§15: every published snapshot is stored, so comparing with the last published
    content loses nothing and a failed build does not block the next push.
13. **BuildError phases `config` and `schedule`** exist only in `testRuns.errors`; revisions use the
    task-pipeline phases.
14. **Retry-failed also resets `lost` analyses that still have a `config`** (those converted from
    `pending`/`retrying` by stall detection), besides `failed` ones. Gap-filled `lost` documents have no config
    and `cancelled` analyses are never retried; restart the scan to redo them.
15. **Script runs in three collections** (`scripts`, `scriptRuns`, `scriptRunLogs`): the run document stays
    bounded (outputs ≤ the limit, checkpoint ≤ 1 MiB, errors ≤ 200), while the log of a days-long run lives in
    idempotent chunks with head + tail retention. Retention is a GC sweep, not a TTL index, so S3 objects and
    log chunks go before the document.
16. **One `bundles` document per revision** (unique `revisionId`) instead of bundle ids under the revision: the
    routes are a singular sub-resource, a create is idempotent while a bundle is active or current, and
    replacing one is delete-then-insert. Retention is a TTL index plus the `bundles/` lifecycle rule with the
    same days, like exports; `expiresAt` restarts when the bundle becomes ready, so a slow build does not shorten
    its life.
17. **The daemon configuration and the daemon overrides live on the node document** (`nodes.daemonConfig`,
    `nodes.daemonOverrides`), each stamped with the daemon instance it belongs to, instead of a collection of their
    own: there is one of each per node, both are small and bounded (a report above 64 KiB is stored as null), and the
    instance id makes a restart a reset without a cleanup job. `sources` and `rejected` mirror the structure of
    `values`, because maps with dotted keys (`"dns.mode"`) are fragile in MongoDB: a later dot-path update creates a
    sibling path, and dot-path queries miss them.
18. **Spaces as two fields, with `userId` kept as the creator** (schema version 2). `spaceId` is the one key of
    every access filter, uniqueness index, cap, quota and purge (`$in` over at most 101 ids, §7 invariant 14), and
    `groupId` tells a personal from a group space without a lookup; `userId` stays immutable, so the analysis query
    scope, the script-run token MAC and every existing reader of it keep working. A single `ownerRef {kind, id}` in
    place of `userId` (the earlier plan) would have lost the creator and changed the meaning of every `userId` reader.
19. **Derived documents carry their parent's space** (copied at create, cascaded by moves) instead of finding it
    through the parent: lists, worker caps, quotas, purges and group deletion stay single-collection queries on
    `{spaceId, …}` indexes. The price is the cascade of a move, which is not transactional but idempotent (each
    update touches only documents still elsewhere), finished by the GC for tasks and scripts and by repeating the
    move for scans.
20. **Memberships live on the group** (`groups.memberIds`, multikey index) rather than on the better-auth `user`
    (which scantor writes only through better-auth) or in a membership collection: both sides are bounded
    (`GROUP_MAX_MEMBERS`, `USER_MAX_GROUPS`), one indexed query per request yields a user's spaces, and adding or
    removing a member is one update. They are read fresh per request, never cached, so a removal takes effect with
    the next request.
21. **A group that holds documents cannot be deleted** (409 `groupInUse`) instead of cascading its tasks, scans and
    uploads away: deleting a group is an admin action that should never destroy members' work by surprise; the
    members move or delete their resources first. The count-mark-count order with a re-check after every create or
    move into a group closes the race without a transaction, and a refused deletion never marks the group.
22. **A move marker on tasks and scripts** (`moving`): their folder must move between two workspaces, which no
    MongoDB transaction covers. The document changes space first (the unique index reserves the name in the target),
    the folder follows, the derived documents last; a crash leaves the marker, and the GC finishes or rolls back.
    Scans, uploads and credentials own no folder and move as metadata only.
23. **S3 keys independent of space and creator** (`uploads/<uploadId>`, `exports/<scanId>/<exportId>.<format>`,
    `exports/<scanId>/<exportId>/` for a parquet export): moves never copy objects, and every delete goes by the stored
    key of each document; a parquet export's stored key is its own prefix, deleted only after `EXPORT_PREFIX`
    (`exports/<uuid>/<uuid>/`) matched and its last segment equals the export's id, so a corrupted key can never widen
    a delete to other exports. Objects of older versions keep their stored keys instead of being copied by the
    migration.
24. **User purge deletes the personal space only**: group documents a user created belong to the group and outlive
    their creator, whose `userId` then names a deleted user. A personal upload that a live scan of another space still
    references is kept in the deleted user's personal space (admins only) instead of deleted, so the scan keeps running
    and retrying, but it cannot be restarted (404); it is deleted once no live scan references it, and it is never
    handed to another space, whose members could then read the deleted user's file.
25. **Disclaimer page and opt-outs** ([architecture](architecture.md) D29, D30): two admin-only collections without
    space fields (`optOuts`, `optOutRequests`), because the opt-out list binds every space and the requests come from
    anonymous visitors, and two `meta` singletons read through typed views of one collection (`disclaimer`,
    `optOutBlocklist`) instead of new collections or a migration. Requests and opt-outs are separate documents: an
    approval may cover some targets only, an opt-out outlives its request (which expires with the submitter's
    personal data), and admins create opt-outs without a request. Retention is a partial TTL index on `decidedAt`
    kept current with `collMod` instead of a stored `expiresAt`, so a changed retention applies to the requests
    already decided; pending requests never expire. The resolved addresses and prefixes are stored on the opt-out
    with their counts (`prefixCount`, `ipv4Addresses`), so lists never aggregate 50 000 prefixes per AS number, and
    `emptySince` and `changedAt` make the refresh's never-shrink rule and its automatic changes visible. The compiled
    blocklist is stored once with its `sha256`, so nodes compare one hash and fetch it only on change.
26. **A parquet export keeps its parts in its own document** ([architecture](architecture.md) D33): `parquet.parts`
    (at most 10 000 entries of about 1 KB, far below 16 MiB) instead of a part collection, so committing a part is one
    conditional update whose `$size` guard is the fence, the totals grow in the same update, and deleting an export
    stays one document plus one prefix. Representations and the ownership reads of the export routes (`loadOwned` with
    a projection) project the parts and the column tree out, and `/dl` reads none of it. The schema snapshot is an S3 object (`source-<id>.json`) with its hash in the document rather than a copy of
    the schemas in MongoDB, because it can be large and is read once per attempt. Export links are never stored: a
    per-export `linkEpoch` is the only state they need, so revocation is one increment. No index and no migration are
    added: the per-scan cap counts with `{scanId: 1}`, `/dl` reads by `_id`, and every new field is optional.

## 12. Future extensions

| Extension | Accommodation |
|---|---|
| Cron / recurring scans | A `schedules` collection (space fields, creator, revision ref, configs, settings, cron expression) that creates scans through `startScan`; scans gain an optional `scheduleId`. |
| Scan priorities | `settings.priority` field; placement ordering and queue priority. |
| Per-user node-pool allowances | `user.allowedPools` additional field; placement filter. |
| `ctx.memo` | Another keyed entry type in `scheduling.resolved` (≤ 64 KiB values). |
| STS-scoped S3 credentials, multipart > 5 GiB | No data-model change; keys already per scan prefix; `AbortIncompleteMultipartUpload` already configured. |
| Multi-arch images | `revision.image.platform` becomes an array of platforms of an index digest; placement filter checks membership. |
| Group roles | All members have identical access today. `memberIds` would become `members: [{id, role}]` (a multikey index on `members.id`), and the ownership helpers would check the role per operation; the space fields stay as they are. |
| Sharing across spaces | A document is in exactly one space. Read-only shares would add `sharedWith: [spaceId]` with a multikey index, and the access filter would match `spaceId` or `sharedWith`; references in create bodies would stay same-space. |
| Self-service groups | Groups are admin-managed. Non-admin creation needs only a `createdBy` quota and a role (above); the collection already records `createdBy`. |
| Time-series metrics history | A capped or time-series collection fed by the metrics component. |
| Additional upload kinds (CIDR files, seeds) | `uploads.kind` enum; templates reference them through `"x-scantor": "upload"`. |
| Editor kinds (JupyterLab, terminal) | an `editors.kind` field selecting image and flags; the cookie already binds `startedAt`. |
| Scheduled scripts, queue reasons on runs | A schedule document calling the run start service; an optional `scriptRuns.queuedReason` ([scripts](scripts.md) §16). |
| Bundle list, DELETE route, bundles with configs chosen at creation | Bundle documents already carry ids, space and task indexes; a `bundles` list route and `DELETE` need no data-model change, and configs baked at creation would be a field of the bundle info, not of the document. |
| Parquet export extensions (a longer retention, export links for JSONL and CSV, an option to omit platform ids) | `expiresAt` is one field next to the `exports/` lifecycle rule; `linkEpoch` is independent of the format; the omitted columns are recorded in the export manifest (`layout.omittedColumns`), and a breaking change of the tables increments `formatVersion`. |
| Idempotent output part reservations | `outputs[].parts: [{partNumber, bytes}]` replacing the single `reservedBytes` counter. |
| Per-space opt-outs and verified requests | `optOuts` would gain space fields and the compile a list per space; a `verifiedAt` and a verification token on `optOutRequests` would record a proof of control without changing the state machine. |

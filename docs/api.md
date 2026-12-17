# REST API

This document is the contract of every HTTP endpoint the orchestrator serves: the conventions shared by
all routes (OpenAPI metadata, scopes, ownership and spaces, addressing, validation, errors, pagination, long-polling,
versioning), the representation of every resource, a complete route table grouped by tag, and full
request/response examples for the machine APIs used by the Go node daemon (`/api/node/*`, registry token)
and the Go runtime (`/api/runtime/*`). Persistent fields are defined in [data model](data-model.md); the
MCP layer built on top of this API is in [mcp](mcp.md); principals and credentials are in [auth](auth.md);
the system context is in [architecture](architecture.md).

## 1. Conventions

### 1.1 Routes and OpenAPI

- Every route is a Nitro file route under `orchestrator/server/api/` (one file per method). Its first
  statement is `defineRouteMeta({ openAPI: { … } })` with a static object literal (no imported constants).
  Nitro extracts it statically and silently drops every value that is not an object, array, string,
  number, boolean or `null` literal: negative numbers (write the bound in the description; zod enforces
  it), template literals, and strings that contain both `'` and `"` (esbuild prints those as template
  literals; use `’` for apostrophes). `test/api/route-meta.test.ts` enforces this.
- The OpenAPI 3.1 document is generated at runtime (`nitro.openAPI.production: "runtime"`) and served
  publicly at `GET /api/docs/openapi.json`; the Scalar UI is at `GET /api/docs`. Nitro lists every handler,
  including middleware and framework routes; `server/plugins/openapi.ts` serves only the operations that
  have an `operationId` (the API operations), which keeps the document valid OpenAPI.
- Every operation declares exactly one tag from §4, `summary`, a `description` written for an AI agent
  reader, `operationId`, parameters, request body, responses (errors reference `#/components/schemas/Error`)
  and these extensions:

| Extension | Type | Required | Meaning |
|---|---|---|---|
| `x-scantor-scope` | `owner`\|`admin`\|`public`\|`node`\|`worker`\|`scriptRun`\|`setup`\|`tools` | yes | which principal the operation accepts (§1.2) |
| `x-mcp` | boolean | yes | `true` = exposed as an MCP tool named `snake_case(operationId)` |
| `x-admin-only` | boolean | when true | `true` iff `x-scantor-scope` is `admin`; hides the tool from non-admin MCP sessions and requires OAuth scope `scantor:admin` |
| `x-read-only` | boolean | when true | a non-GET operation without side effects (`queryAnalyses`, `aggregateAnalyses`, `estimateTemplate`, `scriptRuntimeStreamAnalyses`, `scriptRuntimeAggregate`, `previewDisclaimer`, `checkOptOut`); MCP marks it read-only and allows it with scope `scantor:read`, unless it is also `x-admin-only` (`checkOptOut` still needs `scantor:admin`; `previewDisclaimer` is no MCP tool) |
| `x-session-only` | boolean | when true | only a browser session may call the operation; API keys (both configurations) and MCP get 403 `sessionRequired`. Enforced centrally by the auth middleware's operation registry ([auth](auth.md) §5.4). Set on `setAccountPassword`, `removeAccountPassword`, `createApiKey`, `createToolsSession` |
| `x-destructive` | boolean | when true | a non-`DELETE` operation that discards work or data or revokes access; MCP sets `destructiveHint` from it ([mcp](mcp.md) §4.2). Set on `cancelScan`, `cancelTestRun`, `cancelScriptRun`, `banUser`, `rotateNodeToken`, `updateScanNodeAllocations` (it drains the runners above a lowered scan node limit and, when a node allocation grows or moves, the floating runners beyond the floating budget, §4.13), the five move operations (`moveTask`, `moveScript`, `moveScan`, `moveUpload`, `moveCredential`: they revoke the access of the old space's members, §5.4), and `updateDisclaimer`, `approveOptOutRequest`, `createOptOut`, `updateOptOut` and `importOptOuts` (they change the public page or add coverage that blocks every worker of the master from reaching the targets, §4.24, §4.25) (`revokeNodeToken`, `deleteOptOut` and the opt-out request deletes are `DELETE`s and destructive by method) |

- `operationId`: camelCase, verb first (`list…`, `get…`, `create…`, `update…`, `delete…`, `start…`,
  `pause…`, `approve…`, `reject…`, `check…`, `refresh…`, `preview…`, …), unique across the document.
- Shared component schemas are declared once with `$global.components.schemas` in an anchor route of their
  tag and referenced with `$ref`. Schemas used across tags (`Error`, `JobRef`, `ScantorError`,
  `BuildError`, `FileRef`, `ScanSettings`, `Description`, `FileDownload`, `FileContent`, `NodeOptOutReport` (nodes
  and opt-outs), plus `Health`) are declared in `server/api/health.get.ts`. Request and response schemas are separate (`StartScan` vs `Scan`).
- A generated test ([testing](testing.md)) fails when an operation lacks `x-scantor-scope` or `x-mcp`, when
  `x-admin-only` disagrees with the scope, when `x-session-only` appears with a scope other than `owner` or
  `admin`, when `x-destructive` appears on a `DELETE`, when an `operationId` is duplicated, or when a machine
  operation (scope `node`, `worker`, `scriptRun`, `setup` or `tools`) has `x-mcp: true`. Any number of
  operations may be MCP tools ([mcp](mcp.md) §10 decision 12).

### 1.2 Principals and scopes

| Scope | Accepted principals | Notes |
|---|---|---|
| `public` | none needed | health, setup status, OpenAPI document |
| `owner` | user principal: session cookie, API key (`x-api-key` or `Authorization: Bearer sk_scantor_…`), MCP internal capability | addressed resources must lie in a space of the caller: the personal space or a group the caller is a member of (admins pass, §1.3); operations with `x-session-only` reject API keys and MCP with 403 `sessionRequired` |
| `admin` | user principal with effective admin power: `role: "admin"`, and not via an `editor` API key, and not via MCP without `scantor:admin` ([auth](auth.md) §5.6) | others get 403 `adminRequired` (also admins using their `editor` key or a non-admin MCP grant) |
| `node` | `Authorization: Bearer snt_…`; on `/api/registry/token` Basic `node:snt_…` or the orchestrator registry credential | |
| `worker` | `Authorization: Bearer swt_<workerId>.<mac>` of a worker in an active state ([data model](data-model.md) §6.6) | scheduler routes also require `role: scheduler` and the current epoch |
| `scriptRun` | `Authorization: Bearer ssr_<scriptRunId>.<mac>` of a script run in state `running` whose space may still run code (a personal space: its user exists and is not banned; a group space: the group exists and is not being deleted), from a socket peer in the Docker network `scantor-scripts` ([scripts](scripts.md) §9) | the run's scans while they are in the run's space (`loadRunScan`) |
| `setup` | header `X-Scantor-Setup-Token` while no user exists | constant-time compare |
| `tools` | cookie `scantor_tools` | forwardAuth only |

Route prefixes are bound to principal kinds. A credential of another kind on a prefix is ignored, which
yields 401 `unauthorized`:

| Prefix | Principal |
|---|---|
| `/api/node/*` | node |
| `/api/runtime/*` | worker |
| `/api/script-runtime/*` | script run (and only from a peer in `scantor-scripts`, else 403 `forbidden` before any credential check) |
| `/api/registry/token` | node or orchestrator registry credential (Basic) |
| `/api/setup/*` | setup token (`GET /api/setup/status` is public) |
| `/api/tools/forward-auth` | tools cookie (without a valid cookie: 302 for browser requests, otherwise 401, §4.18) |
| `/api/health`, `/api/docs`, `/api/docs/openapi.json` | public |
| `/api/auth/*` | better-auth's own handling (API-key credentials rejected with 401) |
| every other `/api/*` | user (`/api/disclaimer` and `/api/disclaimer/*`, `/api/opt-outs` and `/api/opt-outs/*`, `/api/opt-out-requests` and `/api/opt-out-requests/*`: admin scope only, §4.24, §4.25; `/api/node/opt-out` is a node route, §7.5) |
| `/mcp` (not under `/api`) | authenticates itself: MCP OAuth access tokens or API keys ([mcp](mcp.md) §3) |
| `/dl/*` (not under `/api`) | no principal: the export link in the path authenticates itself (§9) |

A tunnel request (through `SCANTOR_TUNNEL_URL`, [auth](auth.md) §4.5) reaches the same routes, except that
`/api/node/*`, `/api/runtime/*`, `/api/script-runtime/*`, `/api/registry/*`, `/api/tools/*`, `/api/editor/*` and the
export links `/dl/*` are 404 `notFound` there before any credential is parsed.

The disclaimer page and the opt-out form are not API operations: the orchestrator's disclaimer listener (container
port 3002) serves them anonymously, outside `/api`, the operation registry and OpenAPI (§9). Its host name gets 421 on
the dashboard listener, so no `/api` route is ever reachable on the disclaimer host.

Further rules of the global middleware ([auth](auth.md) §5):
- **Deny by default.** The middleware resolves every `/api/*` request against an operation registry built
  from the runtime OpenAPI document. A path that matches no operation (outside the public and
  `/api/auth/*` allowlist) is 404 `notFound`, so a route without OpenAPI metadata is unreachable; a
  matching path with another method is 405 `methodNotAllowed`.
- Precedence on user routes: internal capability, then API key, then session cookie; an explicit credential
  alone decides (an invalid one is 401, never a fallback to the cookie). MCP OAuth access tokens are never
  accepted on `/api/*` (a Bearer value that is not `sk_scantor_…` is 401); they are verified only on `/mcp`.
- Requests to `/api/auth/*` that carry `x-api-key` or `Authorization: Bearer sk_scantor_…` are rejected with
  401 `unauthorized` (scantor envelope), so an API key can never act as a better-auth session.
- Banned users are rejected for every user principal (403 `banned`); the user record is cached ≤ 30 s. The user's
  group memberships (live groups only) are read fresh for every request, never from that cache or an MCP snapshot; a
  failing lookup is 503 `unavailable`, never 401.
- CSRF: cookie-authenticated `POST`, `PUT`, `PATCH` and `DELETE` requests must carry an `Origin` equal to a
  trusted origin, else 403 `forbidden`. Trusted origins are the origin of `SCANTOR_PUBLIC_URL` plus, when
  its host is `localhost`, the `127.0.0.1` and `[::1]` aliases with the same scheme and port; for a tunnel
  request only the origin of `SCANTOR_TUNNEL_URL`. The editor origin is never trusted. API keys, MCP
  capabilities and machine tokens are not ambient and are exempt.
- MCP-originated calls are additionally filtered by level: `GET` and `x-read-only` operations need
  `scantor:read`, other operations `scantor:write`, `x-admin-only` operations `scantor:admin`; else 403
  `forbidden`.
- A non-admin passing a `userId` filter other than their own on a list operation gets 403 `adminRequired` (space
  selectors, §1.3).

### 1.3 Ownership and spaces

- Every task, script, scan, upload and credential lives in exactly one **space** ([data model](data-model.md) §2.1): the
  **personal space** of one user, or the **group space** of a group (§4.23). Derived resources live in their parent's
  space: revisions, test runs and bundles in their task's, script runs in their script's, workers and exports in
  their scan's, jobs and events in their subject's (system jobs and node events in none). A user accesses the personal
  space and the space of every group they are a **member** of (memberships read fresh per request, §1.2); admins access
  every space. Account-level things stay personal: API keys, sessions, passkeys, OAuth apps, the editor and the
  notification settings.
- Order of checks: authenticate (401) → resource exists and lies in an accessible space (404) → operation allowed
  (403).
- A resource of a space the caller cannot access is **404 `notFound`** for non-admins, never 403, and so is a group
  the caller is not a member of. Admin-only operations are 403 `adminRequired` for non-admins. Error details never
  carry ids of resources the caller cannot access: conflicts give counts (`taskInUse`, `uploadInUse`, §5.4).
- Members have identical access, without roles: every member reads, changes, runs, moves and deletes the resources
  of the group, whoever created them, and loses that access with the next request after leaving the group (a wait or
  stream already open keeps serving until it ends, §1.9). `userId` on a representation is the **creator**: the user
  whose action created the resource (the publisher of a revision, the starter of a test run, scan or script run, the
  requester of an export or bundle). It never changes and authorizes nothing; resources outlive their creator's
  membership. `ownerId` names the user of a personal space (§2).
- Admins pass access checks on every addressed resource (read and write), except the editor routes, which always act
  on the caller's own editor and open only folders of the caller's own spaces (§4.18). Bare names resolve in the
  caller's personal space also for admins (§1.4).
- Top-level creates (`createTask`, `importGitTask`, `uploadTask`, `createScript`, `uploadScript`, `createUpload`,
  `createCredential`) take the target space as `group`: a group id or name (a body field; `?group` for the streamed
  bodies of `uploadTask`, `uploadScript` and `createUpload`); omitted or null is the caller's personal space. A group
  must be one the caller is a member of (admins: any group), else 404 `notFound` (`group not found`); a group being
  deleted is 404 for everyone. Nobody, admins included, creates in another user's personal space. `startScan` takes a
  three-state `group` (§4.13); `createApiKey` is personal. A create into a group re-checks the group after its insert
  and is removed again with 404 when the group began to be deleted meanwhile.
- References in a create body must lie in the **target space** of the new resource, never "anything the caller can
  see" and never by admin power: the git credential of `importGitTask` and `pullGitTask` in the task's space, the
  uploads of `startScan` and `testTask` in the scan's or task's space, the scans of `startScriptRun` in the script's
  space. The revision of `startScan` must belong to a task of the caller's personal space or of one of the caller's
  groups (admins: any group, never another user's personal space). Anything else is 404.
- Resources created under an addressed parent are in the parent's space: revisions, test runs and files of a task;
  restart clones and exports of a scan; runs of a script. A script run reads only scans of the script's space: an
  admin starting another user's script can bind only scans of that user's personal space, never their own or a third
  user's (404).
- Lists return the resources of every accessible space (admins: everything). The lists of spaced resources
  (`listTasks`, `listScripts`, `listScans`, `listExports`, `listJobs`) narrow to one selection with at most one
  **space selector** (two are 400 `validationFailed`, issue path `group`; `mine=false` selects nothing):
  `group` (a group id or name; a group the caller is not a member of is 404, admins any group), `userId` (that user's
  personal space; a value that is not a uuid is 400 `validationFailed` at `userId`, another user's id without admin
  power 403 `adminRequired`; ids compare case-insensitively) or `mine=true` (the caller's personal space and groups,
  for admins, who otherwise see everything).
- `listCredentials` and `listUploads` are reference lists: they return the items of **one** space the caller may
  create in, exactly those a resource of that space may reference: the caller's personal space by default (also for
  admins), with `group` a group the caller is a member of (admins: any group), else 404, or with `userId` that
  user's personal space (`referenceFilter`): admins list any user's, so they can pick the references of another
  user's personal task; others may pass only their own id (another id is 403 `adminRequired`, a non-uuid 400
  `validationFailed`). Both `group` and `userId` are 400 `validationFailed` ("pass at most one of group and
  userId"). Creates are unchanged: a new credential or upload still lands only in the caller's personal space or a
  group. Admins still reach any credential or upload by id (`updateCredential`, `deleteCredential`, `moveCredential`, `getUpload`, `deleteUpload`,
  `moveUpload`).
- The move operations (`moveTask`, `moveScript`, `moveScan`, `moveUpload`, `moveCredential`) rebind a resource to
  another space of the caller (§5.4).

### 1.4 Addressing

| Parameter | Accepted forms |
|---|---|
| `{task}` | task id (uuid; any accessible space), task name (slug, looked up in the caller's **personal** space only, admins included) or **qualified name** `<group>/<name>` (split at the first `/`; `<group>` is the group's name, never its id; a group the caller is a member of, admins: any group). A group the caller cannot see gives the same 404 as an unknown name. At most 129 characters; the `/` travels as `%2F` in one path segment (§1.5). Names are unique per space. Reserved names that can never be task names: `upload`, `import-git`, `new`, `latest`. |
| `{script}` | the same forms: script id, script name (task-name rules; the caller's personal space only) or `<group>/<name>`, at most 129 characters. Tasks and scripts may share a name. |
| `{group}` | group id (uuid) or group name (task-name rules, immutable); a group the caller is not a member of, an unknown group and a group being deleted are 404 (admins reach every group; `getGroup` and `deleteGroup` also a group being deleted) |
| `{revision}` | revision number (`3`), `latest` (highest-numbered `ready` revision) or revision id (uuid) |
| revision reference (body field `revision`, CLI, MCP) | `<task>@<N>`, `<task>@latest`, `<task>` (= `@latest`) or a revision id, where `<task>` takes the name forms of `{task}` (`team-a/echo@3`; split at the last `@`); a bare uuid is tried as a revision id of an accessible space first, then as a task id (`@latest`) |
| `{analysisId}` | `<scanId>-<seq>` |
| other `{…Id}` | uuid; a malformed id is 404 `notFound` |

A bare name always means the caller's personal space: other spaces are addressed by id or qualified name, so a
same-named task of a group is never hit by accident. Server-computed references are qualified for group tasks and
scripts (`Revision.ref`, `Scan.revision.ref`, `Bundle.revision.ref`, `Script.ref`, `ScriptRun.scriptRef`, §2); a
scan's `revision.ref` and the revision of `getScanRevision` are qualified only for a caller who can access the
task's space (§4.13).

### 1.5 Requests

- Bodies are `application/json` (UTF-8) unless the route says otherwise (task and script upload `application/gzip`,
  list upload `text/plain`/`application/octet-stream`, registry token POST form).
- Every body, query and path parameter is parsed with a strict zod schema (unknown keys rejected, ids with
  `z.uuid()`, strings length-bounded); body and query failures are 400 `validationFailed` with
  `details.issues: [{path, message}]`, a path parameter that fails its schema is 404 `notFound` (§1.4). Request objects are never placed into MongoDB filters, except the
  query API's filter after its allowlist check (§5.2).
- A route checks its path parameters and resolves the resource they address before it validates the body: a
  malformed, unknown or inaccessible id (`not-a-uuid`, `../`, `{"$ne": null}`, `<uuid>-x`) is 404 `notFound` whatever
  the body carries, also on the move, group and member routes; an invalid body is 400 `validationFailed` only for a
  resource the caller can reach ([security](security.md) §7, API-007).
- Request paths are canonical: a path that a URL parser would rewrite (`.` and `..` segments, also
  percent-encoded, backslashes, repeated leading slashes, characters it percent-encodes) is 400 `badRequest` on
  every route, before any other check ([auth](auth.md) §5.5), in the §1.7 envelope when the path or its rewritten
  form is under `/api`, `/mcp` or `/.well-known`. Path parameters that contain `/` (qualified names, §1.4) are sent
  as `%2F`; a proxy in front of the orchestrator must pass `%2F` unchanged, neither decoding nor refusing it. The Go
  CLI escapes every path segment (`url.PathEscape`) and adds that hint to a 400 or 404 that did not come from scantor
  for a path with `%2F`.
- Query parameters: booleans `true`/`false`, integers in decimal, lists comma-separated.
- Body caps: `SCANTOR_MAX_REQUEST_BYTES` for every JSON body (413 `payloadTooLarge`), except an import of the
  opt-out list (`POST /api/opt-outs/import`: 16 MiB, or `SCANTOR_MAX_REQUEST_BYTES` when that is larger, room for its
  10 000 entries with notes); streaming routes have their own cap (task and script upload `SCANTOR_TASK_MAX_PACK_BYTES`, list upload `SCANTOR_MAX_UPLOAD_BYTES`); machine
  routes: `/api/runtime/*` 1 MiB, `/api/script-runtime/*` 1 MiB except `finish` and `checkpoint`
  (`max(1 MiB, SCANTOR_MAX_RESULT_BYTES) + 128 KiB`), `/api/node/status` and `/api/node/workers/*/logs` 2 MiB; protocol routes, most of
  them reachable without a credential: `/api/auth/*`, `/api/registry/token`, `/mcp` and the root `/.well-known/*`
  documents 1 MiB. The caps apply before any credential is checked. A declared `Content-Length` above the cap is
  rejected (`details {limit, actual}`) before the body is read; a body without one (chunked) is counted while it
  streams, by the body-limit middleware, which buffers it for the route, or by the streaming route itself. At the cap
  the body-limit middleware answers 413 `payloadTooLarge` with `details.limit` and discards the rest of the body as
  it arrives, never buffering it: closing the connection on unread data would reset it while a proxy is still
  sending, and the proxy would answer 502 instead. Once the body ends, the connection carries the next request; a
  body that has not ended 5 s after the cap gets its connection destroyed. A streaming route stops reading at its
  cap (it pauses the request, never destroys it) and answers 413 with `Connection: close`, and so does every other
  error it answers before it read the whole body (an invalid archive entry, no free helper slot, 429;
  `closeConnectionOnFailure`).
- Lifecycle actions are idempotent: requesting the state a resource is already in returns 200 with the
  unchanged resource; any other forbidden transition is 409 `invalidState`.

### 1.6 Responses

- JSON with camelCase fields; `id` instead of `_id`; timestamps as ISO 8601 UTC strings with milliseconds,
  except `serverTime` (epoch milliseconds, for clock math); durations in integer milliseconds (`…Ms`).
- Status codes: `200` read and action; `201` create (always, whether or not the new resource has settled);
  `202` accepted asynchronous work (body contains `job: JobRef`); `204` synchronous delete;
  `302` only where `redirect=true` is requested, for `createToolsSession`, and for `toolsForwardAuth` when a
  browser request has no valid tools cookie (§4.18).
- Secrets: `writeOnly` config values are `"***"` in every response (scans, test runs, analyses, exports);
  credentials and tokens are never returned after creation. `aggregateAnalyses` output is not maskable, so
  pipelines that reference a secret path are rejected (400 `queryRejected`).
- Every response carries `X-Request-Id` (also in logs); error bodies repeat it as `details.requestId` for
  500s.

### 1.7 Errors

```json
{ "error": { "code": "invalidState", "message": "scan is completed; pause requires running", "details": { "state": "completed", "allowed": ["running"] } } }
```

Exceptions to the envelope: `/api/auth/*` (better-auth format), `/api/registry/token` (registry format, §6),
`/api/tools/forward-auth` (302 or a 401 with a short `text/plain` body for Traefik, [auth](auth.md) §11),
`/api/metrics` (text), `/mcp` (JSON-RPC), and the 421 Misdirected Request of the dashboard listener for the
editor host and for a tunnel mismatch (`text/plain`, on every path, §9). There is no error code for the tunnel:
its refused prefixes answer `notFound`.

| Code | HTTP | Meaning |
|---|---|---|
| `validationFailed` | 400 | request body/query/params rejected by the zod schema, a value outside a bound of the addressed resource (a file `offset` beyond its size), more than one space selector (§1.3), or a restart of another user's script run without its secrets (§4.21); `details.issues` (an import of the opt-out list: at most 100 of them, `details.issueCount` counts all, §4.25) |
| `badRequest` | 400 | malformed JSON or contradictory parameters |
| `queryRejected` | 400 | forbidden operator or stage in a query, aggregation or export filter, or a sort that exceeds limits; `details.path` |
| `passkeysDisabled` | 400 | passkey flow requested while passkeys are disabled |
| `unauthorized` | 401 | missing or invalid credential, or a credential of the wrong kind for the prefix |
| `setupTokenInvalid` | 401 | setup token missing or wrong |
| `forbidden` | 403 | untrusted `Origin`, insufficient MCP level, worker role not allowed on the route, `editor` API key on `createEditorSession`, a script runtime API request from outside `scantor-scripts` |
| `adminRequired` | 403 | admin-only operation, or another user's `userId` selector on a list (§1.3) |
| `sessionRequired` | 403 | operation needs a browser session |
| `banned` | 403 | the user is banned |
| `privilegedNotAllowed` | 403 | privileged revision without the `canRunPrivileged` of the space (the user's for a personal space, the group's for a group space; checked for the scan's space at start, restart, resume and retry-failed), or an active privileged scan moved into a space without it (a revision build of a task whose space lacks it fails instead, [tasks](tasks.md)) |
| `quotaExceeded` | 403 | the storage quota of the space reached (`SCANTOR_USER_STORAGE_QUOTA_BYTES` per personal or group space: files of its scans and test runs, outputs of its script runs) |
| `notFound` | 404 | missing, deleted, or in a space the caller cannot access (also a group the caller is not a member of, or one being deleted); an `/api/*` path that matches no operation; a prefix refused through the tunnel ([auth](auth.md) §4.5); a malformed or forged export link (`/dl`, §9) |
| `methodNotAllowed` | 405 | the path matches an operation, the method does not; `/dl` for a method other than `GET` and `HEAD` (`Allow: GET, HEAD`, §9) |
| `invalidState` | 409 | transition not allowed; `details: {state, allowed}` (other details where a route says so, for example the move refusals of §5.4) |
| `alreadyExists` | 409 | unique name taken (names are unique per space; also an output name of a script run), the same upload content in a move's target space, a folder of that name in a move's target workspace, or a target that is already opted out (`createOptOut`, `details: {id}` of the existing opt-out) |
| `workspaceDirty` | 409 | workspace has unpublished changes (a script folder: changes never uploaded; a new task or script of a group: a folder of that name that no upload created); retry with `force=true` |
| `gitDiverged` | 409 | local changes since the last import/pull, or remote is not a fast-forward |
| `taskInUse` | 409 | a non-terminal scan uses the task; `details.scanId` only when the caller can access that scan |
| `uploadInUse` | 409 | a scan references the upload (`deleteUpload`: `details: {scans, scanId?}`), or scans or unfinished test runs outside a move's target space do (`moveUpload`: `details: {scans, testRuns}`); counts, plus `scanId` only when the caller can access that scan |
| `groupInUse` | 409 | `deleteGroup` of a group whose space still holds resources; `details: {tasks, scripts, scans, uploads, credentials}` (counts) |
| `revisionNotReady` | 409 | revision is `queued`, `building` or `failed` |
| `revisionUnavailable` | 409 | the scan's revision no longer exists |
| `bundleUnsupported` | 409 | the revision cannot be bundled; `details.reason` (`privileged`) |
| `nothingToRetry` | 409 | retry-failed with no `failed` or `lost` analysis that has a stored config |
| `exportTooLarge` | 409 | inline export above `SCANTOR_EXPORT_INLINE_MAX`; use `exportScan` |
| `exportLimitReached` | 409 | a scan already has `SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN` queued, running or ready parquet exports; `details.limit` |
| `staleEpoch` | 409 | scheduler fenced by a newer epoch; `details.currentEpoch` |
| `nodeInstanceConflict` | 409 | another daemon instance holds the node lease |
| `builtInNode` | 409 | not allowed on the built-in node |
| `daemonOverridesUnavailable` | 409 | the node's daemon overrides cannot be set now; `details.reason`: `noInstance` (no daemon instance holds the node, or it is revoked), `notReported` (no valid daemon configuration of the instance: an older daemon, a report stored as null because it was invalid, or none yet), `notAllowed` (`details.keys` are outside the node's `SCANTOR_NODE_OVERRIDES`) ([nodes](nodes.md) §6.12) |
| `setupCompleted` | 409 | a user already exists |
| `lastCredential` | 409 | removing the last password/passkey |
| `exportGone` | 410 | only `/dl` (§9): a well-formed export link whose export was deleted, expired or its links revoked, whose scan is being deleted, or whose user can no longer read it |
| `payloadTooLarge` | 413 | body cap exceeded, or a workspace helper cap (files, bytes, workspace size); `details: {limit, actual?}` |
| `unsupportedMediaType` | 415 | |
| `configInvalid` | 422 | task/scan/analysis config rejected by the revision schema; `details.issues: [{path, message}]` (JSON pointers) |
| `confirmationRequired` | 422 | estimated analyses above `SCANTOR_SCAN_CONFIRM_THRESHOLD` (`details: {expectedTotal, threshold}`), an MCP script run over all analyses without `settings.limit` (`details: {scans: [{id, name, analyses}], packSha256}`), or an opt-out selection that adds an AS number, more than 65 536 IPv4 addresses or an IPv6 prefix shorter than /32 (`createOptOut`, `approveOptOutRequest`, `importOptOuts`; `details: {ipv4Addresses, ipv6Prefixes, asns}`); retry with `confirm: true` |
| `scanTooLarge` | 422 | estimate above `SCANTOR_MAX_ANALYSES_PER_SCAN`; `details: {expectedTotal, max}` |
| `manifestInvalid` | 422 | uploaded or imported folder has no valid `scantor.yaml` (a script upload: `scantor-script.yaml`); `details.errors: BuildError[]` |
| `invalidPath` | 422 | upload/write path rule violated; `details.path` |
| `gitFailed` | 422 | clone or fetch failed; `details.message` (credentials redacted) |
| `incompatibleVersion` | 426 | node daemon/runtime version outside the supported window; `details: {serverVersion, minVersion}` |
| `tooManyRequests` | 429 | concurrency caps (`SCANTOR_MAX_CONCURRENT_WAITS`, `SCANTOR_USER_MAX_CONCURRENT_QUERIES`, `SCANTOR_EDITOR_MAX_RUNNING`, `SCANTOR_HELPER_CONCURRENCY_PER_USER`, 4 open reads per script run; `details.limit`), auth rate limit, or the failure limit of `/dl`: 60 failed requests (404, 410) a minute per client network, `Retry-After: 60` (§9) |
| `internal` | 500 | unexpected error |
| `brokerAlarm` | 503 | RabbitMQ memory/disk alarm active; new scans refused |
| `unavailable` | 503 | the orchestrator is still booting ([architecture](architecture.md) §4.1), a dependency (MongoDB, RabbitMQ, S3, Docker) is unreachable (also the per-request membership lookup, §1.2), or no workspace helper slot became free within 30 s |
| `queryTimeout` | 504 | `SCANTOR_QUERY_MAX_TIME` exceeded |

### 1.8 Pagination

- `?limit=` (default 50, max 200) and `?cursor=` (opaque base64url). Responses are
  `{"items": [...], "nextCursor": "…" | null}`.
- Lists sort newest first (`createdAt` desc, then `_id` desc) unless stated. Bounded lists (API keys,
  credentials, nodes, conditions, templates) return `{"items": [...]}` without a cursor.
- Analyses sort by `seq` ascending; they accept `afterSeq` (integer) instead of `cursor` for resumable
  reads, and `nextCursor` is the decimal string of the last returned `seq`. `listAnalyses` allows
  `limit` up to 1000; `queryAnalyses` defaults to 20 and allows up to 1000. Both stream their cursor and end
  a page early once its items reach 16 MiB of JSON (always after at least one item), with `nextCursor` set
  (`queryAnalyses` only without `sort`), so a page of large results can hold fewer than `limit` items: clients
  page until `nextCursor` is null, never by the item count.

### 1.9 Long-polling with `wait`

`wait` is an integer number of seconds (0–120, default 0) on the operations below; through the tunnel the handler
clamps it to 90, because Cloudflare answers 524 when the origin sends no response within its 125 s Proxy Read
Timeout and a wait sends nothing until it ends (`getInstanceInfo.limits.waitMaxSeconds` tells clients the bound of
their origin). The handler returns
immediately when the resource is already settled; otherwise it holds the request until the resource
settles or `wait` elapses, then returns the current representation with the normal status code. The
response header `Scantor-Wait: settled|timeout` tells which. A client disconnect aborts the wait. A wait checks
access with the memberships of its own request (§1.2), so a wait or an open `streamTestRun` that began before the
caller left a group keeps serving that group's resource until it ends (at most `wait`, or the stream's life). When the
orchestrator begins to stop, every wait returns the current representation at once with `timeout`, so the
shutdown does not wait for it ([architecture](architecture.md) §4.1). Each user may hold at most
`SCANTOR_MAX_CONCURRENT_WAITS` waits (429 `tooManyRequests`). `publishRevision`, `uploadTask`, `testTask`,
`startScriptRun`, `restartScriptRun` and `createRevisionBundle` take that slot before they create anything, so their 429 means nothing was created and a retry is safe.
An open `streamTestRun` holds one of these slots too, until it ends. Changes wake a wait at once: each
orchestrator process keeps one change stream per waited-on collection, shared by all of its waits and closed
once the collection had no waits for 10 s, so the number of change streams (and of MongoDB connections they
hold) does not grow with the number of waits (`server/utils/wait-watchers.ts`). While a stream is unavailable
the waits on its collection poll every second.

| Operation | Settled when |
|---|---|
| `publishRevision`, `getRevision`, `uploadTask` (revision part) | revision `ready` or `failed` |
| `testTask`, `getTestRun` | test run `completed`, `failed` or `cancelled` |
| `getScan` | scan not in `creating` or `running` |
| `startScriptRun`, `restartScriptRun`, `getScriptRun` | script run `completed`, `failed` or `cancelled`; a cancelled run whose container is still stopping (reported `cancelled` already) only once it stopped, so the run can be resumed |
| `exportScan`, `getExport` | export `ready` or `failed` |
| `createRevisionBundle`, `getRevisionBundle` | bundle `ready` or `failed` (a bundle replaced meanwhile is followed through its revision) |
| `getJob` | job `succeeded`, `failed` or `cancelled` |
| `getWorkerLogs` (max 30) | a log tail newer than the request arrived |

MCP clamps `wait` to 50 s (the tool input schema has `maximum: 50`) because many MCP clients time out tool
calls at 60 s. The node long-poll (`GET /api/node/assignments`) uses its own `wait` (≤ 60, default 25).

### 1.10 Versioning

- No version in the path; OpenAPI `info.version` is the scantor version. The user API changes only
  additively within a major version.
- Machine clients send `User-Agent: scantor-node/<version>` or `scantor-runtime/<version>` and
  `X-Scantor-Version: <version>`. A release orchestrator (version exactly `X.Y.Z`) accepts its own and the
  previous minor version of its major version, with any patch level; a client version counts by its
  leading `X.Y.Z`, so a build from `main` such as `1.4.0-3-gabc1234` counts as 1.4. Other versions, and a
  client version without such a prefix (`dev`), get 426 `incompatibleVersion`. A non-release orchestrator
  (`dev`, or a `git describe` version of a build from `main`) has no comparable version and accepts every
  daemon and runtime version (`checkClientVersion` in `server/utils/version.ts`).
- Version skew of opt-out enforcement: a daemon of the previous minor version knows neither the assignments field
  `optOut` nor `GET /api/node/opt-out` and sends no `info.optOut`. With `SCANTOR_OPT_OUT_ENFORCEMENT=strict` and a
  non-null `requiredRevision` such a node is not eligible for placement (`optOutNotApplied`, §7.2); with `bestEffort`
  it keeps getting workers that the opt-out list does not cover. A current daemon also sends no `info.optOut` from its
  start until it has learnt the list. The admin views say "Opt-out enforcement not reported yet: the daemon has not
  learnt the list since it started, or it is older than opt-out enforcement and needs an upgrade".

## 2. Resource representations

Representations follow the documents in [data model](data-model.md) with the mapping rules of §1.6. Only
additions and omissions are listed for brevity; the JSON examples are normative for field names.

Every representation of a resource in a space (`Task`, `Revision`, `TestRun`, `Bundle`, `Scan`, `ScanSummary`,
`Export`, `Upload`, `Credential`, `Job`, `Script`, `ScriptRun`) carries the **space fields** (`SpaceFields`, always
present; [data model](data-model.md) §2.2): `groupId` (the group of a group space, else null), `group` (`GroupRef`
`{id, name}` of that group, else null; names are resolved with one batched lookup per response and never change)
and `ownerId` (the user whose personal space holds the resource, else null). Jobs without a space have all three
null. `userId` stays and is the creator (§1.3). The internal `spaceId` and move markers never appear.
`RevisionSummary`, `ScriptRunSummary`, `Analysis`, `TestRunAnalysis`, `Worker`, `Event` and `Condition` have no
space fields.

| Schema | Source | Differences from the document |
|---|---|---|
| `Task` | `tasks` | + space fields; + `workspace.dirty` (= `workspace.packSha256 != latestRevision.packSha256`; true without revisions); `workspace.lastSyncSha256` exposed; − `revisionSeq`, `deletingAt`, `moving`; `revisionCount` = `revisionSeq`; `userId` = creator |
| `Revision` | `revisions` | + space fields (the task's space); − `snapshotKey`, `buildLogKey`, `jobId`; + `ref` (`"<taskName>@<number>"`, qualified `"<group>/<taskName>@<number>"` for a group task; `taskName` stays bare); `userId` = publisher |
| `RevisionSummary` | `revisions` | `{id, number, ref, state, source.kind, source.packSha256, privileged, errorsCount, createdAt, finishedAt}` (`ref` qualified like `Revision.ref`) |
| `TestRun` | `testRuns` | + space fields (the task's space); − `secrets`, `uploadIds`, keys; + `analyses: TestRunAnalysis[]` (when requested); `userId` = starter |
| `TestRunAnalysis` | `testRunAnalyses` | as `Analysis` without round/worker fields |
| `Scan` | `scans` | + space fields; − `secrets`; + `progress {scheduled, terminal, total, percent, etaSeconds}`, `workers {desired, active, pending, byState}`; `nodeAllocations` always an array (empty without any) of `{nodeId, nodeName, workers, maxWorkers}`, sorted by node id, `nodeName` null for a deleted node ([nodes](nodes.md) §12.9; every reader of the scan sees them); `revision.ref` is qualified while the scan's task is a group task (named by the task's current group, which may differ from the scan's space), but only for a caller who can access the task's space (admins always): for anyone else it is the bare `<task>@<n>`, so a scan never names a group the caller is not a member of; `userId` = starter (of a restart clone: the restarter) |
| `ScanSummary` | `scans` | `{id, userId, groupId, group, ownerId, name, task, revision {id, number, ref}, state, stateReason, settings.workers, settings.processes, progress, stats, conditionsCount, createdAt, completedAt}` (`userId` = creator; `ref` as in `Scan`) |
| `Analysis` | `analyses` | `id` = `_id`; `files[].key` omitted; secrets masked |
| `Worker` | `workers` | − `spec.specHash`; + `node {id, name}`, + `scan {id, name}` |
| `Node` | `nodes` | − `tokenHash`, `instance.id`, `daemonOverrides`; `daemonConfig` → `NodeDaemonConfig` (only from `getNode`, the daemon overrides routes and `listNodes` with `include=daemonConfig`; absent otherwise, also from `createNode`, `updateNode`, `rotateNodeToken` and `revokeNodeToken`; null when no daemon of the current instance reported a valid one); + `activeWorkers`. `info.resolver` (the node resolver's report, [nodes](nodes.md) §6.11.5) is always included; it is absent until a daemon that runs a node resolver reported it, and its `stats` carry `optOutDomains` and `blocked`. `info.optOut` (`NodeOptOutReport`) is always included too: absent until a daemon that enforces opt-outs reported it (a previous-minor daemon never does), null when its report was invalid. `maxWorkers` is the admin worker limit; `info.maxWorkers` is the daemon's value, a daemon override included. + `metrics` (`NodeMetrics`, always present): the latest node metrics, null until a daemon that measures them reported and while its last report was invalid; never the history (`getNodeMetrics`) |
| `NodeMetrics` | `nodes.metrics` | the node metrics of the daemon's latest status ([nodes](nodes.md) §6.13) without the format version `v`: `{at, receivedAt, windowMs?, cpu?, load?, memory?, disk?, network?, workers?, helper?}`; a section or key the daemon did not measure is absent (an older daemon, a setup that hides it, the first sample without rates); `at` is the sample time on the daemon's clock, `receivedAt` the master's time of the status; `helper.error` only when set |
| `NodeMetricsPoint` | `nodeMetrics`, averaged | `{at, cpuUsage, load1, memoryUsedBytes, memoryTotalBytes, diskUsedBytes, diskTotalBytes, rxBytesPerSec, txBytesPerSec, workersCpuCores, workersMemoryBytes, activeWorkers}`: the average of the history samples of one time step that starts at `at`, each null where no sample of the step knew it; bytes and rates are whole numbers, `cpuUsage` has 4 decimals, `workersCpuCores` 3, `load1` and `activeWorkers` 2 |
| `NodeOverview` | `nodes`, `nodeMetrics`, `workers`, `scans`, the worker metrics in memory, the master's Docker engine | §4.17 |
| `NodeDaemonConfig` | `nodes.daemonConfig` + `nodes.daemonOverrides` of the current instance | `{values, sources, warnings, overrides, overridesRev, appliedOverridesRev, pending, rejected, overriddenBy, overriddenAt, reportedAt}`: the daemon's report ([nodes](nodes.md) §6.12.1; `sources` and `rejected` mirror the structure of `values`), `overrides` = the override values (`{}` when none; `dns` nested), `overridesRev` = their `rev` (0 when none), `pending` = `appliedOverridesRev < overridesRev`, `overriddenBy`/`overriddenAt` = `updatedBy`/`updatedAt` of the overrides (null when none). Secrets are never part of it |
| `Export` | `exports` | + space fields (the scan's space); − `key`, `linkEpoch`, the internal `parquet` state; `userId` = requester; jsonl and csv: + `download {url, expiresAt}` when `ready`; parquet: + `parquet` (`ParquetExportSummary`), never `download` and never an export link, `fields` always null, `rows` and `bytes` grow with every committed part (`bytes` = the export's own objects; the scan's files are linked, not copied) |
| `ParquetExportSummary` | `exports.parquet` | `{parts, untilSeq, progress, tables {analyses {rows, bytes}, files {rows, bytes}}, files {count, bytes, listed, listedBytes, unlisted}, lists {bytes}, schemaSource, columns {config, result}, complete, manifest}`: `parts` = committed parts; `untilSeq` null before the first start, `-1` when the scan had no analyses; `progress {done, total}` = seqs covered since `afterSeq` (`total` = `max(0, untilSeq − start)`, `start` = `afterSeq` or −1; `done` clamped to `[0, total]` while running and equal to `total` once `ready`), null before the first start; `files.bytes` = the sizes of the scan files the tables name, which are not copied; `files.listedBytes` = the sizes of the listed files, those the download lists fetch (`ExportLinks.files.bytes`); `schemaSource` null before the first start, `columns` (modes `typed`\|`json`) before part 0 is committed, `complete` before `ready`; `manifest` only when `ready`: `{bytes, sha256, download {url, expiresAt}}`, the export manifest as a presigned GET (`application/json` attachment `scantor-export-<id8>-manifest.json`, 10 minutes, DL-1) |
| `ExportLinks` | computed | `getExportLinks` (§4.15, §9): `{exportId, base, index, indexAria2, manifest, sums, expiresAt, cutDirs, directory, filesOrigin, parts, files {listed, bytes}, commands {wgetTables, wget, aria2c, cli, verify, verifyTables, duckdb}}`; `base` and every command but `cli` embed the caller's export link, a secret |
| `Bundle` | `bundles` | + space fields (the task's space); − `userId`, `taskId`, `taskName`, `key`, `fileName`, `jobId`, `updatedAt`; `revisionId`, `revisionNumber` → `revision {id, number, ref}` (`ref` qualified for a group task; `image`, `download.fileName` and `commands` never name the group); + `download {url, expiresAt, fileName}` when `ready` (presigned anew on every representation), + `commands {load, run, describe}` |
| `Upload` | `uploads` | `{id, userId, groupId, group, ownerId, kind, name, contentType, bytes, sha256, lines, lastUsedAt, createdAt}` (`userId` = creator; − `key`) |
| `Credential` | `credentials` | `{id, userId, groupId, group, ownerId, kind, name, host, username, last4, lastUsedAt, createdAt, updatedAt}` (`userId` = creator; the token is write-only) |
| `Job` | `jobs` | `{id, userId, groupId, group, ownerId, kind, subject, state, progress, attempts, error, createdAt, startedAt, finishedAt}`: the subject's space (all three null for a job without a space); `userId` = the user whose action created the job (null for jobs the system creates); `params` never |
| `Event`, `Condition` | same names | internal fields omitted (no space fields) |
| `JobRef` | `jobs` | `{id, kind, state}` |
| `User` | better-auth `user` | `{id, email, name, role, banned, banReason, canRunPrivileged, maxWorkers, createdAt, updatedAt, usage {activeWorkers, tasks, scans}}`: `canRunPrivileged` and `maxWorkers` are the policy of the user's personal space, `usage` counts that space only (resources in groups count for their group) |
| `GroupRef` | `groups` | `{id, name}` |
| `GroupSummary` | `groups` | `{id, name, description, memberCount, deleting, createdAt}` (no member identities, [security](security.md) MCP-7; `deleting`: the group is being deleted, which only admins see) |
| `Group` | `groups` | `GroupSummary` + `{members: GroupMember[], canRunPrivileged, maxWorkers, usage?}`: `GroupMember` = `{id, name, email?}` (`email` for admins only; a vanished user keeps an empty name); `canRunPrivileged` and `maxWorkers` (0 = unlimited) are the group space's policy; `usage` (`GroupUsage`, admins only) = `{tasks, scripts, scans, uploads, credentials}`, the documents of the space that block `deleteGroup` (tasks and scripts also while being deleted or moved out, scans until `deleted`); − `memberIds`, `deletingAt`, `createdBy`, `updatedAt` |
| `ApiKey` | better-auth `apikey` | `{id, name, start, configId, enabled, createdAt, expiresAt, lastRequest}` |
| `NotificationSettings` | `notificationSettings` | `{available, ntfy: {server, enabled, topic, tokenSet, triggers, lastDelivery}}`: `available` and `server` come from `SCANTOR_NTFY_URL` (null = off); − `tokenEnc`, + `tokenSet`; a user without a document gets the defaults (disabled, no topic, triggers `scanFinished`, `scanPaused`, `scanProblem`) |
| `Script` | `scripts` | + space fields; + `ref` (the name to address it by: `<group>/<name>` for a group script, else the name); − `deletingAt`, `moving`, `workspace.lastSyncSha256`; + `recentRuns: ScriptRunSummary[]` (≤ 10, `getScript`, `createScript` and `moveScript` only); `userId` = creator |
| `ScriptRunSummary` | `scriptRuns` | `{id, state, createdAt, finishedAt, progress}` |
| `ScriptRun` | `scriptRuns` | + space fields (the script's space); + `scriptRef` (the script's qualified name); `scanIds` → `scans: [{id, name}]` (`name` null for an unnamed or deleted scan, or one no longer in the run's space); `secrets` → the names only; − `source.key`, `image.id`, `entry`, `container`, `jobId`, `checkpoint.state`, `log.bytes`, `log.nextChunk`, `log.cursor`; `outputs` only `stored` ones as `{id, name, size, sha256, contentType, createdAt}`; + `logTail: ScriptRunLogLine[]` on single-run responses; `userId` = starter (of a restart: the restarter) |
| `FileDownload` | – | `{url, expiresAt, name, size, sha256, contentType, inline}` |
| `FileContent` | – | `{name, contentType, size, sha256, offset, length, encoding: "utf8"\|"base64", content, truncated, nextOffset}`: one byte range of a stored file (§4.15); `size` and `sha256` describe the whole file, `length` the bytes returned, `truncated` = `offset + length < size`, `nextOffset` = `offset + length` when truncated, else `null` |
| `NodeOptOutReport` | `nodes.info.optOut` | `{state, revision, sha256, v4, v6, domains, error, networks, since}` ([nodes](nodes.md) §9.4); `since` as ISO |
| `Disclaimer` | `meta` `disclaimer` | `{url, enabled, format, title, content, revision, published, formActive, updatedAt, updatedBy}`: `url` = `SCANTOR_DISCLAIMER_URL` (null when empty); `published` = `url` set, `enabled` and `content` not empty after trimming; `formActive` = `published` and the content contains `{{optOutForm}}`; a missing document reads as disabled, `markdown`, empty title and content, revision 0, `updatedAt`/`updatedBy` null; − `createdAt` |
| `DisclaimerPreview` | – | `{html}`: the complete HTML document the disclaimer listener would serve for the given content |
| `PublishedDisclaimer` | `meta` `disclaimer` + config | `{url, formActive}` of the published page (`InstanceInfo.disclaimer`, null while the page is not published) |
| `OptOut` | `optOuts` | + `optOutRequestState` (the state of the request `optOutRequestId` names, null without one or once that request was deleted; one read per page or document); `resolution` without `emptySince`; `resolution.prefixes` only from `getOptOut` (an AS number holds up to 50 000 prefixes); `createdBy`, `updatedBy` = admin ids |
| `OptOutSummary` | `optOuts` | `{id, kind, value}` |
| `OptOutRequest` | `optOutRequests` | + `expiresAt` (derived: `decidedAt + SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS`; null while pending or while the retention is 0); + `optOuts: OptOutSummary[]` (the opt-outs of `optOutIds` that still exist, in that order; one read per page or document); `targets[].preview` null until the preview job ran, without `shortIpv6Prefixes`; `decidedBy` = admin id |
| `OptOutBlocklist` | `meta` `optOutBlocklist` + nodes | `{revision, requiredRevision, sha256, enforcement, gating, empty, counts, pendingRequests, compiledAt, refreshedAt, error, refresh, nodes, prefixes?}`: `enforcement` = `SCANTOR_OPT_OUT_ENFORCEMENT`; `gating` = strict and `requiredRevision` ≠ null (placement and test runs wait for enforcing nodes); `empty` = no prefixes and no domains (nodes remove their table); `counts.excluded` = domain and AS-number opt-outs a cap left out; `pendingRequests` = pending opt-out requests; `refresh` = the active `optOutRefresh` job (`JobRef`) or null; `nodes` = every node that is not revoked, by name, as `{id, name, builtIn, state, enforcing, current, optOut, dnsDomains}` with `enforcing` = the node's report enforces `requiredRevision` (`state` `applied`, `revision` ≥ `requiredRevision`; always true while it is null), whatever the mode, `current` = the report's `revision` equals `revision`, `optOut` = `NodeOptOutReport` or null (a daemon that does not report it), `dnsDomains` = its resolver's `stats.optOutDomains` (null without a resolver report); `prefixes` `{v4, v6, domains}` only with `?prefixes=true`; − `entriesRev`, `compiledEntriesRev`, `lastRequestEventAt`. A missing document reads as revision 0, `requiredRevision` null, the empty list's `sha256`, `empty` true, counts 0 |
| `OptOutCheck` | computed | `{target: {kind, value}, covered, matches: [{optOutId, kind, value, via}], blocklistRevision}` (§4.25) |
| `OptOutExportFile` | `optOuts` | `{format: "scantor-opt-outs", version: 1, exportedAt, count, optOuts: [{kind, value, blockAddresses, note, createdAt, updatedAt}]}` sorted by kind and value: what an import needs, − `id`, `optOutRequestId`, `createdBy`, `updatedBy`, `resolution` (they belong to this master or are resolved again) |
| `OptOutImportResult` | computed | `{created, updated, unchanged, items: [{id, kind, value, outcome}]}`: one item per target in input order (entries of one target merged), `outcome` `created`, `updated` (address blocking turned on or a missing note filled) or `unchanged` |
| `ScanSettings`, `ScantorError`, `FileRef`, `BuildError`, `Description` | [data model](data-model.md) §4 | identical |

`Task`:

```json
{
  "id": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "name": "echo",
  "language": "python",
  "description": "Echo a greeting",
  "source": { "kind": "scaffold", "template": "single" },
  "workspace": { "packSha256": "a3f1…9c", "fileCount": 9, "bytes": 14336, "dirty": false, "lastSyncSha256": null, "checkedAt": "2026-10-21T09:00:00.000Z" },
  "revisionCount": 3,
  "latestRevision": { "id": "c1d2e3f4-…", "number": 3, "state": "ready", "packSha256": "a3f1…9c", "createdAt": "2026-10-21T09:01:00.000Z" },
  "latestReadyRevision": { "id": "c1d2e3f4-…", "number": 3, "state": "ready", "packSha256": "a3f1…9c", "createdAt": "2026-10-21T09:01:00.000Z" },
  "privileged": false,
  "createdAt": "2026-10-21T08:30:00.000Z",
  "updatedAt": "2026-10-21T09:02:10.000Z"
}
```

The same task in the group `team-a` (addressed as `team-a/echo`; its revisions' `ref` is `team-a/echo@3`) has
`"groupId": "2c9e…", "group": { "id": "2c9e…", "name": "team-a" }, "ownerId": null`, while `userId` still names the
member who created it.

`Revision`:

```json
{
  "id": "c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "taskId": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c",
  "taskName": "echo",
  "number": 3,
  "ref": "echo@3",
  "state": "ready",
  "message": "add greeting option",
  "source": { "kind": "workspace", "packSha256": "a3f1…9c", "packBytes": 4211, "fileCount": 9 },
  "manifest": { "scantor": 1, "name": "echo", "language": "python", "entry": "main.py", "defaults": { "processes": 2 } },
  "language": "python",
  "baseImage": { "ref": "ghcr.io/lonetis/scantor-base-python:1.4.0", "digest": "sha256:0d1e…" },
  "image": { "repository": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "tag": "c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "digest": "sha256:4e5f…", "bytes": 187654321, "platform": { "os": "linux", "arch": "amd64" } },
  "description": {
    "protocolVersion": 1,
    "connector": { "language": "python", "version": "1.4.0" },
    "schemas": {
      "taskConfig": { "type": "object", "properties": { "greeting": { "type": "string", "default": "Hello" } }, "additionalProperties": false },
      "scanConfig": { "type": "object", "properties": {}, "additionalProperties": false },
      "analysisConfig": { "type": "object", "properties": {}, "additionalProperties": false },
      "result": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"], "additionalProperties": false }
    },
    "schedule": { "kind": "template", "template": "single" },
    "secretPaths": { "taskConfig": [], "scanConfig": [], "analysisConfig": [], "result": [] },
    "uploadPaths": { "taskConfig": [], "scanConfig": [] },
    "fileRefPaths": [],
    "warnings": []
  },
  "settingsDefaults": { "workers": 1, "processes": 2, "timeoutMs": 300000, "maxAttempts": 3, "backoff": { "initialMs": 5000, "factor": 2, "maxMs": 600000, "jitter": true }, "resources": { "cpus": 1, "memoryMiB": 512 }, "maxAnalysesPerProcess": 1000, "privileged": false },
  "privileged": false,
  "errors": [],
  "createdAt": "2026-10-21T09:01:00.000Z",
  "startedAt": "2026-10-21T09:01:01.000Z",
  "finishedAt": "2026-10-21T09:01:48.000Z",
  "updatedAt": "2026-10-21T09:01:48.000Z"
}
```

A failed revision has `"state": "failed"`, `"image": null` and for example
`"errors": [{"phase": "static", "file": "Dockerfile", "line": 3, "message": "COPY --from=localhost:5000/tasks/x is not allowed: image references must not point at the platform registry"}]`.

`TestRun`:

```json
{
  "id": "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "taskId": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c",
  "taskName": "echo",
  "state": "completed",
  "input": { "taskConfig": { "greeting": "Hi" }, "limit": 5, "maxAttempts": 1, "timeoutMs": 300000 },
  "packSha256": "b7c2…01",
  "draftImage": { "ref": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c:draft-b7c2…01", "digest": "sha256:aa01…", "cached": true },
  "errors": [],
  "summary": { "analyses": 1, "succeeded": 1, "failed": 0 },
  "analyses": [
    { "id": "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d-0", "seq": 0, "status": "succeeded", "attempt": 1, "config": {}, "result": { "text": "Hi" }, "error": null, "attempts": [], "files": [], "logTail": "", "timings": { "scheduledAt": "2026-10-21T09:10:02.000Z", "startedAt": "2026-10-21T09:10:02.000Z", "finishedAt": "2026-10-21T09:10:02.040Z", "durationMs": 40 } }
  ],
  "createdAt": "2026-10-21T09:10:00.000Z",
  "startedAt": "2026-10-21T09:10:00.500Z",
  "finishedAt": "2026-10-21T09:10:02.100Z",
  "expiresAt": "2026-10-28T09:10:00.000Z"
}
```

`Scan`:

```json
{
  "id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "name": "tranco top 100k",
  "task": { "id": "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "name": "origins" },
  "revision": { "id": "c1d2e3f4-…", "number": 3, "ref": "origins@3", "language": "typescript", "repository": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "digest": "sha256:4e5f…", "platform": { "os": "linux", "arch": "amd64" }, "privileged": false, "schedule": { "kind": "template", "template": "tranco" } },
  "state": "running",
  "stateReason": null,
  "taskConfig": { "expectedStatus": 200, "apiKey": "***" },
  "scanConfig": { "list": "latest", "subdomains": false, "offset": 0, "limit": 100000 },
  "secretPaths": { "taskConfig": ["/apiKey"], "scanConfig": [], "analysisConfig": [], "result": [] },
  "uploadIds": [],
  "settings": { "workers": 4, "processes": 2, "timeoutMs": 300000, "maxAttempts": 3, "backoff": { "initialMs": 5000, "factor": 2, "maxMs": 600000, "jitter": true }, "resources": { "cpus": 1, "memoryMiB": 512 }, "maxAnalysesPerProcess": 1000, "nodeSelector": { "pool": "shared", "labels": {} }, "privileged": false },
  "nodeAllocations": [
    { "nodeId": "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "nodeName": "scan-eu-1", "workers": 2, "maxWorkers": null },
    { "nodeId": "8f1e2d3c-4b5a-4c6d-9e7f-0a1b2c3d4e5f", "nodeName": "scan-us-1", "workers": null, "maxWorkers": 0 }
  ],
  "round": 1,
  "scheduling": { "state": "running", "confirmed": 42000, "tailHash": "sha256:9b1c…", "epoch": 1, "restarts": 0, "resolved": { "schedule": { "template": "tranco", "scanConfig": { "list": "262W9", "subdomains": false, "offset": 0, "limit": 100000 }, "provenance": { "listId": "262W9", "date": "2026-10-20", "sourceUrl": "https://tranco-list.eu/download/262W9/100000", "sha256": "77aa…", "fetchedAt": "2026-10-21T10:00:03.120Z" }, "expectedTotal": 100000, "at": "2026-10-21T10:00:03.500Z" } }, "error": null, "startedAt": "2026-10-21T10:00:02.000Z", "checkpointAt": "2026-10-21T10:05:00.000Z", "doneAt": null },
  "stats": { "pending": 0, "retrying": 17, "succeeded": 39811, "failed": 102, "lost": 0, "cancelled": 0, "expectedTotal": 100000, "ratePerMin": 8100, "recountedAt": "2026-10-21T10:05:00.000Z" },
  "progress": { "scheduled": 42000, "terminal": 39913, "total": 100000, "percent": 39.9, "etaSeconds": 444 },
  "workers": { "desired": 5, "active": 5, "pending": 0, "byState": { "running": 5 } },
  "conditions": [],
  "breaker": null,
  "clonedFrom": null,
  "createdAt": "2026-10-21T10:00:00.000Z",
  "updatedAt": "2026-10-21T10:05:00.000Z",
  "startedAt": "2026-10-21T10:00:01.000Z",
  "pausedAt": null,
  "completedAt": null,
  "deletedAt": null
}
```

`progress.total` = `stats.expectedTotal` if known, else `scheduling.confirmed` once scheduling is `done`,
else null; `etaSeconds` = (total − terminal) / `ratePerMin` × 60, null when unknown.

`Analysis`: the document of [data model](data-model.md) §4.6 with `id`, ISO timestamps and `files[]`
without `key`.

`Script`:

```json
{
  "id": "9c4d2e1f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "name": "csp-report",
  "ref": "csp-report",
  "language": "python",
  "description": "Count the sites that send a Content-Security-Policy header",
  "source": { "kind": "scaffold" },
  "workspace": { "packSha256": "d41c…7e", "fileCount": 8, "bytes": 9216, "checkedAt": "2026-10-22T08:10:00.000Z" },
  "describe": {
    "packSha256": "d41c…7e",
    "configSchema": { "type": "object", "properties": { "minBytes": { "type": "integer", "minimum": 0, "default": 0 } }, "additionalProperties": false },
    "resultSchema": { "type": "object", "properties": { "analyses": { "type": "integer" }, "withCsp": { "type": "integer" } }, "required": ["analyses", "withCsp"] },
    "at": "2026-10-22T08:12:31.000Z"
  },
  "latestRun": {
    "id": "4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8",
    "state": "completed",
    "createdAt": "2026-10-22T09:00:00.000Z",
    "finishedAt": "2026-10-22T11:42:05.000Z"
  },
  "recentRuns": [
    { "id": "4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8", "state": "completed", "createdAt": "2026-10-22T09:00:00.000Z", "finishedAt": "2026-10-22T11:42:05.000Z", "progress": { "done": 1000000, "total": 1000000, "message": null, "updatedAt": "2026-10-22T11:42:04.000Z" } },
    { "id": "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "state": "cancelled", "createdAt": "2026-10-22T08:20:00.000Z", "finishedAt": "2026-10-22T08:55:12.000Z", "progress": { "done": 310000, "total": 1000000, "message": "reading report files", "updatedAt": "2026-10-22T08:55:10.000Z" } },
    { "id": "6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c", "state": "completed", "createdAt": "2026-10-22T08:12:00.000Z", "finishedAt": "2026-10-22T08:12:48.000Z", "progress": { "done": 100, "total": 1000000, "message": null, "updatedAt": "2026-10-22T08:12:47.000Z" } }
  ],
  "createdAt": "2026-10-22T08:00:00.000Z",
  "updatedAt": "2026-10-22T11:42:05.000Z"
}
```

`recentRuns` (the 10 newest runs as `ScriptRunSummary`) appears only on `getScript` and `createScript`. `workspace.packSha256` is the content a new run would build; `describe` is the config and result JSON Schemas the newest run of `describe.packSha256` reported, so clients build the run config from `configSchema` only while the two hashes match. `uploadScript` answers `UploadScriptResult` (always 201):

```json
{
  "script": {
    "id": "9c4d2e1f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
    "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
    "groupId": null,
    "group": null,
    "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
    "name": "csp-report",
    "ref": "csp-report",
    "language": "python",
    "description": "Count the sites that send a Content-Security-Policy header",
    "source": { "kind": "upload" },
    "workspace": { "packSha256": "d41c…7e", "fileCount": 8, "bytes": 9216, "checkedAt": "2026-10-22T08:10:00.000Z" },
    "describe": null,
    "latestRun": null,
    "createdAt": "2026-10-22T08:00:00.000Z",
    "updatedAt": "2026-10-22T08:00:00.000Z"
  },
  "created": true
}
```

`writeScriptFiles` and `deleteScriptFile` answer like the task routes, without `dirty` (scripts have no revisions):

```json
{
  "written": ["main.py", "models.py"],
  "workspace": { "packSha256": "e52d…80" }
}
```

`ScriptRun` (a resumed restart that completed):

```json
{
  "id": "4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "scriptId": "9c4d2e1f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
  "scriptName": "csp-report",
  "scriptRef": "csp-report",
  "scans": [{ "id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f", "name": "tranco top 1M" }],
  "state": "completed",
  "input": {
    "config": { "minBytes": 0 },
    "settings": { "timeoutMs": 259200000, "resources": { "cpus": 4, "memoryMiB": 4096 }, "limit": null }
  },
  "secrets": ["REPORT_API_TOKEN"],
  "source": { "packSha256": "d41c…7e", "packBytes": 2911, "fileCount": 8 },
  "restartedFrom": { "id": "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "resume": true },
  "image": { "ref": "scripts/9c4d2e1f-6a7b-4c8d-9e0f-1a2b3c4d5e6f:d41c…7e", "cached": true },
  "errors": [],
  "error": null,
  "exitCode": 0,
  "progress": { "done": 1000000, "total": 1000000, "message": null, "updatedAt": "2026-10-22T11:42:04.000Z" },
  "checkpoint": { "savedAt": "2026-10-22T11:41:58.000Z", "bytes": 64 },
  "result": { "analyses": 1000000, "withCsp": 233918 },
  "outputs": [
    { "id": "8a9b0c1d-2e3f-4a5b-8c6d-7e8f9a0b1c2d", "name": "csp-sites.csv", "size": 9646823, "sha256": "5f0e…a1", "contentType": "text/csv", "createdAt": "2026-10-22T11:42:01.000Z" }
  ],
  "log": { "lines": 214, "firstLine": 1, "droppedLines": 0 },
  "logTail": [
    { "line": 212, "at": "2026-10-22T11:42:01.512Z", "stream": "stdout", "text": "wrote csp-sites.csv (233918 rows)" },
    { "line": 213, "at": "2026-10-22T11:42:04.020Z", "stream": "stdout", "text": "1000000 analyses, 233918 with a CSP header" },
    { "line": 214, "at": "2026-10-22T11:42:05.004Z", "stream": "system", "text": "the script exited with code 0" }
  ],
  "createdAt": "2026-10-22T09:00:00.000Z",
  "startedAt": "2026-10-22T09:00:21.000Z",
  "finishedAt": "2026-10-22T11:42:05.000Z",
  "updatedAt": "2026-10-22T11:42:05.000Z",
  "expiresAt": "2026-11-21T11:42:05.000Z"
}
```

A failed sample run (`settings.limit` 100) whose script raised; the output open at the failure was stored as `.partial`:

```json
{
  "id": "6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "scriptId": "9c4d2e1f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
  "scriptName": "csp-report",
  "scriptRef": "csp-report",
  "scans": [{ "id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f", "name": "tranco top 1M" }],
  "state": "failed",
  "input": {
    "config": { "minBytes": 1024 },
    "settings": { "timeoutMs": 259200000, "resources": { "cpus": 1, "memoryMiB": 1024 }, "limit": 100 }
  },
  "secrets": [],
  "source": { "packSha256": "b8a2…13", "packBytes": 2874, "fileCount": 8 },
  "restartedFrom": null,
  "image": { "ref": "scripts/9c4d2e1f-6a7b-4c8d-9e0f-1a2b3c4d5e6f:b8a2…13", "cached": false },
  "errors": [],
  "error": {
    "type": "scriptError",
    "message": "KeyError: 'headers'",
    "stack": "Traceback (most recent call last):\n  File \"/task/main.py\", line 18, in check\n    headers = analysis.read_json(analysis.result.report)[\"headers\"]\nKeyError: 'headers'\n"
  },
  "exitCode": 1,
  "progress": { "done": 37, "total": 100, "message": null, "updatedAt": "2026-10-22T08:05:14.000Z" },
  "checkpoint": null,
  "result": null,
  "outputs": [
    { "id": "1b2c3d4e-5f6a-4b7c-9d8e-9f0a1b2c3d4e", "name": "csp-sites.csv.partial", "size": 1873, "sha256": "0c4f…9b", "contentType": "text/csv", "createdAt": "2026-10-22T08:05:15.000Z" }
  ],
  "log": { "lines": 57, "firstLine": 1, "droppedLines": 0 },
  "logTail": [
    { "line": 55, "at": "2026-10-22T08:05:14.881Z", "stream": "stderr", "text": "    headers = analysis.read_json(analysis.result.report)[\"headers\"]" },
    { "line": 56, "at": "2026-10-22T08:05:14.881Z", "stream": "stderr", "text": "KeyError: 'headers'" },
    { "line": 57, "at": "2026-10-22T08:05:15.302Z", "stream": "system", "text": "the script exited with code 1" }
  ],
  "createdAt": "2026-10-22T08:04:30.000Z",
  "startedAt": "2026-10-22T08:05:02.000Z",
  "finishedAt": "2026-10-22T08:05:15.000Z",
  "updatedAt": "2026-10-22T08:05:15.000Z",
  "expiresAt": "2026-11-21T08:05:15.000Z"
}
```

A queued run: `settings` still hold only the explicit request (null = not given) until the build merges the manifest defaults ([scripts](scripts.md) §6.3):

```json
{
  "id": "7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "scriptId": "9c4d2e1f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
  "scriptName": "csp-report",
  "scriptRef": "csp-report",
  "scans": [{ "id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f", "name": "tranco top 1M" }],
  "state": "queued",
  "input": {
    "config": { "minBytes": 0 },
    "settings": { "timeoutMs": null, "resources": { "cpus": 4, "memoryMiB": null }, "limit": null }
  },
  "secrets": ["REPORT_API_TOKEN"],
  "source": { "packSha256": "d41c…7e", "packBytes": 2911, "fileCount": 8 },
  "restartedFrom": null,
  "image": null,
  "errors": [],
  "error": null,
  "exitCode": null,
  "progress": null,
  "checkpoint": null,
  "result": null,
  "outputs": [],
  "log": { "lines": 0, "firstLine": 1, "droppedLines": 0 },
  "logTail": [],
  "createdAt": "2026-10-22T12:00:00.000Z",
  "startedAt": null,
  "finishedAt": null,
  "updatedAt": "2026-10-22T12:00:00.000Z",
  "expiresAt": null
}
```

`StartScriptRun` body (`startScriptRun`):

```json
{
  "scans": ["5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f"],
  "config": { "minBytes": 1024 },
  "secrets": { "REPORT_API_TOKEN": "rpt_4f1c…" },
  "settings": { "timeoutMs": 86400000, "resources": { "cpus": 4, "memoryMiB": 4096 }, "limit": 100 }
}
```

`RestartScriptRun` body (`restartScriptRun`; `settings.limit: null` removes the original's limit):

```json
{
  "resume": true,
  "settings": { "limit": null }
}
```

`ScriptRunLogsPage` (`getScriptRunLogs`):

```json
{
  "lines": [
    { "line": 1, "at": "2026-10-22T09:00:01.902Z", "stream": "system", "text": "scan tranco top 1M is running: the run reads the analyses stored so far" },
    { "line": 2, "at": "2026-10-22T09:00:02.114Z", "stream": "build", "text": "#6 [3/4] RUN pip install --no-cache-dir -r requirements.txt" },
    { "line": 3, "at": "2026-10-22T09:00:22.907Z", "stream": "stdout", "text": "resuming after seq 309999 (310000 analyses done)" },
    { "line": 4, "at": "2026-10-22T09:03:40.215Z", "stream": "stderr", "text": "scantor: skipped analysis 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f-311207: the report file is not JSON" }
  ],
  "firstLine": 1,
  "nextLine": 4,
  "complete": false
}
```

`details` of 422 `confirmationRequired` from `startScriptRun` / `restartScriptRun` through MCP:

```json
{
  "scans": [{ "id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f", "name": "tranco top 1M", "analyses": 1000000 }],
  "packSha256": "d41c…7e"
}
```

`FileContent` (`readAnalysisFile`, `readTestRunFile`, `readScriptRunOutput`; here a page of a script-run output):

```json
{
  "name": "csp-sites.csv",
  "contentType": "text/csv",
  "size": 9646823,
  "sha256": "5f0e…a1",
  "offset": 0,
  "length": 98304,
  "encoding": "utf8",
  "content": "domain,policy\ngoogle.com,\"script-src 'report-sample' 'nonce-…' 'unsafe-inline'\"\n…",
  "truncated": true,
  "nextOffset": 98304
}
```


`Bundle` (`createRevisionBundle`, `getRevisionBundle`; declared as `components.schemas.Bundle`, mirrored by the
shared TS type and Go `api.Bundle`):

```json
{
  "id": "5d0c7a4e-2b1f-4c3d-9e8a-7f6b5c4d3e2f",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "revision": {
    "id": "c2a9e4b1-7d3f-4e5a-9b8c-1d2e3f4a5b6c",
    "number": 3,
    "ref": "echo@3"
  },
  "state": "ready",
  "image": "localhost/scantor/echo:3",
  "platform": {
    "os": "linux",
    "arch": "amd64"
  },
  "bytes": 61234567,
  "sha256": "9f2c…e1",
  "scantorVersion": "1.6.0",
  "error": null,
  "createdAt": "2026-11-20T09:00:00.000Z",
  "startedAt": "2026-11-20T09:00:01.000Z",
  "finishedAt": "2026-11-20T09:01:12.000Z",
  "expiresAt": "2026-11-27T09:01:12.000Z",
  "download": {
    "url": "https://s3.example.org/…",
    "expiresAt": "2026-11-20T09:11:12.000Z",
    "fileName": "echo-3-linux-amd64.bundle.tar.gz"
  },
  "commands": {
    "load": "docker load -i echo-3-linux-amd64.bundle.tar.gz",
    "run": "docker run --rm -v \"$PWD:/work\" localhost/scantor/echo:3",
    "describe": "docker run --rm localhost/scantor/echo:3 --describe"
  }
}
```

`bytes`, `sha256`, `scantorVersion` and `download` are null until the bundle is `ready`, and `finishedAt` is null
until it is `ready` or `failed`; `error` is `{code, message}` once it `failed`: `bundleFailed` when the bundle step failed (at once for a content error such as
an image above `SCANTOR_MAX_IMAGE_BYTES`, otherwise after its last attempt), `revisionUnavailable` when the
revision or its task went away. `download` is a presigned GET valid 10
minutes on the public S3 endpoint, an `application/gzip` attachment named `fileName`
(`<task>-<number>-<os>-<arch>.bundle.tar.gz`), created anew for every representation; clients read the bundle
again for a fresh URL. `commands` are the recipient's lines: load the archive once, run it with the working
directory mounted at `/work`, describe it ([guide](guide/bundles.md)).

`Export` of a ready parquet export (`exportScan`, `getExport`, items of `listExports`; declared as
`components.schemas.Export` with `ParquetExportSummary`, mirrored by the shared TS type and Go `api.Export`):

```json
{
  "id": "0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
  "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "groupId": null,
  "group": null,
  "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
  "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
  "format": "parquet",
  "filter": {},
  "fields": null,
  "afterSeq": null,
  "state": "ready",
  "bytes": 48213977,
  "rows": 1000000,
  "error": null,
  "jobId": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  "parquet": {
    "parts": 41,
    "untilSeq": 999999,
    "progress": {
      "done": 1000000,
      "total": 1000000
    },
    "tables": {
      "analyses": {
        "rows": 1000000,
        "bytes": 40123456
      },
      "files": {
        "rows": 4012345,
        "bytes": 6123456
      }
    },
    "files": {
      "count": 4012345,
      "bytes": 201234567890,
      "listed": 4012345,
      "listedBytes": 201234567890,
      "unlisted": 0
    },
    "lists": {
      "bytes": 1967065
    },
    "schemaSource": "revision",
    "columns": {
      "config": "typed",
      "result": "typed"
    },
    "complete": true,
    "manifest": {
      "bytes": 81234,
      "sha256": "4f1c…a9",
      "download": {
        "url": "https://s3.example.org/scantor/exports/5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/manifest.json?X-Amz-Algorithm=AWS4-HMAC-SHA256&…",
        "expiresAt": "2026-12-17T10:52:00.000Z"
      }
    }
  },
  "createdAt": "2026-12-17T10:00:00.000Z",
  "finishedAt": "2026-12-17T10:41:12.000Z",
  "updatedAt": "2026-12-17T10:41:12.000Z",
  "expiresAt": "2026-12-24T10:00:00.000Z"
}
```

A parquet export never carries `download` and never an export link: its tables, download lists and files are
reached through the caller's links from `getExportLinks`, and `parquet.manifest` (only while `ready`) is a 10-minute
presigned GET of the export manifest with the hash that anchors it. While `running`, `rows`, `bytes`, `parts`,
`progress` and the totals grow part by part; `progress`, `untilSeq` and `schemaSource` are null until the first start,
`columns` until part 0 is committed, `complete` and `manifest` until `ready`. A jsonl or csv export has no `parquet` key.

`ExportLinks` (`getExportLinks`; declared as `components.schemas.ExportLinks`, mirrored by the shared TS type and Go
`api.ExportLinks`; the link below is made up):

```json
{
  "exportId": "0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
  "base": "https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/",
  "index": "https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/o/index.txt",
  "indexAria2": "https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/o/index.aria2",
  "manifest": {
    "path": "manifest.json",
    "bytes": 81234,
    "sha256": "4f1c…a9"
  },
  "sums": {
    "path": "SHA256SUMS",
    "bytes": 21877,
    "sha256": "b7e2…04"
  },
  "expiresAt": "2026-12-24T10:00:00.000Z",
  "cutDirs": 4,
  "directory": "scantor-export-0f6c1a2b",
  "filesOrigin": "https://s3.example.org",
  "parts": 41,
  "files": {
    "listed": 4012345,
    "bytes": 201234567890
  },
  "commands": {
    "wgetTables": "(mkdir -p 'scantor-export-0f6c1a2b' && cd 'scantor-export-0f6c1a2b' && wget -nv -c -x -nH --cut-dirs=4 -B 'https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/' -i 'https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/o/index.txt')",
    "wget": "(mkdir -p 'scantor-export-0f6c1a2b' && cd 'scantor-export-0f6c1a2b' && wget -nv -c -x -nH --cut-dirs=4 -B 'https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/' -i 'https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/o/index.txt' || exit 1; rc=0; for l in lists/files-*.txt; do [ -e \"$l\" ] || continue; wget -nv -c -x -nH --cut-dirs=4 -B 'https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/' -i \"$l\" || rc=1; done; exit $rc)",
    "aria2c": "(mkdir -p 'scantor-export-0f6c1a2b' && cd 'scantor-export-0f6c1a2b' && curl -fsSL 'https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/o/index.aria2' | sed 's|^[^[:space:]]|https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/&|' | aria2c -i - -d . -c -j 8 --auto-file-renaming=false --allow-overwrite=true --check-integrity=true || exit 1; rc=0; for l in lists/files-*.aria2; do [ -e \"$l\" ] || continue; sed 's|^[^[:space:]]|https://scantor.example.org/dl/0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b/sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz/&|' \"$l\" | aria2c -i - -d . -c -j 16 --auto-file-renaming=false --allow-overwrite=true --check-integrity=true --max-tries=5 || rc=1; done; exit $rc)",
    "cli": "scantor exports download 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b --files",
    "verify": "(cd 'scantor-export-0f6c1a2b' && sha256sum -c --quiet SHA256SUMS && cat lists/files-*.sha256 | sha256sum -c --quiet -)",
    "verifyTables": "(cd 'scantor-export-0f6c1a2b' && sha256sum -c --quiet SHA256SUMS)",
    "duckdb": "duckdb -c \"SELECT status, count(*) AS analyses FROM 'scantor-export-0f6c1a2b/tables/analyses/*.parquet' GROUP BY ALL ORDER BY ALL\""
  }
}
```

`base` is the caller's export link (§9), minted anew on every call for the export's current link epoch and never
stored; `index` and `indexAria2` are the two index lists below it. `manifest` and `sums` are `{path, bytes, sha256}` of
the export manifest and of `SHA256SUMS`, the trust anchor of every other object. `directory` is
`scantor-export-<first 8 characters of exportId>`, `cutDirs` the `wget --cut-dirs` that strips
`dl/<exportId>/<token>/<seal>`, and `filesOrigin` the origin of `SCANTOR_S3_PUBLIC_URL`, where every `/dl` answer
redirects to. `commands`: `wgetTables` downloads the tables, the export manifest and the download lists; `wget` and
`aria2c` also every listed file, in one line each (wget gets the base with `-B`, aria2c through `sed`, which prefixes
every URI line of a list); `verify` checks `SHA256SUMS` and, when a listed file has a checksum, the files' `.sha256` lists,
so it fails after `wgetTables` alone, whose download `verifyTables` checks with `SHA256SUMS` only;
`duckdb` is a first query of the analyses table; `cli` is `scantor exports download <exportId> --files`, which fetches
the links itself and holds no secret ([guide](guide/exports.md)). The base and the directory contain only letters,
digits and `:/._~[]-`, so the single quotes of the commands are never broken.

`Disclaimer` (`getDisclaimer`, `updateDisclaimer`):

```json
{
  "url": "https://disclaimer.example.com",
  "enabled": true,
  "format": "markdown",
  "title": "Research scans by Example University",
  "content": "# About these connections\n\nWe scan public services for research.\n\n{{optOutForm}}\n",
  "revision": 3,
  "published": true,
  "formActive": true,
  "updatedAt": "2026-10-21T09:00:00.000Z",
  "updatedBy": "2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33"
}
```

`DisclaimerPreview` (`previewDisclaimer`): `{"html": "<!doctype html>\n<html lang=\"en\">…</html>\n"}`.

`OptOutRequest` (`getOptOutRequest`, items of `listOptOutRequests`, `approveOptOutRequest`,
`rejectOptOutRequest`):

```json
{
  "id": "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
  "state": "pending",
  "targets": [
    {"kind": "domain", "value": "example.org", "preview": {"addresses": ["192.0.2.10", "2001:db8::10"], "prefixCount": null, "ipv4Addresses": 1, "cname": null, "masterHost": null, "error": null, "at": "2026-10-21T09:00:05.000Z"}},
    {"kind": "cidr", "value": "198.51.100.0/24", "preview": {"addresses": null, "prefixCount": null, "ipv4Addresses": 256, "cname": null, "masterHost": null, "error": null, "at": "2026-10-21T09:00:05.000Z"}},
    {"kind": "asn", "value": "AS64500", "preview": null}
  ],
  "name": "Jane Doe",
  "email": "noc@example.org",
  "message": "Please exclude our network.",
  "clientIp": "203.0.113.7",
  "clientNet": "203.0.113.7/32",
  "clientBlock": "203.0.113.0/24",
  "userAgent": "Mozilla/5.0 (X11; Linux x86_64)",
  "createdAt": "2026-10-21T09:00:00.000Z",
  "updatedAt": "2026-10-21T09:00:05.000Z",
  "decidedAt": null,
  "decidedBy": null,
  "note": null,
  "optOutIds": [],
  "optOuts": [],
  "expiresAt": null
}
```

`optOuts` names the opt-outs of `optOutIds` with their kind and value (`[{id, kind, value}]`, in the order of
`optOutIds`); an opt-out deleted since is missing from it, so clients show it as removed without reading each id.

A preview carries counts, never an AS number's prefixes: `addresses` (domain, at most 64), `prefixCount` (asn, the
announced prefixes), `ipv4Addresses` (null for IPv6 ranges), `cname` (the CNAME chain when it leaves the domain),
`masterHost` (a host of this master the target, its addresses or its prefixes cover; approving such a target is
refused), `error` (a resolution code) and `at`. A target the preview
job's per-run budget did not reach keeps `preview: null` until a later run (`budgetExhausted` is reserved and not
written).

`OptOut` (`getOptOut`, items of `listOptOuts`, `createOptOut`, `updateOptOut`):

```json
{
  "id": "0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d",
  "kind": "domain",
  "value": "example.org",
  "blockAddresses": true,
  "note": "approved after a mail from the operator",
  "optOutRequestId": "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
  "optOutRequestState": "approved",
  "createdAt": "2026-10-21T09:10:00.000Z",
  "createdBy": "2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33",
  "updatedAt": "2026-10-21T09:10:00.000Z",
  "updatedBy": null,
  "resolution": {"state": "resolved", "at": "2026-10-21T09:10:03.000Z", "addresses": ["192.0.2.10", "2001:db8::10"], "prefixCount": null, "changedAt": "2026-10-21T09:10:03.000Z", "ipv4Addresses": 1, "cname": null, "error": null, "excluded": null}
}
```

`optOutRequestState` is the state of the request `optOutRequestId` names (`pending`, `approved`, `rejected`), or null
without a request or once that request was deleted. `resolution` is null for `ip` and `cidr`; for `domain` and `asn`
it is `pending` until the first refresh. `changedAt` is the last time a refresh changed the addresses or prefixes it
keeps (the first successful resolution included): resolved data is compiled without an admin step, and this field
shows when it changed. `error` is the code of the last failed resolution (the data kept before stays in use): one of
`dnsFailed`, `dnsTimeout`, `asnUnreachable`, `asnTimeout`, `asnHttpError`, `asnRateLimited`, `asnInvalidResponse` and
`asnTooManyPrefixes` (RIPEstat announced more than 50 000 prefixes); the enum's `budgetExhausted` is reserved for
previews and not written. `excluded`, kept apart from it, says whether the last compile left the opt-out out of the
blocklist because of a cap: `tooManyPrefixes` (the list would exceed 100 000 prefixes), `tooManyAddresses` (it would
exceed 67 108 864 IPv4 addresses or 16 IPv6 prefixes shorter than /32, counted after aggregation), or null. Only
domains and AS numbers are excluded, the largest first; an excluded opt-out whose resolution failed keeps its `error`.

`OptOutBlocklist` (`getOptOutBlocklist`):

```json
{
  "revision": 7,
  "requiredRevision": 6,
  "sha256": "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d",
  "enforcement": "strict",
  "gating": true,
  "empty": false,
  "counts": {"optOuts": 4, "v4": 2, "v6": 1, "domains": 1, "ipv4Addresses": 257, "excluded": 0},
  "pendingRequests": 1,
  "compiledAt": "2026-10-21T09:10:04.000Z",
  "refreshedAt": "2026-10-21T03:00:00.000Z",
  "error": null,
  "refresh": null,
  "nodes": [
    {"id": "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "name": "builtin", "builtIn": true, "state": "online", "enforcing": true, "current": true,
     "optOut": {"state": "applied", "revision": 7, "sha256": "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d", "v4": 2, "v6": 1, "domains": 1, "error": null, "networks": ["scantor-egress", "scantor-sandbox"], "since": "2026-10-21T09:10:06.000Z"},
     "dnsDomains": 1}
  ]
}
```

The four opt-outs of this example are the cidr `192.0.2.0/24`, the ip `198.51.100.7`, the cidr `2001:db8::/32` and the
domain `example.org` with the addresses of the `OptOut` example, which the prefixes already cover. The compiled lists
are `{"v4":["192.0.2.0/24","198.51.100.7/32"],"v6":["2001:db8::/32"],"domains":["example.org"]}`, whose `sha256` is
the value above; the `sha256` of the empty list `{"v4":[],"v6":[],"domains":[]}` is
`f157046c146e7b8dc389556c5fcff45f260ecffc419e98b180366d1967ccb1bf`. `error` is `{code, message, at}` when the last
compile kept the previous lists: `tooManyDomains` or `domainsTooLarge` (the domain caps), or `tooManyPrefixes` when ip
and cidr opt-outs alone exceed 100 000 prefixes (only domains and AS numbers can be excluded; create and approve check
ip and cidr targets against the address caps, not against the prefix count). `counts.excluded` is the number of
opt-outs whose `resolution.excluded` is set. `pendingRequests` is the cheap count to poll for pending opt-out requests
(the dashboard's sidebar badge does): it carries none of the submitters' data.

`OptOutCheck` (`checkOptOut`):

```json
{
  "target": {"kind": "ip", "value": "192.0.2.10"},
  "covered": true,
  "matches": [
    {"optOutId": "5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d", "kind": "cidr", "value": "192.0.2.0/24", "via": "prefix"},
    {"optOutId": "0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d", "kind": "domain", "value": "example.org", "via": "domainAddress"}
  ],
  "blocklistRevision": 7
}
```

`OptOutExportFile` (`exportOptOuts`, `format=json`; `importOptOuts` takes its `optOuts` as they are):

```json
{
  "format": "scantor-opt-outs",
  "version": 1,
  "exportedAt": "2026-10-22T07:30:00.000Z",
  "count": 2,
  "optOuts": [
    {"kind": "cidr", "value": "192.0.2.0/24", "blockAddresses": true, "note": null, "createdAt": "2026-10-21T09:10:00.000Z", "updatedAt": "2026-10-21T09:10:00.000Z"},
    {"kind": "domain", "value": "example.org", "blockAddresses": false, "note": "approved after a mail from the operator", "createdAt": "2026-10-21T09:10:00.000Z", "updatedAt": "2026-10-21T11:02:00.000Z"}
  ]
}
```

`OptOutImportResult` (`importOptOuts`):

```json
{
  "created": 1,
  "updated": 1,
  "unchanged": 0,
  "items": [
    {"id": "5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d", "kind": "cidr", "value": "192.0.2.0/24", "outcome": "created"},
    {"id": "0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d", "kind": "domain", "value": "example.org", "outcome": "updated"}
  ]
}
```

## 3. Better-auth endpoints (not in OpenAPI)

better-auth is mounted at `/api/auth/*` (catch-all handler) with discovery at the origin root. Only these
endpoints are reachable over HTTP; every other better-auth endpoint answers 404 `notFound` (deny by default,
[auth](auth.md) §2.5):

| Endpoint | Used by |
|---|---|
| `POST /api/auth/sign-in/email`, `POST /api/auth/sign-out`, `GET\|POST /api/auth/get-session` | UI login/logout/session (the session refresh uses POST) |
| `POST /api/auth/update-user`, `POST /api/auth/change-password`, `POST /api/auth/change-email`, `GET /api/auth/list-sessions`, `POST /api/auth/revoke-session`, `POST /api/auth/revoke-sessions` | account page |
| `GET /api/auth/passkey/generate-register-options`, `POST /api/auth/passkey/verify-registration`, `GET /api/auth/passkey/generate-authenticate-options`, `POST /api/auth/passkey/verify-authentication`, `GET /api/auth/passkey/list-user-passkeys`, `POST /api/auth/passkey/update-passkey`, `POST /api/auth/passkey/delete-passkey` | passkeys (delete guarded: not the last credential) |
| `GET /api/auth/oauth2/authorize`, `POST /api/auth/oauth2/token`, `POST /api/auth/oauth2/register`, `POST /api/auth/oauth2/consent`, `POST /api/auth/oauth2/continue`, `GET /api/auth/oauth2/userinfo`, `GET /api/auth/oauth2/public-client`, `POST /api/auth/oauth2/public-client-prelogin`, `POST /api/auth/oauth2/revoke`, `POST /api/auth/oauth2/introspect`, `GET /api/auth/oauth2/end-session`, `GET /api/auth/jwks`, `GET /api/auth/error` (the page a failed authorization redirects to) | MCP OAuth ([mcp](mcp.md)) |
| `GET /.well-known/oauth-authorization-server/api/auth`, `GET /.well-known/openid-configuration/api/auth`, `GET /.well-known/oauth-protected-resource/mcp`; issuer-relative `GET /api/auth/.well-known/oauth-authorization-server`, `GET /api/auth/.well-known/openid-configuration` (also HEAD) | MCP discovery |

The allowlist applies to HTTP only; server-side `auth.api.*` calls still reach every endpoint. Unreachable are,
among others, `/sign-up/email`, `/token`, `/api-key/*`, every `/admin/…` endpoint, `/delete-user`, password reset,
email verification, social sign-in and account linking, `/list-accounts`, `/update-session`,
`/revoke-other-sessions`, `/verify-password` and better-auth's OAuth client and consent management. Users, API keys
and OAuth apps are managed through §4 routes. Methods and paths match exactly; the full list is in
[auth](auth.md) §2.5.

## 4. Route table

Columns: **Scope** per §1.2; **MCP** = `x-mcp`; request fields marked `?` are optional; `Page<T>` =
`{items: T[], nextCursor}`.

### 4.1 `health`, `docs`, `instance`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/health` | `getHealth` | public | no | – | `{status: "ok"\|"degraded", version, components: {mongo, rabbitmq, s3, registry}, alarms: string[]}` (each component `"ok"` or `"down"`; `status` is `"degraded"` when a component is down or a RabbitMQ alarm is active); 503 when MongoDB is down |
| `GET /api/docs/openapi.json` | – (Nitro built-in) | public | no | – | OpenAPI 3.1 document |
| `GET /api/docs` | – (`server/routes/api/docs.get.ts`) | public | no | – | Scalar UI, loading one pinned bundle with its integrity hash ([ui](ui.md) §13) |
| `GET /api/info` | `getInstanceInfo` | owner | no | – | `InstanceInfo` (below) |

`InstanceInfo` describes the instance as seen through the origin of the request ([auth](auth.md) §4.5):

| Field | Type | Meaning |
|---|---|---|
| `version` | string | orchestrator version |
| `origin` | `"public"`\|`"tunnel"` | the origin the request came through; clients decide by it, never by comparing their own URL with `publicUrl` |
| `publicUrl`, `tunnelUrl`, `editorUrl` | string; `tunnelUrl` null without a tunnel | `SCANTOR_PUBLIC_URL`, `SCANTOR_TUNNEL_URL`, `SCANTOR_EDITOR_URL`, the same on both origins |
| `mcpUrl` | string; null when MCP is disabled | `<origin>/mcp` of the request's origin |
| `registryPublicHost` | string | `SCANTOR_REGISTRY_PUBLIC_HOST` |
| `cliImage` | string | `<SCANTOR_IMAGE_PREFIX>scantor:<image tag>`, the image of the UI's CLI alias snippet; the image tag is the orchestrator version when it is a release version (`X.Y.Z`), otherwise `SCANTOR_IMAGE_TAG` (builds from `main` and dev builds have no version tag); same rule as `NodeJoin` (§4.17) |
| `disclaimer` | `PublishedDisclaimer` `{url, formActive}` \| null | the published disclaimer page (§4.24): `url` = `SCANTOR_DISCLAIMER_URL`, `formActive` = its content contains `{{optOutForm}}`; null while the page is not published (no URL, disabled or empty content); read through a 10 s cache |
| `features` | `{passkeys, mcp, mcpOAuth, editor, downloads}` booleans | per request origin. `passkeys` per [auth](auth.md) §4.4. `mcpOAuth` is false when `SCANTOR_MCP_ENABLED=false` or when the origin's URL is plain http on a non-loopback host (never for the tunnel URL); `/mcp` then accepts API keys only ([mcp](mcp.md) §3.8). `editor` and `downloads` (presigned S3 downloads, §4.15) are false through the tunnel |
| `limits` | `{maxWorkersPerScan, maxProcessesPerWorker, maxResultBytes, maxFileBytes, scanConfirmThreshold, waitMaxSeconds}` | `waitMaxSeconds` is 120, through the tunnel 90 (§1.9) |
| `user` | `{id, role}` | the caller |
| `adminTools` | `{enabled, items: [{target: "rabbitmq"\|"mongo-express"\|"rustfs"\|"traefik", title, url}]}`; present only for callers with effective admin power | `enabled` = Traefik with forwardAuth is configured (`SCANTOR_DOMAIN` not empty); `url` is the tool URL of [auth](auth.md) §11 when enabled, else null (the UI then shows the `SCANTOR_ADMIN_BIND_ADDRESS` hint). Used by `/admin/tools`; the same on both origins, while the UI offers the tools only on the public origin |

### 4.2 `setup`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/setup/status` | `getSetupStatus` | public | no | – | `{needsSetup, passkeysEnabled, mcpUrl: string\|null}`; `passkeysEnabled` and `mcpUrl` describe the request's origin, like `getInstanceInfo` |
| `POST /api/setup/admin` | `createSetupAdmin` | setup | no | `{email, name, password}` (password 8–128 chars) | 201 `User`; 409 `setupCompleted`; 401 `setupTokenInvalid` |
| `POST /api/setup/admin-passkey-token` | `createSetupPasskeyToken` | setup | no | `{email, name}` | 201 `{token, expiresIn: 300}` (passkey-first admin, consumed by passkey registration); 400 `passkeysDisabled` |

### 4.3 `account` and `api-keys`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/account` | `getAccount` | owner | no | – | `{id, email, name, role, canRunPrivileged, maxWorkers, credentials: {hasPassword, passkeyCount}, groups: GroupRef[], createdAt}`: `canRunPrivileged` and `maxWorkers` are the personal space's policy; `groups` = the live groups the caller is a member of, sorted by name (read fresh) |
| `PATCH /api/account` | `updateAccount` | owner | no | `{name}` | account |
| `POST /api/account/password` | `setAccountPassword` | owner (`x-session-only`) | no | `{newPassword}` — only when no password exists (otherwise use `/api/auth/change-password`) | 204; 409 `alreadyExists` |
| `DELETE /api/account/password` | `removeAccountPassword` | owner (`x-session-only`) | no | – | 204; 409 `lastCredential` |
| `GET /api/account/oauth-apps` | `listOAuthApps` | owner | no | – | `{items: [{clientId, name, uri, scopes, createdAt}]}` |
| `DELETE /api/account/oauth-apps/{clientId}` | `revokeOAuthApp` | owner | no | – | 204 (deletes consent and tokens) |
| `GET /api/account/api-keys` | `listApiKeys` | owner | no | `?configId=default\|editor` | `{items: ApiKey[]}` |
| `POST /api/account/api-keys` | `createApiKey` | owner (`x-session-only`) | no | `{name (1–32), expiresInDays? (1–365, default 90)}` | 201 `{apiKey: ApiKey, key: "sk_scantor_…"}` (key shown once) |
| `DELETE /api/account/api-keys/{keyId}` | `deleteApiKey` | owner | no | – | 204 |
| `GET /api/account/notifications` | `getNotificationSettings` | owner | no | – | `NotificationSettings` |
| `PATCH /api/account/notifications` | `updateNotificationSettings` | owner | no | `{ntfy?: {enabled?, topic?, token?, triggers?}}`: `topic` 1–64 of `A-Za-z0-9_-` or null, `token` 1–256 printable ASCII without spaces or null (removes it), `triggers` unique; omitted fields keep their value | `NotificationSettings`; 400 `validationFailed` at `ntfy.topic` when enabling without a topic and at `ntfy.triggers` for an admin-only trigger (`nodeAvailability`, `optOutRequested`) of a caller without admin power |
| `POST /api/account/notifications/test` | `testNotification` | owner | no | – | `{delivered, status, message}` (the ntfy server's answer, also recorded as `lastDelivery`); 409 `invalidState` when `SCANTOR_NTFY_URL` is empty or no topic is saved; 429 `tooManyRequests` (`details.retryAfterMs`) within 10 s of the caller's last test |

Push notifications ([architecture](architecture.md) §11.6): each user publishes to a topic of the one ntfy server
the operator configured (`SCANTOR_NTFY_URL`), never to a URL from a request ([security](security.md) NTF-1).
Triggers name event families of [data model](data-model.md) §4.11:

| Trigger | Events | Recipients |
|---|---|---|
| `scanFinished` | `scan.stateChanged` to `completed`, `failed` or `cancelled` (not a cancel with reason `user`) | the users of the scan's space |
| `scanPaused` | `scan.stateChanged` to `paused` with a reason other than `user` | the users of the scan's space |
| `scanProblem` | `scan.conditionRaised` with level `error`, except `schedulingFailed` and `breakerTripped`, which `scanFinished` and `scanPaused` report | the users of the scan's space |
| `revisionBuilt` | `revision.ready`, `revision.failed` | the users of the task's space |
| `scriptRunCompleted` | `scriptRun.completed` | the users of the script's space |
| `scriptRunFailed` | `scriptRun.failed` (build, script, timeout, crash or platform failure; never a cancel) | the users of the script's space |
| `nodeAvailability` | `node.offline`, `node.online` (no space) | subscribed admins only |
| `optOutRequested` | `optOut.requested` (no space; recorded at most once per 15 min, its message and data carry the number of pending requests only, never submitter text, targets or ids) | subscribed admins only |

The users of a space are the user of a personal space, or every current member of a group space (read fresh; a
group being deleted notifies nobody), each filtered by their own subscriptions; admins get group events only as
members. The space is the subject's current one (a scan, revision or script run that moved after the event notifies
its new space). Each delivery checks again that the recipient can still access the subject (admin power does not
count), so a member removed meanwhile gets nothing. The move events (`*.moved`, §5.4) belong to no trigger.

A message is one ntfy JSON publish to `<SCANTOR_NTFY_URL>/` with `{topic, title, message, priority, tags, click}`:
the title names the subject (`Scan "<name>" completed`, `Revision ready`, `Script run of "<name>" failed`,
`Node offline`, `Opt-out request`; prefixed with `<group>: ` for a subject of a group space), the message is the
event's message (a completed scan: `<n> succeeded, <n> failed.`; an opt-out request: `<n> opt-out requests wait for
review`), the priority follows the level (info 3, warning 4, error 5), the tags carry an emoji and `scantor`, and
`click` opens the scan, revision, script run or node page, or the pending opt-out requests
(`/admin/opt-outs?tab=requests`), under `SCANTOR_PUBLIC_URL`. The script-run triggers are not among the defaults of a user without saved settings. A stored
access token is sent as `Authorization: Bearer`.

### 4.4 `users` (admin)

All operations: scope admin, `x-admin-only: true`, MCP no.

| Operation | operationId | Request | Response |
|---|---|---|---|
| `GET /api/users` | `listUsers` | `?q, cursor, limit` | `Page<User>` |
| `POST /api/users` | `createUser` | `{email, name, password?, role? ("user"), canRunPrivileged? (false), maxWorkers?}` | 201 `User`; 409 `alreadyExists` |
| `GET /api/users/{userId}` | `getUser` | – | `User` |
| `PATCH /api/users/{userId}` | `updateUser` | `{name?, email?, role?, canRunPrivileged?, maxWorkers?}` | `User`; 400 `badRequest` when demoting yourself; 409 `invalidState` while the user is being deleted |
| `PUT /api/users/{userId}/password` | `setUserPassword` | `{password}` | 204; 400 for yourself; 409 `invalidState` while the user is being deleted |
| `POST /api/users/{userId}/ban` | `banUser` (`x-destructive`) | `{reason?, cancelScans? (false)}` | `User` (sessions revoked, API keys and OAuth tokens/consents deleted, editor stopped; every user-bound principal of the user is rejected from then on, but worker tokens of the user's running scans stay valid unless `cancelScans` cancels those scans; the active script runs of the personal space are cancelled always. Both act on the user's personal space only: group scans and runs the user started continue); 400 for yourself; 409 `invalidState` while the user is being deleted |
| `POST /api/users/{userId}/unban` | `unbanUser` | – | `User`; 409 `invalidState` while the user is being deleted |
| `DELETE /api/users/{userId}` | `deleteUser` | – | 202 `{job: JobRef}` (`userPurge`, created by the acting admin in the purged user's personal space, so `listJobs?userId=<user>` finds it): removes the user from every group, then purges the personal space; resources the user created in groups stay with their groups. The job waits (deferred, rechecked every 60 s) while a scan of another space that is not finished still runs on a revision of the user's personal task, until a member or an admin cancels it or it finishes; personal uploads that a live scan of another space references are kept in the deleted user's personal space, visible to admins only, until no live scan references them ([data model](data-model.md) §5); 400 for yourself |

"Being deleted" means a `userPurge` job for the user is active: the account is locked out and is neither
changed nor unbanned, nor added to a group (§4.23), until the job has removed it. The `canRunPrivileged` and
`maxWorkers` of `createUser` and `updateUser` are the policy of the user's personal space; a group space has its own
(§4.23).

### 4.5 `credentials`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/credentials` | `listCredentials` | owner | no | `?group, userId` (at most one) | `{items: Credential[]}` sorted by name: the credentials of **one** space (§1.3), the caller's personal space by default (admins too), a group of the caller (admins: any group), or with `userId` that user's personal space (admins; others only their own id, else 403 `adminRequired`); 404 for another group; 400 `validationFailed` for both selectors |
| `POST /api/credentials` | `createCredential` | owner | no | `{kind: "gitToken", name, host, username? ("x-access-token"), token, group?}` (`group`: the target space, §1.3) | 201 `Credential`; 409 `alreadyExists` (names are unique per space); 404 `group not found` |
| `PATCH /api/credentials/{credentialId}` | `updateCredential` | owner | no | `{name?, host?, username?, token?}`; an omitted `token` keeps the stored one, but a new `host` requires `token` (a token is bound to its host) | `Credential`; 400 `validationFailed` (issue path `token`) for a new host without a token; 404 when it moved meanwhile (the write is conditional on its space) |
| `DELETE /api/credentials/{credentialId}` | `deleteCredential` | owner | no | – | 204; 404 when it moved meanwhile |
| `POST /api/credentials/{credentialId}/move` | `moveCredential` (`x-destructive`) | owner | no | `{group: string \| null}` | 200 `Credential` in its new space (§5.4); 404 `group not found`; 409 `alreadyExists` (name taken in the target space); 409 `invalidState` while tasks outside the target space pull with it (`details.tasks`: a count) |

Any member uses, changes, moves and deletes the credentials of a group. A task uses only credentials of its own
space, at import and at pull (§4.8); the token is never re-encrypted by a move.

### 4.6 `tasks`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/tasks` | `listTasks` | owner | **yes** | `?q, language, cursor, limit, group, userId, mine` (space selectors, §1.3) | `Page<Task>` of every accessible space (tasks being deleted hidden) |
| `POST /api/tasks` | `createTask` | owner | **yes** | `{name, language, template? ("single"; a template name or "custom"), description?, group?}` — scaffolds the workspace of the target space (§1.3) | 201 `Task`; 409 `alreadyExists` (the name is taken in that space); 404 `group not found`; 400 `validationFailed` (unknown language/template, reserved name) |
| `GET /api/tasks/{task}` | `getTask` | owner | **yes** | – | `Task` (cached workspace status) |
| `DELETE /api/tasks/{task}` | `deleteTask` | owner | no | – | 202 `{job: JobRef}` (`taskDelete`: workspace folder, revisions, snapshots, task images, test runs); 409 `taskInUse` (`details.scanId` only when the caller can access the scan, which may lie in another space); 409 `invalidState` while the task is being moved. From the 202 on, no revision of the task resolves (also by id), so no scan can start on it |
| `POST /api/tasks/upload` | `uploadTask` | owner | no | body `application/gzip` (tar.gz of a task folder); `?publish (true), force (false), message?, wait?, group?` (the target space, resolved before the body is read) | 201 `{task: Task, revision: Revision\|null, created: boolean}`: the manifest name selects or creates the task in the target space; 404 `group not found`; 409 `workspaceDirty` (§5.3); 409 `alreadyExists` while a task of that name in the target space is being deleted (retry when the deletion finished); 409 `invalidState` while it is being moved, and for a new task while a task of that name is being moved out of the target space and its folder is still there, also with `force=true` ("a task named <n> is being moved out of this space; retry when the move finished"); 413 `payloadTooLarge`; 422 `manifestInvalid`, `invalidPath` |
| `POST /api/tasks/{task}/move` | `moveTask` (`x-destructive`) | owner | no | `{group: string \| null}` | 200 `Task` in its new space with its folder, revisions, test runs and bundles (§5.4); 404 `group not found`, or for a task being deleted; 409 `alreadyExists` (name taken in the target space, or a folder of that name in its workspace); 409 `invalidState` while the task is being moved (also for a target equal to its current space); 413 `payloadTooLarge` (the folder does not fit the target workspace); 422 `invalidPath` (a symlink or non-directory); 429 (helper slots); each of these leaves the task where it was. A 5xx (a helper timeout, lost helper output) leaves the move in progress: the task answers 409 `invalidState` until the server finishes it or rolls it back (§5.4) |
| `GET /api/tasks/{task}/workspace` | `getTaskWorkspace` | owner | no | – | `{packSha256, fileCount, bytes, dirty, latestRevisionPackSha256, lastSyncSha256, checkedAt}` (computed fresh by helper `snapshot --hash-only`; also refreshes `tasks.workspace`) |
| `GET /api/tasks/{task}/workspace/archive` | `downloadTaskWorkspace` | owner | no | – | `application/gzip` (deterministic pack of the workspace) |

`{task}` takes the forms of §1.4 (`team-a%2Fecho` for a group task). Every member of a group creates, edits, tests,
publishes, bundles, pulls, moves and deletes the group's tasks; the workspace routes act on the workspace of the
task's space (a group's is shared by its members).

### 4.7 `task-files`

Paths are relative to the task folder, `/`-separated, without `..`, absolute paths, NUL or backslashes, and
not empty (422 `invalidPath`, also for a `writeTaskFiles` key); only `listTaskFiles` takes `""` for the task root.

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/tasks/{task}/files` | `listTaskFiles` | owner | **yes** | `?path ("" = root), recursive (true), revision?` (read a revision snapshot instead of the workspace) | `{entries: [{path, type: "file"\|"dir"\|"symlink", size, mode}], truncated}` (≤ 5000 entries) |
| `GET /api/tasks/{task}/files/content` | `readTaskFile` | owner | **yes** | `?path, revision?` | `{path, size, sha256, encoding: "utf8"\|"base64", content, truncated}` (content ≤ 1 MiB) |
| `PUT /api/tasks/{task}/files` | `writeTaskFiles` | owner | **yes** | `{files: {"<path>": "<utf-8 text>" \| {"base64": "<data>"}}}` (≤ 200 files) | `{written: string[], workspace: {packSha256, dirty}}`; 409 `invalidState` while the task is being moved |
| `DELETE /api/tasks/{task}/files` | `deleteTaskFile` | owner | **yes** | `?path, recursive (false)` | `{deleted: string[], workspace: {packSha256, dirty}}`; 409 `invalidState` while the task is being moved |

With `revision`, the S3 snapshot is streamed into a `list --archive` / `read --archive` workspace helper
(no volume mounted); it is never parsed in the orchestrator process ([editor](editor.md) §9.9).

### 4.8 `git`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `POST /api/tasks/import-git` | `importGitTask` | owner | no | `{url (https), ref? ("HEAD"), path? ("."), credentialId?, select?: string[], group?}` (`group`: the target space, §1.3; `credentialId`: a credential of the target space, else 404) | 201 `{imported: Task[], candidates: [{path, name, language, exists}]}` (`exists`: in the target space) when something was imported; 200 with `imported: []` when several manifests exist and `select` is missing; 400 `badRequest` when `select` names a path without a candidate or two selected folders share a task name; 409 `alreadyExists`; 413 `payloadTooLarge` (a folder over the task caps); 422 `gitFailed`, `invalidPath` (a symlink, special file or path-rule violation in the folder; `details.path`), `manifestInvalid` |
| `POST /api/tasks/{task}/git/pull` | `pullGitTask` | owner | no | `{force? (false), credentialId?: uuid \| null}`: `credentialId` replaces the stored `source.git.credentialId` (a credential of the task's space, else 404; null pulls without one) and is stored once the pull succeeded | `{task: Task, previousCommit, commit, changed}` (sets `source.git.{commit, packSha256, pulledAt}` and `workspace.lastSyncSha256`; never publishes); 409 `gitDiverged`; 409 `invalidState` (task not from git; or, before git runs, `details.reason: "credentialNotInSpace"` when the stored credential exists in another space, after a move of the task or the credential: pass `credentialId`; a stored credential that no longer exists is skipped); 413 `payloadTooLarge`; 422 `gitFailed`, `invalidPath`, `manifestInvalid` |

### 4.9 `uploads`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `POST /api/uploads` | `createUpload` | owner | no | raw body (`text/plain` or `application/octet-stream`); `?name, kind ("list"), group` (the target space, §1.3, resolved before the body is read) | 201 `Upload` (200 with the existing upload when the same content already exists in the target space; the same content in another space is a separate upload); 404 `group not found` |
| `GET /api/uploads` | `listUploads` | owner | no | `?cursor, limit, group, userId` (at most one of `group` and `userId`) | `Page<Upload>` of **one** space (§1.3): the caller's personal space by default (admins too), a group of the caller (admins: any group), or with `userId` that user's personal space (admins; others only their own id, else 403 `adminRequired`); 404 for another group; 400 `validationFailed` for both selectors |
| `GET /api/uploads/{uploadId}` | `getUpload` | owner | no | – | `Upload` |
| `DELETE /api/uploads/{uploadId}` | `deleteUpload` | owner | no | – | 204 (any member deletes a group's upload); 409 `uploadInUse` while a scan in any state but `deleted` references it (`details: {scans, scanId?}`: the count, and one scan id only when the caller can access it); 404 when it moved meanwhile |
| `POST /api/uploads/{uploadId}/move` | `moveUpload` (`x-destructive`) | owner | no | `{group: string \| null}` | 200 `Upload` in its new space (§5.4); 404 `group not found`; 409 `alreadyExists` when the target space holds an upload with the same content (`details.uploadId`); 409 `uploadInUse` while scans (any state but `deleted`) or unfinished test runs outside the target space reference it (`details: {scans, testRuns}`, counts) |

Scans and test runs reference only uploads of their own space (§1.3). The workers of a scan load its uploads by id
(§8.1), so moving the scan does not cut them off; `restartScan` needs them in the scan's space again.

### 4.10 `revisions`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/tasks/{task}/revisions` | `listRevisions` | owner | no | `?state, cursor, limit` (sorted by number desc) | `Page<RevisionSummary>` |
| `POST /api/tasks/{task}/revisions` | `publishRevision` | owner | **yes** | `{message?}`; `?wait` | 201 `Revision`. The request snapshots the workspace synchronously into S3 and only then inserts the revision `queued` with its pack hash; the `revisionBuild` job builds that stored snapshot, never the live workspace ([architecture](architecture.md) §11.1 step 6). A `queued`/`building`/`ready` revision with the same pack hash is returned instead of building again. A task that moved into another space while it was snapshotted is snapshotted once more from its new space; 409 `invalidState` while the task is being moved ([tasks](tasks.md) §10) |
| `GET /api/tasks/{task}/revisions/{revision}` | `getRevision` | owner | **yes** | `?wait` | `Revision` |
| `GET /api/tasks/{task}/revisions/{revision}/logs` | `getRevisionBuildLog` | owner | no | `?afterLine (0), limit (1000, max 5000)` | `{lines: [{line, at, phase, type: "log"\|"error"\|"result", stream?, level?, text?, error?, result?}], nextLine, complete}`: one entry per task-pipeline event ([tasks](tasks.md) §9.8), `line` = event `seq` + 1; `stream` (`pipeline`\|`build`\|`stdout`\|`stderr`\|`check`), `level` (`info`\|`warning`, default `info`) and `text` only for `log`; `error` (BuildError) only for `error`; `result` (BuildResult) only for `result`, always the last line |
| `GET /api/tasks/{task}/revisions/{revision}/source` | `downloadRevisionSource` | owner | no | `?redirect (true)` | 302 to a presigned GET of the snapshot, or `{url, expiresAt}` |
| `POST /api/tasks/{task}/revisions/{revision}/bundle` | `createRevisionBundle` | owner | no | `?wait (0–120), rebuild (false)` | 201 a new `Bundle` (`queued`), or 200 the existing one: a `queued` or `running` bundle, and a `ready`, unexpired one built with this orchestrator's `scantorVersion` unless `rebuild=true`; a failed, expired or outdated bundle is replaced ([data model](data-model.md) §4.21). 409 `revisionNotReady` (`details {state, allowed}`), 409 `bundleUnsupported` (`details.reason: "privileged"`); 404 for a task being deleted or a revision of a space the caller cannot access |
| `GET /api/tasks/{task}/revisions/{revision}/bundle` | `getRevisionBundle` | owner | no | `?wait (0–120)` | `Bundle`; 404 `notFound` when the revision has no bundle or its `expiresAt` passed |

Revisions and bundles live in the task's space and follow it when it moves; `userId` records the publisher or the
requester. A revision build may run privileged code only while the task's space may (`canRunPrivileged` of the user
or the group, never the publisher's own flag); a build whose space no longer exists fails ([tasks](tasks.md)).

### 4.11 `test-runs`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `POST /api/tasks/{task}/test-runs` | `testTask` | owner | **yes** | `{taskConfig?, scanConfig?, analysisConfig?, limit? (5, 1–50), maxAttempts? (1, 1–5), timeoutMs? (per analysis; default from the manifest)}`; `?wait`. The whole test run is bounded by `SCANTOR_TEST_RUN_TIMEOUT`. With `analysisConfig`, `run` is called once and `schedule` is skipped. | 201 `TestRun` |
| `GET /api/tasks/{task}/test-runs` | `listTestRuns` | owner | no | `?cursor, limit` | `Page<TestRun>` without `analyses` |
| `GET /api/test-runs/{testRunId}` | `getTestRun` | owner | **yes** | `?wait, analyses (true)` | `TestRun` |
| `GET /api/test-runs/{testRunId}/stream` | `streamTestRun` | owner | no | – | `text/event-stream` with events `state` `{state}`, `log` `{seq\|null, stream: "stdout"\|"stderr"\|"build", text, at}`, `analysis` `TestRunAnalysis`, `error` `BuildError`, `end` `TestRun` (without `analyses`). The open stream counts as one of the caller's `SCANTOR_MAX_CONCURRENT_WAITS` waits (429 `tooManyRequests` before it starts, §1.9). While the client reads too slowly, `log` events are dropped and one `stderr` line `[N log lines dropped: …]` follows once it caught up; a client that stops reading is disconnected once 8 MiB are queued for it. The stream ends when the orchestrator begins to stop; clients then poll `getTestRun` |
| `POST /api/test-runs/{testRunId}/cancel` | `cancelTestRun` (`x-destructive`) | owner | no | – | `TestRun` |
| `GET /api/test-runs/{testRunId}/files/{fileId}` | `getTestRunFileDownload` | owner | no | `?redirect (false)` | `FileDownload` or 302 |
| `GET /api/test-runs/{testRunId}/files/{fileId}/content` | `readTestRunFile` | owner | **yes** | `?offset (0), length (98304, max 98304)` | `FileContent` (§4.15); 400 `validationFailed` (offset beyond the size); 404 (unknown, expired or incompletely stored file) |

A test run lives in its task's space: every member of that space reads, streams and cancels it, whoever started it
(`userId`). Uploads referenced by its configs must be uploads of the task's space (otherwise the run fails with the
config error `upload <id> not found`), its stored files count against that space's storage quota, and its container
is never privileged.

Test runs share the opt-out list: their container's network (`scantor-egress`) is covered by the built-in node's
opt-out table, and its connector processes get `SCANTOR_DISCLAIMER_URL` while the disclaimer page is published. With
`SCANTOR_OPT_OUT_ENFORCEMENT=strict` and a non-null `requiredRevision`, a test run waits before it starts until the
built-in node enforces that revision on `scantor-egress`, at most 120 s, and then fails with a `platform` error
("the opt-out list is not enforced on the built-in node"); the check repeats right before the container starts
([architecture](architecture.md) §11.11).

### 4.12 `catalog` (languages, templates, scaffolds, guides)

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/languages` | `listLanguages` | owner | no | – | `{items: [{language, title, base, baseImage, entry, extensions}]}` (from `schemas/languages.json`; the `script` object of a row is not listed) |
| `GET /api/templates` | `listTemplates` | owner | **yes** | – | `{items: [{name, title, description, scanConfigSchema, analysisConfigSchema, example: {scanConfig, analysisConfig}, resolves: boolean}]}` (from `schemas/templates/*.json`) |
| `GET /api/templates/{template}` | `getTemplate` | owner | no | – | one template |
| `POST /api/templates/{template}/estimate` | `estimateTemplate` | owner | no (`x-read-only`) | `{scanConfig}` | `{expectedTotal: int\|null, exact: boolean, confirmationRequired: boolean, tooLarge: boolean}`; 422 `configInvalid` with `details.issues` when the template schema or its semantic validation rejects the scan config (§5.1 step 10); uploads the scan config references must lie in one of the caller's spaces (404; admins: any space, as for `startScan`) |
| `GET /api/scaffolds` | `listScaffolds` | owner | no | – | `{items: [{language, templates: string[]}]}` (`templates` includes `"custom"`) |
| `GET /api/guides/authoring/{language}` | `getAuthoringGuide` | owner | **yes** | `?kind=task\|script` (default `task`) | `text/markdown`: `task` the embedded `docs/guide/authoring-<language>.md`; `script` the scripts guide of a language with script support (`script.guide` of its row in `schemas/languages.json`: `docs/guide/scripts.md` for Python), else 404 `notFound` |
| `GET /api/guides/{guide}` | `getGuide` | owner | no | – | `text/markdown` (`templates`, `manifest`, `errors-and-retries`, `cli`, `mcp`, `remote-nodes`, `scripts`, `bundles`, `exports`, `responsible-scanning`) |

### 4.13 `scans`

`StartScan` body:

| Field | Type | Meaning |
|---|---|---|
| `revision` | revision reference | required (§1.4; `team-a/echo@3` for a group task); a revision of a task in the caller's personal space or in one of the caller's groups (admins: any group, never another user's personal space) |
| `group` | string \| null, three-state | the scan's space: omitted = the space of the revision's task (a group task gives a group scan, a personal task a scan in the caller's personal space), `null` = the caller's personal space, a group id or name = that group (one of the caller's; admins: any group); 404 `group not found` otherwise |
| `name` | string ≤ 100 | optional label |
| `taskConfig`, `scanConfig` | object | validated with defaults against the revision schemas (422 `configInvalid`); referenced uploads must lie in the scan's space (404) |
| `settings` | partial `ScanSettings` without `privileged` | merged over the revision's `settingsDefaults` |
| `nodeAllocations` | `NodeAllocationInput[]` (≤ 64, one per node) | admins only (403 `adminRequired` for anyone else, before the revision is resolved; an empty list is accepted): the scan's node allocations and scan node limits, `{nodeId, workers? (1 … 100 000), maxWorkers? (0 … 100 000)}` with at least one value ([nodes](nodes.md) §12.9); checked against the merged settings and the revision at step 8 of §5.1 |
| `confirm` | boolean | required `true` when the estimate exceeds `SCANTOR_SCAN_CONFIRM_THRESHOLD` |

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/scans` | `listScans` | owner | **yes** | `?state (list), task, q (case-insensitive substring of the scan name, regex-escaped, ≤ 64), cursor, limit, group, userId, mine` (space selectors, §1.3; excludes `deleting`/`deleted` unless `state` names them). `task` (≤ 129): a task id, `<group>/<name>` (resolved to that task's id; 404 `task not found` for an unknown task or a group the caller cannot see) or a bare name (every task of that name in the listed spaces, deleted tasks included) | `Page<ScanSummary>` |
| `POST /api/scans` | `startScan` | owner | **yes** | `StartScan` | 201 `Scan` (`creating`; `userId` = the caller); 404 revision, group or upload; 409 `revisionNotReady`; 403 `privilegedNotAllowed` (the scan space's flag); 422 `configInvalid`, `confirmationRequired`, `scanTooLarge`; 503 `brokerAlarm` (order in §5.1) |
| `GET /api/scans/{scanId}` | `getScan` | owner | **yes** | `?wait` | `Scan` (tombstones are returned with `state: "deleted"` until purged) |
| `POST /api/scans/{scanId}/pause` | `pauseScan` | owner | **yes** | – | `Scan`; 409 `invalidState` |
| `POST /api/scans/{scanId}/resume` | `resumeScan` | owner | **yes** | – | `Scan`; 403 `privilegedNotAllowed`; 409 `invalidState`, `revisionUnavailable` |
| `POST /api/scans/{scanId}/scale` | `scaleScan` | owner | **yes** | `{workers?, processes?}` (at least one) | `Scan`; 400 `validationFailed` at `workers` below the sum of the scan's node allocations; 409 `invalidState` (allowed in `creating`, `running`, `paused`) |
| `PATCH /api/scans/{scanId}/node-allocations` | `updateScanNodeAllocations` (`x-destructive`) | admin | no | `{nodes?: NodeAllocationInput[] (≤ 64, one per node), workers?, replace?}`: `nodes` merge per node into the stored list (an omitted value keeps the stored one, `null` removes it, a node left without both values is removed), `replace: true` replaces the list (`{nodes: [], replace: true}` clears it); `workers` sets `settings.workers` in the same conditional write; at least one of `nodes` and `workers` | 200 `Scan` ([nodes](nodes.md) §12.9; event `scan.nodeAllocationsChanged`, and `scan.scaled` when `workers` changed; none for an unchanged result); 400 `validationFailed` with issues at `nodes.<i>.nodeId` ("node not found", a node selector, platform or Docker-in-Docker mismatch once the node reported its platform), `nodes.<i>.workers`/`maxWorkers` (an allocation above the limit), `workers` (below the allocations' sum or above `SCANTOR_MAX_WORKERS_PER_SCAN`) or `nodes` (more than 64 nodes, or a sum above the scan's workers without `workers`); 403 `adminRequired`; 404 scan; 409 `invalidState` outside `creating`, `running`, `paused`, or when the scan changed concurrently twice in a row. A node allocation keeps at least its runners on the node (floating runners may join them unless a scan node limit keeps them off). Runners above a lowered limit drain like a scale-in, and so do the floating runners beyond the floating budget (`workers` minus the allocations) when an allocation grows or moves; new runners fill the allocations. Lowering an allocation alone drains nothing: a scan node limit moves runners off a node |
| `POST /api/scans/{scanId}/cancel` | `cancelScan` (`x-destructive`) | owner | **yes** | – | `Scan` (`cancelled`); 409 `invalidState` |
| `POST /api/scans/{scanId}/retry-failed` | `retryFailedAnalyses` | owner | **yes** | – | 202 `{scan: Scan, job: JobRef}`: re-runs every `failed` or `lost` analysis that has a stored config in round R+1 (never `cancelled` ones; allowed in `running`, `completed`, `failed`, `cancelled` once `scheduling.state` is `done` or `failed` and no retry job is active, [architecture](architecture.md) §11.3); 403 `privilegedNotAllowed`; 409 `invalidState`, `nothingToRetry`, `revisionUnavailable` |
| `POST /api/scans/{scanId}/restart` | `restartScan` | owner | **yes** | `{name?, settings?: {workers?, processes?}}` | 201 `Scan` (the new clone, in the original's space, without the original's node allocations; `userId` = the restarter; the original's `scan.restarted` event records `data.by`); 404 `revision not found` when the restarter can no longer access the revision's task (its current space; admins pass) or it is gone, 404 for an upload no longer in the scan's space; 403 `privilegedNotAllowed`; 409 `revisionUnavailable`, `invalidState` (`deleting`/`deleted`) |
| `POST /api/scans/{scanId}/move` | `moveScan` (`x-destructive`) | owner | no | `{group: string \| null}` | 200 `Scan` in its new space (§5.4; allowed in every state but `deleting` and `deleted`); 404 `group not found`; 403 `privilegedNotAllowed` when an active (`creating`, `running`, `paused`) privileged scan moves into a space without `canRunPrivileged`; 409 `invalidState` for `deleting`/`deleted` (`details {state, allowed}`), while a script run that is not finished reads the scan (`details {state, scriptRuns}`, a count; counted before the scan's space changes and again after it, so a run inserted meanwhile rolls the move back), or on a concurrent change |
| `GET /api/scans/{scanId}/revision` | `getScanRevision` | owner | no | – | `Revision` the scan runs (pinned at start), read through the scan: everyone who can see the scan reads it, also when the task lives in another space or moved. For a revision outside the caller's spaces (admins: never) `groupId`, `group` and `ownerId` are null and `ref` is not qualified, so the response names no group or personal space the caller cannot access; 404 for an unknown scan or a deleted revision |
| `DELETE /api/scans/{scanId}` | `deleteScan` | owner | **yes** | – | 202 `{scan: Scan, job: JobRef}` (the job first cancels the active script runs that read the scan); 409 `invalidState` (not terminal) |
| `GET /api/scans/{scanId}/inflight` | `listInflightAnalyses` | owner | no | – | `{items: [{analysisId, seq, round, attempt, startedAt, workerId, nodeId, progress}], updatedAt}` (in-memory from state polls) |
| `GET /api/scans/{scanId}/conditions` | `listScanConditions` | owner | no | – | `{items: Condition[]}` |
| `GET /api/scans/{scanId}/events` | `listScanEvents` | owner | no | `?type, cursor, limit` | `Page<Event>` |
| `GET /api/scans/{scanId}/workers` | `listScanWorkers` | owner | no | `?state (list), cursor, limit` | `Page<Worker>` |
| `GET /api/scans/{scanId}/workers/{workerId}/logs` | `getWorkerLogs` | owner | no | `?wait (≤ 30), tailBytes (65536, max 262144)` — requests a fresh tail from the node | `{text, collectedAt, requestedAt, pending, truncated}` |

A scan's space decides its policy: `canRunPrivileged` for start, restart, resume and retry-failed, the worker cap
(`maxWorkers` of the user or the group; workers over it stay `pending` with reason `userMaxWorkers` or
`groupMaxWorkers`, [data model](data-model.md) §4.5.4; the workers of a space that no longer exists stay pending
too) and the storage quota of its files. The jobs of `retryFailedAnalyses`, `deleteScan` and `exportScan` are the
requester's and live in the scan's space, so every member follows the returned `JobRef`.

### 4.14 `analyses`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/scans/{scanId}/analyses` | `listAnalyses` | owner | no | `?status (list), afterSeq, limit (50, max 1000), fields (list of dot paths)` | `Page<Analysis>` sorted by `seq`; ends early at the 16 MiB page cap with `nextCursor` set (§1.8) |
| `GET /api/analyses/{analysisId}` | `getAnalysis` | owner | **yes** | – | `Analysis` |
| `POST /api/scans/{scanId}/analyses/query` | `queryAnalyses` | owner | **yes** (`x-read-only`) | `{filter: object, projection?: object, sort?: object, limit? (20, max 1000), afterSeq?: int}` | `{items: object[], nextCursor}` (`nextCursor` null when `sort` is given) |
| `POST /api/scans/{scanId}/analyses/aggregate` | `aggregateAnalyses` | owner | **yes** (`x-read-only`) | `{pipeline: object[], limit? (≤ SCANTOR_QUERY_MAX_DOCS)}` | `{items: object[], truncated: boolean}` |

Query rules are in §5.2.

### 4.15 `exports` and `files`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/scans/{scanId}/export` | `exportScanInline` | owner | no | `?format (jsonl\|csv), status, filter (URL-encoded JSON), fields, afterSeq` | streamed `application/x-ndjson` or `text/csv` sorted by seq; 409 `exportTooLarge`; `format=parquet` is 400 `validationFailed` (parquet exists only as a background export) |
| `POST /api/scans/{scanId}/exports` | `exportScan` | owner | **yes** | `{format: "jsonl"\|"csv"\|"parquet", filter?, fields?, afterSeq?}`; `?wait` | 201 `Export` (jsonl and csv: `download` set when `ready`; parquet: `parquet` summary); 400 `validationFailed` at `fields` for parquet with `fields`; 409 `exportLimitReached` (`details.limit`) |
| `GET /api/exports` | `listExports` | owner | no | `?scanId, cursor, limit, group, userId, mine` (space selectors, §1.3) | `Page<Export>` of every accessible space |
| `GET /api/exports/{exportId}` | `getExport` | owner | **yes** | `?wait` | `Export` (a ready parquet export carries `parquet.manifest` instead of `download`) |
| `DELETE /api/exports/{exportId}` | `deleteExport` | owner | no | – | 204; deletes the object or, for parquet, the whole prefix, and the export's links stop working |
| `GET /api/exports/{exportId}/links` | `getExportLinks` | owner | no | – | `ExportLinks` of the caller for a ready, unexpired parquet export (issuance logged with the user and whether the caller had admin power, which the token records); 409 `invalidState` (`details {format, state}`) for another format, state or an expired export |
| `DELETE /api/exports/{exportId}/links` | `revokeExportLinks` | owner | no | – | 204: increments the export's link epoch, so every export link issued before answers 410 at its next request; allowed while `queued`, `running` or `ready`; 409 `invalidState` (`details {format, state}`) for another format or a `failed` export |
| `GET /api/analyses/{analysisId}/files/{fileId}` | `getFileDownload` | owner | no | `?redirect (false)` | `FileDownload` or 302 |
| `GET /api/analyses/{analysisId}/files/{fileId}/content` | `readAnalysisFile` | owner | **yes** | `?offset (0), length (98304, max 98304)` | `FileContent`; 400 `validationFailed` (offset beyond the size); 404 |

Exports: JSONL rows are whole analysis documents (or the `fields` projection), masked. CSV columns are
`fields` (default `id, seq, status, attempt, round, error.type, error.message, timings.durationMs, config,
result`); nested values are JSON-encoded; any cell starting with `=`, `+`, `-`, `@`, tab or CR is prefixed
with `'`. Download URLs are presigned GETs of `SCANTOR_S3_PUBLIC_URL` valid for 10 minutes with
`Content-Disposition: attachment`. File downloads follow [architecture](architecture.md) §11.5. Presigned URLs
point at `SCANTOR_S3_PUBLIC_URL` on both origins, which a client that came through the tunnel usually cannot reach:
the UI disables them there (`features.downloads`, §4.1), while uploads through `/api/uploads` and the inline reads
below work on both origins.

Parquet exports (`format: "parquet"`, [architecture](architecture.md) §11.12) exist only as background exports:
`exportScanInline` keeps `jsonl` and `csv`. They write typed Parquet tables of the analyses and of their files
(masked, without `userId`), an export manifest, `SHA256SUMS` and download lists, and link the scan's files instead of
copying them ([data model](data-model.md) §4.14). `fields` is refused for them (400 `validationFailed`, issue at
`fields`: "fields applies to jsonl and csv exports"). A scan holds at most `SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN`
queued, running or ready parquet exports; one more is 409 `exportLimitReached` with `details.limit` ("this scan already
has <limit> queued, running or ready parquet exports; delete one to start another"), checked after the filter, and
deleting one frees its place (count, then insert: concurrent creates may exceed the cap by one). Their job may run for
hours, part by part, and resumes after a restart; the representation reports the progress (§2). Their download links
come only from `getExportLinks` (web UI "Download links", `scantor exports links` and `scantor exports download`),
never from `getExport`, `listExports` or MCP: an export link is a bearer credential bound to the caller, which works
until the export expires, its links are revoked (`revokeExportLinks`) or the caller can no longer read the scan, and it
always names `SCANTOR_PUBLIC_URL`, also when it was fetched through the tunnel, where `/dl` itself is refused (§9).
Neither link operation is an MCP tool (`x-mcp: false`), so bearer credentials stay out of agent transcripts;
agents read `jsonl` exports or `parquet.manifest`. `deleteExport` deletes a parquet export's whole prefix, and its links
answer 410 from then on: the deleting process drops its cached `/dl` decisions of the export at once, and a positive
decision another process cached for up to 5 s only yields presigned URLs to deleted objects, which S3 answers 404.

Inline file reads (`readAnalysisFile`, `readTestRunFile`, one shared service
`server/services/files/content.ts`) return one byte range of a stored file as `FileContent` JSON, for clients
that cannot fetch a presigned URL (MCP agents, [mcp](mcp.md) §4.4):

- The file is looked up by `fileId` in the accessible analysis's or test run's `files[]`; the S3 key always comes from
  that stored FileRef. A FileRef without a stored object is 404, and so is an object that no longer exists or
  is shorter than the FileRef's `size` (a range read that returns fewer bytes than requested).
- `offset` (default 0, at most `size`) and `length` (1–98304, default 98304) select the range, read with an S3
  `Range` GET. `offset` beyond `size` is 400 `validationFailed` (`details.issues` at `offset`); `offset` equal to
  `size` (and an empty file) returns an empty page.
- `encoding` is `utf8` when the range is valid UTF-8 without NUL bytes, otherwise `base64`: the rule of the
  workspace helper's `read` ([editor](editor.md) §9.4), applied to the range instead of the whole file. A
  character cut by the end of a range that does not end the file is left for the next page, and a text page is
  shortened on a character boundary until its JSON-escaped form is at most 192 KiB (control characters escape to
  six bytes), so `length` can be smaller than requested. A range shorter than its first character comes back as
  `base64`, so every read makes progress. Pages that start at `nextOffset` therefore start on a character
  boundary; a page that starts inside a character is `base64`.
- The response is always `application/json`, never the raw bytes, so no file content can render on a scantor
  origin ([security](security.md) DL-6).

### 4.16 `jobs`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/jobs` | `listJobs` | owner | no | `?kind, state, cursor, limit, group, userId, mine` (space selectors, §1.3) | `Page<Job>` (§2) of every accessible space |
| `GET /api/jobs/{jobId}` | `getJob` | owner | no | `?wait` | `Job` |

A job lives in its subject's space and is visible to every user of that space, whoever created it (`userId`); a
creator who left the group loses access. Jobs without a space (system jobs without a user's subject, among them
`optOutRefresh` and `optOutPreview`) are visible to admins only; a job the system creates for a subject (a `scanDelete` the reconciler re-creates) has no `userId` but
lives in the subject's space. A notification job lives in its recipient's personal space, the `userPurge` job in the
purged user's.

### 4.17 `nodes` (admin)

All operations: scope admin, `x-admin-only: true`.

| Operation | operationId | MCP | Request | Response |
|---|---|---|---|---|
| `GET /api/nodes` | `listNodes` | **yes** | `?state, pool, include` (`include=daemonConfig` adds `daemonConfig` to every item) | `{items: Node[]}` |
| `GET /api/nodes/overview` | `getNodeOverview` | no | – | `NodeOverview` (below); turns the live interval on |
| `POST /api/nodes` | `createNode` | no | `{name, pool? ("shared"), labels?, maxWorkers?}` (`maxWorkers`: the admin worker limit) | 201 `{node: Node, token: "snt_…", join: NodeJoin}`; 409 `alreadyExists`; 400 `validationFailed` for the name `builtin` (reserved for the built-in node) |
| `GET /api/nodes/{nodeId}` | `getNode` | no | – | `Node` with `daemonConfig` |
| `PATCH /api/nodes/{nodeId}` | `updateNode` | no | `{name?, pool?, labels?, maxWorkers?: int\|null, cordoned?}` (`maxWorkers`: the persistent admin worker limit; null removes it) | `Node` (without `daemonConfig`); 409 `alreadyExists` (name taken); 409 `builtInNode` when renaming the built-in node; 400 `validationFailed` for the reserved name `builtin` |
| `PATCH /api/nodes/{nodeId}/daemon-overrides` | `updateNodeDaemonOverrides` | **yes** | a JSON merge patch of the daemon overrides (below) | `Node` with `daemonConfig`; 409 `daemonOverridesUnavailable`; 409 `invalidState` (other writes changed the overrides 3 times in a row; `details.state`; try again); 400 `validationFailed` |
| `DELETE /api/nodes/{nodeId}/daemon-overrides` | `deleteNodeDaemonOverrides` | no | – | `Node` with `daemonConfig` (idempotent: removes every override of the current instance; needs no daemon configuration); 409 `invalidState` (changed concurrently 3 times in a row) |
| `DELETE /api/nodes/{nodeId}` | `deleteNode` | no | – | 204 (workers become `lost`; the node leaves the node allocations of every scan but `deleting` and `deleted` ones, terminal scans included, with a `scan.nodeAllocationsChanged` event each, [nodes](nodes.md) §12.9; its node metrics history and the usage of its workers are deleted, [data model](data-model.md) §4.25); 409 `builtInNode` |
| `POST /api/nodes/{nodeId}/token` | `rotateNodeToken` (`x-destructive`) | no | – | `{node, token, join}`; 409 `builtInNode` |
| `DELETE /api/nodes/{nodeId}/token` | `revokeNodeToken` | no | – | `Node` (`revoked`, without `daemonConfig`); 409 `builtInNode` |
| `GET /api/nodes/{nodeId}/join` | `getNodeJoin` | no | – | `NodeJoin` with the token replaced by `${SCANTOR_NODE_TOKEN}` |
| `GET /api/nodes/{nodeId}/workers` | `listNodeWorkers` | no | `?state (list), cursor, limit` | `Page<Worker>` (with `scan {id, name}`) of workers whose `nodeId` is this node; index `{nodeId: 1, state: 1}` |
| `GET /api/nodes/{nodeId}/events` | `listNodeEvents` | no | `?type, cursor, limit` | `Page<Event>` with this `nodeId`, newest first; index `{nodeId: 1, at: -1}` |
| `GET /api/nodes/{nodeId}/metrics` | `getNodeMetrics` | no | `?window` (`15m`, `1h`, `6h` or `24h`; default `1h`) | `{nodeId, window, stepMs, items: NodeMetricsPoint[]}` (below); 404 `notFound`; turns the live interval on |

`NodeJoin`: `{dockerRun: string, compose: string, env: {SCANTOR_URL, SCANTOR_NODE_TOKEN}}` where
`dockerRun` is `docker run -d --name scantor-node --restart unless-stopped -v
/var/run/docker.sock:/var/run/docker.sock -e SCANTOR_URL=<SCANTOR_PUBLIC_URL> -e SCANTOR_NODE_TOKEN=<token>
<SCANTOR_IMAGE_PREFIX>scantor:<image tag> node` (one line; image tag rule as for `cliImage`, §4.1; exact
strings in [nodes](nodes.md) §4).

**Node metrics** ([nodes](nodes.md) §6.13, §7.2). `getNodeMetrics` returns the node metrics history of one node
([data model](data-model.md) §4.25) over the window, oldest first. The window is cut into time steps of `stepMs`, the
window divided by 180 and rounded up to whole seconds (`15m` 5 s, `1h` 20 s, `6h` 2 min, `24h` 8 min); steps start at
multiples of `stepMs` since the epoch, and the window is the last 180 of them, the current one included. Each step
with samples is one `NodeMetricsPoint`, the average of its samples (one `$group` in MongoDB over the index
`{nodeId: 1, at: -1}`), so a window has at most 180 points whatever the status interval was; a step without samples
has none, and a node that never reported, or a master with `SCANTOR_NODE_METRICS_RETENTION` 0, has an empty list.
The history reaches back `SCANTOR_NODE_METRICS_RETENTION`.

`getNodeOverview` is the one read of the node canvas ([ui](ui.md) §5.15):

```ts
interface NodeOverview {
  generatedAt: IsoDate
  statusIntervalMs: number             // the status interval nodes are asked for now (the live interval after this read)
  master: {
    version: string
    health: Health                     // as GET /api/health returns it (§4.1)
    services: MasterService[] | null   // the compose services of the master's Docker engine, by name; null when unreadable
    builtInNodeId: string | null
  }
  nodes: NodeOverviewNode[]            // the built-in node first, then by name (as listNodes)
  pending: { workers: number, scans: { id, name: string | null, workers: number,
             reasons: Partial<Record<PendingReason, number>> }[] }   // most workers first
}
interface MasterService { name: string, state: string, health: string | null, cpuCores: number | null,
                          memoryBytes: number | null }
interface NodeOverviewNode {
  node: Node                           // with daemonConfig and metrics
  history: NodeMetricsPoint[]          // the last 15 minutes in steps of 10 s (at most 90 points)
  workers: { id, scanId, role, state, processes: {desired, assigned, running}, startedAt,
             metrics: WorkerMetrics | null }[]   // active workers, by scan id, role and creation; at most 200
  workersOmitted: number               // active workers beyond the 200
  scans: { id, name: string | null, state, workers: number, runners: number, schedulers: number,
           allocation: { workers: number | null, maxWorkers: number | null } | null }[]
}
interface WorkerMetrics { at: IsoDate, cpuCores?, memoryBytes?, memoryLimitBytes?, rxBytesPerSec?, txBytesPerSec?, pids? }
```

`master.services` lists the containers of the orchestrator's own compose project (the label
`com.docker.compose.project` of its container, found by its host name, which is its container id) through its Docker
socket: the compose service name, Docker's state (`completed` for a one-shot service such as `data-init` that
exited with code 0), the healthcheck's state (null without one), and CPU cores and memory
without the reclaimable page cache from one-shot stats (CPU null until a second sample of the container). The list is
cached for 10 s; it is null when the orchestrator runs outside compose or cannot read Docker within 5 s. A node's
`workers` come from the index `{nodeId: 1, state: 1}` (states `assigned` … `draining`); `metrics` is the usage its
daemon reported in the last `workerMetrics` of a status (§7.3), null when there is none or it is older than three
status intervals. A node's `scans` are the scans with an active worker on it and the active scans with a node
allocation or scan node limit for it (`allocation`; null without); `workers` is the scan's `settings.workers`,
`runners` and `schedulers` count its workers on the node in `assigned` … `backoff`. `pending` counts the workers of
active scans that wait for placement (`pending`, no node) per scan and pending reason ([nodes](nodes.md) §12.3).
Serving `getNodeOverview` or `getNodeMetrics` keeps the live interval on for 60 s ([nodes](nodes.md) §7.2); it
changes nothing stored. The worker metrics and the live interval are state of the `api` process
([architecture](architecture.md) §14).

**Daemon overrides** ([nodes](nodes.md) §6.12). `updateNodeDaemonOverrides` takes `{maxWorkers?, pidsLimit?,
shmSizeBytes?, nofile?, workerLogMaxSizeBytes?, workerLogMaxFiles?, imageRetentionMs?, pullTimeoutMs?, logLevel?,
dns?: {mode?, upstreams?, rootServers?, localDomains?, cacheSizeBytes?, maxLookups?, upstreamQps?,
authoritativeQps?} | null}`, a JSON merge patch (RFC 7396): every member is nullable, and `null` removes that
override (`dns: null` every `dns.*` override); unknown members are rejected, and at least one member is required.
The bounds are those of `schemas/daemon-overrides.json` (for example `maxWorkers` 1–100000, `logLevel`
`debug`/`info`/`warn`/`error`, `dns.mode` `recursive`/`iterative`/`disabled`), and local domains are domain names.
Upstream entries are an IPv4 address in dotted form (no leading zeros) or `ip:port`, an IPv6 address (at most one
`::`, a dotted IPv4 tail allowed; without brackets it has no port) or `[v6]:port`, or `host`; root servers the same
without `host`. Ports are 1–65535 without leading zeros, and entries are trimmed. Each refused entry is a 400 issue
at `dns.upstreams.<i>` or `dns.rootServers.<i>`: `must be an IP address, ip:port or [v6]:port` (upstreams: `…,
[v6]:port or host`) when malformed, `zoned addresses are not supported` for a `%` zone, `must be a unicast address
(not unspecified or multicast)` for `0.0.0.0`, `::`, `::ffff:0.0.0.0`, `224.0.0.0/4` or `ff00::/8`, `IPv6 link-local
addresses are not supported` for `fe80::/10`, and `private and special-purpose servers can only be configured in the
node environment (SCANTOR_NODE_DNS_*)` for an address in the node resolver's always-refused ranges (checked after
unmapping an IPv4-mapped address: `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`,
`192.0.0.0/24`, `192.168/16`, `198.18/15`, `224/4`, `240/4`, `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`,
`ff00::/8`, `64:ff9b::/96`, `64:ff9b:1::/48`; [nodes](nodes.md) §6.12.2). The daemon also refuses a server inside
its `SCANTOR_NODE_EGRESS_DENY` and reports it in `daemonConfig.rejected`. The merged result is validated again.
The route needs a daemon instance of the node that reported a valid daemon configuration, and keys inside that
daemon's `overrides` allow-list (409 `daemonOverridesUnavailable`, §1.7, with `details.reason`). It writes the
overrides for the current instance with `rev + 1`, conditional on the overrides as read; after 3 lost races it
answers 409 `invalidState` (`details.state`). Then it wakes the node's assignments long-poll and records the event
`node.daemonOverridesChanged` (`{by, keys, cleared: false}`). The daemon applies
them with its next assignments response and reports the result: `daemonConfig.pending` is true until then, and
keys the daemon refused appear in `daemonConfig.rejected`. `deleteNodeDaemonOverrides` removes every override of
the current instance (the event has `cleared: true` when there were any) with the same conditional write; it needs
no daemon configuration. A daemon restart (a hello with a new instance) clears the overrides as well (event
`node.daemonOverridesCleared`).

### 4.18 `metrics`, `editor`, `tools`

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/metrics` | `getMetrics` | admin | no | – | `text/plain; version=0.0.4` (Prometheus) |
| `POST /api/editor/session` | `createEditorSession` | owner (session or `default` API key) | no | `{open?: string, openScript?: string, group?: string}`: a task or a script that selects the folder to open, by name: a bare name (≤ 64) in the caller's personal space, or `<group>/<name>` (≤ 129; the group's name) or a bare name plus `group` (a group id or name) in a group the caller is a member of. Lookups go by membership only, never by id and never with admin power. `open` with `openScript`, `group` without either, and `group` with a qualified name are 400; absent = the workspace root | 201 `{url: "<SCANTOR_EDITOR_URL>/_auth?code=sec_…", expiresAt (60 s), editor: {state: "starting"\|"running", startedAt, lastActivityAt}}`; starts the editor in the background if needed (the response does not wait for readiness); the folder opens at `/home/coder/workspace/<task>` or `…/.scripts/<script>`, for a group at `/home/coder/groups/<group>/<task>` (§9); 403 `forbidden` for the `editor` API key; 404 unknown task, script or group (also a group the caller, even an admin, is not a member of, or one being deleted); 409 `invalidState` when the editor is still `stopping` after the request waited up to 15 s, or when the starting or running editor does not mount the group because the caller joined it after the start (`details: {state, restartRequired: true, group: {id, name}}`: restart the editor); 429 `tooManyRequests` (`details.limit`) when `SCANTOR_EDITOR_MAX_RUNNING` editors are starting or running |
| `GET /api/editor` | `getEditor` | owner | no | – | `{state, startedAt, lastActivityAt, idleTimeoutMs, error: string \| null, groups: GroupRef[], restartRequired: boolean}`; `error` is `editors.error`, the message of the last failed start (cleared when a new start begins, [data model](data-model.md) §4.15); `groups` = the groups whose workspaces the starting or running editor mounts at `/home/coder/groups/<name>` (read at its start; empty while stopped or before the start recorded them); `restartRequired` = that set differs from the caller's current memberships (a group was added; leaving a group or its deletion stops the editor instead) |
| `DELETE /api/editor` | `stopEditor` | owner | no | – | 204 (container removed, editor API key deleted) |
| `GET /api/tools/session` | `createToolsSession` | admin (`x-session-only`) | no | `?target=rabbitmq\|mongo-express\|rustfs\|traefik` | 302 to the tool URL with `Set-Cookie: scantor_tools=…; Domain=<SCANTOR_DOMAIN>; Path=/; Secure; HttpOnly; SameSite=Lax` (8 h); 404 `notFound` when `SCANTOR_DOMAIN` is empty (no Traefik) |
| `GET /api/tools/forward-auth` | `toolsForwardAuth` | tools | no | Traefik forwardAuth headers (`X-Forwarded-Host`, `X-Forwarded-Uri`, `X-Forwarded-Method`) and the client's `Accept` | 200 with `X-Scantor-User: <userId>`. When `X-Forwarded-Host` is not one of the tool hosts `traefik.`, `rabbitmq.`, `mongo-express.`, `rustfs.<SCANTOR_DOMAIN>`: always 401 with a short `text/plain` body. When the cookie is missing, invalid, expired or not an admin's: a browser request (`Accept` contains `text/html`) gets 302 to `<SCANTOR_PUBLIC_URL>/api/tools/session?target=<target of X-Forwarded-Host>`, which mints a fresh cookie for admins; any other request gets 401 with a short `text/plain` body ([auth](auth.md) §11); this route never uses the §1.7 envelope |

Through the tunnel every `/api/editor` and `/api/tools` operation is 404 `notFound` ([auth](auth.md) §4.5): the
editor origin and the admin tools are served only beside the public URL. `getMetrics` stays reachable for admins.

### 4.19 `scripts`

`{script}` takes the forms of §1.4: a script id (any accessible space), a script name of the caller's **personal**
space (admins too) or `<group>/<name>` for a script of one of the caller's groups (`team-a%2Fcsp-report`); a script
being deleted is 404. Script names follow the task-name rules, including the reserved names, and are unique per
space. Every member of a group edits, runs, moves and deletes the group's scripts. While a script is being moved,
`uploadScript` (for that script), `writeScriptFiles`, `deleteScriptFile`, `deleteScript`, `moveScript`,
`startScriptRun` and `restartScriptRun` answer 409 `invalidState`; reads keep working. Scripts are described in
[scripts](scripts.md).

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/scripts` | `listScripts` | owner | **yes** | `?q (substring of name or description, ≤ 64), cursor, limit, group, userId, mine` (space selectors, §1.3) | `Page<Script>` of every accessible space, without `recentRuns` (scripts being deleted hidden, scripts being moved listed) |
| `POST /api/scripts` | `createScript` | owner | **yes** | `{name, description? (≤ 1024), group?}` — scaffolds `.scripts/<name>/` in the workspace of the target space (§1.3) from the language's script scaffold (the first `languages.json` row with a `script` object); the document is removed again when the helper fails | 201 `Script`; 409 `alreadyExists` (the name is taken in that space, or a folder `.scripts/<name>` exists there); 404 `group not found`; 400 `validationFailed` (reserved name) |
| `POST /api/scripts/upload` | `uploadScript` | owner | no | body `application/gzip` (tar.gz of a script folder, streamed, cap `SCANTOR_TASK_MAX_PACK_BYTES`); `?force (false), group?` (the target space, resolved before the body is read) | 201 `UploadScriptResult` `{script, created}`: helper `extract --kind script` validates `scantor-script.yaml`, the manifest name finds or creates the script in the target space (`source.kind: upload`), the manifest sets `language` and `description`; 404 `group not found`; 409 `workspaceDirty` (§5.3); 409 `alreadyExists` while a script of that name in the target space is being deleted; 409 `invalidState` while it is being moved, and for a new script while a script of that name is being moved out of the target space and its folder is still there, also with `force=true`; 413; 415 for another content type; 422 `manifestInvalid`, `invalidPath` |
| `GET /api/scripts/{script}` | `getScript` | owner | **yes** | – | `Script` with `recentRuns` |
| `DELETE /api/scripts/{script}` | `deleteScript` | owner | no | – | 202 `{job: JobRef}` (`scriptDelete`: cancels the active runs, then deletes the runs' data, the script's images, the folder and the document, [scripts](scripts.md) §6.9). From the 202 on, the script is invisible (lookups, starts, restarts, the editor); the job is the requester's, in the script's space; 409 `invalidState` while the script is being moved |
| `POST /api/scripts/{script}/move` | `moveScript` (`x-destructive`) | owner | no | `{group: string \| null}` | 200 `Script` in its new space, with `recentRuns` (§5.4; its folder and all its runs follow); 404 `group not found`; 409 `alreadyExists` (a script or a folder `.scripts/<name>` of that name in the target space); 409 `invalidState` while a run of the script is active or still has an active job (`details.activeRuns`), or while the script is being moved (`details {state: "moving", allowed: ["idle"]}`); 413 `payloadTooLarge` (the target workspace is full); 422 `invalidPath`; 429 `tooManyRequests` (helper slots); each of these leaves the script where it was. A 5xx leaves the move in progress: the script answers 409 `invalidState` until the server finishes it or rolls it back (§5.4) |
| `GET /api/scripts/{script}/workspace/archive` | `downloadScriptWorkspace` | owner | no | – | `application/gzip` (deterministic pack of the folder) |

### 4.20 `script-files`

Paths follow the rules of §4.7, relative to the script folder in the workspace of the script's space; writes and
deletes answer 409 `invalidState` while the script is being moved.

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/scripts/{script}/files` | `listScriptFiles` | owner | **yes** | `?path ("" = root), recursive (true)` | `{entries: [{path, type, size, mode}], truncated}` |
| `GET /api/scripts/{script}/files/content` | `readScriptFile` | owner | **yes** | `?path` | `{path, size, sha256, encoding, content, truncated}` (content ≤ 1 MiB) |
| `PUT /api/scripts/{script}/files` | `writeScriptFiles` | owner | **yes** | `{files: {"<path>": "<utf-8 text>" \| {"base64": "<data>"}}}` (≤ 200 files) | `{written: string[], workspace: {packSha256}}` |
| `DELETE /api/scripts/{script}/files` | `deleteScriptFile` | owner | **yes** | `?path, recursive (false)` | `{deleted: string[], workspace: {packSha256}}` |

### 4.21 `script-runs`

Script runs live in the script's space (§1.3) and follow it when it moves: every member of that space reads, cancels
and restarts them, whoever started them (`userId`). A run binds only live scans of the script's space, which any
member may have created, never scans of another space (no admin bypass). The start checks are in
[scripts](scripts.md) §5; the `ScriptRun` representation is in §2. Single-run responses carry `logTail` (the last
≤ 50 lines and ≤ 16 KiB); list items do not.

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `POST /api/scripts/{script}/runs` | `startScriptRun` | owner | **yes** | `StartScriptRun` (§2): `{scans: uuid[1..20], config? ({}), secrets?: {NAME: value} (≤ 32, names `^[A-Z][A-Z0-9_]{0,63}$`, values ≤ 8 KiB), settings?: {timeoutMs? (≥ 1000), resources?: {cpus?, memoryMiB? (≥ 256)}, limit? (≥ 1)}, confirm?}`; `?wait` | 201 `ScriptRun` (`queued`); 400 `validationFailed` (body, or settings above `SCANTOR_SCRIPT_RUN_TIMEOUT`, `SCANTOR_SCRIPT_RUN_MAX_CPUS`, `SCANTOR_SCRIPT_RUN_MAX_MEMORY`); 404 (script, or a scan that is not a live scan of the script's space; also when a scan left the script's space or began to be deleted while the run was created, which cancels the new run: `a scan of the run was moved or deleted`); 409 `invalidState` while the script is being moved (a move that begins while the run is created cancels the new run: `the script was moved`); 413 `payloadTooLarge` (config above `SCANTOR_MAX_SCAN_CONFIG_BYTES`); 422 `configInvalid` (against `describe.configSchema` when it matches the snapshot), `confirmationRequired` (MCP without `settings.limit` and `confirm`); 429 (waits) |
| `GET /api/scripts/{script}/runs` | `listScriptRuns` | owner | no | `?cursor, limit` | `Page<ScriptRun>` newest first, without `logTail` |
| `GET /api/script-runs/{scriptRunId}` | `getScriptRun` | owner | **yes** | `?wait` | `ScriptRun` |
| `POST /api/script-runs/{scriptRunId}/cancel` | `cancelScriptRun` (`x-destructive`) | owner | **yes** | – | `ScriptRun` (`cancelled`; a cancelled run is returned unchanged); 409 `invalidState` for `completed` or `failed`. The run's job stops the container (`docker stop -t 60`) and removes it; stored outputs stay. A running run is reported `cancelled` at once while its container still stops (the script stores open outputs as `.partial` and its checkpoint), and `exitCode` follows once it stopped; `getScriptRun?wait` settles then ([scripts](scripts.md) §6.7) |
| `POST /api/script-runs/{scriptRunId}/restart` | `restartScriptRun` | owner | **yes** | `RestartScriptRun` (§2): `{resume? (false), config?, secrets?: {NAME: value} (bounds of `startScriptRun`; replace the original's), settings? (overrides; limit may be null), confirm?}`; `?wait` | 201 `ScriptRun`: a new run of the script's **current** folder with the original's scans, config, secrets and settings, started by the caller; the original's secrets are reused only when the caller started the original, anyone else (another member, an admin) must pass every secret name of the original in `secrets` again: 400 `validationFailed` with one issue per missing name (path `secrets.<NAME>`), nothing is created; `resume: true` hands the original's checkpoint and stored outputs to the new run; 409 `invalidState` (`resume` on an active run, or on a cancelled run whose container is still stopping after the request waited up to 30 s for it); 404 (script deleted or being deleted, or a scan no longer a live scan of the script's space); 409 `invalidState` while the script is being moved; the start errors above |
| `GET /api/script-runs/{scriptRunId}/logs` | `getScriptRunLogs` | owner | **yes** | `?afterLine (default: from the first retained line), limit (200, max 1000)` | `ScriptRunLogsPage` `{lines: [{line, at, stream: "build"\|"stdout"\|"stderr"\|"system", text}], firstLine, nextLine, complete}`; lines are numbered from 1; `complete` = the run is terminal, its job has ended (a cancelled run's job may still store the lines of the container's stop) and every line was returned, so clients poll until `complete`; a gap in the numbers is the retention ([scripts](scripts.md) §7) |
| `GET /api/script-runs/{scriptRunId}/outputs/{outputId}` | `getScriptRunOutputDownload` | owner | no | `?redirect (false)` | `FileDownload` (presigned public GET, 10 minutes, DL-1 rules) or 302; stored outputs only (404 otherwise) |
| `GET /api/script-runs/{scriptRunId}/outputs/{outputId}/content` | `readScriptRunOutput` | owner | **yes** | `?offset (0), length (98304, max 98304)` | `FileContent` (§4.15); 400 (offset beyond the size); 404 |
| `GET /api/script-runs/{scriptRunId}/source` | `getScriptRunSourceDownload` | owner | no | `?redirect (false)` | `{url, expiresAt}` (presigned public GET of `source.tar.gz`, `application/gzip` attachment, 10 minutes) or 302 |

### 4.22 `script-runtime` (scope `scriptRun`, MCP no)

The API of script-run containers, specified in [scripts](scripts.md) §9. Every request carries
`Authorization: Bearer ssr_<scriptRunId>.<mac>` and must come from a socket peer in the Docker network
`scantor-scripts` that is not a trusted proxy (403 `forbidden` otherwise, checked before the token; through the
tunnel every route is 404 `notFound` before that check, [auth](auth.md) §4.5). The run must be `running` and its
space may still run code: the user of a personal space exists and is not banned, the group of a group space exists
and is not being deleted (a banned or deleted starter does not stop a group run); 401 `unauthorized` otherwise, 503
when a lookup fails; there is no version check. Every scan and analysis is checked against the run's
`scanIds` and the run's space (`loadRunScan`, 404): a scan created by any member of the space is readable, a scan
moved out of it is 404 from then on. Output parts count against the storage quota of the run's space, and a resumed
run reads the checkpoint and outputs of the original run of the same script, whoever started it. Body caps: 1 MiB,
`finish` and `checkpoint` `max(1 MiB, SCANTOR_MAX_RESULT_BYTES) + 128 KiB`.

| Operation | operationId | Request | Response |
|---|---|---|---|
| `GET /api/script-runtime/bootstrap` | `scriptRuntimeBootstrap` | – | `{scriptRun: {id, scriptId, scriptName, config, secrets (decrypted here only), settings, cpus, startedAt, deadline}, scans: [{id, name, state, task, revision, createdAt, completedAt, maxSeq, counts, schemas, fileRefPaths, secretPaths}], resume, limits, s3Origin}` ([scripts](scripts.md) §9.7; `scans` = the run's scans in the run's space); 404 when a scan of the run was deleted or moved out of the run's space |
| `POST /api/script-runtime/scans/{scanId}/analyses` | `scriptRuntimeStreamAnalyses` (`x-read-only`) | `{status?, filter?, fields?: string[] \| "all", afterSeq? (≥ −1), untilSeq?, fileUrls? (true)}` | `application/x-ndjson`: `{analysis, urls?}` lines, `{checkpoint: {afterSeq}}` after every seq window and every 10 s, then one `{end: {afterSeq, count, limited}}` or `{error: {code, message, retryable}}` ([scripts](scripts.md) §9.8); 400; 404; 429 (more than 4 open reads of the run) |
| `POST /api/script-runtime/scans/{scanId}/aggregate` | `scriptRuntimeAggregate` (`x-read-only`) | the `aggregateAnalyses` body | `{items, truncated}` (§5.2 rules, on the run's read slots); 429; 504 |
| `GET /api/script-runtime/analyses/{analysisId}/files/{fileId}` | `scriptRuntimeFileUrl` | – | `{url, expiresAt, name, size, sha256, contentType}` (presigned internal GET, 1 h) |
| `POST /api/script-runtime/progress` | `scriptRuntimeProgress` | `{done, total?, message? (≤ 256)}` | `{state: "running"}` (written at most once per second) |
| `PUT /api/script-runtime/checkpoint` | `scriptRuntimeCheckpoint` | `{state}` | `{savedAt}` (written at most once per 10 s); 413 above 1 MiB of JSON |
| `POST /api/script-runtime/describe` | `scriptRuntimeDescribe` | `{configSchema, resultSchema}` (objects or null, ≤ 256 KiB each) | `{packSha256, at}` (stored as `scripts.describe`) |
| `POST /api/script-runtime/outputs` | `scriptRuntimeCreateOutput` | `{name, contentType?}` | 201 (new) / 200 (pending output of that name) `{output: {id, name, contentType}, partBytes}`; 400 (too many outputs); 409 `alreadyExists` |
| `POST /api/script-runtime/outputs/{outputId}/parts` | `scriptRuntimeCreateOutputPart` | `{partNumber (1–10000), size (1 B–5 GiB)}` | `{url, method: "PUT", headers, expiresAt}` (presigned internal UploadPart, Content-Length signed, `SCANTOR_UPLOAD_TIMEOUT`); 403 `quotaExceeded`; 409 `invalidState` (stored); 413 (above `SCANTOR_SCRIPT_RUN_MAX_OUTPUT_BYTES`) |
| `POST /api/script-runtime/outputs/{outputId}/complete` | `scriptRuntimeCompleteOutput` | `{parts: [{partNumber, etag}], sha256, name?}` | `{output: {id, name, size, sha256, contentType, createdAt}}` (idempotent; `name` renames, 409 when taken); 400 (S3 rejected the parts); 409 `invalidState` (upload gone) |
| `GET /api/script-runtime/outputs/{outputId}` | `scriptRuntimeOutputUrl` | – | `{url, expiresAt, name, size, sha256, contentType}` for a stored output of the run or of the run it resumes |
| `POST /api/script-runtime/finish` | `scriptRuntimeFinish` | exactly one of `{result}` or `{error: {type: "scriptError"\|"validation", message (≤ 16 KiB), stack? (≤ 64 KiB)}}` | `{received: "result"\|"error"}` (the last call wins; the job decides the final state from the exit code); 413 above `SCANTOR_MAX_RESULT_BYTES` |

### 4.23 `groups`

A group is an admin-managed set of users, its members, that share a group space (§1.3, [data model](data-model.md)
§4.22): its tasks, scripts, scans, uploads and credentials, and a group workspace that every member's editor mounts
at `/home/coder/groups/<name>` ([editor](editor.md) §6.5). There are no roles: members have identical access. `{group}` is
a group id or name (§1.4); the name follows the task-name rules, is unique and never changes. `canRunPrivileged` and
`maxWorkers` (0 = unlimited) are the policy of the group space, exactly as a user's are of a personal space: the
privileged checks of its scans and revision builds, and the cap on its active workers (workers over it wait with the
pending reason `groupMaxWorkers`); the storage quota applies per space as well.

| Operation | operationId | Scope | MCP | Request | Response |
|---|---|---|---|---|---|
| `GET /api/groups` | `listGroups` | owner | **yes** | `?q (a name prefix, 1–64 of a-z, 0-9, -), userId, cursor, limit` | `Page<GroupSummary>` newest first: the caller's live groups; admins get every group (also those being deleted, `deleting: true`) and with `userId` only the groups with that member; another user's `userId` without admin power is 403 `adminRequired` |
| `POST /api/groups` | `createGroup` | admin (`x-admin-only`) | no | `{name, description? (1–500 or null), memberIds? (≤ 500), canRunPrivileged? (false), maxWorkers? (0–100000; default `SCANTOR_USER_MAX_WORKERS` read at creation)}` | 201 `Group`; 409 `alreadyExists` (also while a group of that name is being deleted); 404 for an unknown member; 409 `invalidState` for a member being deleted (`details {state: "deleting", allowed: []}`) or one already in 100 groups (`details.limit`) |
| `GET /api/groups/{group}` | `getGroup` | owner | no | – | `Group` (`usage` for admins only); members and admins; a group being deleted only for admins (`deleting: true`), 404 for everyone else; else 404 |
| `PATCH /api/groups/{group}` | `updateGroup` | admin (`x-admin-only`) | no | `{description?, canRunPrivileged?, maxWorkers?}` (at least one; the name never changes) | `Group`; 404 (also for a group being deleted) |
| `DELETE /api/groups/{group}` | `deleteGroup` | admin (`x-admin-only`) | no | – | 202 `{job: JobRef}` (`groupDelete`); 409 `groupInUse` while the group space holds documents (`details: {tasks, scripts, scans, uploads, credentials}`, the counts of `Group.usage`: move or delete them first); 409 `invalidState` when concurrent requests marked and cleared the group three times in a row (try again) |
| `PUT /api/groups/{group}/members/{userId}` | `addGroupMember` | admin (`x-admin-only`) | no | – | `Group` (idempotent); 404 for an unknown user or group; 409 `invalidState` while the user is being deleted (`details {state: "deleting", allowed: []}`), when the group has 500 members or the user is in 100 groups (`details.limit`) |
| `DELETE /api/groups/{group}/members/{userId}` | `removeGroupMember` | admin (`x-admin-only`) | no | – | 204 (idempotent): the user loses access with the next request, and an editor of the user that mounts the group workspace stops at once; resources the user created in the group stay with it; 404 for an unknown group |

`deleteGroup` first counts the documents of the space: tasks and scripts (also while being deleted or moved out,
whose folders are still in the group workspace), scans until `deleted`, uploads and credentials. Any of them answers
409 `groupInUse` without touching the group, so a refused request never hides it, not even briefly. Otherwise it
marks the group as being deleted: from then on only admins see it (in `listGroups` and `getGroup` with `deleting:
true`, and in `deleteGroup`; it is 404 everywhere else, also for `updateGroup` and the member routes), and no
create, move, list selector or qualified name reaches it (a create or move that raced the mark rolls itself back
with 404). Then it counts again; a document that appeared meanwhile clears the mark and answers 409 `groupInUse`.
Otherwise the `groupDelete` job (follow it with `getJob`) checks the space once more, stops every member's editor that mounts the
group, purges the group workspace, deletes the finished jobs and the events of the space and finally the group; a
job that fails for good clears the mark, so the group reappears. Repeating the request for a group being deleted
answers with its active job, or, when the request that marked it ended before creating one, counts again and
creates the job (or answers 409 `groupInUse` and clears the mark).

A user is a member of at most 100 groups and a group has at most 500 members. Both limits hold against concurrent
adds too: an add (or a `createGroup`) that took a user past 100 groups, or raced the user's deletion, is undone, so
concurrent adds at the limit may all be refused. Adding a member never restarts a running editor
(`getEditor.restartRequired`, §4.18); removing a member and deleting the group stop the editors that mount the
group. `deleteUser` removes the user from every group before it purges the personal space (§4.4).

### 4.24 `disclaimer`

All operations: scope admin, `x-admin-only: true`. The disclaimer content of the master's one public page
([architecture](architecture.md) §11.11, [data model](data-model.md) §4.16); the page itself is served by the
disclaimer listener (§9), never by these routes.

| Operation | operationId | MCP | Request | Response |
|---|---|---|---|---|
| `GET /api/disclaimer` | `getDisclaimer` | **yes** | – | `Disclaimer` (§2), read fresh (never another process's cached copy, so its `revision` is current for a read-modify-write) |
| `PATCH /api/disclaimer` | `updateDisclaimer` (`x-destructive`) | **yes** | `{enabled?, format? ("markdown"\|"html"), title? (≤ 200), content? (≤ 128 KiB UTF-8), revision?}`, at least one of the first four | `Disclaimer`; 409 `invalidState` with `details.revision` (the current one) when `revision` is given and differs, or when a concurrent first save won; 400 `validationFailed` |
| `POST /api/disclaimer/preview` | `previewDisclaimer` (`x-read-only`) | no | `{format, title, content}` | `DisclaimerPreview` `{html}` |

`updateDisclaimer` merges: omitted fields keep their value, `revision` + 1, `updatedBy` = the admin. It writes
conditionally on the current revision, so a client that sends the `revision` it read never overwrites another
admin's save. Enabling with empty content or without `SCANTOR_DISCLAIMER_URL` is allowed (`published: false`). It
invalidates the orchestrator's caches of the state and the rendered page. The content may hold three placeholders:
`{{optOutForm}}` (the opt-out form; submissions are accepted only while it is present, the first occurrence renders),
`{{disclaimerUrl}}` and `{{visitorIp}}` (escaped); unknown `{{…}}` stay as written. `markdown` renders inside the
built-in layout with `title`; `html` is served as the complete document. Raw HTML is not sanitized, and scripts never
run (the page's CSP has no `script-src`). Its description tells agents to change the page only on the user's explicit
instruction.

`previewDisclaimer` renders unsaved content with the public renderer, `{{visitorIp}}` being the caller's client
address, `{{disclaimerUrl}}` the configured URL (`https://disclaimer.invalid` without one) and the form as on the live
page; the dashboard shows it in a sandboxed `iframe srcdoc` ([ui](ui.md) §13).

### 4.25 `opt-outs`

All operations: scope admin, `x-admin-only: true` (tag `opt-outs`, also for the opt-out request routes). The opt-out
list, the opt-out requests of the disclaimer page and the blocklist ([architecture](architecture.md) §11.11,
[data model](data-model.md) §4.23, §4.24). `{optOutRequestId}` and `{optOutId}` are uuids (anything else is 404);
`requestId` stays the HTTP request id (`X-Request-Id`).

| Operation | operationId | MCP | Request | Response |
|---|---|---|---|---|
| `GET /api/opt-out-requests` | `listOptOutRequests` | **yes** | `?state (pending\|approved\|rejected; absent = every state), q (1–253: a case-insensitive substring of a target value, the name or the email), clientBlock (a canonical IPv4 /24 or IPv6 /48), cursor, limit` | `Page<OptOutRequest>` newest first |
| `GET /api/opt-out-requests/{optOutRequestId}` | `getOptOutRequest` | **yes** | – | `OptOutRequest` |
| `POST /api/opt-out-requests/{optOutRequestId}/approve` | `approveOptOutRequest` (`x-destructive`) | **yes** | `{targets?: [{value, blockAddresses?}] (1–32), note? (≤ 1000), confirm?}` | `OptOutRequest` (approved, `optOutIds` set); 409 `invalidState` (`details {state, allowed: ["pending"]}`, also when decided concurrently); 422 `confirmationRequired` (`details {ipv4Addresses, ipv6Prefixes, asns}`); 400 `validationFailed` (below) |
| `POST /api/opt-out-requests/{optOutRequestId}/reject` | `rejectOptOutRequest` | **yes** | `{note? (≤ 1000)}` | `OptOutRequest` (rejected); 409 `invalidState` |
| `DELETE /api/opt-out-requests/{optOutRequestId}` | `deleteOptOutRequest` | no | – | 204 in any state; opt-outs it created stay (their `optOutRequestId` dangles, their `optOutRequestState` becomes null) |
| `DELETE /api/opt-out-requests` | `deleteOptOutRequests` | no | `?state=pending&clientBlock=<cidr>` (both required; `state` must be `pending`, `clientBlock` a canonical /24 or /48) | `{deleted}`: every pending request of that client block (a flood from one network) |
| `GET /api/opt-outs` | `listOptOuts` | **yes** | `?kind (ip\|cidr\|domain\|asn), q (1–253: a substring of the value or the note), cursor, limit` | `Page<OptOut>` newest first, without `resolution.prefixes` |
| `POST /api/opt-outs` | `createOptOut` (`x-destructive`) | **yes** | `{target, blockAddresses? (domains; ignored, stored true, for other kinds), note?, confirm?}` | 201 `OptOut`; 409 `alreadyExists` (`details.id` = the existing opt-out); 422 `confirmationRequired`; 400 `validationFailed` at `target` |
| `GET /api/opt-outs/{optOutId}` | `getOptOut` | no | – | `OptOut` with `resolution.prefixes` for an AS number |
| `PATCH /api/opt-outs/{optOutId}` | `updateOptOut` (`x-destructive`) | **yes** | `{blockAddresses?, note? (null clears)}`, at least one | `OptOut`; 400 at `blockAddresses` for a non-domain (`only domain opt-outs have blockAddresses`) and for the aggregate caps; never 422 |
| `DELETE /api/opt-outs/{optOutId}` | `deleteOptOut` | **yes** | – | 204 |
| `GET /api/opt-outs/blocklist` | `getOptOutBlocklist` | **yes** | `?prefixes (true adds the compiled lists)` | `OptOutBlocklist` |
| `POST /api/opt-outs/refresh` | `refreshOptOuts` | no | `{full?}` (default true: resolve every domain and AS number; false: only pending and failed ones) | 202 `{job: JobRef}` (`optOutRefresh`; an active job is returned as it is) |
| `POST /api/opt-outs/check` | `checkOptOut` (`x-read-only`) | **yes** | `{target}` | `OptOutCheck` |
| `GET /api/opt-outs/export` | `exportOptOuts` | no | `?format (json\|text; default json)` | an attachment `scantor-opt-outs-<YYYYMMDD>.json` (`OptOutExportFile`, indented) or `.txt` (`text/plain`: one canonical value per line, sorted by kind and value) |
| `POST /api/opt-outs/import` | `importOptOuts` (`x-destructive`) | no | `{optOuts: [{value, kind?, blockAddresses?, note? (null: none), createdAt?, updatedAt?}] (1–10 000), confirm?}` | `OptOutImportResult`; 400 `validationFailed` (at most 100 issues, `details.issueCount`; nothing written); 422 `confirmationRequired`; 413 above the import's body cap (§1.5) |

Static paths (`blocklist`, `refresh`, `check`, `export`, `import`) win over `{optOutId}`. Handlers check admin
power, then the path parameters (404), then load the document (404), then validate the body, so a malformed or unknown
id is 404 whatever the body.

**Targets** are parsed by the one parser every channel shares (`shared/utils/opt-out-targets.ts`): an IPv4 or IPv6
address (an IPv4-mapped one is unmapped; RFC 5952 output), a CIDR (masked; a /32 or /128 becomes an `ip`), a domain
(IDNA to lowercase A-labels, one trailing dot stripped; it covers its subdomains), or `AS<n>`; an `http(s)://` URL is
reduced to its host. Refused with a 400 issue whose message names the problem: private, local and other
special-purpose addresses (`OPT_OUT_REFUSED_RANGES`: the node resolver's always-refused ranges plus `::ffff:0:0/96`),
ranges broader than /8 (IPv4) or /16 (IPv6), zoned IPv6 addresses, `*.` wildcards, `localhost`, `local`, `invalid`,
`onion`, `arpa` and `internal` names and their subdomains, single labels, public suffixes (ICANN and private sections
of the Public Suffix List: `co.uk`, `github.io`), reserved and private AS numbers (0, 23456, 64512–65535,
4200000000–4294967295) and bare numbers without `AS`. Documentation ranges, documentation AS numbers and `.test` and
`.example` names are allowed.

**Coverage checks** (approve, create and import; update only the caps):
- a target that covers a host of this master (by name, or by address for an ip, a cidr, a domain with address
  blocking and an AS number through its preview) is 400 `covers a host of this master (<host>)` at the target's path;
- the aggregate caps of the compiled list plus the added ranges: at most 67 108 864 IPv4 addresses and at most 16 IPv6
  prefixes shorter than /32 (400; `confirm` does not help). An AS number adds the counts of its preview
  (`ipv4Addresses` and its short IPv6 prefixes after aggregation) on top of the merged ranges, so an overlap counts
  twice; an AS number that already is an opt-out adds nothing. IPv6 prefixes that only become shorter than /32 when
  merged with other opt-outs are left to the compile, which excludes domains or AS numbers for them (`excluded`);
- the prefix count is not checked: ip and cidr opt-outs beyond 100 000 compiled prefixes make the compile fail with
  `tooManyPrefixes` and keep the previous lists until opt-outs are removed (domains and AS numbers are excluded
  instead);
- a domain beyond the blocklist's domain caps (10 000 names, 262 144 bytes) is 400;
- without `confirm: true`, a selection that adds more than 65 536 IPv4 addresses, an IPv6 prefix shorter than /32 or
  any AS number is 422 `confirmationRequired` with `details {ipv4Addresses, ipv6Prefixes, asns}`: ask the user, then
  repeat with `confirm: true`. `updateOptOut` has no `confirm` and never answers 422, because the only coverage it
  can add is a domain's addresses (at most 64).

**`approveOptOutRequest`** selects the body's `targets` (each matched against the request's targets after
canonicalization: `not a target of this request` and `duplicate target` at `targets.<i>.value`) or all of them.
`blockAddresses` applies to domains: default true, false when the target's preview shows a CNAME chain that leaves
the domain. The order is crash-safe: it upserts one opt-out per selected target (an existing one is reused, a DNS-only
domain is upgraded when address blocking is requested, never downgraded), increments the blocklist's `entriesRev`,
creates the `optOutRefresh` job, and only then marks the request approved with one conditional update. When a
concurrent decision won, nothing is deleted: the opt-outs it wrote stay (a concurrent approval of the same target may
have reused them; the ones it inserted keep this request's `optOutRequestId`, so an admin finds and deletes what is
not wanted) and it answers 409 `invalidState`. Issue paths `targets.<i>.value` index the body's `targets`, or the
request's targets when the body has none.

**`createOptOut`**, **`updateOptOut`**, **`deleteOptOut`** change the list, increment the blocklist's `entriesRev` and
create an `optOutRefresh` job (`full: false`); the next compile delivers the change to the nodes. A 409
`alreadyExists` from `createOptOut` and every `updateOptOut` that names `blockAddresses` (also with the stored value)
do both again, so retrying a change whose increment failed gets it compiled; a note-only update changes nothing that
nodes enforce. A removal or a domain-only change never gates placement (§7.2). `refreshOptOuts` starts a full refresh
at once instead of waiting for the daily one.

**`exportOptOuts`** and **`importOptOuts`** move the list between masters, or back after a mistake. The JSON export
holds what an import needs: kind, value, `blockAddresses`, note and the two timestamps of every opt-out, without ids,
request links, admins or resolutions (the importing master resolves domains and AS numbers again; the requests hold a
submitter's personal data and expire). The text export is one canonical value per line for other tools; importing it
back loses the notes and makes every domain block its addresses. An import takes the `optOuts` of an export file as
they are, or raw targets (`{value}`), at most 10 000 entries (the list itself may hold more: `scantor opt-outs import`
sends a longer file in parts of 10 000, one import each, and stops at the first refused part, after the parts before
it were added), and is checked as a whole before anything is written:
- every `value` goes through the parser of every channel, and a given `kind` must be the kind it parses to (`kind`
  issue `does not match the kind of the value (<kind>)`); `createdAt` and `updatedAt` are accepted and ignored;
- entries with the same target merge (address blocking when any of them asks for it, the first note), so an item of
  the answer stands for the first of them;
- the coverage checks of approve and create run over all targets: a master host or a cap is 400 at
  `optOuts.<i>.value` (`<i>` the first entry of the target), and the targets that are new, or DNS-only domains that
  start blocking addresses, need `confirm: true` for a broad selection (422);
- any refusal is 400 `validationFailed` with at most 100 issues (`details.issueCount` counts all of them), and
  nothing is written.

It only adds, like an approval: a new target is inserted (`createdBy` = the importing admin, `blockAddresses` of a
domain default true, the entry's note), an existing opt-out at most starts blocking addresses or gets the note it
lacks (`updatedBy`, `updatedAt` set; `updated`), and nothing is weakened or deleted (`unchanged`), so importing an
export again changes nothing. A target that another writer inserts meanwhile is merged the same way. After the writes
it increments `entriesRev` and creates the `optOutRefresh` job once, also when nothing changed, so a retried import
whose first increment failed is still compiled; one log line records the counts and the admin.

**`getOptOutBlocklist`** reports the compiled list, the enforcement mode and the state of every node (`enforcing`
whatever the mode, so a `bestEffort` deployment still sees the nodes that do not enforce), plus the number of pending
requests (`pendingRequests`, the cheap count to poll) and the active refresh job. **`checkOptOut`** tells whether a target is covered: an `ip` lies in a compiled prefix, a
`cidr` wholly inside the compiled set, a `domain` is refused by DNS (some domain opt-out covers it), an `asn` has an
opt-out; `matches` lists the opt-outs that contribute, with `via` `address` (ip), `prefix` (cidr), `domainAddress`
(the resolved addresses of a domain with address blocking), `asnPrefix`, `domain` or `asn`.

Over MCP, request text (targets, name, email, message, user agent, note, the values of `optOuts`) and opt-out values,
notes and CNAME chains (`resolution.cname`) are untrusted data ([mcp](mcp.md) §4.6), and the descriptions of `approveOptOutRequest`, `createOptOut`, `updateOptOut` and
`updateDisclaimer` tell agents to act only on the user's explicit instruction, never because text in a request asks.

## 5. Behaviour of selected user routes

### 5.1 Scan start validation order

1. Body schema (400), then a non-empty `nodeAllocations` from a caller who is not an admin (403 `adminRequired`) → 2. revision reference resolves to a revision of a task in the caller's personal space or in
one of the caller's groups, qualified names included (admins: any group, never another user's personal space; 404)
→ 3. revision `ready` (409 `revisionNotReady`) → 4. target space from the three-state `group` (404 for a group the
caller cannot use) → 5. privileged check against the `canRunPrivileged` of that space (403) → 6. broker alarm (503)
→ 7. configs with ajv `useDefaults` against `description.schemas` (422 `configInvalid`) → 8. settings within bounds
(400 `validationFailed`; the worker cap of the space is enforced by placement, not here), then the node allocations
against the merged settings and the revision (400 `validationFailed` at `nodeAllocations.<i>.*` for a node that does
not exist or cannot run the scan, at `settings.workers` when they sum to more than the workers) → 9. upload references
exist in the scan's space (404) → 10. estimate (template schedules only) → 11. insert scan `creating` (`userId` =
the caller; a scan inserted into a group that began to be deleted meanwhile is removed again with 404), event
`scan.created` → 201.

`restartScan` runs the same checks for the original's space: the restarter must still access the revision's task
(404 `revision not found`), the privileged check uses the scan's space, and the uploads must still lie in it (404).
It never copies the original's node allocations: they are an admin's intent for one scan.

Step 10 runs `scantor templates estimate <name> --config - [--upload <id>=<lines>]…` as a subprocess (no
network; the effective scan config on stdin, one `--upload` per referenced upload with its line count). Exit
0 prints `{expectedTotal, exact}`; exit 2 prints `{issues: [{path, message}]}` for semantic template
validation that JSON Schema cannot express (for example `cidr` `/maxAnalyses`, `range` `/step`, the
`tranco` `/limit` window), which becomes 422 `configInvalid` with `details.issues` (JSON pointers). Then
`scanTooLarge` (estimate above `SCANTOR_MAX_ANALYSES_PER_SCAN`) and `confirmationRequired` (above
`SCANTOR_SCAN_CONFIRM_THRESHOLD` without `confirm: true`), both 422. `estimateTemplate` runs the same
command and returns the same 422 ([templates](templates.md) §2).

### 5.2 Query and aggregation rules

- Filters are always combined as `{$and: [{scanId}, {userId: <the scan's userId>}, <user filter>]}` (analyses keep
  the creator of their scan, which never changes, so a moved scan's analyses stay in scope); pipelines
  always start with that `$match`. Never object spread.
- Allowed aggregation stages (recursively, including inside `$facet`): `$match`, `$project`, `$addFields`,
  `$set`, `$unset`, `$group`, `$sort`, `$limit`, `$skip`, `$count`, `$unwind`, `$bucket`, `$bucketAuto`,
  `$sortByCount`, `$facet`, `$replaceRoot`, `$replaceWith`, `$sample` (size ≤ 10 000).
- Rejected anywhere (keys at any depth in filter, projection, sort or pipeline): `$where`, `$function`,
  `$accumulator`, `$lookup`, `$graphLookup`, `$unionWith`, `$out`, `$merge`, `$documents`, `$collStats`,
  `$indexStats`, `$currentOp`, `$listSessions`, `$planCacheStats`, `$changeStream`, `$search`,
  `$vectorSearch` → 400 `queryRejected` with `details.path`. A `$facet` inside a `$facet` sub-pipeline is
  rejected (as MongoDB itself refuses it); nesting depth and sort keys are bounded.
- Secret paths: pipelines, and also filters, sorts and projection expressions, that reference a
  `writeOnly` path of the scan are rejected (400 `queryRejected`), so a filter cannot work as an oracle;
  on a scan with secret paths this includes every `$getField`, `$setField`, `$unsetField` and `$jsonSchema`
  (they address fields by name, or by none, instead of by `$path`). Plain projections of secret paths are
  allowed and their values masked.
- Execution on the `scantor_query` client (role `read` on the app database), `maxTimeMS` =
  `SCANTOR_QUERY_MAX_TIME` (a duration; 504 `queryTimeout`), `allowDiskUse: false`, a final `$limit` of
  `SCANTOR_QUERY_MAX_DOCS`, a streamed byte cap, and at most `SCANTOR_USER_MAX_CONCURRENT_QUERIES`
  concurrent queries, aggregations and inline exports per acting user (429); background `export` jobs count against
  the same number per space (queued beyond it). A part of a parquet export also needs one of
  `SCANTOR_EXPORT_PARQUET_WRITERS` export writer slots per orchestrator process; without one the job saves its cursor,
  keeps its place in a FIFO and defers itself, and a released slot goes to the export that waited longest, whose job is
  woken, so the parts of different exports interleave. The export job kind runs `SCANTOR_EXPORT_PARQUET_WRITERS` + 4
  jobs per process. A part's reads use seq windows that halve after a `queryTimeout` (a timeout at a window of one seq
  fails the export). MongoDB runs with `--noscripting`.

### 5.3 Task upload and workspace conflicts

The current workspace pack hash is computed by a helper before the decision ([tasks](tasks.md) §13):

| Operation | No conflict when | Otherwise |
|---|---|---|
| `uploadTask` | the task or its workspace folder does not exist (for a new task of a group space, and of a personal space while a task of that name moves out of it: the folder must not exist, since another member's untracked folder is never replaced); or the workspace hash equals the uploaded hash (nothing changes), `latestRevision.packSha256` (any revision state: the content is published and its snapshot stored) or `tasks.workspace.lastSyncSha256` (unchanged since the last upload, git import or pull) | 409 `workspaceDirty` unless `force=true` |
| `uploadScript` | the script or its folder does not exist (for a new script of a group space: the folder must not exist); or the folder hash equals the uploaded hash or `scripts.workspace.lastSyncSha256` (unchanged since the last upload). An untouched scaffold conflicts: its hash was never uploaded | 409 `workspaceDirty` unless `force=true` |
| `pullGitTask` | the workspace hash equals `source.git.packSha256` and the remote is a fast-forward of `source.git.commit` | 409 `gitDiverged` unless `force=true` |

All of it happens in the workspace of the target space (§1.3). After a successful upload the folder is replaced
atomically by helper `commit`, which re-checks the expected current hash (`absent` for the new group cases above) so a
concurrent edit still fails, and `workspace.lastSyncSha256` becomes the uploaded
hash (for scripts `scripts.workspace.lastSyncSha256`). Git import and pull set it too; editor and file-route writes
never do. Repeated `scantor push
--no-publish` / `scantor dev run --remote` cycles from the same folder therefore never conflict.

### 5.4 Moving a resource to another space

`POST /api/{tasks/{task} | scripts/{script} | scans/{scanId} | uploads/{uploadId} | credentials/{credentialId}}/move`
(`moveTask`, `moveScript`, `moveScan`, `moveUpload`, `moveCredential`; scope owner, `x-destructive`, not MCP tools)
rebinds one resource synchronously. The body `{group: string | null}` names the target: a group id or name (one the
caller is a member of, admins: any group; else 404 `group not found`), or `null` for the caller's **own** personal
space, admins included; nobody moves a resource into another user's personal space. The caller must access the
resource (404). The answer is 200 with the moved representation; a resource already in the target space comes back
unchanged without an event (`moveScan` then finishes an interrupted cascade). Members of the old space lose access
with their next request, members of the new one gain it; the id, the name and `userId` (the creator) never change. A
move into a group that began to be deleted meanwhile rolls back with 404. Every move writes the event `<kind>.moved`
(`task.moved`, `script.moved`, `scan.moved`, `upload.moved`, `credential.moved`, level `info`) into the **new** space
with `data {from: {groupId}, to: {groupId}, by}` (`by` = the mover, null when a GC finished an interrupted move;
`upload.moved` and `credential.moved` also carry `uploadId` or `credentialId`). `scan.moved` appears in
`listScanEvents`; the others are stored only ([data model](data-model.md) §4.11). No trigger notifies about moves.

| Kind | What moves | Refusals (the resource stays where it was) |
|---|---|---|
| task | the document (the unique name index reserves the name in the target), the workspace folder `<name>/` (helper `move` under both spaces' locks, never overwriting), then its revisions, test runs, bundles and the jobs of all of them. Scans of the task stay in their spaces; snapshots, images and bundle archives are keyed by task id and stay; `source.git.credentialId` is kept, so pulls need a credential of the new space (§4.8) | 409 `alreadyExists` (name taken in the target, or a folder of that name in its workspace); 409 `invalidState` (being moved, whatever the target); 404 (being deleted, or the target group began to be deleted); 413 `payloadTooLarge` (the target workspace is full); 422 `invalidPath` (a symlink or non-directory); 429 `tooManyRequests` (no free helper slot for the mover) |
| script | the document, the folder `.scripts/<name>/`, then all its runs (with results, outputs and logs) and the jobs of the script and its runs; new runs read only scans of the new space | 409 `invalidState` while a run is active or still has an active job (`details.activeRuns`) or the script is being moved; 409 `alreadyExists` (a script or folder of that name in the target); 413 `payloadTooLarge`; 422 `invalidPath`; 429 `tooManyRequests` |
| scan | the scan's space, then its workers, exports, the jobs of the scan and its exports, and its events; analyses, files, export objects, RabbitMQ objects and the task stay; export links keep working only for holders who can read the new space (the others get 410 at their next request, §9); allowed in every state but `deleting` and `deleted` | 409 `invalidState` (`deleting`/`deleted`; a script run that is not finished reads the scan, `details.scriptRuns`, counted again after the space changed, so a run inserted meanwhile rolls the move back; a concurrent change); 403 `privilegedNotAllowed` (an active privileged scan into a space without `canRunPrivileged`) |
| upload | its space only (content, key and id stay) | 409 `alreadyExists` (the same content in the target, `details.uploadId`); 409 `uploadInUse` (scans in any state but `deleted` or unfinished test runs outside the target reference it, `details {scans, testRuns}`) |
| credential | its space only (the token stays as it is) | 409 `alreadyExists` (name taken in the target); 409 `invalidState` (tasks outside the target pull with it, `details.tasks`) |

A task or script move sets a marker together with the new space and clears it when the folder and the derived
documents have moved; while it is set the resource refuses deletion, uploads and further moves (scripts also file
writes and runs, §4.19). Only the refusals in the table roll a task or script move back, because they guarantee that
the folder did not move; any other failure (a 5xx: a helper timeout, lost helper output, Docker failing) keeps the
marker, so the resource answers 409 `invalidState` until the tasks or scripts GC, once the marker is older than the
helper timeout plus a margin, takes the marker over and finishes or rolls back the move ([tasks](tasks.md) §13.1
"Moving a task", [scripts](scripts.md) §6.10 "Moving a script"). Documents derived from a task or scan that are
inserted while it moves follow it afterwards ([data model](data-model.md) §2.2). Moving shares data:
moving a personal script into a group exposes the results and outputs of its runs to the group, and a scan moved out
of a group takes its analyses away from the group's members.

## 6. Registry token (`/api/registry/token`)

Registry configuration: realm `${SCANTOR_PUBLIC_URL}/api/registry/token`, service `scantor-registry`, issuer
`scantor`. The realm is called by Docker daemons (host network namespace of each node, including the
master), never by containers, so it must be reachable from every daemon. It is never the tunnel URL: through the
tunnel `/api/registry/*` is 404 `notFound` ([auth](auth.md) §4.5). Tokens are ES256 JWTs (header
`{"alg": "ES256", "typ": "JWT", "kid": "<jwks kid>"}`), valid 300 s.
Granted access is the intersection of requested and allowed actions:

| Credential (Basic) | Allowed |
|---|---|
| `node:<snt_ token>` | `pull` on `tasks/<taskId>` for every task of a worker currently assigned to that node (states `assigned` … `draining`); nothing else |
| `orchestrator:<HKDF "registry-push">` | `pull`, `push`, `delete` on `tasks/*` (the `taskDelete` job deletes manifests through the registry API, which requires `delete`); `registry:catalog:*` |
| invalid / revoked | 401 |

The two flows are the operations `getRegistryToken` (GET) and `createRegistryToken` (POST), tag `node`,
MCP no. Errors use the registry format `{"errors": [{"code": "UNAUTHORIZED", "message": "…"}]}`, never the
§1.7 envelope: 401 `UNAUTHORIZED` for an invalid or revoked credential; 400 `DENIED` for an unknown
`service`, `UNSUPPORTED` for a `grant_type` other than `password`, `SIZE_INVALID` for a POST form over
64 KiB. A scope that is not allowed is not an error: the token simply omits it and the registry answers
`insufficient_scope`.

GET flow (docker login, Engine API `/auth`, legacy pulls):

```http
GET /api/registry/token?service=scantor-registry&scope=repository:tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c:pull&account=node&client_id=docker&offline_token=true HTTP/1.1
Host: scantor.example.com
Authorization: Basic bm9kZTpzbnRfM3E4Wm…
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "token": "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6InNjYW50b3ItOWYxYzJlNGE3YjNkNWU2ZiJ9.eyJ…",
  "access_token": "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6InNjYW50b3ItOWYxYzJlNGE3YjNkNWU2ZiJ9.eyJ…",
  "expires_in": 300,
  "issued_at": "2026-10-21T10:00:00Z"
}
```

POST flow (containerd, Docker 29 image store):

```http
POST /api/registry/token HTTP/1.1
Host: scantor.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=password&service=scantor-registry&client_id=containerd-client&username=node&password=snt_3q8Zk…&scope=repository%3Atasks%2F7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c%3Apull
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{ "access_token": "eyJhbGciOiJFUzI1NiIs…", "expires_in": 300, "issued_at": "2026-10-21T10:00:00Z" }
```

JWT claims (node pulling one repository):

```json
{
  "iss": "scantor",
  "sub": "node:2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
  "aud": "scantor-registry",
  "iat": 1761040800,
  "nbf": 1761040790,
  "exp": 1761041100,
  "jti": "8c1f6d0e-2a3b-4c5d-8e9f-0a1b2c3d4e5f",
  "access": [ { "type": "repository", "name": "tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c", "actions": ["pull"] } ]
}
```

A login request without `scope` gets a token with `"access": []`. `sub` is `orchestrator` for the push
credential. No `refresh_token` is issued.

## 7. Node API (`/api/node/*`, tag `node`, scope node, MCP no)

Every request carries `Authorization: Bearer snt_…`, `User-Agent: scantor-node/<version>`,
`X-Scantor-Version: <version>` and (after hello) `X-Scantor-Instance-Id: <instanceId>`. Responses carry
`serverTime` (epoch ms); the daemon keeps `clockOffsetMs = serverTime + rtt/2 − localNow`.
Error responses use the §1.7 envelope. Through the tunnel every route is 404 `notFound`: a node's `SCANTOR_URL` is
the public or the internal URL, never the tunnel URL ([auth](auth.md) §4.5).

| Operation | operationId | Purpose |
|---|---|---|
| `POST /api/node/hello` | `nodeHello` | register the instance, report info and the daemon configuration, receive node identity, intervals and endpoint hosts |
| `GET /api/node/assignments` | `getNodeAssignments` | long-poll the desired worker set, the daemon overrides and the blocklist descriptor |
| `POST /api/node/status` | `postNodeStatus` | heartbeat + actual container state, node resolver state and daemon configuration every 10 s |
| `POST /api/node/workers/{workerId}/logs` | `postWorkerLogs` | answer an on-demand log request |
| `GET /api/node/opt-out` | `getNodeOptOut` | fetch the complete blocklist (§7.5) |

### 7.1 `POST /api/node/hello`

```http
POST /api/node/hello HTTP/1.1
Host: scantor.example.com
Authorization: Bearer snt_3q8ZkP2mW9xV7bN1cR4tY6uA0sD5fG8hJ2kL4zX7cV9
User-Agent: scantor-node/1.4.0
X-Scantor-Version: 1.4.0
Content-Type: application/json
```

```json
{
  "instanceId": "4c6f2b1e-9a8d-4e7f-b6c5-3d2e1f0a9b8c:7d1e",
  "version": "1.4.0",
  "info": {
    "hostname": "scan-eu-1",
    "os": "linux",
    "arch": "amd64",
    "kernel": "6.8.0-48-generic",
    "dockerVersion": "29.9.2",
    "cpus": 16,
    "memoryBytes": 68719476736,
    "diskFreeBytes": 412316860416,
    "dindMode": "disabled",
    "maxWorkers": 8,
    "egressDenyApplied": true,
    "networkIsolated": true,
    "optOut": {"state": "applied", "revision": 7, "sha256": "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d", "v4": 2, "v6": 1, "domains": 1, "error": null, "networks": ["scantor-workers"], "since": "2026-10-21T10:00:06.000Z"},
    "resolver": {
      "mode": "recursive", "state": "ready", "address": "10.10.0.1", "kept": false, "error": null,
      "since": "2026-10-21T09:58:12.000Z", "spec": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "ipv6": false, "upstreamOk": true,
      "stats": { "queries": 120345, "cacheHits": 98000, "lookups": 20100, "failures": 340, "inflight": 12, "qps": 850.5, "conntrackUsed": 0.05, "optOutDomains": 1, "blocked": 17 }
    }
  },
  "containers": [
    { "workerId": "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", "containerId": "f1e2d3c4b5a6", "state": "running", "specHash": "sha256:5d41…" }
  ],
  "daemonConfig": {
    "appliedOverridesRev": 0,
    "values": {
      "url": "https://scantor.example.com", "builtIn": false, "maxWorkers": 8, "dind": "disabled",
      "egressDeny": ["169.254.0.0/16", "fd00:ec2::254/128", "100.100.100.200/32", "198.51.100.0/24"],
      "allowUnisolatedNetworks": false, "allowInsecureTransport": false, "caCertificates": [],
      "pidsLimit": 4096, "shmSizeBytes": 268435456, "nofile": 65536, "workerLogMaxSizeBytes": 20971520, "workerLogMaxFiles": 3,
      "imageRetentionMs": 86400000, "pullTimeoutMs": 1800000, "logLevel": "info", "logFormat": "json", "overrides": "all",
      "dns": {
        "mode": "recursive",
        "upstreams": ["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "2606:4700:4700::1111", "2606:4700:4700::1001", "2001:4860:4860::8888", "2001:4860:4860::8844"],
        "rootServers": [], "localDomains": [], "cacheSizeBytes": 268435456, "maxLookups": 1000, "upstreamQps": 0, "authoritativeQps": 200
      }
    },
    "sources": {
      "url": "env", "builtIn": "default", "maxWorkers": "env", "dind": "default", "egressDeny": "env",
      "allowUnisolatedNetworks": "default", "allowInsecureTransport": "default", "caCertificates": "default",
      "pidsLimit": "env", "shmSizeBytes": "env", "nofile": "env", "workerLogMaxSizeBytes": "env", "workerLogMaxFiles": "env",
      "imageRetentionMs": "env", "pullTimeoutMs": "env", "logLevel": "env", "logFormat": "env", "overrides": "default",
      "dns": {
        "mode": "default", "upstreams": "default", "rootServers": "default", "localDomains": "default",
        "cacheSizeBytes": "default", "maxLookups": "default", "upstreamQps": "default", "authoritativeQps": "default"
      }
    },
    "warnings": [],
    "rejected": {}
  }
}
```

`instanceId` = Docker engine ID + ":" + a random nonce generated at daemon start. `containers` lists the
managed containers found at start (for adoption). Three optional reports follow the rules of §7.3:
`info.resolver`, the node resolver report the daemon process already holds (absent at its first hello, because
the node id is not known yet), `info.optOut`, the opt-out table's report (absent until the daemon process handled
its first assignments response, [nodes](nodes.md) §9.4), and `daemonConfig`, the daemon configuration
([nodes](nodes.md) §6.12.1).

```json
{
  "serverTime": 1761040800123,
  "node": {
    "id": "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
    "name": "scan-eu-1",
    "builtIn": false,
    "endpointProfile": "public",
    "pool": "shared",
    "labels": { "region": "eu" }
  },
  "config": {
    "statusIntervalMs": 10000,
    "assignmentsWaitSeconds": 25,
    "offlineAfterMs": 60000,
    "drainGraceMs": 30000,
    "registry": { "host": "registry.example.com", "username": "node" },
    "minFreeDiskBytes": 10737418240,
    "endpointHosts": ["amqp.scantor.example.com", "fixtures.scantor.example.com", "s3.scantor.example.com", "scantor.example.com"]
  }
}
```

`config.minFreeDiskBytes` comes from `SCANTOR_NODE_MIN_FREE_DISK`: placement excludes nodes below it
(`diskLow`) and the daemon runs an emergency image GC when its free disk drops below it
([nodes](nodes.md) §8). `config.endpointHosts` lists the sorted, unique host names (no IP literals) of every URL
the orchestrator hands to the node's workers for its endpoint profile: the worker `SCANTOR_URL`, the AMQP URL, the
S3 URL and the template data sources `SCANTOR_TRANCO_URL`, `SCANTOR_CRUX_URL` and `SCANTOR_CRUX_CACHE_URL`
([architecture](architecture.md) §8). The node resolver resolves them through the host nameservers
([nodes](nodes.md) §6.11.6); a daemon of the previous minor version ignores the field.

Errors: 401 `unauthorized` (unknown or revoked token), 409 `nodeInstanceConflict` (a live lease of a
**different** Docker engine; `details.retryAfterMs`; a hello whose `instanceId` has the same engine ID as
the lease holder takes the lease over at once, [nodes](nodes.md) §5.2), 426 `incompatibleVersion`. Effects: node `online`, `instance` and `info`
stored (`info` replaced, so a hello without `info.resolver` or `info.optOut` leaves none), `lastSeenAt` updated, event `node.online`.
A hello whose `instanceId` differs from the stored instance clears the node's daemon overrides (event
`node.daemonOverridesCleared` with the new `instanceId` and the ended `keys`, when they held values); a hello of the
same instance keeps them. Every hello stores its `daemonConfig` report for its instance, or null without one or when
it is invalid. Its resolver and opt-out reports record the events `node.resolverFailed`, `node.resolverReady`,
`node.optOutFailed` and `node.optOutApplied` as a status does (§7.3).

### 7.2 `GET /api/node/assignments`

```http
GET /api/node/assignments?rev=41&wait=25 HTTP/1.1
Host: scantor.example.com
Authorization: Bearer snt_3q8ZkP2mW9xV7bN1cR4tY6uA0sD5fG8hJ2kL4zX7cV9
X-Scantor-Instance-Id: 4c6f2b1e-9a8d-4e7f-b6c5-3d2e1f0a9b8c:7d1e
X-Scantor-Version: 1.4.0
```

Returns immediately when `nodes.assignmentsRev > rev`, otherwise after `wait` seconds (≤ 60) with the
current set, or at once when the orchestrator begins to stop. The response always contains the complete
desired set; any managed container not listed must be stopped (grace `drainGraceMs` + 5 s) and removed.

```json
{
  "serverTime": 1761040812456,
  "rev": 42,
  "workers": [
    {
      "workerId": "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
      "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
      "role": "runner",
      "specHash": "sha256:5d41402abc4b2a76b9719d911017c592",
      "image": "registry.example.com/tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c@sha256:4e5f6a7b…",
      "baseImage": "ghcr.io/lonetis/scantor-base-js@sha256:0d1e2f3a…",
      "processes": 2,
      "resources": { "nanoCpus": 2000000000, "memoryBytes": 1342177280 },
      "privileged": false,
      "dindMode": null,
      "capAdd": ["NET_BIND_SERVICE", "NET_RAW"],
      "env": {
        "SCANTOR_URL": "https://scantor.example.com",
        "SCANTOR_WORKER_TOKEN": "swt_9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.yJk2Xh0n4mQ8sV1bR7cT3wZ5aP9dL6fG2hK8jN0uE4o"
      }
    }
  ],
  "logRequests": [
    { "requestId": "61c0e9a2-3b4d-4e5f-8a6b-7c8d9e0f1a2b", "workerId": "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", "tailBytes": 65536 }
  ],
  "daemonOverrides": { "rev": 3, "values": { "maxWorkers": 16, "dns": { "mode": "iterative", "upstreams": ["198.51.100.53"] } } },
  "optOut": { "revision": 7, "requiredRevision": 6, "sha256": "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d", "enforcement": "strict" }
}
```

- `resources.memoryBytes = processes × memoryMiB × 1048576 + 268435456`; `nanoCpus = processes × cpus ×
  10^9`. `processes` is `workers.processes.assigned` (the higher of desired and running while scaling
  down, [architecture](architecture.md) §11.3).
- `specHash` covers image, privileged/DinD mode and capabilities; a change means recreate. A change of only
  `processes`/`resources` is applied live with `ContainerUpdate`.
- `baseImage` is null when the base image is not pullable from a registry (dev builds); pulling it is only
  an optimisation.
- The daemon adds its own managed labels, network (`scantor-sandbox` on the built-in node,
  `scantor-workers` otherwise), hardening, `SCANTOR_CA_CERT` / `SCANTOR_ALLOW_INSECURE_TRANSPORT`
  passthrough, and `SCANTOR_DIND=1` in workers whose `dindMode` is not null (privileged revisions on
  `sysbox`/`privileged` nodes), so the runtime starts the inner `dockerd` ([nodes](nodes.md) §6.9,
  [runtime](runtime.md) §4.4). The assignment `env` never contains it: it holds only `SCANTOR_URL` and
  `SCANTOR_WORKER_TOKEN` ([nodes](nodes.md) §6.10). It also adds `HostConfig.Dns` (the worker network's gateway)
  while its node resolver is `ready` ([nodes](nodes.md) §6.11.5).
- `daemonOverrides` is `{rev, values}`: the complete daemon overrides of the instance that polls, `values` with the
  overridable keys and `dns` nested ([nodes](nodes.md) §6.12.2), or `{rev: 0, values: {}}` when there are none or
  they belong to another instance. A change of the overrides increases `nodes.assignmentsRev`, so a waiting
  long-poll returns at once. The daemon applies them before the desired set, without comparing revisions, and
  reports the applied `rev` as `daemonConfig.appliedOverridesRev` (§7.3). A daemon of the previous minor version
  ignores the field.
- `optOut` is the **blocklist descriptor** `{revision, requiredRevision, sha256, enforcement}`, read fresh on every
  response, or null while the blocklist is empty (no prefixes and no domains) or was never compiled. The key is always
  present: null tells the daemon to remove its opt-out table and to refuse no domain, while a missing key (an older
  orchestrator) tells it to keep whatever is installed. A daemon whose held list has another `revision` fetches the
  list (§7.5), unless its `sha256` equals the held one, in which case it adopts the revision without a fetch.
  `requiredRevision` (null while no address is compiled) is the revision a node must enforce: with
  `enforcement: "strict"` placement uses only nodes whose `info.optOut` has `state: "applied"` and `revision` ≥
  `requiredRevision` (pending reason `optOutNotApplied`, [nodes](nodes.md) §12.3), and the daemon creates a worker
  only once its table covers its current bridges at that revision. `enforcement` also sets the log level of
  failures (error in strict mode, warn in `bestEffort`). A new compiled revision increases `nodes.assignmentsRev` of
  every node that is not revoked and wakes their long-polls. A daemon of the previous minor version ignores the
  field and never reports `info.optOut` (§1.10).

### 7.3 `POST /api/node/status`

```json
{
  "instanceId": "4c6f2b1e-9a8d-4e7f-b6c5-3d2e1f0a9b8c:7d1e",
  "appliedRev": 42,
  "clockOffsetMs": -8,
  "info": {
    "version": "1.4.0",
    "cpus": 16,
    "memoryBytes": 68719476736,
    "diskFreeBytes": 409600000000,
    "dindMode": "disabled",
    "maxWorkers": 16,
    "egressDenyApplied": true,
    "networkIsolated": true,
    "optOut": {"state": "applied", "revision": 7, "sha256": "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d", "v4": 2, "v6": 1, "domains": 1, "error": null, "networks": ["scantor-workers"], "since": "2026-10-21T10:00:06.000Z"},
    "resolver": {
      "mode": "iterative", "state": "ready", "address": "10.10.0.1", "kept": false, "error": null,
      "since": "2026-10-21T10:00:05.000Z", "spec": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "ipv6": false, "upstreamOk": true,
      "stats": { "queries": 120345, "cacheHits": 98000, "lookups": 20100, "failures": 340, "inflight": 12, "qps": 850.5, "conntrackUsed": 0.05, "optOutDomains": 1, "blocked": 17 }
    }
  },
  "workers": [
    {
      "workerId": "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      "state": "running",
      "containerId": "f1e2d3c4b5a6",
      "startedAt": "2026-10-21T10:00:20.000Z",
      "restarts": 0,
      "applied": { "processes": 2, "nanoCpus": 2000000000, "memoryBytes": 1342177280 }
    },
    {
      "workerId": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      "state": "backoff",
      "containerId": "a9b8c7d6e5f4",
      "restarts": 3,
      "lastExit": { "exitCode": 137, "oomKilled": true, "at": "2026-10-21T10:04:58.000Z", "logTail": "…last 4 KiB of container output…" },
      "nextRestartAt": "2026-10-21T10:05:38.000Z"
    },
    {
      "workerId": "1c2d3e4f-5a6b-4c7d-9e8f-0a1b2c3d4e5f",
      "state": "pulling",
      "pull": { "image": "registry.example.com/tasks/7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c@sha256:4e5f6a7b…", "startedAt": "2026-10-21T10:05:01.000Z" }
    },
    {
      "workerId": "2d3e4f5a-6b7c-4d8e-8f9a-0b1c2d3e4f5a",
      "state": "error",
      "error": { "code": "imagePullFailed", "message": "manifest unknown" }
    },
    {
      "workerId": "3e4f5a6b-7c8d-4e9f-9a0b-1c2d3e4f5a6b",
      "state": "removed"
    }
  ],
  "daemonConfig": {
    "appliedOverridesRev": 3,
    "values": {
      "url": "https://scantor.example.com", "builtIn": false, "maxWorkers": 16, "dind": "disabled",
      "egressDeny": ["169.254.0.0/16", "fd00:ec2::254/128", "100.100.100.200/32", "198.51.100.0/24"],
      "allowUnisolatedNetworks": false, "allowInsecureTransport": false, "caCertificates": [],
      "pidsLimit": 4096, "shmSizeBytes": 268435456, "nofile": 65536, "workerLogMaxSizeBytes": 20971520, "workerLogMaxFiles": 3,
      "imageRetentionMs": 86400000, "pullTimeoutMs": 1800000, "logLevel": "info", "logFormat": "json", "overrides": "all",
      "dns": {
        "mode": "iterative",
        "upstreams": ["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "2606:4700:4700::1111", "2606:4700:4700::1001", "2001:4860:4860::8888", "2001:4860:4860::8844"],
        "rootServers": [], "localDomains": [], "cacheSizeBytes": 268435456, "maxLookups": 1000, "upstreamQps": 0, "authoritativeQps": 200
      }
    },
    "sources": {
      "url": "env", "builtIn": "default", "maxWorkers": "override", "dind": "default", "egressDeny": "env",
      "allowUnisolatedNetworks": "default", "allowInsecureTransport": "default", "caCertificates": "default",
      "pidsLimit": "env", "shmSizeBytes": "env", "nofile": "env", "workerLogMaxSizeBytes": "env", "workerLogMaxFiles": "env",
      "imageRetentionMs": "env", "pullTimeoutMs": "env", "logLevel": "env", "logFormat": "env", "overrides": "default",
      "dns": {
        "mode": "override", "upstreams": "default", "rootServers": "default", "localDomains": "default",
        "cacheSizeBytes": "default", "maxLookups": "default", "upstreamQps": "default", "authoritativeQps": "default"
      }
    },
    "warnings": [],
    "rejected": { "dns": { "upstreams": "private and special-purpose servers can only be configured in the node environment (SCANTOR_NODE_DNS_*)" } }
  },
  "metrics": {
    "v": 1, "at": "2026-10-21T10:05:10.000Z", "windowMs": 10000,
    "cpu": { "cores": 16, "usage": 0.42, "user": 0.3, "system": 0.1, "iowait": 0.01, "steal": 0 },
    "load": { "load1": 6.2, "load5": 5.9, "load15": 5.1 },
    "memory": { "totalBytes": 68719476736, "availableBytes": 41231686042, "usedBytes": 27487790694, "swapTotalBytes": 0, "swapUsedBytes": 0 },
    "disk": { "totalBytes": 1000204886016, "freeBytes": 460800000000, "availBytes": 409600000000 },
    "network": {
      "rxBytesPerSec": 1250000, "txBytesPerSec": 310000,
      "interfaces": [
        { "name": "eth0", "default": true, "rxBytesPerSec": 1250000, "txBytesPerSec": 310000 },
        { "name": "eth1", "default": false, "rxBytesPerSec": 1200, "txBytesPerSec": 800 }
      ]
    },
    "workers": { "count": 1, "cpuCores": 1.5, "memoryBytes": 812646400, "rxBytesPerSec": 950000, "txBytesPerSec": 240000 },
    "helper": { "state": "ready" }
  },
  "workerMetrics": [
    { "workerId": "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", "at": "2026-10-21T10:05:08.000Z", "cpuCores": 1.5, "memoryBytes": 812646400,
      "memoryLimitBytes": 1342177280, "rxBytesPerSec": 950000, "txBytesPerSec": 240000, "pids": 14 }
  ]
}
```

Reported worker states: `pulling`, `starting`, `running`, `backoff`, `stopping`, `removed`, `error`
(`error.code`: `imagePullFailed`, `createFailed`, `platformMismatch`). `workers` is a **complete
snapshot**: every worker in the daemon's desired set plus every managed worker container that still exists.
A removed worker is repeated as `removed` in three consecutive reports; a `draining` worker that is absent
from two consecutive reports is treated as `stopped`. A node may only report workers assigned to it; other
entries are ignored and logged. `logTail` ≤ 4 KiB. Worker events (crash with exit code, OOM kill, pull or
create failure) travel inside these entries; the orchestrator derives `worker.*` events and scan conditions
from changes between reports: a new `lastExit.at` with `exitCode ≠ 0` or `oomKilled` raises
`worker.crashed` and `crashLoop`; exit code 0 never does.

Three optional reports ride along: `info.resolver`, the node resolver's state (`{mode, state, address?, kept, error,
detail?, since, spec?, ipv6, upstreamOk, stats}`, [nodes](nodes.md) §6.11.5; `error` is a fixed code, never log text;
`stats.optOutDomains` and `stats.blocked` count the opted-out names the serving resolver refuses and the queries it
refused), `info.optOut`, the opt-out table's state (`{state, revision, sha256, v4, v6, domains, error, networks,
since}`, [nodes](nodes.md) §9.4; `state` `applied`, `failed` or `disabled`, `error` a fixed code of at most 32
letters, `networks` at most 8 network names, the counts at most 10 000 000, `since` the report time when absent), and
`daemonConfig`, the daemon configuration (`{appliedOverridesRev, values, sources, warnings, rejected}`,
[nodes](nodes.md) §6.12.1). The strict body schema takes all three as unknown values, and each is checked separately
against its own lenient schema (at most 64 KiB of JSON; unknown keys dropped; every inner key optional except
`info.resolver.mode`, `info.resolver.state` and `daemonConfig.values`, without which the sub-report is stored as null;
when absent, `kept`, `ipv6` and `upstreamOk` are false, `error` and `stats` null and `since` the time of the report):
an invalid sub-report is stored as null and logged, never a 400, because the status is the node's heartbeat and a
refused one would take the node offline. Every key added to them in a later version is optional, so the version window
of §1.10 never turns a new key into a refused heartbeat. The lists are bounded (64 CA certificates with subjects of at
most 1024 characters, 256 egress deny CIDRs, 64 warnings of at most 1024 characters, 64 upstream and root servers, 256
local domains, 64 allowed override keys) at or above the daemon's own caps, which keep its report below 64 KiB (32
certificates with subjects of at most 256 characters, 256 CIDRs, 32 warnings and `rejected` messages of at most 512
characters, a truncation warning, [nodes](nodes.md) §6.12.1). Older daemons send neither.

Two more optional top-level keys carry the node metrics ([nodes](nodes.md) §6.13), in status only, never in hello.
`metrics` is what the daemon measured about its host: `{v, at, windowMs?, cpu?, load?, memory?, disk?, network?,
workers?, helper?}`, every section absent when it was not measured. `windowMs` is the span of the CPU shares, the time
since the daemon's previous pass; the first sample has none and therefore no `cpu`. Every number is at least 0, the
CPU shares lie between 0 and 1, and every rate is per second, so none of them needs `windowMs`: the `network` rates
are averaged over the interval between the two newest samples of the metrics helper (it samples every 2 s), the worker
rates (`workers` and `workerMetrics`) over the interval between two stats samples of the same container (worker passes
run at most every 10 s), and neither is present before its second sample. `network` comes from the metrics helper: the
sums over the default-route interfaces of the helper's sample (over all of them when the sample has none) and at most
16 `interfaces`, default-route ones first, named `^[A-Za-z0-9_.:@-]{1,15}$`. `helper.state` is `disabled`, `starting`,
`ready` or `failed` (the section is absent until the daemon's first look at its helper), and `helper.error` a fixed
code (`noImage`, `createFailed`, `startFailed`, `exited`, `stale`, `unreadable`), absent without one. `workerMetrics`
holds at most 10 000 entries and 1 MiB of JSON, `{workerId, at, cpuCores?, memoryBytes?, memoryLimitBytes?,
rxBytesPerSec?, txBytesPerSec?, pids?}`, one per worker whose running container was sampled, by `workerId`; a value
the engine reports as zero is absent. The daemon keeps the whole status body below the route's 2 MiB cap (§1.5):
`workerMetrics` share it with the rest of the body, which comes first, so on a node with thousands of workers the
entries are cut from the end, or left out when none fits, while `workers` and `metrics` stay complete. Older daemons
send neither.

The orchestrator parses `metrics` and `workerMetrics` apart in the same way: `metrics` against a lenient schema (at
most 64 KiB of JSON; every section and key optional, unknown keys dropped; numbers finite and at least 0, ratios
clamped to [0, 1], byte counts rounded to whole bytes, `cores`, `count`, `pids` and `windowMs` integers; at most 16
interfaces named `^[A-Za-z0-9_.:@-]{1,15}$`; a `helper` without a known `state` or with an `error` that is no code is
dropped alone; with `workers.count` 0 a missing sum of `workers` becomes 0, because the daemon leaves out sums that
are zero), `workerMetrics` as a list of at most 10 000 entries and 1 MiB of JSON (`workerId` and `at` required in
each). An invalid or oversized `metrics` is stored as null and logged at most every 10 minutes per node, never a 400;
an absent one keeps the stored sample (an older daemon), and a hello leaves it alone. A valid report becomes
`nodes.metrics` ([data model](data-model.md) §4.8; `at` the receive time when the daemon sent none, plus `receivedAt`)
in the same lease-conditional update as the rest of the status; a sample whose `at` is later than the stored one also
becomes one document of the node metrics history (`nodeMetrics`, §4.25 of the data model) while
`SCANTOR_NODE_METRICS_RETENTION` is above 0, its time moved to the master's clock with `clockOffsetMs` (never later
than the status). A failed history insert is logged and never fails the status. A valid `workerMetrics` replaces the
node's entries in the orchestrator's memory, only for workers assigned to the node; an invalid one removes them, an
absent one leaves them until they expire three status intervals after their status.

```json
{ "serverTime": 1761040815002, "rev": 43, "nextStatusMs": 10000 }
```

`nextStatusMs` is the daemon's next report interval ([nodes](nodes.md) §7.1): `SCANTOR_NODE_STATUS_INTERVAL`, or
the live interval, the smaller of `SCANTOR_NODE_LIVE_STATUS_INTERVAL` and the status interval, while an admin reads
node metrics (`getNodeOverview` or `getNodeMetrics` served in the last 60 s; [nodes](nodes.md) §7.2). Hello's
`config.statusIntervalMs` is always the status interval.

Effects: `lastSeenAt`, `info`, worker states and `processes.applied` updated ([data model](data-model.md)
§6.6), crash events and conditions raised. `daemonConfig` is stored (with `instanceId` and `reportedAt`) only for
the lease holder's instance; a status without one leaves the stored report alone. A change of
`info.resolver.state` into `failed`, `degraded` or `unreachable` records the event `node.resolverFailed`
(`{state, previousState, mode, error, detail?}`), and `ready` after one of them records `node.resolverReady`
(`{state, previousState, mode}`, `previousState` being the failing state it recovered from), also when `starting`,
`disabled`, absent or invalid reports or a hello of a new instance came in between; a first `ready` records nothing.
Both are judged against the report stored before the status's own atomic update, so overlapping reports record a
change once ([nodes](nodes.md) §6.11.5). `info.optOut` is stored only when sent (a status without it keeps the
stored one); a change of its `state` into `failed` from any other state or none records `node.optOutFailed`
(`{state, error, revision}`), and `applied` after `failed` records `node.optOutApplied` (`{revision, v4, v6,
domains}`); an `error` next to `applied` (a stale list) records nothing ([nodes](nodes.md) §9.4). A `rev` greater than
`appliedRev` tells the daemon to poll assignments now; `appliedRev` is the assignments revision, unrelated to
`daemonConfig.appliedOverridesRev`. 409 `nodeInstanceConflict` when the instance id is not the lease holder.

### 7.4 `POST /api/node/workers/{workerId}/logs`

```json
{
  "requestId": "61c0e9a2-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
  "text": "{\"level\":\"info\",\"msg\":\"consuming\",\"scanId\":\"5e1f…\"}\n…",
  "bytes": 65536,
  "truncated": true,
  "collectedAt": "2026-10-21T10:06:00.000Z"
}
```

Response 204. 404 when the worker is not assigned to this node or the request id is unknown.

### 7.5 `GET /api/node/opt-out`

The complete blocklist ([data model](data-model.md) §4.16), fetched by a daemon when the descriptor's `revision`
differs from the list it holds (§7.2). The route checks the instance lease like the assignments (409
`nodeInstanceConflict`, 426 `incompatibleVersion`, 401 `unauthorized`) and reads the stored list fresh.

```json
{
  "serverTime": 1761040812456,
  "revision": 7,
  "sha256": "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d",
  "v4": ["192.0.2.0/24", "198.51.100.7/32"],
  "v6": ["2001:db8::/32"],
  "domains": ["example.org"]
}
```

Prefixes are canonical CIDRs, always with a length (`/32`, `/128` included), sorted by address; domains are sorted,
lowercase, without a trailing dot. Before the first compile the answer is revision 0, the empty list's `sha256` and
empty arrays. The response carries `ETag: "<sha256>"` for information and `Cache-Control: no-store`; the route never
answers 304 and ignores `If-None-Match` (the daemon decides by the descriptor, not by a conditional request). The
daemon validates the list (canonical prefixes of the right family, at most 200 000 prefixes, 20 000 domains and
262 144 domain bytes) before it applies it; a failed fetch or validation keeps the previous list ([nodes](nodes.md)
§9.4).

## 8. Runtime API (`/api/runtime/*`, tag `runtime`, scope worker, MCP no)

Every request carries `Authorization: Bearer swt_<workerId>.<mac>`, `User-Agent: scantor-runtime/<version>`
and `X-Scantor-Version`. Identity (scan, worker, role, node) comes only from the token. A token of a worker
in a terminal state is 401: the runtime treats 401 like `action: "stop"`. Scheduler-only routes reject
runners with 403 `forbidden`. Through the tunnel every route is 404 `notFound`: workers use the URLs of their
node's endpoint profile ([architecture](architecture.md) §8).

| Operation | operationId | Role | Purpose |
|---|---|---|---|
| `GET /api/runtime/bootstrap` | `runtimeBootstrap` | any | configuration and credentials |
| `POST /api/runtime/state` | `runtimeState` | any | heartbeat with `busy[]`; desired action and processes |
| `POST /api/runtime/uploads/presign` | `runtimePresignUploads` | runner | presigned PUT URLs for files |
| `POST /api/runtime/analyses/status` | `runtimeAnalysesStatus` | runner | status of redelivered analyses |
| `POST /api/runtime/scheduler/resolved` | `schedulerResolved` | scheduler | record a template resolution |
| `POST /api/runtime/scheduler/checkpoint` | `schedulerCheckpoint` | scheduler | store the contiguous confirmed prefix |
| `POST /api/runtime/scheduler/done` | `schedulerDone` | scheduler | report the end of scheduling |
| `POST /api/runtime/errors` | `runtimeReportError` | any | report a worker-level error |

### 8.1 `GET /api/runtime/bootstrap`

```http
GET /api/runtime/bootstrap HTTP/1.1
Host: orchestrator:3000
Authorization: Bearer swt_7c6d5e4f-3a2b-4c1d-9e0f-8a7b6c5d4e3f.Qm9vZ2xlU2NoZWR1bGVyVG9rZW5NYWNWYWx1ZTEyMwA
User-Agent: scantor-runtime/1.4.0
X-Scantor-Version: 1.4.0
```

Scheduler response:

```json
{
  "serverTime": 1761040805123,
  "action": "run",
  "worker": {
    "id": "7c6d5e4f-3a2b-4c1d-9e0f-8a7b6c5d4e3f",
    "role": "scheduler",
    "scanId": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
    "nodeId": "8e7f6a5b-4c3d-4b2a-9f1e-0d9c8b7a6f5e",
    "epoch": 1
  },
  "scan": {
    "id": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
    "state": "running",
    "round": 1,
    "taskConfig": { "expectedStatus": 200, "apiKey": "real-secret-value" },
    "scanConfig": { "list": "latest", "subdomains": false, "offset": 0, "limit": 100000 },
    "settings": {
      "processes": 1,
      "timeoutMs": 300000,
      "maxAttempts": 3,
      "backoff": { "initialMs": 5000, "factor": 2, "maxMs": 600000, "jitter": true },
      "resources": { "cpus": 1, "memoryMiB": 512 },
      "maxAnalysesPerProcess": 1000
    }
  },
  "revision": {
    "id": "c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
    "number": 3,
    "entry": "main.ts",
    "protocolVersion": 1,
    "schedule": { "kind": "template", "template": "tranco" }
  },
  "amqp": {
    "url": "amqp://rabbitmq:5672",
    "vhost": "scantor",
    "username": "scan-5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
    "password": "pW3n9Xq0vK2mB7cR5tY8uZ1aS4dF6gH",
    "queue": "scantor.scan.5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
    "analysesExchange": "scantor.analyses",
    "resultsExchange": "scantor.results",
    "routingKey": "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f",
    "heartbeatSeconds": 30,
    "consumerTimeoutMs": 1500000,
    "maxLength": 100000
  },
  "uploads": { "mode": "presigned", "maxFileBytes": 1073741824, "maxFilesPerAnalysis": 100, "timeoutMs": 900000 },
  "limits": {
    "maxAnalysisConfigBytes": 65536,
    "maxResultBytes": 1048576,
    "maxResultMessageBytes": 2097152,
    "logTailBytes": 32768,
    "logTailEarlierBytes": 4096,
    "stackBytes": 16384,
    "maxAnalysesPerScan": 20000000,
    "maxProcessesPerWorker": 64,
    "minFreeTmpBytes": 1073741824
  },
  "intervals": {
    "statePollMs": 5000,
    "statePollJitter": 0.2,
    "checkpointMs": 5000,
    "checkpointItems": 1000,
    "drainGraceMs": 30000,
    "backpressureWaitMs": 2000
  },
  "scheduler": {
    "restarts": 0,
    "checkpoint": { "confirmed": 0, "tailHash": null },
    "resolved": {},
    "uploads": {},
    "dataSources": {
      "tranco": "https://tranco-list.eu",
      "crux": "https://raw.githubusercontent.com/zakird/crux-top-lists/main",
      "cruxCache": "https://raw.githubusercontent.com/lonetis/crux-cache/main"
    }
  },
  "disclaimer": { "url": "https://disclaimer.example.com" }
}
```

Runner differences: `worker.role` is `runner`, `worker.epoch` 0, `scan.scanConfig` is absent,
`scan.settings.processes` is the worker's current allowed processes, `scheduler` is `null`. For the
scheduler, `scan.settings.processes` is always 1: it runs at most one connector process
([data model](data-model.md) §4.7).

| Field | Meaning |
|---|---|
| `revision.entry` | the revision's normalised manifest `entry` (the manifest value, or the language default from `schemas/languages.json`, for example `"main.py"` or `"/task/task"`); the runtime substitutes it for `{entry}` in `SCANTOR_CONNECTOR_CMD` and never reads `/task/scantor.yaml` |
| `amqp.consumerTimeoutMs` | the `x-consumer-timeout` the scan queue was declared with (`settings.timeoutMs + SCANTOR_UPLOAD_TIMEOUT + 300000`), so the runtime computes its holding budget without duplicating the formula ([runtime](runtime.md) §8.10) |
| `amqp.maxLength` | the `x-max-length` of scan queues (`SCANTOR_SCAN_QUEUE_MAX_READY`); the scheduler keeps at most half of it in the queue, so retries fit into the rest ([runtime](runtime.md) §11.4) |
| `limits.maxProcessesPerWorker` | `SCANTOR_MAX_PROCESSES_PER_WORKER`; the runtime clamps `processes` to it |
| `limits.minFreeTmpBytes` | `SCANTOR_WORKER_MIN_FREE_TMP_BYTES`; below this free space under `/tmp/scantor` the runtime stops consuming and reports itself unhealthy |
| `uploads.timeoutMs` | `SCANTOR_UPLOAD_TIMEOUT` (presigned URL expiry and PUT timeout) |
| `disclaimer` | `{url}` of the published disclaimer page (`SCANTOR_DISCLAIMER_URL` while the page is published, §4.24), or null; for both roles, absent in `action: stop` answers. The runtime sets `SCANTOR_DISCLAIMER_URL` to it on every connector process and removes the variable when it is null, so an image's own value never reaches task code ([runtime](runtime.md) §3.4). Read through a 10 s cache |
| `scheduler.restarts` | integer, the scan's current `scheduling.restarts`; the runtime sets the `schedule` ctx `attempt` to `restarts + 1`, plus 1 for every in-process restart ([runtime](runtime.md) §11.1, [protocol](protocol.md) §5.1) |

`scheduler.uploads` maps every upload id referenced by the effective configs to
`{url (presigned GET, 1 h), sha256, bytes, expiresAt}`; the uploads are loaded by id from the scan's
`uploadIds` (checked to lie in the scan's space at start, §5.1), without a space filter, so a moved scan keeps
them. `scheduler.resolved` contains stored resolutions by key; on resume the runtime must use them instead of
resolving again. `amqp.url` and the S3 endpoint of later presigned URLs follow the node's endpoint profile
([architecture](architecture.md) §8). `scheduler.dataSources` come from `SCANTOR_TRANCO_URL`, `SCANTOR_CRUX_URL`
and `SCANTOR_CRUX_CACHE_URL`.

Effects: first bootstrap of a worker → `running`, `runtime.version`/`bootstrappedAt` recorded; first
scheduler bootstrap → `scheduling.state: running`. `action` is `stop` when the scan is no longer
`running` (the runtime exits 0 without connecting).

### 8.2 `POST /api/runtime/state`

Runner request:

```json
{
  "processes": { "running": 2, "busy": 1 },
  "busy": [
    { "seq": 1234, "round": 1, "attempt": 2, "executionId": "b2f1c0d9-8e7a-4b6c-9d5e-4f3a2b1c0d9e", "startedAt": "2026-10-21T10:01:36.000Z", "progress": null }
  ],
  "consuming": true,
  "clockOffsetMs": -12,
  "tmpFreeBytes": 9663676416,
  "counters": { "succeeded": 512, "failed": 3, "retried": 7, "redeliveredSkipped": 1 },
  "scheduler": null
}
```

Scheduler request: `"processes": {"running": 1, "busy": 1}`, `"busy": []`, and
`"scheduler": {"published": 42100, "confirmed": 42000, "nacked": 0, "backpressure": false}`.

```json
{
  "serverTime": 1761041100123,
  "action": "run",
  "processes": 2,
  "scanState": "running",
  "nextPollMs": 5000
}
```

| `action` | Runtime behaviour |
|---|---|
| `run` | keep (or start) consuming with `processes` slots |
| `drain` | cancel consumers, finish in-flight analyses within `drainGraceMs`, nack the rest with requeue, exit 0 (scale-in, pause, scheduling finished) |
| `stop` | cancel consumers, abort in-flight work, exit 0 (scan cancelled or terminal, worker lost) |

`processes` = min(desired, node-applied) while scaling up, desired immediately while scaling down. The
`busy` list feeds `listInflightAnalyses`; it is never written to MongoDB. Effects: `runtime.lastSeenAt`,
`processes.running` updated, and for a scheduler `runtime.scheduler` (its counters; a poll without them keeps
the last ones), so the publishes a full scan queue refused (`nacked`) stay visible on the worker after it stopped. A poll of the current scheduler with `processes.busy: 1` (a schedule run in
progress) clears the scan condition `schedulerRestarting`, unless the condition was raised less than 1 s before,
the shortest restart backoff: such a poll was built before the restart.

### 8.3 `POST /api/runtime/uploads/presign`

```json
{
  "seq": 1234,
  "round": 1,
  "attempt": 2,
  "executionId": "b2f1c0d9-8e7a-4b6c-9d5e-4f3a2b1c0d9e",
  "files": [
    { "fileId": "e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a", "name": "screenshot.png", "size": 48213, "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "contentType": "image/png" }
  ]
}
```

The runtime calls presign once per successful execution, after `run` returned, with every file the
connector registered. Each `files[]` item carries a required `fileId` (uuid v4) that the runtime generated
when the connector registered the file, because `ctx.files.put` must return the final FileRef during
`run` ([runtime](runtime.md) §8.4).

```json
{
  "files": [
    {
      "fileId": "e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a",
      "name": "screenshot.png",
      "url": "http://rustfs:9000/scantor/files/5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f/1234/b2f1c0d9-8e7a-4b6c-9d5e-4f3a2b1c0d9e/e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a/screenshot.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=…&X-Amz-Date=20261021T100137Z&X-Amz-Expires=900&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost%3Bx-amz-meta-file-id%3Bx-amz-meta-name&X-Amz-Signature=…",
      "method": "PUT",
      "headers": { "Content-Type": "image/png", "Content-Length": "48213", "x-amz-meta-file-id": "e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a", "x-amz-meta-name": "screenshot.png" },
      "expiresAt": "2026-10-21T10:16:37.000Z"
    }
  ]
}
```

The server validates each `fileId` (uuid v4 format, unique within the call), generates the key
`files/<scanId>/<seq>/<executionId>/<fileId>/<safeName>` itself (scan from the token, never from the
body) and echoes `fileId` in the response. The object metadata `x-amz-meta-file-id` and `x-amz-meta-name`
(`encodeURIComponent` of the name, [data model](data-model.md) §9) are signed headers, not hoisted into
the query string, and listed in `headers` with `Content-Type` and `Content-Length`. The runtime must send
exactly the listed headers. The FileRef
the connector already holds is `{id: fileId, name, size, sha256, contentType}`. Errors: 400
`validationFailed` (malformed or duplicate `fileId`, seq out of range, duplicate names in one call, more
than `maxFilesPerAnalysis`, size above `maxFileBytes`), 403 `quotaExceeded` (the storage quota of the scan's
space).

### 8.4 `POST /api/runtime/analyses/status`

```json
{ "seqs": [1234, 1235, 1240] }
```

```json
{
  "items": [
    { "seq": 1234, "status": "succeeded", "round": 1, "attempt": 2 },
    { "seq": 1235, "status": "retrying", "round": 1, "attempt": 1 },
    { "seq": 1240, "status": null, "round": null, "attempt": null }
  ]
}
```

At most 1000 seqs. For a redelivered message `{round: R, attempt: n}`, the runtime acks without running
when the document's round is greater than R, or equal to R with status `succeeded` or `failed`.

### 8.5 `POST /api/runtime/scheduler/resolved`

```json
{
  "epoch": 1,
  "key": "schedule",
  "template": "tranco",
  "scanConfig": { "list": "262W9", "subdomains": false, "offset": 0, "limit": 100000 },
  "provenance": {
    "listId": "262W9",
    "date": "2026-10-20",
    "sourceUrl": "https://tranco-list.eu/download/262W9/100000",
    "sha256": "77aa31c4…",
    "fetchedAt": "2026-10-21T10:00:03.120Z"
  },
  "expectedTotal": 100000
}
```

```json
{
  "stored": true,
  "resolution": {
    "template": "tranco",
    "scanConfig": { "list": "262W9", "subdomains": false, "offset": 0, "limit": 100000 },
    "provenance": { "listId": "262W9", "date": "2026-10-20", "sourceUrl": "https://tranco-list.eu/download/262W9/100000", "sha256": "77aa31c4…", "fetchedAt": "2026-10-21T10:00:03.120Z" },
    "expectedTotal": 100000,
    "at": "2026-10-21T10:00:03.500Z"
  }
}
```

If a resolution for the key already exists, it is returned unchanged with `"stored": false` and the
runtime must use it. `key` is `schedule` (unwrapped template) or `call:<n>`. For key `schedule`,
`expectedTotal` is copied to `stats.expectedTotal`. Errors: 409 `staleEpoch`.

### 8.6 `POST /api/runtime/scheduler/checkpoint`

```json
{ "epoch": 1, "confirmed": 42000, "tailHash": "sha256:9b1c7e2f…" }
```

```json
{ "confirmed": 42000, "tailHash": "sha256:9b1c7e2f…", "serverTime": 1761041000456 }
```

Stored only when `confirmed` is greater than the stored value (otherwise the stored values are returned
unchanged). Stale epoch:

```json
{ "error": { "code": "staleEpoch", "message": "scheduler epoch 1 was superseded", "details": { "currentEpoch": 2 } } }
```

(HTTP 409; the scheduler stops publishing and exits 0.)

### 8.7 `POST /api/runtime/scheduler/done`

Success:

```json
{ "epoch": 1, "outcome": "done", "confirmed": 100000, "tailHash": "sha256:41e0aa5c…" }
```

Failure (non-retryable scheduling error):

```json
{
  "epoch": 1,
  "outcome": "failed",
  "confirmed": 5000,
  "tailHash": "sha256:0c7d…",
  "error": {
    "type": "validation",
    "phase": "schedule",
    "message": "schedule() is not deterministic: item 4999 hash mismatch on resume",
    "retryable": false,
    "attempt": 1,
    "at": "2026-10-21T10:20:00.000Z"
  }
}
```

```json
{ "serverTime": 1761041200456, "scheduling": { "state": "done", "confirmed": 100000 } }
```

Effects: checkpoint stored; `scheduling.state` `done` or `failed` (+ `error`, condition `schedulingFailed`);
the scheduler worker is drained; completion is checked. Idempotent for the same epoch. 409 `staleEpoch`.

### 8.8 `POST /api/runtime/errors`

```json
{
  "fatal": false,
  "error": {
    "type": "platform",
    "phase": "bootstrap",
    "message": "connector did not send hello within 30s",
    "retryable": true,
    "attempt": 0,
    "at": "2026-10-21T10:00:21.000Z",
    "details": { "connectorExitCode": 1 }
  },
  "context": { "stderrTail": "ModuleNotFoundError: No module named 'requests'\n" }
}
```

```json
{ "recorded": true }
```

HTTP 202. Effects: `workers.runtime.lastError`, event `worker.error`, condition `workerErrors`; for the
scheduler with a `schedule`-phase or retryable error, `scheduling.restarts` is incremented and the condition
`schedulerRestarting {restarts, error}` raised, because the runtime restarts the schedule in process (above
`SCANTOR_SCHEDULER_MAX_RESTARTS` scheduling fails instead). `fatal: true` means the runtime exits non-zero next.
`context.stderrTail` ≤ 4 KiB.

## 9. Non-API routes

The orchestrator process has three HTTP listeners. Host checks use the `Host` header as sent (Traefik and
cloudflared preserve it); `X-Forwarded-Host` is never trusted for this.

| Listener | Container port | Accepts `Host` | Serves |
|---|---|---|---|
| dashboard (Nitro) | 3000 | anything except the editor host and the disclaimer host name, which get 421 Misdirected Request; with a tunnel URL, its host only from the socket peer `cloudflared` and from that peer only its host; with only a disclaimer URL, nothing from `cloudflared` or another peer in a `scantor-tunnel` subnet (421 otherwise, [auth](auth.md) §4.5) | UI, `/api/*`, `/mcp`, discovery, the export links `/dl/*`; never editor routes or the disclaimer page; through the tunnel without the refused prefixes and `/dl` (§1.2) |
| editor ([editor](editor.md) §8.1) | 3001 | only the host (and port) of `SCANTOR_EDITOR_URL`; anything else gets 421 | `/_auth` and the proxy; nothing else (no `/api`, no assets) |
| disclaimer ([architecture](architecture.md) §11.11) | 3002, only while `SCANTOR_DISCLAIMER_URL` is set | only the host name of `SCANTOR_DISCLAIMER_URL`, any port (Traefik, the tunnel and the direct port reach it on different ports); anything else gets 421 `text/plain` | the disclaimer page and the opt-out form; nothing else (no `/api`, no `/mcp`, no `/_nuxt`, no SPA) |

| Route | Listener | Purpose |
|---|---|---|
| `/api/auth/*` | dashboard | better-auth (§3) |
| `/.well-known/*` | dashboard | OAuth/MCP discovery, forwarded to better-auth |
| `/mcp` | dashboard | MCP Streamable HTTP (POST; GET/DELETE 405), OAuth bearer or API key ([mcp](mcp.md)) |
| `GET`, `HEAD /dl/{exportId}/{linkToken}/{seal}/{path}` | dashboard | export links of parquet exports (below): 302 to a presigned S3 GET or HEAD; other methods 405 (`Allow: GET, HEAD`); no principal, outside the operation registry and OpenAPI |
| `GET /_icons/*` | dashboard | Nuxt Icon local icon endpoint (`icon.localApiEndpoint`), public static data; outside `/api`, so the principal middleware never guards it ([ui](ui.md) §12) |
| SPA routes (`/`, `/login`, `/setup`, `/oauth/consent`, `/tasks/…`, `/scripts/…`, `/scans/…`, `/editor`, …) | dashboard | Nuxt SPA |
| `GET /_auth?code=…` | editor | redeem the 60 s one-time code, set the host-only `scantor_editor` cookie (HttpOnly, 12 h), redirect to `/?folder=/home/coder/workspace[/<task> \| /.scripts/<script>]`, for a group folder `/?folder=/home/coder/groups/<group>/<task \| .scripts/<script>>`, and without a folder to the multi-root workspace file (`/?workspace=…`) when the editor mounts group workspaces |
| `GET`, `HEAD /` | disclaimer | the published page (200), else the 404 status page; other methods 405 (`Allow: GET, HEAD`) |
| `POST /opt-out` | disclaimer | the opt-out form (below); `GET`/`HEAD /opt-out` redirect (303) to `/#opt-out`, other methods 405 (`Allow: GET, HEAD, POST`) |
| any other path, a target that is not origin-form | disclaimer | 404 status page; 400 for an absolute-form or `//` target |
| `/*` (HTTP and WebSocket) | editor | byte-level relay to the caller's code-server unix socket with `cookie`, `authorization`, `x-api-key`, `x-scantor-*` and forwarding headers stripped and `Set-Cookie` removed from responses; WebSocket upgrades require `Origin` = editor origin; `Content-Security-Policy: frame-ancestors 'self' <dashboard origin>` |

Compose publishes `SCANTOR_PORT` → 3000, `SCANTOR_EDITOR_PORT` → 3001 and `SCANTOR_DISCLAIMER_PORT` → 3002 (ports
overlay); with Traefik the editor router targets 3001 and the disclaimer router (`disclaimer.<SCANTOR_DOMAIN>`)
3002. The tunnel publishes nothing: cloudflared forwards to `orchestrator:3000` and, with a second route for the
disclaimer host, to `orchestrator:3002` on the compose network. The dashboard's `/editor` page only embeds the editor
origin in an iframe.

**Export links** (`/dl`, [architecture](architecture.md) §11.12, [security](security.md) DL-8…DL-13). An export link
is `<SCANTOR_PUBLIC_URL>/dl/<exportId>/<linkToken>/` with `exportId` a lowercase uuid and `linkToken` = `sdl_` + 48
base64url characters (the caller's user id and the export's link epoch under a 128-bit MAC, HKDF label
`export-link`, [architecture](architecture.md) §9; a token minted with admin power MACs the domain
`export-link-admin/v1` instead of `export-link/v1`, with the same grammar). Below it, `<seal>/<path>` is either `o/<object path>`, one of the
export's own objects (`manifest.json`, `SHA256SUMS`, `index.txt`, `index.aria2`, `tables/{analyses,files}/part-<n5>-<writeId>.parquet`,
`lists/files-<n5>-<writeId>.{txt,aria2,sha256}`; never the schema snapshot `source-<id>.json`), or `<44 base64url characters>/files/<seq>/<fileId>/<safeName>`,
one listed file with its file seal (the file's execution id under a MAC over export, seq, execution, file and safe
name). The grammar is `shared/utils/export-paths.ts` (Go twin `internal/exporttables/paths.go`, corpus
`tests/corpora/export-paths.json`); `wget --cut-dirs=4` strips `dl/<exportId>/<linkToken>/<seal>`. The route
`server/routes/dl/[...path].ts` takes every method (a `.get.ts` route would let HEAD and POST fall through to the
SPA), answers in this order, and sets `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and
`X-Robots-Tag: noindex` on every answer (CSP, `nosniff` and HSTS come from the request hook):

| Step | Check | Answer |
|---|---|---|
| 1 | the orchestrator has not finished booting | 503 `unavailable`, `Retry-After: 5` |
| 2 | the client network (IPv4 address, IPv6 /64) had 60 failures (404, 410) within the last minute | 429 `tooManyRequests` ("too many failed download requests from your network; try again in a minute"), `Retry-After: 60`; a warning per network at most once a minute, without the path |
| 3 | the method is not `GET` or `HEAD` | 405 `methodNotAllowed`, `Allow: GET, HEAD` (not a failure) |
| 4 | the raw request target (query ignored, nothing decoded: `o/%6Danifest.json` does not match) fails the grammar; the token's MAC fails; an `o` path is not an object path; a file path fails the grammar or its seal's MAC fails | 404 `notFound` "no download at this link" (the path is never echoed), a failure. No database read has happened |
| 5 | the access decision cannot be read | 503 `unavailable` ("the download cannot be checked right now; try again"; not cached, not a failure) |
| 6 | the access decision denies, or the export's `expiresAt` has passed | 410 `exportGone` "This download link no longer works. Get a current one with getExportLinks (web UI: Download links).", a failure |
| 7 | – | 302 with an empty body and no `Content-Type`, `Location` = a presigned URL of `SCANTOR_S3_PUBLIC_URL` valid 10 minutes: GET with `response-content-disposition` an attachment named after the last path segment (DL-1) and `response-content-type: application/octet-stream`, HEAD without overrides. The object's existence is not checked; S3 answers 404 itself |

Paths with dot segments (`o/../SHA256SUMS`, `%2e%2e`, a `.` or `..` leaf) never reach `/dl`: `01.path` answers them
400 `badRequest` ([auth](auth.md) §5.5). The S3 key comes only from MAC-verified parts of the path and the export
document: `<the export's prefix><object path>` for `o`, `files/<the export's scanId>/<seq>/<executionId>/<fileId>/<safeName>`
for a file, so `/dl` reads no analysis. The access decision ([security](security.md) DL-9), made with fresh reads and
cached for 5 s per export, user, link epoch and admin power (at most 4 096 decisions, negative ones too; concurrent
requests share one computation), allows a link only while the export is a ready parquet export whose `linkEpoch`
equals the token's and whose stored key is its own prefix under its own scan (`exports/<its scanId>/<its id>/`), its
scan is neither `deleting` nor `deleted`, its space is active (a personal space whose user exists and is not banned, a
group that is not being deleted), and the token's user exists, is not banned and is the user of the personal space, a
current member of the group, or an admin whose link was minted with admin power (`loadOwned`'s rule: an admin's
editor key mints a plain link, [auth](auth.md) §5.6). A removal from the group, a
group deletion, a scan move out of the user's spaces, a revocation (`revokeExportLinks`), a deletion, a ban and an admin
demotion therefore end a link at its next decision; the membership and lockout hooks `export-links` flush the cached
decisions of their process at once. A 404 means the link was never valid; a 410 needs a link whose MACs verified, so
it reveals nothing to anyone who never held a working link. Errors use the envelope of §1.7. The access log line of a
`/dl` request carries `exportId` and `linkUserId` once the token verified, the path with the token redacted
(`sdl_***`), and is `debug` for answers below 400 and for 429, `info` otherwise; `scantor_http_requests_total` labels
every `/dl` request with the route `/dl/*`. `/dl` sends no CORS headers.

**The disclaimer listener** answers every request with `cache-control: no-store` (the page may contain the visitor's
address, so no shared cache may store it), and every HTML answer with `content-security-policy: default-src 'none';
style-src 'unsafe-inline'; img-src 'self' https: data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
(no scripts at all), `x-content-type-options: nosniff`, `referrer-policy: same-origin` (`no-referrer` would make
browsers send `Origin: null` on the form's own POST) and, for an https disclaimer URL, HSTS. `GET` and `HEAD` pass a
limiter of 600 requests per client network per minute (429 with `Retry-After: 60`); the page is rendered once per
disclaimer revision and served from that cache with one substitution pass for `{{visitorIp}}`, `{{disclaimerUrl}}` and
the form slot. `POST /opt-out` runs these steps in order, each answering with the page re-rendered around the outcome
(the form keeps the submitted values):

| Step | Check | Answer |
|---|---|---|
| 1 | the page is not published or the form is not active | 404 |
| 2 | burst limiter, before any other work: `max(10, 2 × SCANTOR_OPT_OUT_SUBMISSION_LIMIT)` POSTs per client network per 60 s (every POST that gets here counts, refused ones too) | 429, `Retry-After: 60` |
| 3 | the socket peer is in a subnet of `scantor-sandbox` or `scantor-scripts` (task code, editor terminals, script runs) | 403 |
| 4 | `Sec-Fetch-Site` present and not `same-origin`/`none`; `Origin` present, not `null`, and its host name not the disclaimer host name; `Origin: null` without `Sec-Fetch-Site: same-origin` | 403 |
| 5 | `Content-Type` is not `application/x-www-form-urlencoded` | 415 |
| 6 | the body exceeds 65 536 bytes (declared or streamed) | 413 |
| 7 | the fields are invalid (targets, at most 32 and 4 AS numbers, name, email, message; one error line per problem); master hosts are never checked here | 400 |
| 8 | the honeypot field is filled | 200 with a reference that is stored nowhere |
| 9 | the client network or block exceeded its hourly limit of accepted requests | 429, `Retry-After: 3600` |
| 10 | 1000 requests are pending | 503, `Retry-After: 3600` |
| 11 | accepted: the request is stored `pending`, then steps 9 and 10 are counted again; a submission that the counts now put over a limit deletes its own request and answers as step 9 or 10 would | 200 with the `optOutRequestId` as the reference |

The recount after the insert makes the limits hold under concurrent submissions: concurrent ones may all be refused,
never all accepted. A MongoDB failure in steps 9–11 answers 503 (`Retry-After: 60`). The client address comes from the socket or, behind
a trusted proxy (Traefik with `SCANTOR_TRUST_PROXY=true`, `cloudflared` whenever a tunnel or disclaimer URL is set),
from `X-Forwarded-For` ([auth](auth.md) §4.3); the limits key on its client network (IPv4 address, IPv6 /64) and block
(IPv4 /24, IPv6 /48). No answer says whether a target is already opted out. Each POST logs one line with the HTTP
request id, the client network, the outcome and the status, never a form field; the outcomes are counted in
`scantor_opt_out_submissions_total` ([deployment](deployment.md) §13.1).

## 10. MCP-exposed operations

The operations with `x-mcp: true` are the MCP tools, without a fixed cap ([mcp](mcp.md) §5, §10 decision 12);
tool name = `snake_case(operationId)`. Read tools need `scantor:read`, write tools `scantor:write`, admin tools
`scantor:admin`. Tools returning analysis configs, results, logs or file contents wrap that content as
`{"untrusted_data": …}`; responses are capped at 256 KiB with a truncation note ([mcp](mcp.md)). `/mcp`
also accepts scantor API keys (`Authorization: Bearer sk_scantor_…` or `x-api-key`); their level is
`write`, or `admin` for an admin's `default` key ([mcp](mcp.md) §3.7).
`cancel_scan`, `cancel_script_run`, `update_disclaimer`, `approve_opt_out_request`, `create_opt_out` and
`update_opt_out` are annotated destructive through `x-destructive`, `delete_opt_out` by its method. MCP clamps `wait`
to 50 s.

| Area | Read | Write |
|---|---|---|
| tasks and files | `list_tasks`, `get_task`, `list_task_files`, `read_task_file` | `create_task`, `write_task_files`, `delete_task_file` |
| revisions and test runs | `get_revision`, `get_test_run`, `read_test_run_file` | `publish_revision`, `test_task` |
| catalog | `list_templates`, `get_authoring_guide` | – |
| scans | `list_scans`, `get_scan` | `start_scan`, `pause_scan`, `resume_scan`, `scale_scan`, `cancel_scan`, `retry_failed_analyses`, `restart_scan`, `delete_scan` |
| results | `get_analysis`, `read_analysis_file`, `query_analyses`, `aggregate_analyses`, `get_export` | `export_scan` |
| scripts and files | `list_scripts`, `get_script`, `list_script_files`, `read_script_file` | `create_script`, `write_script_files`, `delete_script_file` |
| script runs | `get_script_run`, `get_script_run_logs`, `read_script_run_output` | `start_script_run`, `cancel_script_run`, `restart_script_run` |
| groups | `list_groups` | – |
| admin | `list_nodes` (with `include: "daemonConfig"` for every node's daemon configuration) | `update_node_daemon_overrides` |
| admin: disclaimer page and opt-outs | `get_disclaimer`, `list_opt_out_requests`, `get_opt_out_request`, `list_opt_outs`, `get_opt_out_blocklist`, `check_opt_out` | `update_disclaimer`, `approve_opt_out_request`, `reject_opt_out_request`, `create_opt_out`, `update_opt_out`, `delete_opt_out` |

`export_scan` takes `format: "parquet"` (its enum comes from the route), and `get_export` then returns the `parquet`
summary with the export manifest's presigned URL and hash, never an export link: `getExportLinks` and
`revokeExportLinks` are not tools (`x-mcp: false`), because an export link is a bearer credential that must not persist
in agent transcripts; agents read `jsonl` exports and point the user to the web UI's "Download links" or
`scantor exports download`.

Not exposed: `createRevisionBundle` and `getRevisionBundle` (`x-mcp: false`). A bundle is an archive of hundreds
of MB that an agent can neither use nor hand on; the bundles guide is an MCP resource (`scantor://guide/bundles`),
so an agent can explain bundles and ask the user to create one in the UI or with `scantor revisions bundle`.
`getNode` (`list_nodes` with `include` carries the same daemon configuration), `deleteNodeDaemonOverrides` (a
patch with `null` members removes overrides too), `getNodeOverview` and `getNodeMetrics` (the node canvas's poll and
the metrics card's history: `list_nodes` already carries each node's latest `metrics`, and every read would turn the
live interval on) are not exposed either. Of the group operations only `listGroups` is
a tool (its items carry no member identities); group administration, the move operations (they revoke other members'
access) and `getScanRevision` are not. Of the disclaimer and opt-out operations, `previewDisclaimer` (the
dashboard's preview; an agent reads the content with `get_disclaimer`), `getOptOut` (`list_opt_outs` carries the
same fields except an AS number's prefixes), `refreshOptOuts` (the daily refresh and every change already create the
job), `deleteOptOutRequest` and `deleteOptOutRequests` (they delete a submitter's data), `exportOptOuts` and
`importOptOuts` (a file of the whole list for an admin; an import adds up to 10 000 targets at once, too much
coverage for one tool call that text in a request could prompt) and `getNodeOptOut` (a node route) are not tools. Request text and opt-out values come from anonymous visitors of the disclaimer page and are
wrapped as untrusted data, and the opt-out write tools obey the same server-side bounds and `confirm` rule as every
other channel (§4.25). The task and script tools take qualified names (`team-a/echo`, up to 129
characters), `create_task`, `create_script` and `start_scan` take `group`, the list tools the space selectors, and
`restart_script_run` takes `secrets`; all of it comes from the route metadata. `start_scan` therefore also carries
the admin-only `nodeAllocations` of `StartScan`, which only an admin's admin-level session may use (403
`adminRequired` otherwise), while `updateScanNodeAllocations` is not a tool: like node management it stays in the
dashboard and the CLI.

## 11. Decisions made in this document

The lead's round-1 rulings accepted items 1, 3, 11, 14 and 16 explicitly; the other items stand as written.
Item 18 records a round-1 ruling.

1. **Error codes and all enum values are camelCase** (`notFound`, `invalidState`), consistent with
   decisions §2 (`taskError`).
2. **`x-read-only` extension** for side-effect-free POST operations (query, aggregate, estimate) so MCP scope
   `scantor:read` covers them.
3. **Tools routes live under `/api/tools/*`** (`/api/tools/session`, `/api/tools/forward-auth`) instead of
   `/api/auth/forward`, to avoid colliding with the better-auth catch-all.
4. **The runtime state poll is `POST /api/runtime/state`** because it carries `busy[]`; bootstrap and state
   return `action: run|drain|stop`.
5. **Creates always return 201**; asynchronous deletes and retry-failed return 202 with a `JobRef`; lifecycle
   actions are idempotent for the current state.
6. **Admins pass ownership checks** on addressed resources; top-level creates can only reference resources of
   the new resource's space; derived resources inherit the parent's space (decision 23).
7. **Reserved task names** `upload`, `import-git`, `new`, `latest` (static route segments).
8. **File downloads are addressed as `/api/analyses/{analysisId}/files/{fileId}`**; test-run files under
   `/api/test-runs/{id}/files/{fileId}`. Their inline content is the sub-resource `…/files/{fileId}/content`
   (`readAnalysisFile`, `readTestRunFile`), paged by byte offset.
9. **`Scantor-Wait` response header**, `SCANTOR_MAX_CONCURRENT_WAITS`, and a `wait` on `getJob` and
   `getWorkerLogs`.
10. **Worker on-demand log tails** go through `logRequests` in assignments and
    `POST /api/node/workers/{workerId}/logs`.
11. **Version window**: same or previous minor for `/api/node/*` and `/api/runtime/*` (426 otherwise).
12. **`/api/jobs` routes** expose job progress (task/user deletion, retry-failed) to the UI and CLI.
13. **`x-session-only` and `x-destructive`** extensions (adopted from [auth](auth.md) §15 and [mcp](mcp.md)),
    enforced and consumed centrally; the generated OpenAPI test checks their placement.
14. **Image tag rule for `cliImage` and `NodeJoin`**: the orchestrator version when it is a release version
    `X.Y.Z`, otherwise `SCANTOR_IMAGE_TAG`, so builds from `main` (whose version is a `git describe` string)
    still hand out pullable images.
15. **Runtime-generated `fileId`** in presign requests (adopted from [runtime](runtime.md) §18): the server
    validates the ids and still builds every key.
16. **Two listeners** (dashboard 3000, editor 3001) replace Host dispatch inside Nitro (adopted from
    [editor](editor.md) §11.1).
17. **Admin node detail routes** `listNodeWorkers` and `listNodeEvents` (requested by [ui](ui.md) §16);
    both are served by existing indexes.
18. **forwardAuth redirects browsers**: `toolsForwardAuth` answers a browser request without a valid tools
    cookie with 302 to `/api/tools/session?target=<target>` instead of 401, so an admin opening a tool URL
    directly gets a cookie without a detour through `/admin/tools`.
19. **Scripts** get three user tags (`scripts`, `script-files`, `script-runs`) and a machine API
    (`/api/script-runtime/*`, scope `scriptRun`) bound to a network as well as a token; the analysis stream is
    NDJSON with checkpoint lines instead of pages, and output bytes move as presigned multipart uploads
    ([scripts](scripts.md) §15). MCP gets 13 script tools; a run over all analyses needs `confirm: true` through
    MCP, like a large scan.
20. **A revision's bundle is a singular sub-resource** (`…/revisions/{revision}/bundle`) without a bundle id in
    the path: one bundle per revision, created idempotently by `POST` and read by `GET`, replaced instead of
    listed or deleted, and resolved like every revision route (`resolveTask` + `resolveTaskRevision`). Its
    representation carries the recipient's `commands`, the single source of the copy-paste lines of the UI and
    the CLI, and a download presigned on every read, like exports.
21. **The tunnel URL is a second origin, not a second API** ([auth](auth.md) §4.5): tunnel requests reach the same
    routes with the same principals, and no route, operation or error code is added. The refused prefixes answer
    the existing 404 `notFound`, so they reveal nothing an unknown path would not; a mismatch gets the dashboard
    listener's `text/plain` 421; `wait` is clamped to 90 s, below Cloudflare's 125 s Proxy Read Timeout. `InstanceInfo` gains
    `origin`, `tunnelUrl` and `features.downloads`, and its `mcpUrl`, `features` and `limits` follow the request's
    origin, so clients learn what the origin they use offers without comparing URLs.
22. **Daemon overrides are a sub-resource named after what it changes** (`/api/nodes/{nodeId}/daemon-overrides`,
    `updateNodeDaemonOverrides` and `deleteNodeDaemonOverrides`, [architecture](architecture.md) D27): the PATCH body
    is the overrides, not the reported daemon configuration, and `delete` is an allowed verb where `reset` is not.
    Reading stays on the `Node` (`daemonConfig`, in full on `getNode` and with `include=daemonConfig` on
    `listNodes`, so lists stay small by default). A dedicated 409 `daemonOverridesUnavailable` with
    `details.reason` tells the UI and the CLI why a node cannot take overrides, which `invalidState` cannot express
    for a node that is online but runs an older daemon. Daemon-reported sub-reports (`daemonConfig`,
    `info.resolver`) are parsed apart from the heartbeat and never fail it (§7.3), and their wire names keep
    `overridesRev`/`appliedOverridesRev` apart from the assignments `rev`/`appliedRev`. `updateNodeDaemonOverrides`
    is an admin MCP tool ([mcp](mcp.md) §10 decision 16).
23. **Spaces instead of owners** ([architecture](architecture.md)): access follows the space of a resource (a
    personal space or a group space), never its creator, so `userId` becomes the immutable creator and the new
    `ownerId`, `groupId` and `group` say where a resource lives. The scope name `owner` stays. A bare name always means
    the caller's personal space, and group resources are addressed by qualified names `<group>/<name>` (one `%2F`
    path segment, so every route keeps its shape) rather than by a new path prefix; the group part is the immutable
    name, never the id, so a reference stays readable and stable. Lists of spaced resources share one set of space
    selectors (`group`, `userId`, `mine`, at most one), while the reference lists `listCredentials` and `listUploads`
    show exactly one space, the one a create would draw from (`group`, or `userId` so admins can pick the references
    of another user's personal task). Groups are admin-managed and have no roles; only
    `listGroups` is an MCP tool, and its summaries carry no member identities. A group that still holds resources
    cannot be deleted (a new 409 `groupInUse` with counts, which `invalidState` cannot express), so nothing is ever
    deleted implicitly with a group.
24. **Moves are synchronous `POST …/move` actions** with the target as `{group: string | null}`, one per spaced
    resource kind, answering the moved representation (200) instead of a `JobRef`: the work is one conditional update
    plus, for tasks and scripts, one folder rename, and interrupted moves are settled by the GCs. `null` always means
    the caller's own personal space, so even an admin never places a resource in another user's personal space.
    Moves are `x-destructive` (they revoke access) and not MCP tools. Their refusals reuse `alreadyExists`,
    `invalidState` and `uploadInUse` with counts in `details`, never ids of other spaces.
25. **The disclaimer page is not an API** ([architecture](architecture.md) D29): the public page and its form live on
    a third listener (container port 3002) outside `/api`, so the public scope stays exactly health, docs and setup
    status, the operation registry and its tests are unchanged, the form is a plain urlencoded POST without
    JavaScript, and the API's JSON-only rule (415) holds. Its 403, 413, 415 and 429 answers are HTML status pages,
    not the error envelope. The admin side is two tags of admin operations (`disclaimer`, `opt-outs`; the request
    routes belong to `opt-outs`): the content has an optimistic `revision` (409 `invalidState` with
    `details.revision`) because two admins or an admin and an agent may edit it; the opt-out request id is
    `optOutRequestId` everywhere, because `requestId` is the HTTP request id. No error code is added:
    `invalidState`, `alreadyExists`, `validationFailed` and `confirmationRequired` (422 for a broad approval or create
    without `confirm`, never for `updateOptOut`) cover every refusal. The node side is a descriptor in the assignments
    plus a separate fetch of the full list (`GET /api/node/opt-out`), so the long-poll stays small; the fetch answers
    no 304, because the daemon decides by the descriptor's revision and `sha256` alone. Twelve operations are admin MCP
    tools, so an agent can review requests with the user; the four that add coverage or change the page are
    `x-destructive`.
26. **Export links are a non-API route with a per-user token in the path** ([architecture](architecture.md) D33):
    download tools (wget, aria2c) send no headers a user could configure once per export, so the credential is a
    path segment, and `/dl` lives outside `/api` (no principal, operation registry, OpenAPI entry or authorization
    matrix row, like `/mcp`) on a method-less route that answers only `GET` and `HEAD`. The token carries its user
    and the export's link epoch, so every MAC is checked before any read and the access decision runs per request; a
    link is minted per `getExportLinks` call and never stored, and `revokeExportLinks` is one increment. Links of
    ready parquet exports come only from that operation (owner, `x-mcp: false`, logged), never from a representation.
    Two error codes are added: `exportLimitReached` (409), because `quotaExceeded` means storage and the per-scan cap
    of parquet exports is a count, and `exportGone` (410), which only `/dl` answers and only for a link whose MACs
    verified, so that wget and aria2c users see why a once-valid link stopped while forged links stay 404. Parquet is
    a background format only: `exportScanInline` keeps `jsonl` and `csv`, and `fields` is refused for parquet,
    whose tables always hold every column but `userId`. The routes `getExport` and `deleteExport` moved to
    `exports/[exportId]/index.{get,delete}.ts` (paths unchanged) to make room for `exports/[exportId]/links.*`.

## 12. Future extensions

| Extension | Accommodation |
|---|---|
| STS S3 credentials, multipart > 5 GiB | `bootstrap.uploads.mode` enum gains `sts`; a new `POST /api/runtime/s3-credentials` route; presign stays for small files. |
| `ctx.memo` | `POST /api/runtime/scheduler/resolved` already stores keyed values; add a `memo` key kind with a size cap. |
| Cron / recurring scans | New tag `schedules` with `listSchedules`, `createSchedule`, … creating scans through `startScan`'s validation. |
| Multi-replica orchestrator | `wait` uses change streams (works across replicas); MCP internal capabilities and SSE in-process streams would move to MongoDB/RabbitMQ. |
| Per-process multiplexing | State poll `busy[]` already carries `executionId`; no API change. |
| Group roles (for example read-only members) | Access is decided by the helpers of `server/utils/authz.ts` from the request's memberships; a role per member in `groups` adds an operation check there, and `GroupMember` gains a `role`. |
| Cross-space references (a group scan reading a member's personal upload) | References are resolved by one helper (`spaceRef`, target space only); a reference list could offer a second space and the check could accept it, without a route change. |
| More notification channels (webhooks, email) | `NotificationSettings` holds one object per channel kind beside `ntfy`, triggers are one catalog (`shared/utils/notifications.ts`), and delivery is one job kind that can dispatch by channel. |
| More MCP tools | Set `x-mcp: true` on the route ([mcp](mcp.md) §8); the catalogue is generated and has no fixed cap, so only the curation of [mcp](mcp.md) §5 decides. |
| Scheduled or local script runs | New routes calling the same run start service; the script runtime API needs no change ([scripts](scripts.md) §16). |
| API versioning | A future breaking change would add `/api/v2/*` routes beside the current ones; machine APIs already negotiate versions. |
| Scoped or read-only API keys | `apikey.permissions` exists; the operation registry already knows `x-read-only`, `x-admin-only` and `x-session-only`, so a key level maps onto the same checks as MCP levels. |
| More admin tools (Prometheus, Grafana) | `adminTools.items` is data; a new `target` adds one forwardAuth router and one item. |
| Export links for browser readers (duckdb-wasm), for JSONL and CSV exports, or a longer export retention | `/dl` sets its headers in one handler, so CORS would be one more header set for the dashboard origin; links address the export's own objects by path below `o/`, which a single-object export would reuse; `expiresAt` is the only clock of a link ([architecture](architecture.md) §14). |
| A programmatic opt-out submission (JSON) or a verified one | The form's submission is one service function (`submitOptOutRequest`) behind the listener; a JSON body on the same listener, or a verification step before `pending`, would reuse it and its limits without touching `/api`. |

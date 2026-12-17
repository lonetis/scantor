import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import type { CallToolResult, Tool } from '@modelcontextprotocol/client'
import type { Account, CreatedApiKey } from '#shared/types/account'
import type { ItemList, Page } from '#shared/types/common'
import type { Credential } from '#shared/types/credentials'
import type { Export } from '#shared/types/exports'
import type { Group, GroupSummary } from '#shared/types/groups'
import type { NodeWithToken } from '#shared/types/nodes'
import type { OptOut, OptOutRequest } from '#shared/types/opt-outs'
import type { Scan } from '#shared/types/scans'
import type { Script, ScriptRun } from '#shared/types/scripts'
import type { Task } from '#shared/types/tasks'
import type { TestRun } from '#shared/types/test-runs'
import type { Upload } from '#shared/types/uploads'
import type { Worker } from '#shared/types/workers'
import { ACTIVE_WORKER_STATES } from '#shared/utils/enums'
import { ApiClient, ok } from '../helpers/api-client'
import {
  buildRequest,
  describe as describeAnswer,
  errorCode,
  FAKE_SETUP_TOKEN,
  idsOfA,
  idsOfG,
  isAccountScoped,
  isDestructive,
  isOk,
  isRead,
  networkRequest,
  operationsOf,
  Principals,
  referencesOwned,
  scopeOf,
  send,
  takesTargetSpace,
  type Answer,
  type PrincipalName,
} from '../helpers/authz-matrix'
import {
  clientFor,
  createMatrixOptOuts,
  deleteMatrixOptOuts,
  fingerprint,
  groupPrefix,
  loadSeed,
  representationsOfA,
  representationsOfGroup,
  type MatrixOptOuts,
  type Seed,
} from '../helpers/authz-seed'
import { GIT_REPOS } from '../helpers/fixtures-server'
import { addGroupMember, createGroup, deleteGroupAndResources, getGroup, listAll, qualifiedName, qualifiedRevision, removeGroupMember } from '../helpers/groups'
import { stackKeys } from '../helpers/keys'
import { connectWithGrant, registerMatrixClient, type McpGrant } from '../helpers/authz-mcp'
import { connectMcpWithKey, DEFAULT_MCP_SCOPES, resultText } from '../helpers/mcp'
import type { OpenApiIndex, OpenApiOperation } from '../helpers/openapi'
import { domainListChangeFixture } from '../helpers/opt-outs'
import { cancelAndDeleteScan, SMALL_SETTINGS, startScan } from '../helpers/scans'
import { fetchFromScriptsNetwork } from '../helpers/security-scripts'
import { isTunnelRefusedPath } from '../helpers/tunnel'
import { createUser, deleteUser, newApiContext, signedInContext } from '../helpers/users'
import { OWNED_PARAMS, REQUESTS, type Ids } from './requests'
import { expect, test as base, unique } from '../fixtures'

// The generated authorization matrix (docs/security.md §7, docs/testing.md §8.5). Every operation of the live OpenAPI
// document is called by every principal of its scope's row, with the request authz/requests.ts builds for it against
// the resources the authz-setup project seeded (.auth/authz.json): anonymous callers, user B with A's ids, A, the
// admin (session and `default` key), an admin's `editor` key, node, worker and script-run tokens, setup tokens and
// tools cookies; and for group G's space, its members A and M, the former member X, the non-member B and the admin,
// who is no member either. The script runtime API answers only peers on the scripts network, so its credential checks also run
// from a container there (helpers/security-scripts.ts); the security specs prove what a running run's token reaches.
// The machine, tools, registry and editor operations are also sent through the stack's stand-in Cloudflare Tunnel,
// where they do not exist. The tests are fixed per principal and scope and loop over the operations at run time, so a new operation is covered
// without a new test (and fails until requests.ts has its factory). Reads run first; destructive operations run last
// on throwaway copies; after all of B's attempts the fingerprint of A's GET representations is unchanged.

interface MatrixFixtures {
  seed: Seed
  principals: Principals
}

const test = base.extend<MatrixFixtures>({
  seed: async ({}, use, testInfo) => use(loadSeed(testInfo)),
  principals: async ({ seed }, use) => {
    const principals = new Principals(seed)
    await use(principals)
    await principals.dispose()
  },
})

// The admin case creates and deletes a domain opt-out, which replaces every node resolver: it holds the domain list
// shared (helpers/opt-outs.ts withDomainListChange).
const domainListTest = test.extend<{ domainListChange: void }>({ domainListChange: [domainListChangeFixture, { auto: true }] })

// The matrix uses the seeded principals only: the worker's own tenant is never created.
test.use({ storageState: { cookies: [], origins: [] } })

const NOT_FOUND = 'notFound'
/** Scan settings whose workers can never be placed (no node is in this pool): such a scan starts but never runs. */
const UNPLACEABLE = { ...SMALL_SETTINGS, nodeSelector: { pool: 'authz-matrix-nowhere' } }
/**
 * Script-run settings above every instance cap (SCANTOR_SCRIPT_RUN_MAX_CPUS) but within the request schema: a start
 * that passes the script and scan checks answers 400 validationFailed instead of creating a run.
 */
const OVER_CAP = { resources: { cpus: 1024 } }

/** The `Cookie` header of a saved session (storage state). */
function sessionCookie(state: string): string {
  return (JSON.parse(readFileSync(state, 'utf8')) as { cookies: { name: string; value: string }[] }).cookies.map((c) => `${c.name}=${c.value}`).join('; ')
}

/**
 * Destructive operations in an order that keeps parents alive until their children were tried: the deletions of a
 * task, a scan, a script and an export (whose links revokeExportLinks addresses) come last.
 */
const PARENT_DELETIONS = new Set(['deleteTask', 'deleteScan', 'deleteScript', 'deleteExport'])
function destructiveRank(op: OpenApiOperation): number {
  if (PARENT_DELETIONS.has(op.operationId)) return 3
  return op.method === 'delete' ? 2 : 1
}
const byDestructiveOrder = (x: OpenApiOperation, y: OpenApiOperation) => destructiveRank(x) - destructiveRank(y) || x.operationId.localeCompare(y.operationId)

/** Owner operations that address or reference A's resources, excluding account-scoped ones when asked. */
function crossTenantOperations(openapi: OpenApiIndex, filter: (op: OpenApiOperation) => boolean): OpenApiOperation[] {
  return operationsOf(openapi, 'owner').filter((op) => referencesOwned(op) && filter(op))
}

async function expectStatus(principal: string, op: OpenApiOperation, answer: Answer, status: number, code?: string): Promise<void> {
  expect.soft(answer.status, `${principal}: ${describeAnswer(op, answer)}`).toBe(status)
  if (code !== undefined) expect.soft(errorCode(answer), `${principal}: ${describeAnswer(op, answer)}`).toBe(code)
}

// ── throwaway copies of a space's resources ──────────────────────────────────────────────────────────

interface Throwaways {
  ids: Ids
  cleanup(): Promise<void>
}

/** A space whose resources a case addresses: who acts in it, its seeded ids, and its group (none for a personal space). */
interface SpaceUnderTest {
  storageState: string
  ids: Ids
  group?: string
}

/** A's personal space, acted on as A. */
const spaceOfA = (seed: Seed): SpaceUnderTest => ({ storageState: seed.a.storageState, ids: idsOfA(seed) })
/** G's space, acted on as M (a member who never made A's resources there). */
const spaceOfG = (seed: Seed): SpaceUnderTest => ({ storageState: seed.m.storageState, ids: idsOfG(seed), group: seed.g.id })

/**
 * Copies of a space's addressable resources (A's by default), created in that space by its user, for destructive cases
 * and for the members' and the admin's mutations: a scaffold task, a scan of the seeded `alpha` revision (its workers
 * can never be placed, so it never runs), an export of the seeded scan, a list upload, a git credential, an API key of
 * the acting user and a scaffold script. The seeded completed test run and script run stand in for copies: the only
 * destructive operations on them, cancelTestRun and cancelScriptRun, cannot change a finished run. Nothing of the
 * seeded resources is changed by creating the copies, so the fingerprints stay valid. `cleanup` removes whatever is
 * left of them (404 counts as removed).
 */
async function createThrowaways(seed: Seed, openapi: OpenApiIndex, space: SpaceUnderTest = spaceOfA(seed)): Promise<Throwaways> {
  const a = await clientFor(openapi, { storageState: space.storageState })
  const name = unique('authz-copy')
  // The scan lands in the revision's space without a `group`; everything else names the group.
  const group = space.group === undefined ? {} : { group: space.group }
  const [task, scan, exported, upload, credential, key, script] = await Promise.all([
    a.call<Task>('createTask', { body: { name, language: 'python', ...group } }).then((r) => ok(r, 'createTask')),
    startScan(a, { revision: space.ids.revision, name, scanConfig: { items: ['authz-copy'] }, settings: UNPLACEABLE }),
    a.call<Export>('exportScan', { path: { scanId: space.ids.scanId }, body: { format: 'csv' } }).then((r) => ok(r, 'exportScan')),
    a
      .call<Upload>('createUpload', {
        body: Buffer.from(`${name}.example\n`),
        headers: { 'Content-Type': 'text/plain' },
        query: { name: `${name}.txt`, kind: 'list', ...group },
      })
      .then((r) => ok(r, 'createUpload')),
    a
      .call<Credential>('createCredential', {
        body: { kind: 'gitToken', name, host: space.ids.gitHost, username: 'authz', token: 'authz-token', ...group },
      })
      .then((r) => ok(r, 'createCredential')),
    a.call<CreatedApiKey>('createApiKey', { body: { name: name.slice(0, 32), expiresInDays: 1 } }).then((r) => ok(r, 'createApiKey')),
    a.call<Script>('createScript', { body: { name, ...group } }).then((r) => ok(r, 'createScript')),
  ])
  for (const copy of [task, scan, upload, credential, script]) expect(copy.groupId, 'the copy lives in the space').toBe(space.ids.space)
  const ids: Ids = {
    ...space.ids,
    task: task.id,
    scanId: scan.id,
    exportId: exported.id,
    uploadId: upload.id,
    credentialId: credential.id,
    keyId: key.apiKey.id,
    script: script.id,
  }
  return {
    ids,
    cleanup: async () => {
      // Only what keeps the platform busy is waited for: the copy scan is cancelled (its workers never ran). Every other
      // deletion is fired at once; a task still held by its scan (409 taskInUse) is left to the teardown (A's purge, or
      // the sweep of G's space).
      try {
        await cancelAndDeleteScan(a, scan.id)
        const answers = await Promise.all([
          a.call('deleteExport', { path: { exportId: exported.id } }),
          a.call('deleteUpload', { path: { uploadId: upload.id } }),
          a.call('deleteCredential', { path: { credentialId: credential.id } }),
          a.call('deleteApiKey', { path: { keyId: key.apiKey.id } }),
          a.call('deleteTask', { path: { task: task.id } }),
          a.call('deleteScript', { path: { script: script.id } }),
        ])
        for (const answer of answers) expect([200, 202, 204, 404, 409], `cleanup of a copy answered ${answer.status}`).toContain(answer.status)
      } finally {
        await a.request.dispose()
      }
    },
  }
}

/** The copies still exist in their space and were not acted on (read as the space's user, A by default). */
async function expectThrowawaysIntact(seed: Seed, openapi: OpenApiIndex, ids: Ids, space: SpaceUnderTest = spaceOfA(seed)): Promise<void> {
  const a = await clientFor(openapi, { storageState: space.storageState })
  try {
    const task = await a.call<Task>('getTask', { path: { task: ids.task } })
    expect(task.status).toBe(200)
    expect(task.body.groupId, 'the task copy is still in its space').toBe(ids.space)
    expect((await a.call('readTaskFile', { path: { task: ids.task }, query: { path: 'scantor.yaml' } })).status, 'the manifest of the copy').toBe(200)
    const scan = await a.call<Scan>('getScan', { path: { scanId: ids.scanId } })
    expect(scan.status).toBe(200)
    expect(['cancelled', 'deleting', 'deleted']).not.toContain(scan.body.state)
    const run = await a.call<TestRun>('getTestRun', { path: { testRunId: ids.testRunId } })
    expect(run.status).toBe(200)
    expect(run.body.state, 'the seeded test run is still completed').toBe('completed')
    expect((await a.call('getExport', { path: { exportId: ids.exportId } })).status).toBe(200)
    const upload = await a.call<Upload>('getUpload', { path: { uploadId: ids.uploadId } })
    expect(upload.status).toBe(200)
    expect(upload.body.groupId, 'the upload copy is still in its space').toBe(ids.space)
    const credentials = ok(await a.call<ItemList<Credential>>('listCredentials', { query: space.group ? { group: space.group } : {} }), 'listCredentials')
    expect(credentials.items.map((c) => c.id)).toContain(ids.credentialId)
    const keys = ok(await a.call<ItemList<{ id: string }>>('listApiKeys'), 'listApiKeys')
    expect(keys.items.map((k) => k.id)).toContain(ids.keyId)
    const script = await a.call<Script>('getScript', { path: { script: ids.script } })
    expect(script.status, 'the script copy').toBe(200)
    expect(script.body.groupId, 'the script copy is still in its space').toBe(ids.space)
    expect(
      (await a.call('readScriptFile', { path: { script: ids.script }, query: { path: 'scantor-script.yaml' } })).status,
      'the manifest of the script copy',
    ).toBe(200)
    const scriptRun = await a.call<ScriptRun>('getScriptRun', { path: { scriptRunId: ids.scriptRunId } })
    expect(scriptRun.status).toBe(200)
    expect(scriptRun.body.state, 'the seeded script run is still completed').toBe('completed')
  } finally {
    await a.request.dispose()
  }
}

interface OwnCopies extends Throwaways {
  /** whether a scan was made (it needs a revision of the user's own) */
  hasScan: boolean
  /** the copies are still in the user's personal space (read as the user) */
  expectPersonal(): Promise<void>
}

/**
 * A user's own resources in the personal space, for the cases that create in or move into another space: a scaffold
 * task and script, a list upload, a git credential and, given a revision of the user's, a scan of it whose workers can
 * never be placed. The other ids stay A's.
 */
async function personalCopies(seed: Seed, openapi: OpenApiIndex, storageState: string, revision?: string): Promise<OwnCopies> {
  const client = await clientFor(openapi, { storageState })
  const name = unique('authz-own')
  const [task, script, upload, credential, scan] = await Promise.all([
    client.call<Task>('createTask', { body: { name, language: 'python' } }).then((r) => ok(r, 'createTask')),
    client.call<Script>('createScript', { body: { name } }).then((r) => ok(r, 'createScript')),
    client
      .call<Upload>('createUpload', {
        body: Buffer.from(`${name}.example\n`),
        headers: { 'Content-Type': 'text/plain' },
        query: { name: `${name}.txt`, kind: 'list' },
      })
      .then((r) => ok(r, 'createUpload')),
    client
      .call<Credential>('createCredential', { body: { kind: 'gitToken', name, host: idsOfA(seed).gitHost, username: 'authz', token: 'authz-token' } })
      .then((r) => ok(r, 'createCredential')),
    revision ? startScan(client, { revision, name, scanConfig: { items: ['authz-own'] }, settings: UNPLACEABLE }) : Promise.resolve(undefined),
  ])
  const ids = idsOfA(seed, {
    task: task.id,
    script: script.id,
    uploadId: upload.id,
    credentialId: credential.id,
    ...(revision && scan ? { revision, scanId: scan.id } : {}),
  })
  return {
    ids,
    hasScan: scan !== undefined,
    expectPersonal: async () => {
      const spaces = [
        ok(await client.call<Task>('getTask', { path: { task: task.id } }), 'getTask').groupId,
        ok(await client.call<Script>('getScript', { path: { script: script.id } }), 'getScript').groupId,
        ok(await client.call<Upload>('getUpload', { path: { uploadId: upload.id } }), 'getUpload').groupId,
        ok(await client.call<ItemList<Credential>>('listCredentials'), 'listCredentials').items.find((c) => c.id === credential.id)?.groupId,
        ...(scan ? [ok(await client.getScan(scan.id), 'getScan').groupId] : []),
      ]
      expect(spaces, 'the own resources are still in the personal space').toEqual(spaces.map(() => null))
    },
    cleanup: async () => {
      try {
        if (scan) await cancelAndDeleteScan(client, scan.id)
        const answers = await Promise.all([
          client.call('deleteUpload', { path: { uploadId: upload.id } }),
          client.call('deleteCredential', { path: { credentialId: credential.id } }),
          client.call('deleteTask', { path: { task: task.id } }),
          client.call('deleteScript', { path: { script: script.id } }),
        ])
        for (const answer of answers) expect([200, 202, 204, 404, 409], `cleanup of an own resource answered ${answer.status}`).toContain(answer.status)
      } finally {
        await client.request.dispose()
      }
    },
  }
}

/** Pages through a list (newest first, 200 per page) until `found` matches an item or the list ends. */
async function findInList<T>(
  client: ApiClient,
  operationId: string,
  query: Record<string, string | number>,
  found: (item: T) => boolean,
): Promise<T | undefined> {
  let cursor: string | undefined
  for (let page = 0; page < 100; page++) {
    const body = ok(await client.call<Page<T>>(operationId, { query: { ...query, limit: 200, cursor }, validate: false }), operationId)
    const hit = body.items.find(found)
    if (hit || !body.nextCursor) return hit
    cursor = body.nextCursor
  }
  throw new Error(`${operationId}: more than 100 pages`)
}

// ── the matrix ────────────────────────────────────────────────────────────────────────────────────────

test.describe('authorization matrix', () => {
  test('authz/requests.ts covers every operation of the document', { tag: ['@AUTHZ-001', '@AUTHZ-002'] }, ({ openapi, seed }) => {
    const ids = idsOfA(seed)
    const problems: string[] = []
    for (const op of openapi.operations.values()) {
      try {
        buildRequest(op, ids)
      } catch (error) {
        problems.push(String((error as Error).message))
      }
    }
    expect(problems).toEqual([])
    expect(
      Object.keys(REQUESTS).filter((id) => !openapi.operations.has(id)),
      'factories of operations the document does not have',
    ).toEqual([])
    for (const op of openapi.operations.values()) {
      for (const param of op.parameters.filter((p) => p.in === 'path')) {
        // Platform and admin-only resources: users, nodes, the catalog, and the opt-outs and their requests (no space).
        if (['userId', 'nodeId', 'template', 'language', 'guide', 'optOutId', 'optOutRequestId'].includes(param.name)) continue
        expect.soft(OWNED_PARAMS.has(param.name), `{${param.name}} of ${op.operationId} is classified as an owned resource`).toBe(true)
      }
    }
    // Every operation that takes a target space has the request that names a group, and only those.
    const targets = [...openapi.operations.values()].filter((op) => takesTargetSpace(op, openapi)).map((op) => op.operationId)
    expect(
      Object.keys(REQUESTS)
        .filter((id) => REQUESTS[id]!.intoGroup !== undefined)
        .sort(),
      'intoGroup requests of the operations that take a target space',
    ).toEqual(targets.sort())
  })

  test('every owner-scope operation answers 401 to anonymous callers', { tag: ['@AUTHZ-001'] }, async ({ openapi, seed, principals }) => {
    const ids = idsOfA(seed)
    const operations = operationsOf(openapi, 'owner')
    expect(operations.length).toBeGreaterThan(50)
    for (const name of ['anonymous', 'invalidBearer', 'invalidApiKey'] as const) {
      const context = await principals.get(name)
      for (const op of operations) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 401, 'unauthorized')
    }
  })

  test(
    'machine credentials are never user principals on owner and admin operations',
    { tag: ['@AUTHZ-001', '@AUTHZ-008', '@AUTHZ-017'] },
    async ({ openapi, seed, principals }) => {
      const ids = idsOfA(seed, { userId: randomUUID(), nodeId: randomUUID() })
      for (const name of ['nodeToken', 'workerToken', 'scriptRunToken', 'setupToken'] as const) {
        const context = await principals.get(name)
        for (const op of [...operationsOf(openapi, 'owner'), ...operationsOf(openapi, 'admin')]) {
          await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 401, 'unauthorized')
        }
      }
    },
  )

  test.describe('user B with A’s ids', () => {
    // Reads, then mutations of A's real resources, then destructive operations on copies, then the fingerprint:
    // in this order, in one worker, and each test still runs when an earlier one failed.
    test.describe.configure({ mode: 'default' })

    test('B’s reads of A’s resources answer 404', { tag: ['@AUTHZ-002'] }, async ({ openapi, seed, principals }) => {
      const ids = idsOfA(seed)
      const reads = crossTenantOperations(openapi, (op) => isRead(op))
      expect(reads.map((op) => op.operationId)).toEqual(
        expect.arrayContaining([
          'getTask',
          'getRevision',
          'getScan',
          'getAnalysis',
          'getFileDownload',
          'getTestRun',
          'getExport',
          'getExportLinks',
          'getUpload',
          'getJob',
          'getScript',
          'getScriptRun',
          'getScriptRunLogs',
          'readScriptRunOutput',
          'getScriptRunSourceDownload',
        ]),
      )
      for (const name of ['bSession', 'bKey'] as const) {
        const context = await principals.get(name)
        for (const op of reads) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 404, NOT_FOUND)
      }
    })

    test('B’s mutations of A’s resources answer 404', { tag: ['@AUTHZ-002'] }, async ({ openapi, seed, principals }) => {
      const ids = idsOfA(seed)
      const mutations = crossTenantOperations(openapi, (op) => !isRead(op) && !isDestructive(op))
      expect(mutations.map((op) => op.operationId)).toEqual(
        expect.arrayContaining([
          'updateCredential',
          'writeTaskFiles',
          'publishRevision',
          'pauseScan',
          'scaleScan',
          'restartScan',
          'exportScan',
          'testTask',
          'writeScriptFiles',
          'startScriptRun',
          'restartScriptRun',
        ]),
      )
      for (const name of ['bSession', 'bKey'] as const) {
        const context = await principals.get(name)
        for (const op of mutations) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 404, NOT_FOUND)
      }
    })

    test(
      'B’s destructive operations on copies of A’s resources answer 404 and leave them intact',
      { tag: ['@AUTHZ-002'] },
      async ({ openapi, seed, principals }) => {
        const copies = await createThrowaways(seed, openapi)
        try {
          const destructive = crossTenantOperations(openapi, (op) => isDestructive(op)).sort(byDestructiveOrder)
          expect(destructive.map((op) => op.operationId)).toEqual(
            expect.arrayContaining([
              'deleteTask',
              'deleteTaskFile',
              'deleteScan',
              'cancelScan',
              'retryFailedAnalyses',
              'cancelTestRun',
              'deleteExport',
              'revokeExportLinks',
              'deleteUpload',
              'deleteCredential',
              'deleteApiKey',
              'deleteScript',
              'deleteScriptFile',
              'cancelScriptRun',
            ]),
          )
          for (const name of ['bSession', 'bKey'] as const) {
            const context = await principals.get(name)
            for (const op of destructive) await expectStatus(name, op, await send(context, op, buildRequest(op, copies.ids)), 404, NOT_FOUND)
          }
          await expectThrowawaysIntact(seed, openapi, copies.ids)
        } finally {
          await copies.cleanup()
        }
      },
    )

    test('A’s representations are unchanged after all of B’s attempts', { tag: ['@AUTHZ-002'] }, async ({ openapi, seed }) => {
      const a = await clientFor(openapi, { storageState: seed.a.storageState })
      try {
        const now = await representationsOfA(a, seed.a)
        expect(now).toEqual(seed.representations)
        expect(fingerprint(now)).toBe(seed.fingerprint)
      } finally {
        await a.request.dispose()
      }
    })
  })

  test('A reads and acts on its own resources with its session and its key', { tag: ['@AUTHZ-002', '@AUTHZ-009'] }, async ({ openapi, seed, principals }) => {
    const ids = idsOfA(seed)
    for (const name of ['aSession', 'aKey'] as const) {
      const context = await principals.get(name)
      for (const op of operationsOf(openapi, 'owner').filter((op) => isRead(op))) {
        const answer = await send(context, op, buildRequest(op, ids, 'safe'))
        expect.soft(isOk(answer.status), `${name}: ${describeAnswer(op, answer)}`).toBe(true)
      }
    }
    const copies = await createThrowaways(seed, openapi)
    try {
      const context = await principals.get('aSession')
      const keyContext = await principals.get('aKey')
      const mutations = operationsOf(openapi, 'owner').filter((op) => !isRead(op))
      for (const op of mutations.filter((op) => !isDestructive(op)).concat(mutations.filter(isDestructive).sort(byDestructiveOrder))) {
        if (op.operationId === 'stopEditor' || op.operationId === 'createEditorSession') continue
        const sessionOnly = op.extensions['x-session-only'] === true
        const answer = await send(context, op, buildRequest(op, copies.ids, 'safe'))
        if (op.parameters.some((p) => p.in === 'path' && p.name === 'clientId')) {
          // A has authorized no OAuth application (there is no copy to act on): its own unknown app is 404.
          await expectStatus('aSession', op, answer, 404, NOT_FOUND)
        } else {
          // removeAccountPassword answers 409 for A, whose password is its only credential.
          expect.soft(isOk(answer.status), `aSession: ${describeAnswer(op, answer)}`).toBe(true)
        }
        if (sessionOnly) await expectStatus('aKey', op, await send(keyContext, op, buildRequest(op, copies.ids, 'safe')), 403, 'sessionRequired')
      }
    } finally {
      await copies.cleanup()
    }
  })

  // ── admins ────────────────────────────────────────────────────────────────────────────────────────

  test('an admin reads every resource of A by id, with a session and a default key', { tag: ['@AUTHZ-003'] }, async ({ openapi, seed, principals }) => {
    const ids = idsOfA(seed)
    const reads = crossTenantOperations(openapi, (op) => isRead(op) && !isAccountScoped(op) && REQUESTS[op.operationId]?.bodyRefs !== true)
    expect(reads.length).toBeGreaterThan(20)
    for (const name of ['adminSession', 'adminKey'] as const) {
      const context = await principals.get(name)
      for (const op of reads) {
        const answer = await send(context, op, buildRequest(op, ids))
        expect.soft(isOk(answer.status), `${name}: ${describeAnswer(op, answer)}`).toBe(true)
      }
      const task = await send(context, openapi.get('getTask'), buildRequest(openapi.get('getTask'), ids))
      expect((task.json as Task).userId, 'the admin reads A’s task').toBe(seed.a.id)
      expect((task.json as Task).ownerId, 'in A’s personal space').toBe(seed.a.id)
    }
  })

  test('an admin acts on A’s resources by id', { tag: ['@AUTHZ-003'] }, async ({ openapi, seed, principals }) => {
    const copies = await createThrowaways(seed, openapi)
    try {
      const all = crossTenantOperations(openapi, (op) => !isRead(op) && !isAccountScoped(op) && REQUESTS[op.operationId]?.bodyRefs !== true)
      const ordered = all.filter((op) => !isDestructive(op)).concat(all.filter(isDestructive).sort(byDestructiveOrder))
      expect(ordered.map((op) => op.operationId)).toEqual(
        expect.arrayContaining([
          'writeTaskFiles',
          'updateCredential',
          'pauseScan',
          'cancelScan',
          'deleteScan',
          'deleteTask',
          'writeScriptFiles',
          'restartScriptRun',
          'cancelScriptRun',
          'deleteScript',
        ]),
      )
      const context = await principals.get('adminSession')
      for (const op of ordered) {
        const answer = await send(context, op, buildRequest(op, copies.ids, 'safe'))
        expect.soft(isOk(answer.status), `adminSession: ${describeAnswer(op, answer)}`).toBe(true)
      }
      // The admin's writes landed on A's copies: the task, the upload and the script were deleted.
      const a = await clientFor(openapi, { storageState: seed.a.storageState })
      try {
        expect((await a.call('getTask', { path: { task: copies.ids.task } })).status).toBe(404)
        expect((await a.call('getUpload', { path: { uploadId: copies.ids.uploadId } })).status).toBe(404)
        expect((await a.call('getScript', { path: { script: copies.ids.script } })).status, 'the script copy is being deleted').toBe(404)
      } finally {
        await a.request.dispose()
      }
    } finally {
      await copies.cleanup()
    }
  })

  test('list operations return every user’s items to an admin', { tag: ['@AUTHZ-003'] }, async ({ openapi, seed }) => {
    for (const credential of [{ storageState: seed.admin.storageState }, { bearer: seed.admin.key }]) {
      const admin = await clientFor(openapi, credential)
      try {
        expect(await findInList<Task>(admin, 'listTasks', {}, (t) => t.id === seed.a.taskId), 'A’s task').toBeTruthy()
        expect(await findInList<Task>(admin, 'listTasks', {}, (t) => t.id === seed.b.taskId), 'B’s task').toBeTruthy()
        expect(await findInList<{ id: string }>(admin, 'listScans', {}, (s) => s.id === seed.a.scanId), 'A’s scan').toBeTruthy()
        expect(await findInList<{ id: string }>(admin, 'listJobs', {}, (j) => j.id === seed.a.jobId), 'A’s job').toBeTruthy()
        expect(await findInList<{ id: string }>(admin, 'listExports', {}, (e) => e.id === seed.a.exportId), 'A’s export').toBeTruthy()
        expect(await findInList<Script>(admin, 'listScripts', {}, (s) => s.id === seed.a.scriptId), 'A’s script').toBeTruthy()
        expect(await findInList<Script>(admin, 'listScripts', {}, (s) => s.id === seed.b.scriptId), 'B’s script').toBeTruthy()
        // G's space too, although the admin is no member of G.
        expect(await findInList<Task>(admin, 'listTasks', {}, (t) => t.id === seed.g.taskId), 'G’s task').toBeTruthy()
        expect(await findInList<{ id: string }>(admin, 'listScans', {}, (s) => s.id === seed.g.scanId), 'G’s scan').toBeTruthy()
        expect(await findInList<{ id: string }>(admin, 'listJobs', {}, (j) => j.id === seed.g.jobId), 'G’s job').toBeTruthy()
        expect(await findInList<Script>(admin, 'listScripts', {}, (s) => s.id === seed.g.scriptId), 'G’s script').toBeTruthy()
        expect(await findInList<GroupSummary>(admin, 'listGroups', {}, (g) => g.id === seed.g.id), 'G').toBeTruthy()
        // mine=true: only the admin's own spaces (its personal space; it is in no group of the matrix).
        for (const [operationId, id] of [
          ['listTasks', seed.a.taskId],
          ['listTasks', seed.g.taskId],
          ['listScans', seed.g.scanId],
          ['listScripts', seed.g.scriptId],
        ] as const) {
          expect(
            await findInList<{ id: string }>(admin, operationId, { mine: 'true' }, (x) => x.id === id),
            `${operationId}?mine=true lists ${id}`,
          ).toBeUndefined()
        }
      } finally {
        await admin.request.dispose()
      }
    }
  })

  test(
    'upload and credential lists show one space, the caller’s personal space by default, also for an admin, who still reads A’s upload by id',
    { tag: ['@AUTHZ-003'] },
    async ({ openapi, seed }) => {
      // A lists its own upload and credential, so their absence from the admin's lists is the space filter: a list holds
      // what a create in that space may reference (docs/auth.md §9).
      const a = await clientFor(openapi, { storageState: seed.a.storageState })
      try {
        expect(await findInList<{ id: string }>(a, 'listUploads', {}, (u) => u.id === seed.a.uploadId), 'A’s upload in A’s listUploads').toBeTruthy()
        expect(await findInList<{ id: string }>(a, 'listUploads', {}, (u) => u.id === seed.g.uploadId), 'G’s upload in A’s listUploads').toBeUndefined()
        expect(ok(await a.call<ItemList<Credential>>('listCredentials', {}), 'listCredentials').items.map((c) => c.id)).toContain(seed.a.credentialId)
        // A, a member of G, lists G's with `group`.
        expect(await findInList<{ id: string }>(a, 'listUploads', { group: seed.g.id }, (u) => u.id === seed.g.uploadId), 'G’s upload').toBeTruthy()
        const ofG = ok(await a.call<ItemList<Credential>>('listCredentials', { query: { group: seed.g.name } }), 'listCredentials').items.map((c) => c.id)
        expect(ofG).toContain(seed.g.credentialId)
        expect(ofG).not.toContain(seed.a.credentialId)
      } finally {
        await a.request.dispose()
      }
      for (const credential of [{ storageState: seed.admin.storageState }, { bearer: seed.admin.key }]) {
        const admin = await clientFor(openapi, credential)
        try {
          expect((await admin.call('getUpload', { path: { uploadId: seed.a.uploadId } })).status, 'the admin reads A’s upload by id').toBe(200)
          expect(
            await findInList<{ id: string }>(admin, 'listUploads', {}, (u) => u.id === seed.a.uploadId),
            'A’s upload in the admin’s listUploads',
          ).toBeUndefined()
          const credentials = ok(await admin.call<ItemList<Credential>>('listCredentials', {}), 'listCredentials')
          expect(
            credentials.items.map((c) => c.id),
            'A’s credential in the admin’s listCredentials',
          ).not.toContain(seed.a.credentialId)
          expect(
            credentials.items.map((c) => c.id),
            'G’s credential in the admin’s listCredentials',
          ).not.toContain(seed.g.credentialId)
          // An admin names any group.
          expect(await findInList<{ id: string }>(admin, 'listUploads', { group: seed.g.id }, (u) => u.id === seed.g.uploadId), 'G’s upload').toBeTruthy()
          expect(
            ok(await admin.call<ItemList<Credential>>('listCredentials', { query: { group: seed.g.id } }), 'listCredentials').items.map((c) => c.id),
          ).toContain(seed.g.credentialId)
        } finally {
          await admin.request.dispose()
        }
      }
    },
  )

  test('a userId filter is admin-only except for the caller’s own id', { tag: ['@AUTHZ-004'] }, async ({ openapi, seed, principals }) => {
    // Every list that takes `userId` (that user's personal space; listGroups: that user's groups).
    const lists = operationsOf(openapi, 'owner').filter((op) => isRead(op) && op.parameters.some((p) => p.in === 'query' && p.name === 'userId'))
    expect(lists.map((op) => op.operationId)).toEqual(
      expect.arrayContaining(['listTasks', 'listScans', 'listJobs', 'listScripts', 'listExports', 'listGroups']),
    )
    for (const name of ['bSession', 'bKey', 'mSession'] as const) {
      const self = name === 'mSession' ? seed.m.id : seed.b.id
      const context = await principals.get(name)
      for (const op of lists) {
        await expectStatus(name, op, await send(context, op, { query: { userId: seed.a.id } }), 403, 'adminRequired')
        const own = await send(context, op, { query: { userId: self } })
        expect.soft(own.status, `${name} with its own id: ${describeAnswer(op, own)}`).toBe(200)
      }
    }
    const admin = await clientFor(openapi, { storageState: seed.admin.storageState })
    const b = await clientFor(openapi, { storageState: seed.b.storageState })
    try {
      // `userId` selects A's personal space: what A created in G is not in it.
      const personal = (items: { ownerId: string | null; groupId: string | null }[]) => new Set(items.map((x) => `${x.ownerId}/${x.groupId}`))
      const tasks = ok(await admin.call<Page<Task>>('listTasks', { query: { userId: seed.a.id, limit: 200 }, validate: false }), 'listTasks')
      expect(tasks.items.map((t) => t.id)).toContain(seed.a.taskId)
      expect(tasks.items.map((t) => t.id)).not.toContain(seed.g.taskId)
      expect(personal(tasks.items)).toEqual(new Set([`${seed.a.id}/null`]))
      const scans = ok(await admin.call<Page<Scan>>('listScans', { query: { userId: seed.a.id, limit: 200 }, validate: false }), 'listScans')
      expect(scans.items.map((s) => s.id)).toContain(seed.a.scanId)
      expect(personal(scans.items)).toEqual(new Set([`${seed.a.id}/null`]))
      const jobs = ok(await admin.call<Page<{ id: string }>>('listJobs', { query: { userId: seed.a.id, limit: 200 }, validate: false }), 'listJobs')
      expect(jobs.items.map((j) => j.id)).toContain(seed.a.jobId)
      expect(jobs.items.map((j) => j.id)).not.toContain(seed.g.jobId)
      const scripts = ok(await admin.call<Page<Script>>('listScripts', { query: { userId: seed.a.id, limit: 200 }, validate: false }), 'listScripts')
      expect(scripts.items.map((x) => x.id)).toContain(seed.a.scriptId)
      expect(personal(scripts.items)).toEqual(new Set([`${seed.a.id}/null`]))
      const exportsOfA = ok(await admin.call<Page<Export>>('listExports', { query: { userId: seed.a.id, limit: 200 }, validate: false }), 'listExports')
      expect(exportsOfA.items.map((e) => e.id)).toContain(seed.a.exportId)
      expect(exportsOfA.items.map((e) => e.id)).not.toContain(seed.g.exportId)
      const groupsOfA = ok(await admin.call<Page<GroupSummary>>('listGroups', { query: { userId: seed.a.id, limit: 200 } }), 'listGroups')
      expect(groupsOfA.items.map((g) => g.id)).toContain(seed.g.id)
      const groupsOfX = ok(await admin.call<Page<GroupSummary>>('listGroups', { query: { userId: seed.x.id, limit: 200 } }), 'listGroups')
      expect(
        groupsOfX.items.map((g) => g.id),
        'X left G',
      ).not.toContain(seed.g.id)
      const jobsOfB = ok(await b.call<Page<{ id: string }>>('listJobs', { query: { limit: 200 }, validate: false }), 'listJobs').items.map((j) => j.id)
      for (const id of jobsOfB)
        expect(
          jobs.items.map((j) => j.id),
          'B’s jobs are not listed for A',
        ).not.toContain(id)
    } finally {
      await admin.request.dispose()
      await b.request.dispose()
    }
  })

  test('no list B receives contains any of A’s ids', { tag: ['@AUTHZ-005'] }, async ({ openapi, seed, principals }) => {
    const { a } = seed
    const secretsOfA = [
      a.id,
      a.taskId,
      a.revisionId,
      a.scanId,
      a.analysisId,
      a.testRunId,
      a.exportId,
      a.exportParquetId,
      a.uploadId,
      a.credentialId,
      a.jobId,
      a.keyId,
      a.scriptId,
      a.scriptRunId,
      a.outputId,
      ...a.workers.map((w) => w.id),
    ]
    const lists: [string, Record<string, string>][] = [
      ['listTasks', {}],
      ['listScans', {}],
      ['listRevisions', { task: seed.b.taskId }],
      ['listTestRuns', { task: seed.b.taskId }],
      ['listUploads', {}],
      ['listExports', {}],
      ['listJobs', {}],
      ['listCredentials', {}],
      ['listApiKeys', {}],
      ['listOAuthApps', {}],
      ['listScripts', {}],
      ['listScriptRuns', { script: seed.b.scriptId }],
    ]
    for (const name of ['bSession', 'bKey'] as const) {
      const context = await principals.get(name)
      for (const [operationId, path] of lists) {
        const op = openapi.get(operationId)
        const answer = await send(context, op, { path, query: op.parameters.some((p) => p.name === 'limit') ? { limit: 200 } : {} })
        expect.soft(answer.status, `${name}: ${describeAnswer(op, answer)}`).toBe(200)
        for (const id of secretsOfA) expect.soft(answer.text, `${name}: ${operationId} lists A’s ${id}`).not.toContain(id)
      }
      // The lists are B's own, not empty by accident.
      const tasks = await send(context, openapi.get('listTasks'), { query: { limit: 200 } })
      expect((tasks.json as Page<Task>).items.map((t) => t.id)).toContain(seed.b.taskId)
      const revisions = await send(context, openapi.get('listRevisions'), { path: { task: seed.b.taskId } })
      expect(revisions.text).toContain(seed.b.revisionId)
      const scripts = await send(context, openapi.get('listScripts'), { query: { limit: 200 } })
      expect((scripts.json as Page<Script>).items.map((x) => x.id)).toContain(seed.b.scriptId)
    }
  })

  test('task names and revision references resolve only among the caller’s tasks', { tag: ['@AUTHZ-006'] }, async ({ openapi, seed }) => {
    const b = await clientFor(openapi, { storageState: seed.b.storageState })
    const admin = await clientFor(openapi, { storageState: seed.admin.storageState })
    try {
      expect(ok(await b.getTask('alpha'), 'getTask').id).toBe(seed.b.taskId)
      for (const revision of ['1', 'latest', seed.b.revisionId]) {
        expect(
          ok(await b.call<{ id: string }>('getRevision', { path: { task: 'alpha', revision }, validate: false }), 'getRevision').id,
          `alpha/${revision}`,
        ).toBe(seed.b.revisionId)
      }
      expect((await b.call('getRevision', { path: { task: 'alpha', revision: seed.a.revisionId } })).status, 'A’s revision id under B’s alpha').toBe(404)
      // Body references: B's `alpha@1` starts B's revision, never A's. The scans' workers can never be placed (a pool
      // without nodes), so nothing runs and the cancel is immediate.
      const references = ['alpha@1', 'alpha@latest', 'alpha']
      const started = await Promise.all(
        references.map((revision) =>
          b.call<Scan>('startScan', { body: { revision, scanConfig: { items: ['authz-names'] }, settings: UNPLACEABLE }, validate: false }),
        ),
      )
      try {
        references.forEach((reference, i) => {
          expect(started[i]!.status, `${reference}: ${JSON.stringify(started[i]!.body)}`).toBe(201)
          expect(started[i]!.body.revision.id, reference).toBe(seed.b.revisionId)
          expect(started[i]!.body.userId).toBe(seed.b.id)
        })
      } finally {
        await Promise.all(started.filter((r) => r.status === 201).map((r) => cancelAndDeleteScan(b, r.body.id)))
      }

      // An admin's name lookups are the admin's own: there is no `alpha` of the admin.
      expect((await admin.call('getTask', { path: { task: 'alpha' } })).status).toBe(404)
      expect((await admin.call('getRevision', { path: { task: 'alpha', revision: 'latest' } })).status).toBe(404)
      expect((await admin.call('listTaskFiles', { path: { task: 'alpha' } })).status).toBe(404)
      const adminStart = await admin.call('startScan', { body: { revision: 'alpha@1', settings: SMALL_SETTINGS } })
      expect(adminStart.status).toBe(404)
      // By id the admin reaches either tenant's task.
      expect(ok(await admin.call<Task>('getTask', { path: { task: seed.a.taskId }, validate: false }), 'getTask').userId).toBe(seed.a.id)
      expect(ok(await admin.call<Task>('getTask', { path: { task: seed.b.taskId }, validate: false }), 'getTask').userId).toBe(seed.b.id)
    } finally {
      await b.request.dispose()
      await admin.request.dispose()
    }
  })

  test(
    'script names resolve only among the caller’s scripts, and admins reach other users’ scripts only by id',
    { tag: ['@AUTHZ-006'] },
    async ({ openapi, seed }) => {
      const b = await clientFor(openapi, { storageState: seed.b.storageState })
      const admin = await clientFor(openapi, { storageState: seed.admin.storageState })
      try {
        // A and B each own a script `alpha` (next to their task `alpha`: tasks and scripts have separate names).
        expect(ok(await b.call<Script>('getScript', { path: { script: 'alpha' } }), 'getScript').id).toBe(seed.b.scriptId)
        expect(ok(await b.call<Page<ScriptRun>>('listScriptRuns', { path: { script: 'alpha' } }), 'listScriptRuns').items.map((r) => r.id)).not.toContain(
          seed.a.scriptRunId,
        )
        expect((await b.call('readScriptFile', { path: { script: 'alpha' }, query: { path: 'main.py' } })).status, 'B’s scaffold').toBe(200)
        // B's run of `alpha` would run B's script: A's scan is not one of B's (404 before anything is created).
        expect((await b.call('startScriptRun', { path: { script: 'alpha' }, body: { scans: [seed.a.scanId], settings: OVER_CAP } })).status).toBe(404)

        // An admin's name lookups are the admin's own: there is no `alpha` of the admin.
        for (const operationId of ['getScript', 'listScriptFiles', 'listScriptRuns', 'downloadScriptWorkspace']) {
          expect.soft((await admin.call(operationId, { path: { script: 'alpha' } })).status, `${operationId} of alpha`).toBe(404)
        }
        expect((await admin.call('startScriptRun', { path: { script: 'alpha' }, body: { scans: [seed.a.scanId], settings: OVER_CAP } })).status).toBe(404)
        // By id the admin reaches either tenant's script.
        expect(ok(await admin.call<Script>('getScript', { path: { script: seed.a.scriptId } }), 'getScript').userId).toBe(seed.a.id)
        expect(ok(await admin.call<Script>('getScript', { path: { script: seed.b.scriptId } }), 'getScript').userId).toBe(seed.b.id)
      } finally {
        await b.request.dispose()
        await admin.request.dispose()
      }
    },
  )

  test('a create that references another user’s document answers 404, also for admins', { tag: ['@AUTHZ-007'] }, async ({ openapi, seed, principals }) => {
    const ids = idsOfA(seed)
    const creates = [...openapi.operations.values()].filter((op) => REQUESTS[op.operationId]?.bodyRefs === true)
    expect(creates.map((op) => op.operationId).sort()).toEqual(['estimateTemplate', 'importGitTask', 'startScan', 'startScriptRun'])
    // `admins: false` marks a read-only reference that admin power may follow: estimateTemplate only measures uploads,
    // and admins may estimate a scan into any space (docs/api.md, estimateTemplate).
    const references: { label: string; op: string; body: Record<string, unknown>; admins?: false }[] = [
      { label: 'A’s revision id', op: 'startScan', body: { revision: seed.a.revisionId, scanConfig: { items: ['x'] }, settings: UNPLACEABLE } },
      { label: 'A’s task id as a revision reference', op: 'startScan', body: { revision: seed.a.taskId, scanConfig: { items: ['x'] }, settings: UNPLACEABLE } },
      {
        label: 'A’s upload in the scan config',
        op: 'startScan',
        body: { revision: seed.b.revisionId, scanConfig: { upload: seed.a.uploadId }, settings: UNPLACEABLE },
      },
      { label: 'A’s credential', op: 'importGitTask', body: buildRequest(openapi.get('importGitTask'), ids).body as Record<string, unknown> },
      { label: 'A’s upload', op: 'estimateTemplate', body: { scanConfig: { upload: seed.a.uploadId } }, admins: false },
    ]
    // Script runs read only the scans of the script's owner, also when an admin starts another user's script
    // (docs/scripts.md): a scan of B's that never runs (its workers can never be placed) stands in for B's data.
    // OVER_CAP makes every start that passes the scan check a 400, so a missing check never creates a run.
    const b = await clientFor(openapi, { storageState: seed.b.storageState })
    let scanOfB: Scan | undefined
    try {
      scanOfB = await startScan(b, { revision: seed.b.revisionId, name: unique('authz-refs'), scanConfig: { items: ['authz-refs'] }, settings: UNPLACEABLE })
      const scriptReferences: { label: string; principals: readonly PrincipalName[]; script: string; scans: string[] }[] = [
        { label: 'A’s scan for B’s script', principals: ['bSession', 'bKey'], script: seed.b.scriptId, scans: [seed.a.scanId] },
        { label: 'A’s scan next to B’s own', principals: ['bSession', 'bKey'], script: seed.b.scriptId, scans: [scanOfB.id, seed.a.scanId] },
        { label: 'B’s scan for A’s script', principals: ['adminSession', 'adminKey'], script: seed.a.scriptId, scans: [scanOfB.id] },
        {
          label: 'B’s scan next to A’s own for A’s script',
          principals: ['adminSession', 'adminKey'],
          script: seed.a.scriptId,
          scans: [seed.a.scanId, scanOfB.id],
        },
      ]
      for (const name of ['bSession', 'bKey', 'adminSession', 'adminKey'] as const) {
        const context = await principals.get(name)
        for (const reference of references) {
          if (reference.admins === false && name.startsWith('admin')) continue
          // B's own revision in a scan with A's upload: only B may use B's revision, so the admin case uses the admin's
          // view of the same body (B's revision is not the admin's own document either).
          const op = openapi.get(reference.op)
          const answer = await send(context, op, { path: { template: 'list' }, body: reference.body })
          await expectStatus(`${name} (${reference.label})`, op, answer, 404, NOT_FOUND)
          if (answer.status === 201 && op.operationId === 'startScan') {
            const leaked = await clientFor(
              openapi,
              name.startsWith('admin') ? { storageState: seed.admin.storageState } : { storageState: seed.b.storageState },
            )
            await cancelAndDeleteScan(leaked, (answer.json as Scan).id, { waitForJob: true })
            await leaked.request.dispose()
          }
        }
        const op = openapi.get('startScriptRun')
        for (const reference of scriptReferences.filter((r) => r.principals.includes(name))) {
          const answer = await send(context, op, { path: { script: reference.script }, body: { scans: reference.scans, settings: OVER_CAP } })
          await expectStatus(`${name} (${reference.label})`, op, answer, 404, NOT_FOUND)
        }
      }
      // The controls: B's own scan for B's script and A's own scan for A's script (by the admin) pass the scan check
      // and stop at the settings cap.
      const startScriptRun = openapi.get('startScriptRun')
      for (const [name, script, scanId] of [
        ['bSession', seed.b.scriptId, scanOfB.id],
        ['adminSession', seed.a.scriptId, seed.a.scanId],
      ] as const) {
        const answer = await send(await principals.get(name), startScriptRun, { path: { script }, body: { scans: [scanId], settings: OVER_CAP } })
        await expectStatus(`${name} (the script owner’s own scan)`, startScriptRun, answer, 400, 'validationFailed')
      }

      // The control: with the caller's own upload the same estimate works.
      const upload = ok(
        await b.call<Upload>('createUpload', {
          body: Buffer.from('b.example\n'),
          headers: { 'Content-Type': 'text/plain' },
          query: { name: 'authz-b.txt', kind: 'list' },
        }),
        'createUpload',
      )
      expect((await b.call('estimateTemplate', { path: { template: 'list' }, body: { scanConfig: { upload: upload.id } }, validate: false })).status).toBe(200)
      await b.call('deleteUpload', { path: { uploadId: upload.id } })
    } finally {
      if (scanOfB) await cancelAndDeleteScan(b, scanOfB.id)
      await b.request.dispose()
    }
  })

  // ── group G: members, a former member, a non-member and an admin who is no member ─────────────────────

  test.describe('group G', () => {
    /** Callers outside G: B was never a member, X was one (and made an upload there) until the seed removed it. */
    const OUTSIDERS = ['bSession', 'bKey', 'xSession', 'xKey'] as const

    test('members read every resource of G by id, with sessions and keys', { tag: ['@AUTHZ-018'] }, async ({ openapi, seed, principals }) => {
      const ids = idsOfG(seed)
      const reads = crossTenantOperations(openapi, (op) => isRead(op) && !isAccountScoped(op))
      expect(reads.map((op) => op.operationId)).toEqual(
        expect.arrayContaining([
          'getGroup',
          'getTask',
          'getRevision',
          'getRevisionBundle',
          'getTestRun',
          'getScan',
          'getScanRevision',
          'getAnalysis',
          'getExport',
          'getUpload',
          'getJob',
          'getScript',
          'getScriptRun',
          'readScriptRunOutput',
        ]),
      )
      // M made none of G's task, script, upload, credential and export (A did), A made none of its scan, test run, script
      // run and bundle (M did): every member reads what any member made.
      for (const name of ['mSession', 'mKey', 'aSession'] as const) {
        const context = await principals.get(name)
        for (const op of reads) {
          const answer = await send(context, op, buildRequest(op, ids))
          expect.soft(isOk(answer.status), `${name}: ${describeAnswer(op, answer)}`).toBe(true)
        }
      }
      const m = await clientFor(openapi, { storageState: seed.m.storageState })
      try {
        // The space fields, and the creator as userId: A's task, M's run of A's script, and the upload and scan of X, who
        // left G.
        const task = ok(await m.call<Task>('getTask', { path: { task: seed.g.taskId } }), 'getTask')
        expect([task.groupId, task.group, task.ownerId, task.userId]).toEqual([seed.g.id, { id: seed.g.id, name: seed.g.name }, null, seed.a.id])
        const run = ok(await m.call<ScriptRun>('getScriptRun', { path: { scriptRunId: seed.g.scriptRunId } }), 'getScriptRun')
        expect([run.groupId, run.userId, run.scriptRef]).toEqual([seed.g.id, seed.m.id, qualifiedName(seed.g, 'alpha')])
        const upload = ok(await m.call<Upload>('getUpload', { path: { uploadId: seed.g.xUploadId } }), 'getUpload')
        expect([upload.groupId, upload.userId]).toEqual([seed.g.id, seed.x.id])
        const scan = ok(await m.getScan(seed.g.xScanId), 'getScan')
        expect([scan.groupId, scan.userId]).toEqual([seed.g.id, seed.x.id])
      } finally {
        await m.request.dispose()
      }
    })

    test(
      'members act on G’s resources: every mutation, moves into G as no-ops, and the destructive operations on copies in G',
      { tag: ['@AUTHZ-018'] },
      async ({ openapi, seed, principals }) => {
        const copies = await createThrowaways(seed, openapi, spaceOfG(seed))
        try {
          const all = crossTenantOperations(openapi, (op) => !isRead(op) && !isAccountScoped(op))
          const ordered = all.filter((op) => !isDestructive(op)).concat(all.filter(isDestructive).sort(byDestructiveOrder))
          expect(ordered.map((op) => op.operationId)).toEqual(
            expect.arrayContaining([
              'writeTaskFiles',
              'publishRevision',
              'startScan',
              'scaleScan',
              'startScriptRun',
              'moveTask',
              'moveScan',
              'moveScript',
              'moveUpload',
              'moveCredential',
              'deleteTask',
              'deleteScan',
              'deleteScript',
              'deleteUpload',
              'deleteCredential',
              'deleteExport',
            ]),
          )
          const context = await principals.get('mSession')
          for (const op of ordered) {
            const answer = await send(context, op, buildRequest(op, copies.ids, 'safe'))
            expect.soft(isOk(answer.status), `mSession: ${describeAnswer(op, answer)}`).toBe(true)
            // The safe move of a group resource names its own group: a member may, and nothing moves.
            if (op.operationId.startsWith('move')) {
              expect.soft(answer.status, `mSession: ${describeAnswer(op, answer)}`).toBe(200)
              expect.soft((answer.json as { groupId?: string } | undefined)?.groupId, `${op.operationId} leaves the copy in G`).toBe(seed.g.id)
            }
          }
          // M's writes landed on the copies in G, which A made: the task, the upload and the script were deleted.
          const a = await clientFor(openapi, { storageState: seed.a.storageState })
          try {
            expect((await a.call('getTask', { path: { task: copies.ids.task } })).status).toBe(404)
            expect((await a.call('getUpload', { path: { uploadId: copies.ids.uploadId } })).status).toBe(404)
            expect((await a.call('getScript', { path: { script: copies.ids.script } })).status, 'the script copy is being deleted').toBe(404)
          } finally {
            await a.request.dispose()
          }
        } finally {
          await copies.cleanup()
        }
      },
    )

    test(
      'qualified names resolve G’s task, revisions and script for members and admins, and bare names stay personal',
      { tag: ['@AUTHZ-019'] },
      async ({ openapi, seed }) => {
        const { g } = seed
        const task = qualifiedName(g, 'alpha')
        const revision = qualifiedRevision(g, 'alpha', g.revisionNumber)
        const clients: ApiClient[] = []
        const started: { api: ApiClient; id: string }[] = []
        try {
          for (const [label, storageState] of [
            ['M', seed.m.storageState],
            ['A', seed.a.storageState],
            ['the admin', seed.admin.storageState],
          ] as const) {
            const api = await clientFor(openapi, { storageState })
            clients.push(api)
            expect(ok(await api.getTask(task), `${label}: getTask`).id, `${label}: ${task}`).toBe(g.taskId)
            for (const ref of [String(g.revisionNumber), 'latest', g.revisionId]) {
              const found = ok(await api.call<{ id: string }>('getRevision', { path: { task, revision: ref }, validate: false }), `${label}: getRevision`)
              expect(found.id, `${label}: ${task} revision ${ref}`).toBe(g.revisionId)
            }
            expect((await api.call('readTaskFile', { path: { task }, query: { path: 'scantor.yaml' } })).status, `${label}: readTaskFile`).toBe(200)
            const script = ok(await api.call<Script>('getScript', { path: { script: task } }), `${label}: getScript`)
            expect([script.id, script.ref]).toEqual([g.scriptId, task])
            const runs = ok(await api.call<Page<ScriptRun>>('listScriptRuns', { path: { script: task } }), `${label}: listScriptRuns`)
            expect(runs.items.map((r) => r.id)).toContain(g.scriptRunId)
            // A qualified revision reference starts a scan in G, the revision's space (its workers are never placed).
            const scan = ok(
              await api.call<Scan>('startScan', { body: { revision, scanConfig: { items: ['authz-qualified'] }, settings: UNPLACEABLE } }),
              `${label}: startScan`,
            )
            started.push({ api, id: scan.id })
            expect([scan.revision.id, scan.revision.ref, scan.groupId], `${label}: ${revision}`).toEqual([g.revisionId, revision, g.id])
          }
          // Bare names never leave the caller's personal space: A's `alpha` is A's own task and script, M has none.
          const [m, a] = [clients[0]!, clients[1]!]
          expect(ok(await a.getTask('alpha'), 'getTask').id).toBe(seed.a.taskId)
          expect(ok(await a.call<Script>('getScript', { path: { script: 'alpha' } }), 'getScript').id).toBe(seed.a.scriptId)
          expect((await m.getTask('alpha')).status, 'M has no personal alpha').toBe(404)
          expect((await m.call('getScript', { path: { script: 'alpha' } })).status, 'M has no personal script alpha').toBe(404)
          expect((await m.call('startScan', { body: { revision: 'alpha@latest', settings: UNPLACEABLE } })).status).toBe(404)
          // `group: null` runs G's revision in M's personal space.
          const personal = ok(
            await m.call<Scan>('startScan', { body: { revision, group: null, scanConfig: { items: ['authz-qualified'] }, settings: UNPLACEABLE } }),
            'startScan',
          )
          started.push({ api: m, id: personal.id })
          expect([personal.groupId, personal.ownerId, personal.userId]).toEqual([null, seed.m.id, seed.m.id])
        } finally {
          for (const scan of started) await cancelAndDeleteScan(scan.api, scan.id)
          for (const api of clients) await api.request.dispose()
        }
      },
    )

    test.describe('B and X with G’s ids', () => {
      // Reads, then mutations of G's real resources, then destructive operations on copies, then the fingerprint: in
      // this order, in one worker, and each test still runs when an earlier one failed.
      test.describe.configure({ mode: 'default' })

      test(
        'reads of G’s resources answer 404 to a non-member and a former member, by id and by qualified name',
        { tag: ['@AUTHZ-020'] },
        async ({ openapi, seed, principals }, testInfo) => {
          const byId = idsOfG(seed)
          const byName = idsOfG(seed, { group: seed.g.name, task: qualifiedName(seed.g, 'alpha'), script: qualifiedName(seed.g, 'alpha') })
          const reads = crossTenantOperations(openapi, (op) => isRead(op))
          const named = reads.filter((op) => op.parameters.some((p) => p.in === 'path' && ['group', 'task', 'script'].includes(p.name)))
          expect(named.map((op) => op.operationId)).toEqual(
            expect.arrayContaining(['getGroup', 'getTask', 'getRevision', 'listTaskFiles', 'getScript', 'listScriptRuns', 'downloadScriptWorkspace']),
          )
          for (const name of OUTSIDERS) {
            const context = await principals.get(name)
            for (const op of reads) await expectStatus(name, op, await send(context, op, buildRequest(op, byId)), 404, NOT_FOUND)
            for (const op of named) await expectStatus(`${name} by name`, op, await send(context, op, buildRequest(op, byName)), 404, NOT_FOUND)
          }
          // X made this upload and this scan while a member: their creator lost access with the membership.
          const getUpload = openapi.get('getUpload')
          const getScan = openapi.get('getScan')
          for (const name of ['xSession', 'xKey'] as const) {
            const context = await principals.get(name)
            await expectStatus(
              `${name} (its own upload in G)`,
              getUpload,
              await send(context, getUpload, { path: { uploadId: seed.g.xUploadId } }),
              404,
              NOT_FOUND,
            )
            await expectStatus(`${name} (its own scan in G)`, getScan, await send(context, getScan, { path: { scanId: seed.g.xScanId } }), 404, NOT_FOUND)
          }
          // A qualified name of G's tells an outsider no more than an unknown task or group: the same 404, also as a
          // revision reference in a start (members get the same 404 for an unknown task of G).
          const getTask = openapi.get('getTask')
          const startScan = openapi.get('startScan')
          const unknown = [`${seed.g.name}/no-such-task`, `${groupPrefix(testInfo)}-no-such-group/alpha`]
          for (const name of OUTSIDERS) {
            const context = await principals.get(name)
            for (const task of [qualifiedName(seed.g, 'alpha'), ...unknown]) {
              await expectStatus(`${name} (${task})`, getTask, await send(context, getTask, { path: { task } }), 404, NOT_FOUND)
            }
            for (const revision of [qualifiedRevision(seed.g, 'alpha', seed.g.revisionNumber), qualifiedRevision(seed.g, 'alpha'), `${unknown[0]}@1`]) {
              const answer = await send(context, startScan, { body: { revision, scanConfig: { items: ['authz-outsider'] }, settings: UNPLACEABLE } })
              await expectStatus(`${name} (${revision})`, startScan, answer, 404, NOT_FOUND)
            }
          }
          const member = await principals.get('mSession')
          for (const task of unknown) await expectStatus(`mSession (${task})`, getTask, await send(member, getTask, { path: { task } }), 404, NOT_FOUND)
        },
      )

      test('mutations of G’s resources answer 404 to a non-member and a former member', { tag: ['@AUTHZ-020'] }, async ({ openapi, seed, principals }) => {
        const ids = idsOfG(seed)
        const mutations = crossTenantOperations(openapi, (op) => !isRead(op) && !isDestructive(op))
        expect(mutations.map((op) => op.operationId)).toEqual(
          expect.arrayContaining(['writeTaskFiles', 'publishRevision', 'testTask', 'startScan', 'restartScan', 'importGitTask', 'startScriptRun']),
        )
        for (const name of OUTSIDERS) {
          const context = await principals.get(name)
          for (const op of mutations) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 404, NOT_FOUND)
        }
      })

      test(
        'destructive operations on copies in G answer 404 to a non-member and a former member and leave them intact',
        { tag: ['@AUTHZ-020'] },
        async ({ openapi, seed, principals }) => {
          const space = spaceOfG(seed)
          const copies = await createThrowaways(seed, openapi, space)
          try {
            const destructive = crossTenantOperations(openapi, (op) => isDestructive(op)).sort(byDestructiveOrder)
            expect(destructive.map((op) => op.operationId)).toEqual(
              expect.arrayContaining([
                'moveTask',
                'moveScan',
                'moveScript',
                'moveUpload',
                'moveCredential',
                'cancelScan',
                'deleteTask',
                'deleteScan',
                'deleteScript',
                'deleteUpload',
                'deleteCredential',
                'deleteExport',
              ]),
            )
            for (const name of OUTSIDERS) {
              const context = await principals.get(name)
              for (const op of destructive) await expectStatus(name, op, await send(context, op, buildRequest(op, copies.ids)), 404, NOT_FOUND)
            }
            await expectThrowawaysIntact(seed, openapi, copies.ids, space)
          } finally {
            await copies.cleanup()
          }
        },
      )

      test('list selectors naming G answer 404 to a non-member and a former member', { tag: ['@AUTHZ-020'] }, async ({ openapi, seed, principals }) => {
        const ids = idsOfG(seed)
        const lists = operationsOf(openapi, 'owner').filter((op) => isRead(op) && op.parameters.some((p) => p.in === 'query' && p.name === 'group'))
        expect(lists.map((op) => op.operationId)).toEqual(
          expect.arrayContaining(['listTasks', 'listScans', 'listScripts', 'listExports', 'listJobs', 'listUploads', 'listCredentials']),
        )
        const selected = (op: OpenApiOperation, group: string) => {
          const spec = buildRequest(op, ids)
          return { ...spec, query: { ...spec.query, group } }
        }
        for (const name of OUTSIDERS) {
          const context = await principals.get(name)
          for (const op of lists) {
            for (const group of [seed.g.id, seed.g.name])
              await expectStatus(`${name} (${group})`, op, await send(context, op, selected(op, group)), 404, NOT_FOUND)
          }
          // A qualified task filter names G too; a bare one matches only the caller's own tasks.
          const listScans = openapi.get('listScans')
          await expectStatus(name, listScans, await send(context, listScans, { query: { task: qualifiedName(seed.g, 'alpha') } }), 404, NOT_FOUND)
          const bare = await send(context, listScans, { query: { task: 'alpha', limit: 200 } })
          expect.soft(bare.status, `${name}: ${describeAnswer(listScans, bare)}`).toBe(200)
          expect.soft(bare.text, `${name}: listScans?task=alpha`).not.toContain(seed.g.scanId)
        }
        // The control: a member lists G's resources with the same selectors.
        const member = await principals.get('mSession')
        for (const op of lists) {
          for (const group of [seed.g.id, seed.g.name]) {
            const answer = await send(member, op, selected(op, group))
            expect.soft(answer.status, `mSession (${group}): ${describeAnswer(op, answer)}`).toBe(200)
          }
        }
      })

      test('G’s representations are unchanged after all attempts of a non-member and a former member', { tag: ['@AUTHZ-020'] }, async ({ openapi, seed }) => {
        const m = await clientFor(openapi, { storageState: seed.m.storageState })
        try {
          const now = await representationsOfGroup(m, seed.g)
          expect(now).toEqual(seed.groupRepresentations)
          expect(fingerprint(now)).toBe(seed.groupFingerprint)
        } finally {
          await m.request.dispose()
        }
      })
    })

    test('no list a non-member or a former member receives contains any of G’s ids', { tag: ['@AUTHZ-021'] }, async ({ openapi, seed, principals }) => {
      const { g } = seed
      const secretsOfG = [
        g.id,
        g.taskId,
        g.revisionId,
        g.scanId,
        g.analysisId,
        g.testRunId,
        g.exportId,
        g.exportParquetId,
        g.uploadId,
        g.xUploadId,
        g.credentialId,
        g.jobId,
        g.scriptId,
        g.scriptRunId,
        g.outputId,
        ...g.workerIds,
      ]
      const lists: [string, Record<string, string>, Record<string, string>][] = [
        ['listTasks', {}, {}],
        ['listTasks', {}, { mine: 'true' }],
        ['listScans', {}, {}],
        ['listScans', {}, { mine: 'true' }],
        ['listUploads', {}, {}],
        ['listExports', {}, {}],
        ['listJobs', {}, {}],
        ['listJobs', {}, { mine: 'true' }],
        ['listCredentials', {}, {}],
        ['listScripts', {}, {}],
        ['listGroups', {}, {}],
        ['getAccount', {}, {}],
      ]
      const ofB: typeof lists = [
        ['listRevisions', { task: seed.b.taskId }, {}],
        ['listTestRuns', { task: seed.b.taskId }, {}],
        ['listScriptRuns', { script: seed.b.scriptId }, {}],
      ]
      for (const name of OUTSIDERS) {
        const context = await principals.get(name)
        for (const [operationId, path, query] of name.startsWith('b') ? [...lists, ...ofB] : lists) {
          const op = openapi.get(operationId)
          const answer = await send(context, op, { path, query: op.parameters.some((p) => p.name === 'limit') ? { ...query, limit: 200 } : query })
          expect.soft(answer.status, `${name}: ${describeAnswer(op, answer)}`).toBe(200)
          for (const id of secretsOfG) expect.soft(answer.text, `${name}: ${operationId} lists G’s ${id}`).not.toContain(id)
        }
      }
      // The control: a member's lists hold G's resources, and the account names G.
      const m = await clientFor(openapi, { storageState: seed.m.storageState })
      try {
        expect(await findInList<Task>(m, 'listTasks', {}, (t) => t.id === g.taskId), 'G’s task').toBeTruthy()
        expect(await findInList<{ id: string }>(m, 'listScans', {}, (s) => s.id === g.scanId), 'G’s scan').toBeTruthy()
        expect(await findInList<Script>(m, 'listScripts', {}, (s) => s.id === g.scriptId), 'G’s script').toBeTruthy()
        expect(await findInList<{ id: string }>(m, 'listJobs', {}, (j) => j.id === g.jobId), 'G’s job').toBeTruthy()
        expect(await findInList<{ id: string }>(m, 'listExports', {}, (e) => e.id === g.exportId), 'G’s export').toBeTruthy()
        expect(await findInList<GroupSummary>(m, 'listGroups', {}, (x) => x.id === g.id), 'G').toBeTruthy()
        // Uploads and credentials list one space: M's personal space unless G is named.
        expect(await findInList<{ id: string }>(m, 'listUploads', {}, (u) => u.id === g.uploadId), 'G’s upload in M’s personal list').toBeUndefined()
        expect(ok(await m.getAccount(), 'getAccount').groups).toContainEqual({ id: g.id, name: g.name })
      } finally {
        await m.request.dispose()
      }
    })

    test(
      'an admin who is no member of G reads and acts on G by id, by name and by selector, but never opens G in an editor',
      { tag: ['@AUTHZ-022'] },
      async ({ openapi, seed, principals }) => {
        const reads = crossTenantOperations(openapi, (op) => isRead(op) && !isAccountScoped(op) && REQUESTS[op.operationId]?.bodyRefs !== true)
        const lists = operationsOf(openapi, 'owner').filter((op) => isRead(op) && op.parameters.some((p) => p.in === 'query' && p.name === 'group'))
        const byName = idsOfG(seed, { group: seed.g.name, task: qualifiedName(seed.g, 'alpha'), script: qualifiedName(seed.g, 'alpha') })
        for (const name of ['adminSession', 'adminKey'] as const) {
          const context = await principals.get(name)
          for (const ids of [idsOfG(seed), byName]) {
            for (const op of reads) {
              const answer = await send(context, op, buildRequest(op, ids))
              expect.soft(isOk(answer.status), `${name}: ${describeAnswer(op, answer)}`).toBe(true)
            }
          }
          for (const op of lists) {
            const spec = buildRequest(op, idsOfG(seed))
            const answer = await send(context, op, { ...spec, query: { ...spec.query, group: seed.g.name } })
            expect.soft(answer.status, `${name}: ${describeAnswer(op, answer)}`).toBe(200)
          }
        }
        const admin = await clientFor(openapi, { storageState: seed.admin.storageState })
        try {
          // The admin's view of G: the members with their emails, and the usage of the space.
          const group = ok(await getGroup(admin, seed.g.name), 'getGroup')
          expect(group.id).toBe(seed.g.id)
          expect(group.members.map((member) => member.id).sort()).toEqual([seed.a.id, seed.m.id].sort())
          expect(group.members.every((member) => typeof member.email === 'string')).toBe(true)
          for (const kind of ['tasks', 'scripts', 'scans', 'uploads', 'credentials'] as const) expect(group.usage?.[kind], kind).toBeGreaterThan(0)
          // Membership only: the editor never opens a group folder of a non-member, admins included (nothing starts).
          for (const body of [{ open: 'alpha', group: seed.g.name }, { open: qualifiedName(seed.g, 'alpha') }, { openScript: 'alpha', group: seed.g.id }]) {
            const answer = await admin.call('createEditorSession', { body })
            expect.soft(answer.status, `createEditorSession ${JSON.stringify(body)}: ${JSON.stringify(answer.body)}`).toBe(404)
          }
        } finally {
          await admin.request.dispose()
        }

        // The admin acts on copies in G: every mutation, moves into G (no-ops), then the destructive operations.
        const copies = await createThrowaways(seed, openapi, spaceOfG(seed))
        try {
          const all = crossTenantOperations(openapi, (op) => !isRead(op) && !isAccountScoped(op) && REQUESTS[op.operationId]?.bodyRefs !== true)
          const context = await principals.get('adminSession')
          for (const op of all.filter((o) => !isDestructive(o)).concat(all.filter(isDestructive).sort(byDestructiveOrder))) {
            const answer = await send(context, op, buildRequest(op, copies.ids, 'safe'))
            expect.soft(isOk(answer.status), `adminSession: ${describeAnswer(op, answer)}`).toBe(true)
            if (op.operationId.startsWith('move')) {
              expect.soft(answer.status, `adminSession: ${describeAnswer(op, answer)}`).toBe(200)
              expect.soft((answer.json as { groupId?: string } | undefined)?.groupId, `${op.operationId} leaves the copy in G`).toBe(seed.g.id)
            }
          }
          const m = await clientFor(openapi, { storageState: seed.m.storageState })
          try {
            expect((await m.call('getTask', { path: { task: copies.ids.task } })).status, 'the admin deleted the task copy').toBe(404)
            expect((await m.call('getUpload', { path: { uploadId: copies.ids.uploadId } })).status, 'the admin deleted the upload copy').toBe(404)
          } finally {
            await m.request.dispose()
          }
        } finally {
          await copies.cleanup()
        }
      },
    )

    test(
      'a create references only documents of its target space, for members and admins alike',
      { tag: ['@AUTHZ-023'] },
      async ({ openapi, seed, principals }) => {
        const { g } = seed
        const m = await clientFor(openapi, { storageState: seed.m.storageState })
        const admin = await clientFor(openapi, { storageState: seed.admin.storageState })
        const scans: { api: ApiClient; id: string }[] = []
        const uploads: string[] = []
        const credentials: string[] = []
        try {
          // M's personal upload, git credential and scan (of G's revision, its workers never placed), and a fresh upload
          // of G (the seeded one's lastUsedAt is part of G's fingerprint).
          const list = (name: string, group?: string) =>
            m
              .call<Upload>('createUpload', {
                body: Buffer.from(`${name}.example\n`),
                headers: { 'Content-Type': 'text/plain' },
                query: { name: `${name}.txt`, kind: 'list', group },
              })
              .then((r) => ok(r, 'createUpload'))
          const [personalUpload, groupUpload, personalCredential, personalScan] = await Promise.all([
            list(unique('authz-m-personal')),
            list(unique('authz-m-group'), g.id),
            m
              .call<Credential>('createCredential', {
                body: { kind: 'gitToken', name: unique('authz-m-git'), host: idsOfG(seed).gitHost, username: 'authz', token: 'authz-token' },
              })
              .then((r) => ok(r, 'createCredential')),
            startScan(m, {
              revision: g.revisionId,
              group: null,
              name: unique('authz-m-personal'),
              scanConfig: { items: ['authz-refs'] },
              settings: UNPLACEABLE,
            }),
          ])
          uploads.push(personalUpload.id, groupUpload.id)
          credentials.push(personalCredential.id)
          scans.push({ api: m, id: personalScan.id })
          expect([personalUpload.groupId, groupUpload.groupId, personalCredential.groupId, personalScan.groupId]).toEqual([null, g.id, null, null])

          type Reference = { label: string; op: string; path?: Record<string, string>; body: Record<string, unknown> }
          const ofMembers: Reference[] = [
            {
              label: 'a personal upload in a scan of G',
              op: 'startScan',
              body: { revision: g.revisionId, scanConfig: { upload: personalUpload.id }, settings: UNPLACEABLE },
            },
            {
              label: 'an upload of G in a personal scan',
              op: 'startScan',
              body: { revision: g.revisionId, group: null, scanConfig: { upload: groupUpload.id }, settings: UNPLACEABLE },
            },
            {
              label: 'a personal git credential for an import into G',
              op: 'importGitTask',
              body: { url: GIT_REPOS.private, credentialId: personalCredential.id, group: g.id },
            },
            { label: 'a git credential of G for a personal import', op: 'importGitTask', body: { url: GIT_REPOS.private, credentialId: g.credentialId } },
            {
              label: 'a personal scan for G’s script',
              op: 'startScriptRun',
              path: { script: g.scriptId },
              body: { scans: [personalScan.id], settings: OVER_CAP },
            },
            {
              label: 'a personal scan next to G’s own for G’s script',
              op: 'startScriptRun',
              path: { script: g.scriptId },
              body: { scans: [g.scanId, personalScan.id], settings: OVER_CAP },
            },
          ]
          // No admin power in references: the admin's scan of G's revision lands in G and takes only G's uploads, and a
          // script reads only the scans of its own space.
          const ofAdmins: Reference[] = [
            {
              label: 'A’s personal upload in a scan of G',
              op: 'startScan',
              body: { revision: g.revisionId, scanConfig: { upload: seed.a.uploadId }, settings: UNPLACEABLE },
            },
            {
              label: 'A’s personal scan for G’s script',
              op: 'startScriptRun',
              path: { script: g.scriptId },
              body: { scans: [seed.a.scanId], settings: OVER_CAP },
            },
            {
              label: 'G’s scan for A’s personal script',
              op: 'startScriptRun',
              path: { script: seed.a.scriptId },
              body: { scans: [g.scanId], settings: OVER_CAP },
            },
          ]
          for (const [name, references, client] of [
            ['mSession', ofMembers, m],
            ['mKey', ofMembers, m],
            ['adminSession', ofAdmins, admin],
            ['adminKey', ofAdmins, admin],
          ] as const) {
            const context = await principals.get(name)
            for (const reference of references) {
              const op = openapi.get(reference.op)
              const answer = await send(context, op, { path: reference.path ?? {}, body: reference.body })
              await expectStatus(`${name} (${reference.label})`, op, answer, 404, NOT_FOUND)
              if (answer.status === 201 && op.operationId === 'startScan') scans.push({ api: client, id: (answer.json as Scan).id })
            }
          }
          // The controls: G's own scan for G's script passes the scan check (400 at the settings cap) for a member and the
          // admin, and G's own upload starts a scan of G.
          const startScriptRun = openapi.get('startScriptRun')
          for (const name of ['mSession', 'adminSession'] as const) {
            const answer = await send(await principals.get(name), startScriptRun, {
              path: { script: g.scriptId },
              body: { scans: [g.scanId], settings: OVER_CAP },
            })
            await expectStatus(`${name} (G’s own scan)`, startScriptRun, answer, 400, 'validationFailed')
          }
          const control = await startScan(m, {
            revision: g.revisionId,
            name: unique('authz-refs'),
            scanConfig: { upload: groupUpload.id },
            settings: UNPLACEABLE,
          })
          scans.push({ api: m, id: control.id })
          expect(control.groupId).toBe(g.id)
        } finally {
          // The scans first: an upload is in use until its scans are deleted.
          for (const scan of scans) await cancelAndDeleteScan(scan.api, scan.id, { waitForJob: true })
          for (const uploadId of uploads) await m.call('deleteUpload', { path: { uploadId } })
          for (const credentialId of credentials) await m.call('deleteCredential', { path: { credentialId } })
          await m.request.dispose()
          await admin.request.dispose()
        }
      },
    )

    test(
      'creates in and moves into a group the caller is not a member of answer 404, by the group’s id and by its name',
      { tag: ['@AUTHZ-024'] },
      async ({ openapi, seed, principals, adminApi }, testInfo) => {
        const operations = [...openapi.operations.values()].filter((op) => takesTargetSpace(op, openapi))
        expect(operations.map((op) => op.operationId)).toEqual(
          expect.arrayContaining([
            'createTask',
            'uploadTask',
            'importGitTask',
            'createScript',
            'uploadScript',
            'createUpload',
            'createCredential',
            'startScan',
            'createEditorSession',
            'moveTask',
            'moveScript',
            'moveScan',
            'moveUpload',
            'moveCredential',
          ]),
        )
        // B's and X's own resources to move (B's scan is a scan of B's alpha that never runs; X has no revision, so its
        // scan cases are B's), and H, a group of B's only: M moves a copy of G's into a group M is no member of.
        const [b, x] = await Promise.all([
          personalCopies(seed, openapi, seed.b.storageState, seed.b.revisionId),
          personalCopies(seed, openapi, seed.x.storageState),
        ])
        const h = await createGroup(adminApi, { name: unique(`${groupPrefix(testInfo)}-h`), memberIds: [seed.b.id] })
        const m = await clientFor(openapi, { storageState: seed.m.storageState })
        try {
          for (const [name, own] of [
            ['bSession', b],
            ['bKey', b],
            ['xSession', x],
            ['xKey', x],
          ] as const) {
            const context = await principals.get(name)
            for (const op of operations) {
              if (!own.hasScan && (op.operationId === 'startScan' || op.operationId === 'moveScan')) continue
              for (const group of [seed.g.id, seed.g.name]) {
                const answer = await send(context, op, buildRequest(op, { ...own.ids, group }, 'intoGroup'))
                await expectStatus(`${name} into G (${group})`, op, answer, 404, NOT_FOUND)
              }
            }
          }

          // Nothing of B's or X's landed in G (X's upload and scan from its membership aside), and their own resources
          // are still in their personal spaces.
          const ownIds = new Set([...Object.values(b.ids), ...Object.values(x.ids)])
          const fromMembership = new Set([seed.g.xUploadId, seed.g.xScanId])
          const leaked = (item: { id: string; userId: string; name?: string | null }) =>
            !fromMembership.has(item.id) &&
            (ownIds.has(item.id) || item.userId === seed.b.id || item.userId === seed.x.id || (item.name ?? '').startsWith('authz-matrix-group'))
          const credentialsOfG = ok(await adminApi.call<ItemList<Credential>>('listCredentials', { query: { group: seed.g.id } }), 'listCredentials').items
          const ofG = {
            tasks: await listAll<Task>(adminApi, 'listTasks', { group: seed.g.id }),
            scripts: await listAll<Script>(adminApi, 'listScripts', { group: seed.g.id }),
            uploads: await listAll<Upload>(adminApi, 'listUploads', { group: seed.g.id }),
            credentials: credentialsOfG,
            scans: await listAll<Scan>(adminApi, 'listScans', { group: seed.g.id }),
          }
          for (const [kind, items] of Object.entries(ofG)) {
            expect(
              (items as { id: string; userId: string; name?: string | null }[]).filter(leaked).map((item) => item.id),
              `${kind} of G from B or X`,
            ).toEqual([])
          }
          await b.expectPersonal()
          await x.expectPersonal()

          // A member of G moves a resource of G into H, a group it is no member of: 404, and it stays in G. B, a member
          // of H, moves its own upload there: the control.
          const copy = ok(
            await m.call<Upload>('createUpload', {
              body: Buffer.from(`${unique('authz-h')}.example\n`),
              headers: { 'Content-Type': 'text/plain' },
              query: { name: 'authz-h.txt', kind: 'list', group: seed.g.id },
            }),
            'createUpload',
          )
          const moveUpload = openapi.get('moveUpload')
          for (const group of [h.id, h.name]) {
            await expectStatus(
              `mSession into H (${group})`,
              moveUpload,
              await send(await principals.get('mSession'), moveUpload, { path: { uploadId: copy.id }, body: { group } }),
              404,
              NOT_FOUND,
            )
          }
          expect(ok(await m.call<Upload>('getUpload', { path: { uploadId: copy.id } }), 'getUpload').groupId, 'the copy stays in G').toBe(seed.g.id)
          ok(await m.call('deleteUpload', { path: { uploadId: copy.id } }), 'deleteUpload')
          const control = await send(await principals.get('bSession'), moveUpload, { path: { uploadId: b.ids.uploadId }, body: { group: h.name } })
          expect(control.status, describeAnswer(moveUpload, control)).toBe(200)
          expect((control.json as Upload).groupId).toBe(h.id)

          // A member never reaches another user's personal resource to move it (404, and it stays with A), and `null`
          // always means the caller's own personal space: M's move of a resource of G lands in M's, the admin's in the
          // admin's.
          const a = await clientFor(openapi, { storageState: seed.a.storageState })
          const admin = await clientFor(openapi, { storageState: seed.admin.storageState })
          try {
            const list = (client: ApiClient, group?: string) =>
              client
                .call<Upload>('createUpload', {
                  body: Buffer.from(`${unique('authz-move')}.example\n`),
                  headers: { 'Content-Type': 'text/plain' },
                  query: { name: 'authz-move.txt', kind: 'list', group },
                })
                .then((r) => ok(r, 'createUpload'))
            const [ofA, forM, forAdmin] = await Promise.all([list(a), list(m, seed.g.id), list(m, seed.g.id)])
            for (const group of [seed.g.id, null]) {
              await expectStatus(
                `mSession moves A’s upload (${group})`,
                moveUpload,
                await send(await principals.get('mSession'), moveUpload, { path: { uploadId: ofA.id }, body: { group } }),
                404,
                NOT_FOUND,
              )
            }
            expect(ok(await a.call<Upload>('getUpload', { path: { uploadId: ofA.id } }), 'getUpload').ownerId, 'A’s upload stays with A').toBe(seed.a.id)
            for (const [label, client, upload, owner] of [
              ['M', m, forM, seed.m.id],
              ['the admin', admin, forAdmin, seed.admin.id],
            ] as const) {
              const moved = ok(await client.call<Upload>('moveUpload', { path: { uploadId: upload.id }, body: { group: null } }), `moveUpload as ${label}`)
              expect([moved.groupId, moved.ownerId, moved.userId], `${label}: null is the caller’s own personal space`).toEqual([null, owner, seed.m.id])
              ok(await client.call('deleteUpload', { path: { uploadId: upload.id } }), 'deleteUpload')
            }
            ok(await a.call('deleteUpload', { path: { uploadId: ofA.id } }), 'deleteUpload')
          } finally {
            await a.request.dispose()
            await admin.request.dispose()
          }
        } finally {
          await m.request.dispose()
          await b.cleanup()
          await x.cleanup()
          await deleteGroupAndResources(adminApi, h.id)
        }
      },
    )

    test(
      'membership is read with every request, also through MCP: a user added to a group gains access at once and loses it at once when removed',
      { tag: ['@AUTHZ-025'] },
      async ({ openapi, adminApi }, testInfo) => {
        const user = await createUser(adminApi, { prefix: 'authz-y' })
        const group = await createGroup(adminApi, { name: unique(`${groupPrefix(testInfo)}-y`) })
        const clients: ApiClient[] = []
        let mcp: Awaited<ReturnType<typeof connectMcpWithKey>> | undefined
        try {
          // A resource of the group (an admin creates in any group), read with the user's session and API key.
          const upload = ok(
            await adminApi.call<Upload>('createUpload', {
              body: Buffer.from('y.example\n'),
              headers: { 'Content-Type': 'text/plain' },
              query: { name: 'authz-y.txt', kind: 'list', group: group.id },
            }),
            'createUpload',
          )
          const session = new ApiClient(await signedInContext(user.email, user.password), openapi)
          clients.push(session)
          const key = ok(await session.createApiKey('authz-y', 1), 'createApiKey').key
          clients.push(await clientFor(openapi, { bearer: key }))
          // An MCP session opened before the add: a tool call re-reads the memberships, never a snapshot of the connect.
          mcp = await connectMcpWithKey(key)
          const mcpSession = mcp
          const listsGroup = async () => {
            const result = (await mcpSession.callTool({ name: 'list_groups', arguments: {} }, { timeout: 60_000 })) as CallToolResult
            expect(result.isError, resultText(result)).toBeFalsy()
            return JSON.stringify([result.structuredContent ?? null, resultText(result)]).includes(group.id)
          }
          const access = async () => [
            ...(await Promise.all(
              clients.map(async (client) => [
                (await client.call('getUpload', { path: { uploadId: upload.id } })).status,
                (await client.call('getGroup', { path: { group: group.name } })).status,
                (await client.call('listUploads', { query: { group: group.id } })).status,
              ]),
            )),
            await listsGroup(),
          ]
          const groupsOf = async (client: ApiClient) => ok(await client.getAccount(), 'getAccount').groups
          expect(await access(), 'before the add').toEqual([[404, 404, 404], [404, 404, 404], false])
          await addGroupMember(adminApi, group.id, user.id)
          expect(await access(), 'right after the add').toEqual([[200, 200, 200], [200, 200, 200], true])
          expect(await groupsOf(clients[1]!)).toEqual([{ id: group.id, name: group.name }])
          await removeGroupMember(adminApi, group.id, user.id)
          expect(await access(), 'right after the removal').toEqual([[404, 404, 404], [404, 404, 404], false])
          expect(await groupsOf(clients[0]!)).toEqual([])
          // The upload stays with the group.
          expect((await adminApi.call('getUpload', { path: { uploadId: upload.id } })).status).toBe(200)
        } finally {
          await mcp?.close()
          for (const client of clients) await client.request.dispose()
          await deleteGroupAndResources(adminApi, group.id)
          await deleteUser(adminApi, user.id)
        }
      },
    )

    test('a group is visible to its members only, who see the members’ names but no emails', { tag: ['@AUTHZ-026'] }, async ({ openapi, seed, principals }) => {
      const { g } = seed
      const listGroups = openapi.get('listGroups')
      const getGroupOp = openapi.get('getGroup')
      const getAccount = openapi.get('getAccount')
      // M only: A is an admin for a moment in the editor-key case, and admins see emails and the usage.
      for (const name of ['mSession', 'mKey'] as const) {
        const context = await principals.get(name)
        const list = await send(context, listGroups, { query: { limit: 200 } })
        expect(list.status, describeAnswer(listGroups, list)).toBe(200)
        const items = (list.json as Page<GroupSummary>).items
        expect(items.map((item) => item.id)).toEqual([g.id])
        expect(items[0]).toEqual(expect.objectContaining({ id: g.id, name: g.name, memberCount: 2, deleting: false }))
        expect(items[0], 'a summary names no members').not.toHaveProperty('members')
        for (const ref of [g.id, g.name]) {
          const answer = await send(context, getGroupOp, { path: { group: ref } })
          expect(answer.status, describeAnswer(getGroupOp, answer)).toBe(200)
          const group = answer.json as Group
          expect(group.members.map((member) => member.id).sort()).toEqual([seed.a.id, seed.m.id].sort())
          expect(
            group.members.filter((member) => 'email' in member),
            'members see no emails',
          ).toEqual([])
          expect(group, 'members see no usage').not.toHaveProperty('usage')
        }
        expect(((await send(context, getAccount, {})).json as Account).groups).toEqual([{ id: g.id, name: g.name }])
        // Another user's groups are an admin's question.
        await expectStatus(name, listGroups, await send(context, listGroups, { query: { userId: seed.a.id } }), 403, 'adminRequired')
      }
      for (const name of OUTSIDERS) {
        const context = await principals.get(name)
        const list = await send(context, listGroups, { query: { limit: 200 } })
        expect.soft(list.status, `${name}: ${describeAnswer(listGroups, list)}`).toBe(200)
        expect
          .soft(
            (list.json as Page<GroupSummary>).items.map((item) => item.id),
            `${name}: listGroups`,
          )
          .not.toContain(g.id)
        expect
          .soft(
            ((await send(context, getAccount, {})).json as Account).groups.map((group) => group.id),
            `${name}: getAccount`,
          )
          .not.toContain(g.id)
      }
    })
  })

  domainListTest('an admin performs every admin-scope operation', { tag: ['@AUTHZ-008'] }, async ({ openapi, seed, principals, adminApi }, testInfo) => {
    const user = await createUser(adminApi, { prefix: 'authz-admin-target' })
    const node = ok(await adminApi.call<NodeWithToken>('createNode', { body: { name: unique('authz-admin-target'), pool: unique('authz') } }), 'createNode')
    // A throwaway group without resources: the member operations add and remove the throwaway user, deleteGroup ends it.
    const group = await createGroup(adminApi, { name: unique(`${groupPrefix(testInfo)}-t`) })
    // A throwaway DNS-only opt-out and opt-out request: the deletes end them (the seed's stay for the other cases).
    let optOuts: MatrixOptOuts | undefined
    try {
      optOuts = await createMatrixOptOuts(adminApi, unique('authz-admin-target'))
      const ids = idsOfA(seed, { userId: user.id, nodeId: node.node.id, group: group.id, ...optOuts })
      const operations = operationsOf(openapi, 'admin').sort((x, y) => (isDestructive(x) ? 1 : 0) - (isDestructive(y) ? 1 : 0))
      // These end their targets, so they run last (removeGroupMember before them), once: a second delete would be 404.
      const ending = ['deleteUser', 'deleteNode', 'deleteGroup', 'deleteOptOut', 'deleteOptOutRequest']
      const once = ['deleteUser', 'deleteNode', 'deleteOptOut', 'deleteOptOutRequest']
      const last = (op: OpenApiOperation) => (ending.includes(op.operationId) ? 1 : 0)
      for (const op of operations.sort((x, y) => last(x) - last(y))) {
        for (const name of ['adminSession', 'adminKey'] as const) {
          if (name === 'adminKey' && once.includes(op.operationId)) continue
          const answer = await send(await principals.get(name), op, buildRequest(op, ids, 'safe'))
          if (op.extensions['x-session-only'] === true && name === 'adminKey') await expectStatus(name, op, answer, 403, 'sessionRequired')
          else expect.soft(isOk(answer.status), `${name}: ${describeAnswer(op, answer)}`).toBe(true)
        }
      }
    } finally {
      await deleteGroupAndResources(adminApi, group.id)
      await deleteUser(adminApi, user.id)
      await adminApi.deleteNode(node.node.id)
      if (optOuts) await deleteMatrixOptOuts(adminApi, optOuts)
    }
  })

  // A's role changes for the editor-key case (A is promoted to an admin and demoted again): the cases that need A
  // to be a plain user run before it, in order, in one worker.
  test.describe('A as a plain user and as an admin with an editor key', () => {
    test.describe.configure({ mode: 'default' })

    test(
      'every admin-scope operation answers 401 to anonymous callers and 403 adminRequired to non-admins',
      { tag: ['@AUTHZ-008'] },
      async ({ openapi, seed, principals, adminApi }, testInfo) => {
        const operations = operationsOf(openapi, 'admin')
        expect(operations.map((op) => op.operationId)).toEqual(
          expect.arrayContaining([
            'listUsers',
            'getMetrics',
            'createToolsSession',
            'listNodes',
            'banUser',
            'rotateNodeToken',
            'createGroup',
            'updateGroup',
            'deleteGroup',
            'addGroupMember',
            'removeGroupMember',
            'updateDisclaimer',
            'approveOptOutRequest',
            'deleteOptOutRequests',
            'createOptOut',
            'deleteOptOut',
            'refreshOptOuts',
          ]),
        )
        // Throwaway targets, so a missing check could never touch a real user, node or group; and nonexistent ids.
        const user = await createUser(adminApi, { prefix: 'authz-target' })
        const node = ok(await adminApi.call<NodeWithToken>('createNode', { body: { name: unique('authz-target'), pool: unique('authz') } }), 'createNode')
        const group = await createGroup(adminApi, { name: unique(`${groupPrefix(testInfo)}-t`), description: 'authz matrix target' })
        try {
          // The seed's opt-out and opt-out request are the matrix's own: a missing check would change only them.
          const targets = [
            idsOfA(seed, { userId: user.id, nodeId: node.node.id, group: group.id }),
            idsOfA(seed, { userId: randomUUID(), nodeId: randomUUID(), group: randomUUID(), optOutId: randomUUID(), optOutRequestId: randomUUID() }),
          ]
          for (const ids of targets) {
            for (const op of operations)
              await expectStatus('anonymous', op, await send(await principals.get('anonymous'), op, buildRequest(op, ids)), 401, 'unauthorized')
            // Members of a group (A and M) carry no admin power either.
            for (const name of ['aSession', 'aKey', 'bSession', 'bKey', 'mSession', 'mKey'] as const) {
              const context = await principals.get(name)
              for (const op of operations) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 403, 'adminRequired')
            }
          }
          // Unchanged: the throwaway user is not banned, the node's token was not rotated, and the group has no member
          // and its description.
          expect(ok(await adminApi.getUser(user.id), 'getUser').banned).toBe(false)
          const listed = ok(await adminApi.listNodes(), 'listNodes').items.find((n) => n.id === node.node.id)
          expect(listed?.state).toBe(node.node.state)
          const after = ok(await getGroup(adminApi, group.id), 'getGroup')
          expect([after.deleting, after.memberCount, after.description]).toEqual([false, 0, 'authz matrix target'])
          const refused = `${seed.groupPrefix}-matrix-group`
          expect(await findInList<GroupSummary>(adminApi, 'listGroups', { q: refused }, (g) => g.name === refused)).toBeUndefined()
          // The seed's request is still pending and undecided, its opt-out unchanged, and no opt-out was created.
          const request = ok(await adminApi.call<OptOutRequest>('getOptOutRequest', { path: { optOutRequestId: seed.optOutRequestId } }), 'getOptOutRequest')
          expect([request.state, request.note, request.optOutIds]).toEqual(['pending', null, []])
          const optOut = ok(await adminApi.call<OptOut>('getOptOut', { path: { optOutId: seed.optOutId } }), 'getOptOut')
          expect([optOut.blockAddresses, optOut.note]).toEqual([false, 'authorization matrix'])
          expect(await findInList<OptOut>(adminApi, 'listOptOuts', { q: 'authz-matrix.example' }, (o) => o.value === 'authz-matrix.example')).toBeUndefined()
        } finally {
          await deleteGroupAndResources(adminApi, group.id)
          await deleteUser(adminApi, user.id)
          await adminApi.deleteNode(node.node.id)
        }
      },
    )

    test(
      'session-only operations answer 403 sessionRequired to API keys and are no MCP tools',
      { tag: ['@AUTHZ-009'] },
      async ({ openapi, seed, principals }) => {
        const sessionOnly = [...openapi.operations.values()].filter((op) => op.extensions['x-session-only'] === true)
        expect(sessionOnly.map((op) => op.operationId).sort()).toEqual(['createApiKey', 'createToolsSession', 'removeAccountPassword', 'setAccountPassword'])
        const ids = idsOfA(seed)
        for (const name of ['aKey', 'bKey', 'adminKey'] as const) {
          const context = await principals.get(name)
          for (const op of sessionOnly) {
            // A non-admin's key fails the admin check of createToolsSession first.
            const expected = op.operationId === 'createToolsSession' && name !== 'adminKey' ? 'adminRequired' : 'sessionRequired'
            await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 403, expected)
          }
        }
        for (const op of sessionOnly) expect(op.extensions['x-mcp'], `${op.operationId} is not an MCP tool`).toBe(false)
        const mcp = await connectMcpWithKey(seed.b.key)
        try {
          const names = (await mcp.listTools()).tools.map((t) => t.name)
          for (const op of sessionOnly) expect(names).not.toContain(snakeCase(op.operationId))
          // Not a tool, so not callable either: the server answers the call with a protocol error.
          await expect(mcp.callTool({ name: 'create_api_key', arguments: { name: 'x' } })).rejects.toThrow(/create_api_key not found/)
        } finally {
          await mcp.close()
        }
      },
    )

    test('an admin’s editor key carries no admin power', { tag: ['@AUTHZ-010'] }, async ({ openapi, seed, adminApi, docker }) => {
      test.setTimeout(180_000)
      const a = await clientFor(openapi, { storageState: seed.a.storageState })
      let editorKey: APIRequestContext | undefined
      let promoted = false
      try {
        // Starting A's editor mints A's `editor` key, handed to the container as SCANTOR_TOKEN (docs/editor.md §7).
        await expect
          .poll(async () => (await a.call('createEditorSession', { body: {}, validate: false })).status, {
            timeout: 120_000,
            message: 'createEditorSession of A',
          })
          .toBe(201)
        let key = ''
        await expect
          .poll(
            async () => {
              // The container appears a moment after the session; until then inspect fails.
              const inspect = await docker.inspect<{ Config: { Env: string[] } }>(`scantor-editor-${seed.a.id}`).catch(() => null)
              key = inspect?.Config.Env.find((e) => e.startsWith('SCANTOR_TOKEN='))?.slice('SCANTOR_TOKEN='.length) ?? ''
              return key
            },
            { timeout: 120_000, message: 'A’s editor container carries its key' },
          )
          .toMatch(/^sk_scantor_editor_[A-Za-z]{64}$/)
        editorKey = await newApiContext({ headers: { Authorization: `Bearer ${key}` } })

        // A is an admin for this case (docs/security.md §7 case 4); the user record is cached for up to 30 s.
        ok(await adminApi.call('updateUser', { path: { userId: seed.a.id }, body: { role: 'admin' } }), 'updateUser')
        promoted = true
        await expect
          .poll(async () => (await a.call('listUsers', { validate: false })).status, { timeout: 60_000, message: 'A’s session has admin power' })
          .toBe(200)

        const ids = idsOfA(seed, { userId: randomUUID(), nodeId: randomUUID() })
        for (const op of operationsOf(openapi, 'admin'))
          await expectStatus('editor key', op, await send(editorKey, op, buildRequest(op, ids)), 403, 'adminRequired')
        const createSession = openapi.get('createEditorSession')
        await expectStatus('editor key', createSession, await send(editorKey, createSession, { body: {} }), 403, 'forbidden')
        for (const op of [...openapi.operations.values()].filter((o) => o.extensions['x-session-only'] === true && scopeOf(o) === 'owner')) {
          await expectStatus('editor key', op, await send(editorKey, op, buildRequest(op, ids)), 403, 'sessionRequired')
        }
        // B's task and revision: A's admin session reads them, A's editor key gets 404 like any other user.
        const ofB = idsOfA(seed, { task: seed.b.taskId, revision: seed.b.revisionId })
        const taskReads = crossTenantOperations(
          openapi,
          (o) => isRead(o) && o.parameters.filter((p) => p.in === 'path').every((p) => p.name === 'task' || p.name === 'revision'),
        )
        expect(taskReads.map((op) => op.operationId)).toEqual(expect.arrayContaining(['getTask', 'getRevision', 'listTaskFiles', 'readTaskFile']))
        for (const op of taskReads) {
          await expectStatus('editor key', op, await send(editorKey, op, buildRequest(op, ofB)), 404, NOT_FOUND)
          const asAdmin = await send(a.request, op, buildRequest(op, ofB))
          expect.soft(isOk(asAdmin.status), `A’s admin session: ${describeAnswer(op, asAdmin)}`).toBe(true)
        }

        // Plain-user behaviour on owner routes: its own account and the tasks of its spaces (its personal space and G),
        // no userId filter, no admin tools.
        const account = await send(editorKey, openapi.get('getAccount'), {})
        expect(account.status).toBe(200)
        expect((account.json as { id: string }).id).toBe(seed.a.id)
        const listTasks = openapi.get('listTasks')
        const tasks = await send(editorKey, listTasks, { query: { limit: 200 } })
        expect(tasks.status).toBe(200)
        const spaces = new Set((tasks.json as Page<Task>).items.map((t) => t.groupId ?? `user:${t.ownerId}`))
        expect([...spaces].sort()).toEqual([seed.g.id, `user:${seed.a.id}`].sort())
        await expectStatus('editor key', listTasks, await send(editorKey, listTasks, { query: { userId: seed.b.id } }), 403, 'adminRequired')
        const info = await send(editorKey, openapi.get('getInstanceInfo'), {})
        expect(info.status).toBe(200)
        expect(info.json as Record<string, unknown>).not.toHaveProperty('adminTools')
      } finally {
        await editorKey?.dispose()
        if (promoted) {
          ok(await adminApi.call('updateUser', { path: { userId: seed.a.id }, body: { role: 'user' } }), 'updateUser')
          await expect
            .poll(async () => (await a.call('listUsers', { validate: false })).status, { timeout: 60_000, message: 'A is a plain user again' })
            .toBe(403)
        }
        const stopped = await a.call('stopEditor')
        expect([200, 202, 204]).toContain(stopped.status)
        await a.request.dispose()
      }
    })
  })

  test('public operations answer the same to every principal', { tag: ['@AUTHZ-011'] }, async ({ openapi, principals }) => {
    const publicOps = operationsOf(openapi, 'public')
    expect(publicOps.map((op) => op.operationId).sort()).toEqual(['getHealth', 'getSetupStatus'])
    const everyone: PrincipalName[] = [
      'anonymous',
      'aSession',
      'aKey',
      'adminSession',
      'adminKey',
      'nodeToken',
      'workerToken',
      'scriptRunToken',
      'setupToken',
      'invalidBearer',
      'invalidApiKey',
    ]
    const reference = new Map<string, Answer>()
    for (const name of everyone) {
      const context = await principals.get(name)
      for (const op of publicOps) {
        const answer = await send(context, op, {})
        expect.soft(answer.status, `${name}: ${describeAnswer(op, answer)}`).toBe(200)
        const first = reference.get(op.operationId)
        if (!first) reference.set(op.operationId, answer)
        else if (op.operationId === 'getHealth')
          expect.soft(Object.keys(answer.json as object).sort(), `${name}: getHealth`).toEqual(Object.keys(first.json as object).sort())
        else expect.soft(answer.json, `${name}: ${op.operationId}`).toEqual(first.json)
      }
      for (const path of ['/api/docs', '/api/docs/openapi.json']) {
        const response = await context.get(path, { maxRedirects: 0 })
        expect.soft(response.status(), `${name}: ${path}`).toBe(200)
        if (path.endsWith('.json')) expect.soft(((await response.json()) as { openapi: string }).openapi, `${name}: ${path}`).toMatch(/^3\.1/)
        else expect.soft(response.headers()['content-type'], `${name}: ${path}`).toMatch(/^text\/html/)
      }
    }
  })

  // ── machine credentials ───────────────────────────────────────────────────────────────────────────

  test('node-scope operations reject every credential but a node token', { tag: ['@AUTHZ-012'] }, async ({ openapi, seed, principals }) => {
    const ids = idsOfA(seed)
    const operations = operationsOf(openapi, 'node')
    expect(operations.map((op) => op.operationId).sort()).toEqual([
      'createRegistryToken',
      'getNodeAssignments',
      'getNodeOptOut',
      'getRegistryToken',
      'nodeHello',
      'postNodeStatus',
      'postWorkerLogs',
    ])
    for (const name of ['anonymous', 'aSession', 'aKey', 'adminSession', 'adminKey', 'workerToken', 'scriptRunToken', 'setupToken', 'invalidBearer'] as const) {
      const context = await principals.get(name)
      for (const op of operations) {
        const answer = await send(context, op, buildRequest(op, ids))
        expect.soft(answer.status, `${name}: ${describeAnswer(op, answer)}`).toBe(401)
        // The registry token routes answer in the registry's own error format (docs/api.md §6).
        if (op.path === '/api/registry/token')
          expect.soft((answer.json as { errors?: { code: string }[] })?.errors?.[0]?.code, `${name}: ${op.operationId}`).toBe('UNAUTHORIZED')
        else expect.soft(errorCode(answer), `${name}: ${op.operationId}`).toBe('unauthorized')
      }
    }
  })

  test('a node token works for its own node and never for another node’s workers', { tag: ['@AUTHZ-012'] }, async ({ openapi, seed, adminApi }) => {
    const worker = seed.a.workers[0]!
    const workerBefore = ok(await adminApi.listScanWorkers(seed.a.scanId), 'listScanWorkers').items.find((w) => w.id === worker.id) as Worker
    // N1 (remote-1), read-only: its token authenticates, a registry token grants nothing for A's repository (N1 runs
    // none of its workers), and a request with a foreign instance id cannot take over its lease.
    const n1 = await newApiContext({ headers: { Authorization: `Bearer ${seed.n1.token}` } })
    try {
      const basic = `Basic ${Buffer.from(`node:${seed.n1.token}`).toString('base64')}`
      const token = await send(n1, openapi.get('getRegistryToken'), {
        query: { service: 'scantor-registry', scope: `repository:tasks/${seed.a.taskId}:pull` },
        headers: { Authorization: basic },
      })
      expect(token.status, token.text).toBe(200)
      const jwt = (token.json as { token: string }).token
      const claims = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as { sub: string; access: { name: string; actions: string[] }[] }
      expect(claims.sub).toBe(`node:${seed.n1.id}`)
      expect(claims.access.filter((a) => a.name === `tasks/${seed.a.taskId}` && a.actions.length > 0)).toEqual([])
      const foreign = idsOfA(seed, { instanceId: `${randomUUID()}:authz` })
      for (const operationId of ['getNodeAssignments', 'getNodeOptOut']) {
        const answer = await send(n1, openapi.get(operationId), buildRequest(openapi.get(operationId), foreign))
        expect(answer.status, `${operationId}: ${answer.text}`).toBe(409)
        expect(errorCode(answer), operationId).toBe('nodeInstanceConflict')
      }
    } finally {
      await n1.dispose()
    }

    // A throwaway node T (cordoned, in a pool of its own, so nothing is ever placed on it) plays a node in full.
    const created = ok(await adminApi.call<NodeWithToken>('createNode', { body: { name: unique('authz-node'), pool: unique('authz-pool') } }), 'createNode')
    const t = await newApiContext({ headers: { Authorization: `Bearer ${created.token}` } })
    try {
      expect((await adminApi.call('updateNode', { path: { nodeId: created.node.id }, body: { cordoned: true } })).status).toBe(200)
      const ids = idsOfA(seed, { instanceId: `${randomUUID()}:authz`, workerId: worker.id })
      const hello = await send(t, openapi.get('nodeHello'), buildRequest(openapi.get('nodeHello'), ids))
      expect(hello.status, hello.text).toBe(200)
      expect((hello.json as { node: { id: string } }).node.id).toBe(created.node.id)
      const assignments = await send(t, openapi.get('getNodeAssignments'), buildRequest(openapi.get('getNodeAssignments'), ids))
      expect(assignments.status, assignments.text).toBe(200)
      expect((assignments.json as { workers: unknown[] }).workers).toEqual([])
      // The lease holder reads the blocklist (docs/api.md §7.5): never a 304, the sha256 as an informational ETag.
      const optOut = await send(t, openapi.get('getNodeOptOut'), buildRequest(openapi.get('getNodeOptOut'), ids))
      expect(optOut.status, optOut.text).toBe(200)
      const list = optOut.json as { revision: number; sha256: string; v4: string[]; v6: string[]; domains: string[] }
      expect(list).toMatchObject({
        revision: expect.any(Number),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        v4: expect.any(Array),
        domains: expect.any(Array),
      })
      expect(optOut.headers.etag).toBe(`"${list.sha256}"`)
      // A status report and a log answer about A's worker (placed on another node) are ignored or refused.
      const status = await send(t, openapi.get('postNodeStatus'), buildRequest(openapi.get('postNodeStatus'), ids))
      expect(status.status, status.text).toBe(200)
      const logs = await send(t, openapi.get('postWorkerLogs'), buildRequest(openapi.get('postWorkerLogs'), ids))
      expect(logs.status, logs.text).toBe(404)
      const workerAfter = ok(await adminApi.listScanWorkers(seed.a.scanId), 'listScanWorkers').items.find((w) => w.id === worker.id) as Worker
      expect(workerAfter.state).toBe(workerBefore.state)
      expect(workerAfter.nodeId).toBe(workerBefore.nodeId)
      expect(workerAfter.container).toEqual(workerBefore.container)
    } finally {
      await t.dispose()
      const deleted = await adminApi.deleteNode(created.node.id)
      expect([200, 202, 204]).toContain(deleted.status)
    }
  })

  test(
    'worker-scope operations accept only an active worker’s token, and runners never use scheduler routes',
    { tag: ['@AUTHZ-013'] },
    async ({ openapi, seed, principals, adminApi }) => {
      test.setTimeout(180_000)
      const operations = operationsOf(openapi, 'worker')
      const schedulerRoutes = ['schedulerCheckpoint', 'schedulerDone', 'schedulerResolved']
      expect(operations.map((op) => op.operationId)).toEqual(expect.arrayContaining(schedulerRoutes))
      const ids = idsOfA(seed)
      // Everything but a worker token: 401 (the seeded worker's token is a stopped worker's).
      for (const name of [
        'anonymous',
        'aSession',
        'aKey',
        'adminSession',
        'adminKey',
        'nodeToken',
        'scriptRunToken',
        'setupToken',
        'invalidBearer',
        'workerToken',
      ] as const) {
        const context = await principals.get(name)
        for (const op of operations) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 401, 'unauthorized')
      }

      // A running scan whose scheduler waits on backpressure while its one runner sleeps through its first analysis, so
      // both workers stay active for the whole test: the scan queue accepts SCANTOR_SCAN_QUEUE_MAX_READY messages plus
      // the publisher's unconfirmed window (docs/queue.md §10), far fewer than 100 000.
      const a = await clientFor(openapi, { storageState: seed.a.storageState })
      const name = unique('authz-sleep')
      let scanId: string | undefined
      try {
        scanId = (await startScan(a, { revision: seed.a.sleepRevisionId, name, taskConfig: { seconds: 3600 }, scanConfig: { times: 100_000 }, confirm: true }))
          .id
        // A worker token is valid in every active state of a placed worker (docs/auth.md §10.2), so the test needs
        // both workers placed, not running.
        let workers: Worker[] = []
        const active = (w: Worker) => (ACTIVE_WORKER_STATES as readonly string[]).includes(w.state) && Boolean(w.nodeId)
        await expect
          .poll(
            async () => {
              workers = ok(await adminApi.listScanWorkers(scanId!), 'listScanWorkers').items as Worker[]
              return [...new Set(workers.filter(active).map((w) => w.role))].sort()
            },
            { timeout: 120_000, intervals: [1_000], message: 'the scheduler and the runner are placed' },
          )
          .toEqual(['runner', 'scheduler'])
        const keys = stackKeys()
        const tokenOf = (role: string) => {
          const w = workers.find((x) => x.role === role && active(x))!
          return keys.workerToken({ workerId: w.id, scanId: w.scanId, role: w.role, nodeId: w.nodeId! })
        }
        const runner = await newApiContext({ headers: { Authorization: `Bearer ${tokenOf('runner')}` } })
        const scheduler = await newApiContext({ headers: { Authorization: `Bearer ${tokenOf('scheduler')}` } })
        try {
          const bootstrap = openapi.get('runtimeBootstrap')
          for (const [role, context] of [
            ['runner', runner],
            ['scheduler', scheduler],
          ] as const) {
            const answer = await send(context, bootstrap, buildRequest(bootstrap, ids))
            expect(answer.status, `${role}: ${describeAnswer(bootstrap, answer)}`).toBe(200)
          }
          for (const operationId of schedulerRoutes) {
            const op = openapi.get(operationId)
            await expectStatus('runner', op, await send(runner, op, buildRequest(op, ids)), 403, 'forbidden')
            // The scheduler passes the role check; epoch 0 is stale (or the body is refused), never 401 or 403.
            const answer = await send(scheduler, op, buildRequest(op, ids))
            expect.soft(isOk(answer.status), `scheduler: ${describeAnswer(op, answer)}`).toBe(true)
          }
          for (const op of operations.filter((o) => !schedulerRoutes.includes(o.operationId) && o.operationId !== 'runtimeReportError')) {
            const answer = await send(runner, op, buildRequest(op, ids))
            expect.soft(isOk(answer.status), `runner: ${describeAnswer(op, answer)}`).toBe(true)
          }
          // Once the scan is cancelled its workers stop, and their tokens with them.
          ok(await a.cancelScan(scanId), 'cancelScan')
          await expect
            .poll(async () => (await send(runner, bootstrap, buildRequest(bootstrap, ids))).status, {
              timeout: 120_000,
              message: 'the runner token after the cancel',
            })
            .toBe(401)
        } finally {
          await runner.dispose()
          await scheduler.dispose()
        }
      } finally {
        // A's purge at the teardown removes the cancelled scan.
        if (scanId) await cancelAndDeleteScan(a, scanId)
        await a.request.dispose()
      }
    },
  )

  test(
    'scriptRun-scope operations reject every credential but a running script run’s token from the scripts network',
    { tag: ['@AUTHZ-017'] },
    async ({ openapi, seed, principals }) => {
      test.setTimeout(180_000)
      const operations = operationsOf(openapi, 'scriptRun')
      expect(operations.map((op) => op.operationId).sort()).toEqual([
        'scriptRuntimeAggregate',
        'scriptRuntimeBootstrap',
        'scriptRuntimeCheckpoint',
        'scriptRuntimeCompleteOutput',
        'scriptRuntimeCreateOutput',
        'scriptRuntimeCreateOutputPart',
        'scriptRuntimeDescribe',
        'scriptRuntimeFileUrl',
        'scriptRuntimeFinish',
        'scriptRuntimeOutputUrl',
        'scriptRuntimeProgress',
        'scriptRuntimeStreamAnalyses',
      ])
      for (const op of operations) expect.soft(op.extensions['x-mcp'], `${op.operationId} is no MCP tool`).toBe(false)
      const ids = idsOfA(seed)

      // From outside the scripts network (the runner reaches the orchestrator through Traefik) the peer check refuses
      // every request before any credential is looked at: 403, also for a script-run token.
      const everyone: PrincipalName[] = [
        'anonymous',
        'aSession',
        'aKey',
        'bSession',
        'bKey',
        'adminSession',
        'adminKey',
        'nodeToken',
        'workerToken',
        'scriptRunToken',
        'setupToken',
        'invalidBearer',
        'invalidApiKey',
      ]
      for (const name of everyone) {
        const context = await principals.get(name)
        for (const op of operations) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 403, 'forbidden')
      }

      // From a container on the scripts network the peer check passes and the credential decides: 401 for anything but
      // the token of a running script run, the token of A's ended run included (tests/security/script-runs.spec.ts
      // proves what a running run's token reaches).
      const credentials: [string, Record<string, string>][] = [
        ['anonymous', {}],
        ['A’s session cookie', { Cookie: sessionCookie(seed.a.storageState) }],
        ['A’s API key', { Authorization: `Bearer ${seed.a.key}` }],
        ['A’s API key as X-API-Key', { 'X-API-Key': seed.a.key }],
        ['the admin’s API key', { Authorization: `Bearer ${seed.admin.key}` }],
        ['the node token of N1', { Authorization: `Bearer ${seed.n1.token}` }],
        ['a worker token', { Authorization: `Bearer ${seed.a.workers[0]!.token}` }],
        ['the token of A’s ended script run', { Authorization: `Bearer ${seed.a.scriptRunToken}` }],
        ['an invalid Bearer value', { Authorization: 'Bearer not-a-credential' }],
      ]
      const sent = credentials.flatMap(([label, headers]) =>
        operations.map((op) => ({ label, op, request: networkRequest(op, buildRequest(op, ids), headers) })),
      )
      const answers = await fetchFromScriptsNetwork(sent.map((entry) => entry.request))
      expect(answers).toHaveLength(sent.length)
      sent.forEach(({ label, op }, index) => {
        const answer = answers[index]!
        const description = `${label}: ${op.operationId} (${op.method.toUpperCase()} ${op.path}) from the scripts network answered ${JSON.stringify(answer)}`
        expect.soft(answer.status, description).toBe(401)
        expect.soft(answer.code, description).toBe('unauthorized')
      })
    },
  )

  test('forwardAuth succeeds only with an admin’s tools cookie', { tag: ['@AUTHZ-014'] }, async ({ env, seed, adminApi }) => {
    const rawdata = `https://traefik.${env.domain}/api/rawdata`
    // Tools cookies minted with the stack's key (helpers/keys.ts) for B, whom no case ever promotes (A is an admin for a
    // moment in the editor-key case, and the user cache keeps a role for up to 30 s), and for the admin: forwardAuth
    // checks the current role of the cookie's user, whatever the cookie claims.
    const now = Math.floor(Date.now() / 1000)
    const mint = (sub: string) => stackKeys().toolsCookie({ iss: 'scantor', aud: 'tools', sub, role: 'admin', iat: now, exp: now + 600, jti: randomUUID() })
    const forged = mint(seed.b.id)
    const session = await adminApi.call('createToolsSession', { query: { target: 'traefik' } })
    expect(session.status).toBe(302)
    const adminCookie = /scantor_tools=([^;\n]+)/.exec(session.headers['set-cookie'] ?? '')?.[1]
    expect(adminCookie).toBeTruthy()

    const rejected: [string, Record<string, string>][] = [
      ['anonymous', {}],
      ['A’s session cookie', { Cookie: sessionCookie(seed.a.storageState) }],
      ['the admin’s session cookie', { Cookie: sessionCookie(seed.admin.storageState) }],
      ['A’s API key', { Authorization: `Bearer ${seed.a.key}` }],
      ['the admin’s API key', { Authorization: `Bearer ${seed.admin.key}` }],
      ['a tools cookie of a non-admin', { Cookie: `scantor_tools=${forged}` }],
    ]
    const context = await newApiContext()
    try {
      for (const [label, headers] of rejected) {
        const response = await context.get(rawdata, { headers, maxRedirects: 0 })
        expect.soft(response.status(), label).toBe(401)
        expect.soft(response.headers()['content-type'], label).toMatch(/^text\/plain/)
      }
      const allowed = await context.get(rawdata, { headers: { Cookie: `scantor_tools=${adminCookie}` }, maxRedirects: 0 })
      expect(allowed.status()).toBe(200)
      // The control for the non-admin's cookie: the same minting for the admin is accepted, so its 401 is the role check.
      const minted = await context.get(rawdata, { headers: { Cookie: `scantor_tools=${mint(seed.admin.id)}` }, maxRedirects: 0 })
      expect(minted.status(), 'a minted tools cookie of the admin').toBe(200)
      // Called directly on the dashboard host, the forwarded host is not a tool host: even the admin's cookie gets 401.
      const direct = await context.get('/api/tools/forward-auth', {
        headers: { Cookie: `scantor_tools=${adminCookie}`, 'X-Forwarded-Host': `traefik.${env.domain}` },
        maxRedirects: 0,
      })
      expect(direct.status()).toBe(401)
      expect(direct.headers()['content-type']).toMatch(/^text\/plain/)
    } finally {
      await context.dispose()
    }
  })

  // ── the tunnel ────────────────────────────────────────────────────────────────────────────────────

  test(
    'through the tunnel URL every machine, tools, registry and editor operation answers 404, also with its real credential',
    { tag: ['@TUNNEL-003'] },
    async ({ env, openapi, seed, adminApi }) => {
      // Case 10 of docs/security.md §7: through the stack's stand-in tunnel (docs/testing.md §7.3). The operations are
      // read from the document at run time, so a new operation below a refused prefix is covered without a new test.
      const refused = [...openapi.operations.values()].filter((op) => isTunnelRefusedPath(op.path)).sort((x, y) => x.operationId.localeCompare(y.operationId))
      // Every operation of the machine scopes and of the tools scope lies below a refused prefix.
      for (const scope of ['node', 'worker', 'scriptRun', 'tools']) {
        const outside = operationsOf(openapi, scope).filter((op) => !refused.includes(op))
        expect(
          outside.map((op) => `${op.operationId} (${op.path})`),
          `${scope} operations outside the refused prefixes`,
        ).toEqual([])
      }
      expect(refused.map((op) => op.operationId)).toEqual(
        expect.arrayContaining([
          'createEditorSession',
          'getEditor',
          'stopEditor',
          'createToolsSession',
          'toolsForwardAuth',
          'getRegistryToken',
          'createRegistryToken',
        ]),
      )

      // A throwaway node T (cordoned, in a pool of its own) for the node operations: its token is a real credential that
      // even a broken refusal could not use against a node of the stack.
      const created = ok(
        await adminApi.call<NodeWithToken>('createNode', { body: { name: unique('authz-tunnel-node'), pool: unique('authz-pool') } }),
        'createNode',
      )
      const session = await adminApi.call('createToolsSession', { query: { target: 'traefik' } })
      expect(session.status).toBe(302)
      const toolsCookie = /scantor_tools=([^;\n]+)/.exec(session.headers['set-cookie'] ?? '')?.[1]
      expect(toolsCookie).toBeTruthy()
      const tunnel = await playwrightRequest.newContext({ baseURL: env.tunnelUrl, extraHTTPHeaders: { Origin: env.tunnelUrl } })
      const publicContext = await newApiContext()
      try {
        expect((await adminApi.call('updateNode', { path: { nodeId: created.node.id }, body: { cordoned: true } })).status).toBe(200)
        const ids = idsOfA(seed, { instanceId: `${randomUUID()}:authz-tunnel` })
        /** The real credential of each operation's principal. */
        const credentialOf = (op: OpenApiOperation): Record<string, string> => {
          if (op.path.startsWith('/api/registry/')) return { Authorization: `Basic ${Buffer.from(`node:${created.token}`).toString('base64')}` }
          switch (scopeOf(op)) {
            case 'node':
              return { Authorization: `Bearer ${created.token}` }
            case 'worker':
              return { Authorization: `Bearer ${seed.a.workers[0]!.token}` }
            case 'scriptRun':
              return { Authorization: `Bearer ${seed.a.scriptRunToken}` }
            case 'tools':
              return { Cookie: `scantor_tools=${toolsCookie}` }
            case 'admin':
              return { Cookie: sessionCookie(seed.admin.storageState) }
            default:
              return { Cookie: sessionCookie(seed.a.storageState) }
          }
        }
        /** The deny-by-default answer of an unknown operation. */
        const noOperation = (answer: Answer) =>
          answer.status === 404 && /^no operation at \/api\//.test(String((answer.json as { error?: { message?: string } } | undefined)?.error?.message))

        for (const op of refused) {
          // The safe variant where there is one: createEditorSession names an unknown task, so nothing starts.
          const spec = buildRequest(op, ids, 'safe')
          const withCredential = { ...spec, headers: { ...spec.headers, ...credentialOf(op) } }
          const through = await send(tunnel, op, withCredential)
          expect.soft(through.status, `tunnel: ${describeAnswer(op, through)}`).toBe(404)
          expect.soft(errorCode(through), `tunnel: ${op.operationId}`).toBe(NOT_FOUND)
          expect.soft(noOperation(through), `tunnel: ${describeAnswer(op, through)}`).toBe(true)
          // The control on the public URL: the operation exists there. Destructive ones go without a credential, so the
          // control changes nothing (stopEditor would stop A's editor).
          const control = await send(publicContext, op, isDestructive(op) ? spec : withCredential)
          expect.soft(noOperation(control), `public: ${describeAnswer(op, control)}`).toBe(false)
        }

        // Everything else is served through the tunnel as on the public URL: `/api/nodes` is no refused prefix.
        const admin = { Cookie: sessionCookie(seed.admin.storageState) }
        const nodes = await send(tunnel, openapi.get('listNodes'), { ...buildRequest(openapi.get('listNodes'), ids), headers: admin })
        expect(nodes.status, describeAnswer(openapi.get('listNodes'), nodes)).toBe(200)
        const account = await send(tunnel, openapi.get('getAccount'), { headers: { Authorization: `Bearer ${seed.a.key}` } })
        expect(account.status, describeAnswer(openapi.get('getAccount'), account)).toBe(200)
        expect((account.json as { id: string }).id).toBe(seed.a.id)
        expect((await send(tunnel, openapi.get('getHealth'), {})).status).toBe(200)
      } finally {
        await tunnel.dispose()
        await publicContext.dispose()
        const deleted = await adminApi.deleteNode(created.node.id)
        expect([200, 202, 204]).toContain(deleted.status)
      }
    },
  )

  // ── injection, setup ──────────────────────────────────────────────────────────────────────────────

  test('a malformed path id answers 404 on every operation', { tag: ['@API-007'] }, async ({ openapi, seed, principals }) => {
    const ids = idsOfA(seed)
    const malformed = ['not-a-uuid', '../', '{"$ne": null}', '..%2f', `${seed.a.taskId}x`]
    const analysis = [`${seed.a.scanId}-x`, `x-1`, `${seed.a.scanId}-12345678901234567`, `${seed.a.scanId}--1`]
    for (const scope of ['owner', 'admin'] as const) {
      const context = await principals.get(scope === 'owner' ? 'aSession' : 'adminSession')
      for (const op of operationsOf(openapi, scope)) {
        for (const param of op.parameters.filter((p) => p.in === 'path')) {
          // `{task}` also takes names: a slug that names no task is just as unknown.
          const values = param.name === 'analysisId' ? [...malformed, ...analysis] : malformed
          for (const value of values) {
            const spec = buildRequest(op, ids)
            const answer = await send(context, op, { ...spec, path: { ...spec.path, [param.name]: value } })
            await expectStatus(`${param.name}=${JSON.stringify(value)}`, op, answer, 404, NOT_FOUND)
          }
        }
      }
    }
  })

  test('every setup request but the status answers 409 setupCompleted once a user exists', { tag: ['@SETUP-004'] }, async ({ openapi, seed, principals }) => {
    const setupOps = operationsOf(openapi, 'setup')
    expect(setupOps.map((op) => op.operationId).sort()).toEqual(['createSetupAdmin', 'createSetupPasskeyToken'])
    const ids = idsOfA(seed)
    for (const name of [
      'anonymous',
      'setupToken',
      'aSession',
      'aKey',
      'adminSession',
      'adminKey',
      'nodeToken',
      'workerToken',
      'scriptRunToken',
      'invalidBearer',
    ] as const) {
      const context = await principals.get(name)
      for (const op of setupOps) await expectStatus(name, op, await send(context, op, buildRequest(op, ids)), 409, 'setupCompleted')
      for (const [method, path] of [
        ['POST', '/api/setup/status'],
        ['POST', '/api/setup/unknown'],
        ['GET', '/api/setup/admin'],
      ] as const) {
        const response = await context.fetch(path, {
          method,
          data: method === 'POST' ? {} : undefined,
          headers: { 'X-Scantor-Setup-Token': FAKE_SETUP_TOKEN },
          maxRedirects: 0,
        })
        expect.soft(response.status(), `${name}: ${method} ${path}`).toBe(409)
        expect.soft(((await response.json()) as { error: { code: string } }).error.code, `${name}: ${method} ${path}`).toBe('setupCompleted')
      }
    }
    const status = await (await principals.get('anonymous')).get('/api/setup/status')
    expect(status.status()).toBe(200)
    expect(((await status.json()) as { needsSetup: boolean }).needsSetup).toBe(false)
  })

  // ── the MCP half ──────────────────────────────────────────────────────────────────────────────────

  test.describe('MCP', () => {
    test(
      'B’s read/write OAuth session lists the read and write tools, and every call with A’s ids is a 404',
      { tag: ['@AUTHZ-015'] },
      async ({ openapi, seed }) => {
        const session = await newApiContext({ storageState: seed.b.storageState })
        const copies = await createThrowaways(seed, openapi)
        let connection: McpGrant | undefined
        try {
          // One dynamic registration (limiter) and the consent of "Read and write" with B's session.
          connection = await connectWithGrant(session, await registerMatrixClient(), DEFAULT_MCP_SCOPES)
          expect(connection.scope.split(' ').sort()).toEqual(DEFAULT_MCP_SCOPES.split(' ').sort())
          const { tools } = await connection.client.listTools()
          expect(tools.map((t) => t.name).sort()).toEqual(expectedTools(openapi, 'write'))
          expect(tools.map((t) => t.name)).not.toContain('list_nodes')
          const called: string[] = []
          for (const tool of tools) {
            const op = operationOf(openapi, tool.name)
            if (!referencesOwned(op)) continue
            called.push(tool.name)
            // Destructive tools act on A's copies, the others on A's seeded resources.
            const ids = isDestructive(op) ? copies.ids : idsOfA(seed)
            const result = (await connection.client.callTool(
              { name: tool.name, arguments: toolArguments(tool, buildRequest(op, ids)) },
              { timeout: 60_000 },
            )) as CallToolResult
            expect.soft(result.isError, `${tool.name}: ${resultText(result)}`).toBe(true)
            expect.soft(mcpError(result)?.httpStatus, `${tool.name}: ${resultText(result)}`).toBe(404)
          }
          expect(called, 'the tools that address A’s resources').toEqual(
            expect.arrayContaining([
              'get_task',
              'get_scan',
              'query_analyses',
              'start_scan',
              'cancel_scan',
              'get_script',
              'write_script_files',
              'start_script_run',
              'get_script_run_logs',
              'read_script_run_output',
              'cancel_script_run',
            ]),
          )
          await expectThrowawaysIntact(seed, openapi, copies.ids)
        } finally {
          await connection?.close()
          await session.dispose()
          await copies.cleanup()
        }
      },
    )

    test(
      'MCP sessions of a non-member and a former member see no group G: list_groups omits it and every tool call with G’s ids is a 404',
      { tag: ['@AUTHZ-027'] },
      async ({ openapi, seed }) => {
        const copies = await createThrowaways(seed, openapi, spaceOfG(seed))
        const connections: Awaited<ReturnType<typeof connectMcpWithKey>>[] = []
        const text = (result: CallToolResult) => JSON.stringify([result.structuredContent ?? null, resultText(result)])
        try {
          const byName = idsOfG(seed, { task: qualifiedName(seed.g, 'alpha'), script: qualifiedName(seed.g, 'alpha') })
          for (const [label, key] of [
            ['B', seed.b.key],
            ['X', seed.x.key],
          ] as const) {
            const client = await connectMcpWithKey(key)
            connections.push(client)
            const groups = (await client.callTool({ name: 'list_groups', arguments: {} })) as CallToolResult
            expect(groups.isError, `${label}: ${resultText(groups)}`).toBeFalsy()
            expect(text(groups), `${label}: list_groups names G`).not.toContain(seed.g.id)
            const called: string[] = []
            for (const tool of (await client.listTools()).tools) {
              const op = operationOf(openapi, tool.name)
              if (!referencesOwned(op)) continue
              called.push(tool.name)
              // Destructive tools act on the copies in G, the others on G's seeded resources, also by qualified name.
              const named = !isDestructive(op) && op.parameters.some((p) => p.in === 'path' && (p.name === 'task' || p.name === 'script'))
              for (const ids of isDestructive(op) ? [copies.ids] : named ? [idsOfG(seed), byName] : [idsOfG(seed)]) {
                const result = (await client.callTool(
                  { name: tool.name, arguments: toolArguments(tool, buildRequest(op, ids)) },
                  { timeout: 60_000 },
                )) as CallToolResult
                expect.soft(result.isError, `${label}: ${tool.name}: ${resultText(result)}`).toBe(true)
                expect.soft(mcpError(result)?.httpStatus, `${label}: ${tool.name}: ${resultText(result)}`).toBe(404)
              }
            }
            expect(called, `${label}: the tools that address G’s resources`).toEqual(
              expect.arrayContaining(['get_task', 'get_revision', 'get_scan', 'query_analyses', 'start_scan', 'cancel_scan', 'get_script', 'start_script_run']),
            )
          }
          await expectThrowawaysIntact(seed, openapi, copies.ids, spaceOfG(seed))
          // The control: a member's session lists G and reads G's task by its qualified name.
          const member = await connectMcpWithKey(seed.m.key)
          connections.push(member)
          const groups = (await member.callTool({ name: 'list_groups', arguments: {} })) as CallToolResult
          expect(text(groups)).toContain(seed.g.id)
          const task = (await member.callTool({ name: 'get_task', arguments: { task: qualifiedName(seed.g, 'alpha') } })) as CallToolResult
          expect(task.isError, resultText(task)).toBeFalsy()
          expect(text(task)).toContain(seed.g.taskId)
        } finally {
          for (const connection of connections) await connection.close()
          await copies.cleanup()
        }
      },
    )

    test('a read-only OAuth token sees no write tools, and a non-admin never gets list_nodes', { tag: ['@AUTHZ-015'] }, async ({ openapi, seed }) => {
      const session = await newApiContext({ storageState: seed.b.storageState })
      const connections: McpGrant[] = []
      try {
        const client = await registerMatrixClient()
        const readOnly = await connectWithGrant(session, client, 'offline_access scantor:read')
        connections.push(readOnly)
        expect(readOnly.scope.split(' ')).not.toContain('scantor:write')
        const readTools = (await readOnly.client.listTools()).tools.map((t) => t.name).sort()
        expect(readTools).toEqual(expectedTools(openapi, 'read'))
        expect(readTools).not.toContain('start_scan')
        // A write tool is not callable with a read-only grant either, not even on B's own task: nothing is written.
        const file = 'authz-read-only.txt'
        const write = await readOnly.client
          .callTool({ name: 'write_task_files', arguments: { task: seed.b.taskId, files: { [file]: 'written with a read-only grant\n' } } })
          .then(
            (result) => result as CallToolResult,
            (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
          )
        if (write instanceof Error) expect(write.message).toMatch(/write_task_files/)
        else expect(write.isError, resultText(write)).toBe(true)
        const b = await clientFor(openapi, { storageState: seed.b.storageState })
        try {
          expect((await b.call('readTaskFile', { path: { task: seed.b.taskId }, query: { path: file } })).status, 'the file was not written').toBe(404)
        } finally {
          await b.request.dispose()
        }

        // scantor:admin requested and consented to by a non-admin: stripped, so no admin tool.
        const askedAdmin = await connectWithGrant(session, client, `${DEFAULT_MCP_SCOPES} scantor:admin`)
        connections.push(askedAdmin)
        expect(askedAdmin.scope.split(' '), 'scantor:admin is stripped for a non-admin').not.toContain('scantor:admin')
        const names = (await askedAdmin.client.listTools()).tools.map((t) => t.name)
        expect(names).not.toContain('list_nodes')
        expect(names.sort()).toEqual(expectedTools(openapi, 'write'))
      } finally {
        for (const connection of connections) await connection.close()
        await session.dispose()
      }
    })
  })
})

// ── MCP helpers ───────────────────────────────────────────────────────────────────────────────────────

/** docs/mcp.md §4.1: tool names are snake_case(operationId). */
function snakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
}

/** The MCP tools of a level (docs/mcp.md §3.2): read = GET and x-read-only; write adds the rest; admin adds admin-only. */
function expectedTools(openapi: OpenApiIndex, level: 'read' | 'write' | 'admin'): string[] {
  return [...openapi.operations.values()]
    .filter((op) => op.extensions['x-mcp'] === true)
    .filter((op) => {
      if (op.extensions['x-admin-only'] === true) return level === 'admin'
      return isRead(op) || level !== 'read'
    })
    .map((op) => snakeCase(op.operationId))
    .sort()
}

function operationOf(openapi: OpenApiIndex, tool: string): OpenApiOperation {
  const op = [...openapi.operations.values()].find((o) => snakeCase(o.operationId) === tool)
  if (!op) throw new Error(`no operation for the MCP tool ${tool}`)
  return op
}

/** Tool arguments from a REST request: path and query parameters, and the body as `body` or merged, as the schema says. */
function toolArguments(tool: Tool, spec: ReturnType<typeof buildRequest>): Record<string, unknown> {
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>
  const args: Record<string, unknown> = { ...spec.path, ...spec.query }
  if (spec.body !== undefined && !Buffer.isBuffer(spec.body)) {
    if ('body' in properties) args.body = spec.body
    else Object.assign(args, spec.body as Record<string, unknown>)
  }
  for (const key of Object.keys(args)) if (!(key in properties)) delete args[key]
  return args
}

function mcpError(result: CallToolResult): { httpStatus: number; code: string } | undefined {
  try {
    return (JSON.parse(resultText(result)) as { error?: { httpStatus: number; code: string } }).error
  } catch {
    return undefined
  }
}

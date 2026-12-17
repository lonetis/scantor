import { readFileSync } from 'node:fs'
import type { CreatedApiKey } from '#shared/types/account'
import type { Analysis } from '#shared/types/analyses'
import type { Page } from '#shared/types/common'
import type { Credential } from '#shared/types/credentials'
import type { Export } from '#shared/types/exports'
import type { Scan } from '#shared/types/scans'
import type { Script, ScriptRun } from '#shared/types/scripts'
import type { TestRun } from '#shared/types/test-runs'
import type { Upload } from '#shared/types/uploads'
import type { Worker } from '#shared/types/workers'
import { ApiClient, ApiError, ok } from '../helpers/api-client'
import {
  createMatrixOptOuts,
  deleteMatrixOptOuts,
  fingerprint,
  groupPrefix,
  representationsOfA,
  representationsOfGroup,
  runFile,
  saveSeed,
  type MatrixOptOuts,
  type Seed,
  type SeededGroup,
  type SeededUser,
  type SeededWorker,
  type TenantA,
  type TenantB,
} from '../helpers/authz-seed'
import { PRIVATE_GIT_CREDENTIAL } from '../helpers/fixtures-server'
import { createGroup, deleteGroupAndResources, removeGroupMember } from '../helpers/groups'
import { stackKeys } from '../helpers/keys'
import { readyParquetExport } from '../helpers/parquet'
import { SMALL_SETTINGS, startScan, waitForScanState } from '../helpers/scans'
import {
  AUTHZ_SCRIPT_OUTPUT,
  authzScriptFiles,
  createScriptWithFiles,
  scriptRunToken,
  startScriptRun,
  waitForSettledScriptRun,
} from '../helpers/security-scripts'
import { exampleTaskDir, uploadAndPublish } from '../helpers/tasks'
import { createUser, deleteUser, signedInContext } from '../helpers/users'
import { expect, test as setup, unique } from '../fixtures'

// The `authz-setup` project (docs/testing.md §8.5, docs/security.md §7): seeds tenants A and B, member M, former member X
// and group G through the API (one sign-in each through the limiter; the admin reuses the global setup session),
// creates every resource kind of A and of G's space that an operation can address, uses remote-1 as node N1 read-only,
// derives the tokens of A's (stopped) workers and of A's (completed) script run, creates the admin-only opt-out and
// opt-out request the admin operations address (a DNS-only domain opt-out and a request through the shared disclaimer
// page's form), and writes all ids and credentials to this run's seed file (helpers/authz-seed.ts seedFile) together
// with the fingerprints of A's and G's GET representations. The `authz-teardown` project deletes G's resources and G,
// then A, B, M and X, the opt-out and the request and the admin's matrix key.

/**
 * Creates a user, signs in (one limiter slot), saves the storage state and creates a `default` API key. The user's id
 * goes to `created` first, so a failing seed can remove what it made.
 */
async function seedUser(
  adminApi: ApiClient,
  prefix: string,
  stateFile: string,
  openapi: ApiClient['openapi'],
  created: string[],
): Promise<{ user: SeededUser; api: ApiClient }> {
  const user = await createUser(adminApi, { prefix })
  created.push(user.id)
  const session = await signedInContext(user.email, user.password)
  await session.storageState({ path: stateFile })
  const api = new ApiClient(session, openapi)
  const key = ok(await api.createApiKey(`${prefix}-default`, 1), 'createApiKey')
  return {
    user: { id: user.id, email: user.email, name: user.name, password: user.password, storageState: stateFile, key: key.key, keyId: key.apiKey.id },
    api,
  }
}

/**
 * Retries a step that answered 429 tooManyRequests: one user's workspace helpers share
 * SCANTOR_HELPER_CONCURRENCY_PER_USER slots, and the seed runs many of A's uploads, scaffolds and builds at once.
 */
async function retryBusy<T>(step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step()
    } catch (error) {
      if (!(error instanceof ApiError) || error.response.status !== 429 || attempt >= 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
  }
}

/**
 * A completed run of a script on a scan, settled (its last log lines and the script's pointer written), and its stored
 * output.
 */
async function completedScriptRun(api: ApiClient, scriptId: string, scanId: string): Promise<{ run: ScriptRun; outputId: string }> {
  const started = await startScriptRun(api, scriptId, { scans: [scanId], settings: { limit: 1 } })
  const run = await waitForSettledScriptRun(api, started.id, 240_000)
  expect(run.state, JSON.stringify({ errors: run.errors, error: run.error, logTail: run.logTail })).toBe('completed')
  const output = run.outputs.find((o) => o.name === AUTHZ_SCRIPT_OUTPUT)
  expect(output, `the run stored ${AUTHZ_SCRIPT_OUTPUT}`).toBeTruthy()
  return { run, outputId: output!.id }
}

/** Polls a test run until it ended (long-polling getTestRun). */
async function waitForTestRun(api: ApiClient, testRunId: string, timeoutMs = 120_000): Promise<TestRun> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const wait = Math.max(1, Math.min(60, Math.ceil((deadline - Date.now()) / 1000)))
    const run = ok(await api.call<TestRun>('getTestRun', { path: { testRunId }, query: { wait, analyses: true } }), 'getTestRun')
    if (['completed', 'failed', 'cancelled'].includes(run.state)) return run
    if (Date.now() > deadline) throw new Error(`test run ${testRunId} is still ${run.state} after ${timeoutMs / 1000} s`)
  }
}

/** A completed test run of a task with one analysis that stored a file. */
async function completedTestRun(api: ApiClient, taskId: string, item: string): Promise<{ run: TestRun; fileId: string }> {
  const started = ok(
    await api.call<TestRun>('testTask', { path: { task: taskId }, body: { scanConfig: { items: [item] }, limit: 1 }, query: { wait: 120 } }),
    'testTask',
  )
  const run = await waitForTestRun(api, started.id)
  expect(run.state, JSON.stringify(run.errors)).toBe('completed')
  const fileId = run.analyses?.[0]?.files[0]?.id
  expect(fileId, 'the test run analysis stored a file').toBeTruthy()
  return { run, fileId: fileId! }
}

/** A completed scan of a revision (template `list`, one item), in the revision's space. */
async function completedScan(api: ApiClient, revisionId: string, name: string): Promise<Scan> {
  const started = await startScan(api, { revision: revisionId, name, scanConfig: { items: [name] } })
  return waitForScanState(api, started.id, 'completed', 120_000)
}

/** A scan of a revision that never runs (its workers can never be placed), cancelled right away. */
async function cancelledScan(api: ApiClient, revisionId: string, name: string): Promise<Scan> {
  const started = await startScan(api, {
    revision: revisionId,
    name,
    scanConfig: { items: [name] },
    settings: { ...SMALL_SETTINGS, nodeSelector: { pool: 'authz-matrix-nowhere' } },
  })
  ok(await api.cancelScan(started.id), 'cancelScan')
  return waitForScanState(api, started.id, 'cancelled', 60_000)
}

/** The only analysis of a completed scan, with its files. */
async function onlyAnalysis(api: ApiClient, scanId: string): Promise<Analysis> {
  const analyses = ok(await api.call<Page<Analysis>>('listAnalyses', { path: { scanId } }), 'listAnalyses')
  expect(analyses.items).toHaveLength(1)
  const analysis = analyses.items[0]!
  expect(analysis.files.length, 'the analysis stored files').toBeGreaterThan(0)
  return analysis
}

/** Waits until the workers of a completed scan drained and stopped (its representation and worker tokens are final). */
async function workersStopped(api: ApiClient, scanId: string, owner: string): Promise<void> {
  await expect
    .poll(async () => ok(await api.getScan(scanId), 'getScan').workers, {
      timeout: 120_000,
      intervals: [1_000],
      message: `the workers of ${owner}’s scan stopped`,
    })
    .toEqual(expect.objectContaining({ active: 0, desired: 0, pending: 0 }))
}

function createUploadIn(api: ApiClient, name: string, content: string, group?: string): Promise<Upload> {
  return api
    .call<Upload>('createUpload', { body: Buffer.from(content), headers: { 'Content-Type': 'text/plain' }, query: { name, kind: 'list', group } })
    .then((r) => ok(r, 'createUpload'))
}

function createGitCredentialIn(api: ApiClient, name: string, host: string, group?: string): Promise<Credential> {
  const body = { kind: 'gitToken', name, host, username: PRIVATE_GIT_CREDENTIAL.username, token: PRIVATE_GIT_CREDENTIAL.token }
  return api.call<Credential>('createCredential', { body: group === undefined ? body : { ...body, group } }).then((r) => ok(r, 'createCredential'))
}

// The seed signs in A, B, M and X itself; the worker's own tenant is not needed.
setup.use({ storageState: { cookies: [], origins: [] } })

setup('seed tenants A and B and group G for the authorization matrix', async ({ adminApi, openapi, env }, testInfo) => {
  // The seed builds four task images and two script images (cached after the first run) and runs two scans, two test
  // runs and two script runs, A's and G's side by side.
  setup.setTimeout(420_000)
  const version = ok(await adminApi.getHealth(), 'getHealth').version
  const adminAccount = ok(await adminApi.getAccount(), 'getAccount')
  const adminKey = ok(await adminApi.call<CreatedApiKey>('createApiKey', { body: { name: 'authz-matrix-admin', expiresInDays: 1 } }), 'createApiKey')
  const gitHost = `git.${env.domain}`

  // Everything the seed creates belongs to A, B, M, X and G or is the admin's key: on a failure they are removed again
  // here, because the teardown only knows what a complete seed wrote (and the groups by their run prefix).
  const created: string[] = []
  const groups: string[] = []
  const clients: ApiClient[] = []
  let optOuts: MatrixOptOuts | undefined
  let seeded = false
  try {
    const [seededA, seededB, seededM, seededX] = await Promise.all([
      seedUser(adminApi, 'authz-a', runFile(testInfo, 'a'), openapi, created),
      seedUser(adminApi, 'authz-b', runFile(testInfo, 'b'), openapi, created),
      seedUser(adminApi, 'authz-m', runFile(testInfo, 'm'), openapi, created),
      seedUser(adminApi, 'authz-x', runFile(testInfo, 'x'), openapi, created),
    ])
    clients.push(seededA.api, seededB.api, seededM.api, seededX.api)
    const aApi = seededA.api
    const bApi = seededB.api
    const mApi = seededM.api
    const xApi = seededX.api

    // G: the admin creates it with A, M and X as members (X leaves again once it created its upload). B is no member.
    const group = await createGroup(adminApi, {
      name: unique(`${groupPrefix(testInfo)}-g`),
      description: 'authorization matrix group G',
      memberIds: [seededA.user.id, seededM.user.id, seededX.user.id],
    })
    groups.push(group.id)

    // Both tenants own a task named `alpha`: the `files` example (template `list`, results with FileRefs). A also owns
    // the `sleep` example for the worker-scope case of the matrix (a scan whose workers stay active), built here in
    // parallel so the matrix never waits for a build. The list upload and the git credential need no build. Both also
    // own a script named `alpha` (scripts and tasks have separate names): A's is the matrix's `authz` script, B's the
    // scaffold. A also creates G's task `alpha` (the name of A's personal task: names are unique per space), upload and
    // credential; X creates an upload in G while it is a member.
    const [alphaA, alphaB, sleepA, upload, credential, scriptA, scriptB, alphaG, uploadG, credentialG, xUpload] = await Promise.all([
      retryBusy(() => uploadAndPublish(aApi, exampleTaskDir('files'), 'alpha')),
      uploadAndPublish(bApi, exampleTaskDir('files'), 'alpha'),
      retryBusy(() => uploadAndPublish(aApi, exampleTaskDir('sleep'), 'authz-sleep')),
      createUploadIn(aApi, 'authz-a-list.txt', 'a.example\nb.example\n'),
      createGitCredentialIn(aApi, 'authz-a-git', gitHost),
      retryBusy(() => createScriptWithFiles(aApi, 'alpha', authzScriptFiles('alpha'))),
      bApi.call<Script>('createScript', { body: { name: 'alpha' } }).then((r) => ok(r, 'createScript')),
      retryBusy(() => uploadAndPublish(aApi, exampleTaskDir('files'), 'alpha', { group: group.id })),
      createUploadIn(aApi, 'authz-g-list.txt', 'g.example\nh.example\n', group.id),
      createGitCredentialIn(aApi, 'authz-g-git', gitHost, group.id),
      createUploadIn(xApi, 'authz-x-list.txt', 'x.example\n', group.id),
    ])
    expect(alphaG.task.groupId, 'G’s task lives in G').toBe(group.id)
    expect(alphaG.task.id).not.toBe(alphaA.task.id)
    expect([uploadG.groupId, credentialG.groupId, xUpload.groupId]).toEqual([group.id, group.id, group.id])

    // A: a completed test run and a completed scan, and G's script `alpha` (here, so that A's workspace helpers are not
    // all busy at once); G: M's test run of A's task and M's scan of A's revision, which lands in G (the revision's
    // space), and X's scan of it, cancelled at once. One analysis with files each, all in parallel.
    const [testRun, scan, scriptG, testRunG, scanG, xScan] = await Promise.all([
      completedTestRun(aApi, alphaA.task.id, 'authz-test-run'),
      completedScan(aApi, alphaA.revision.id, 'authz-a-scan'),
      retryBusy(() => createScriptWithFiles(aApi, 'alpha', authzScriptFiles('alpha'), group.id)),
      completedTestRun(mApi, alphaG.task.id, 'authz-g-test-run'),
      completedScan(mApi, alphaG.revision.id, 'authz-g-scan'),
      cancelledScan(xApi, alphaG.revision.id, 'authz-x-scan'),
    ])
    expect(scriptG.groupId, 'G’s script lives in G').toBe(group.id)
    expect([scanG.groupId, scanG.userId], 'M’s scan of G’s revision lives in G').toEqual([group.id, seededM.user.id])
    expect([xScan.groupId, xScan.userId], 'X’s scan of G’s revision lives in G').toEqual([group.id, seededX.user.id])

    // A: a ready jsonl export (its job is A's job), a ready parquet export and a completed script run of the scan; G: A's
    // jsonl export of M's scan, M's parquet export of it and M's run of A's script on M's scan; in parallel. The workers
    // drain and stop after the completion; the scans' representations (workers summary) and the workers' tokens (a
    // stopped worker's token is refused) are final only then.
    const [exported, exportedParquet, scripted, exportedG, exportedParquetG, scriptedG] = await Promise.all([
      aApi.call<Export>('exportScan', { path: { scanId: scan.id }, body: { format: 'jsonl' }, query: { wait: 120 } }).then((r) => ok(r, 'exportScan')),
      readyParquetExport(aApi, scan.id),
      completedScriptRun(aApi, scriptA.id, scan.id),
      aApi.call<Export>('exportScan', { path: { scanId: scanG.id }, body: { format: 'jsonl' }, query: { wait: 120 } }).then((r) => ok(r, 'exportScan')),
      readyParquetExport(mApi, scanG.id),
      completedScriptRun(mApi, scriptG.id, scanG.id),
      workersStopped(aApi, scan.id, 'A'),
      workersStopped(mApi, scanG.id, 'G'),
    ])
    expect([exported.state, exportedG.state]).toEqual(['ready', 'ready'])
    expect([exportedParquet.groupId, exportedParquetG.groupId], 'the parquet exports live in their scans’ spaces').toEqual([null, group.id])
    const [analysis, analysisG] = await Promise.all([onlyAnalysis(aApi, scan.id), onlyAnalysis(mApi, scanG.id)])

    // The workers of A's scan (stopped now), with the tokens the orchestrator derived for them, and those of G's scan.
    const workers = ok(await adminApi.listScanWorkers(scan.id), 'listScanWorkers').items as Worker[]
    expect(workers.length).toBeGreaterThan(0)
    const keys = stackKeys()
    const seededWorkers: SeededWorker[] = workers.map((w) => {
      if (!w.nodeId) throw new Error(`worker ${w.id} of the completed scan has no node`)
      return {
        id: w.id,
        scanId: w.scanId,
        role: w.role,
        nodeId: w.nodeId,
        token: keys.workerToken({ workerId: w.id, scanId: w.scanId, role: w.role, nodeId: w.nodeId }),
      }
    })
    const workersG = ok(await adminApi.listScanWorkers(scanG.id), 'listScanWorkers').items as Worker[]
    expect(workersG.length).toBeGreaterThan(0)

    // X leaves G: from now on X is the former member, while its upload and its scan stay in G.
    await removeGroupMember(adminApi, group.id, seededX.user.id)

    const remote = JSON.parse(readFileSync(env.paths.remoteNode, 'utf8')) as { id: string; name: string; pool: string; token: string }
    optOuts = await createMatrixOptOuts(adminApi, groupPrefix(testInfo))

    const a: TenantA = {
      ...seededA.user,
      taskId: alphaA.task.id,
      taskName: alphaA.task.name,
      revisionId: alphaA.revision.id,
      revisionNumber: alphaA.revision.number,
      testRunId: testRun.run.id,
      testRunFileId: testRun.fileId,
      scanId: scan.id,
      analysisId: analysis.id,
      fileId: analysis.files[0]!.id,
      exportId: exported.id,
      exportParquetId: exportedParquet.id,
      uploadId: upload.id,
      credentialId: credential.id,
      jobId: exported.jobId,
      workers: seededWorkers,
      sleepTaskId: sleepA.task.id,
      sleepRevisionId: sleepA.revision.id,
      scriptId: scriptA.id,
      scriptName: scriptA.name,
      scriptRunId: scripted.run.id,
      outputId: scripted.outputId,
      scriptRunToken: scriptRunToken(scripted.run),
    }
    const b: TenantB = {
      ...seededB.user,
      taskId: alphaB.task.id,
      taskName: alphaB.task.name,
      revisionId: alphaB.revision.id,
      revisionNumber: alphaB.revision.number,
      scriptId: scriptB.id,
      scriptName: scriptB.name,
    }
    const g: SeededGroup = {
      id: group.id,
      name: group.name,
      taskId: alphaG.task.id,
      taskName: alphaG.task.name,
      revisionId: alphaG.revision.id,
      revisionNumber: alphaG.revision.number,
      testRunId: testRunG.run.id,
      testRunFileId: testRunG.fileId,
      scanId: scanG.id,
      analysisId: analysisG.id,
      fileId: analysisG.files[0]!.id,
      exportId: exportedG.id,
      exportParquetId: exportedParquetG.id,
      uploadId: uploadG.id,
      credentialId: credentialG.id,
      jobId: exportedG.jobId,
      workerIds: workersG.map((w) => w.id),
      scriptId: scriptG.id,
      scriptName: scriptG.name,
      scriptRunId: scriptedG.run.id,
      outputId: scriptedG.outputId,
      xUploadId: xUpload.id,
      xScanId: xScan.id,
    }
    expect([a.taskName, b.taskName, g.taskName]).toEqual(['alpha', 'alpha', 'alpha'])
    expect([a.scriptName, b.scriptName, g.scriptName]).toEqual(['alpha', 'alpha', 'alpha'])

    // A, B and G: a bundle of each alpha revision, so getRevisionBundle finds one for the space's users and for an
    // admin (AUTHZ-010 reads B's revision as an admin). G's is M's bundle of A's revision. They are not waited for: the
    // bundle representation is not part of the fingerprints, and any state reads as 200.
    ok(await aApi.call('createRevisionBundle', { path: { task: alphaA.task.id, revision: alphaA.revision.id } }), 'createRevisionBundle of A')
    ok(await bApi.call('createRevisionBundle', { path: { task: alphaB.task.id, revision: alphaB.revision.id } }), 'createRevisionBundle of B')
    ok(await mApi.call('createRevisionBundle', { path: { task: alphaG.task.id, revision: alphaG.revision.id } }), 'createRevisionBundle of G')

    // The fingerprints must be stable on their own before the non-members' attempts can be judged by them.
    const representations = await representationsOfA(aApi, a)
    const again = await representationsOfA(aApi, a)
    expect(again, 'A’s representations are stable between two reads').toEqual(representations)
    const groupRepresentations = await representationsOfGroup(mApi, g)
    const groupAgain = await representationsOfGroup(mApi, g)
    expect(groupAgain, 'G’s representations are stable between two reads').toEqual(groupRepresentations)

    const seed: Seed = {
      version,
      groupPrefix: groupPrefix(testInfo),
      admin: { id: adminAccount.id, email: adminAccount.email, storageState: env.paths.adminState, key: adminKey.key, keyId: adminKey.apiKey.id },
      a,
      b,
      m: seededM.user,
      x: seededX.user,
      g,
      n1: { id: remote.id, name: remote.name, pool: remote.pool, token: remote.token },
      optOutId: optOuts.optOutId,
      optOutRequestId: optOuts.optOutRequestId,
      fingerprint: fingerprint(representations),
      representations,
      groupFingerprint: fingerprint(groupRepresentations),
      groupRepresentations,
    }
    await saveSeed(testInfo, seed)
    seeded = true
  } finally {
    for (const client of clients) await client.request.dispose()
    if (!seeded) {
      // G's resources outlive their creators: the group goes first, then the users' purges remove the rest.
      for (const id of groups) await deleteGroupAndResources(adminApi, id)
      for (const id of created) await deleteUser(adminApi, id)
      if (optOuts) await deleteMatrixOptOuts(adminApi, optOuts)
      await adminApi.call('deleteApiKey', { path: { keyId: adminKey.apiKey.id } })
    }
  }
})

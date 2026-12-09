import type { Page } from '#shared/types/common'
import type { Event } from '#shared/types/events'
import type { Node, NodeOptOutReport } from '#shared/types/nodes'
import type { TestRun } from '#shared/types/test-runs'
import { ApiClient, ok } from '../helpers/api-client'
import { callLong, settledTestRun } from '../helpers/api-results'
import { expectStableFor } from '../helpers/api-scans'
import { allAnalyses, findCondition, pollScan, pollUntil, scanWorkers } from '../helpers/e2e-runtime'
import { extendRuntime } from '../helpers/e2e-runtime-fixtures'
import { inPool } from '../helpers/e2e-runtime-nodes'
import { FakeDaemon, serverVersion, type HostInfo } from '../helpers/api-platform-nodes'
import { fakeOptOutReport } from '../helpers/fake-daemon'
import {
  deleteOptOut,
  docIpv4,
  mustCreateOptOut,
  optOutCleanupFixture,
  readOptOutTable,
  rejectCounter,
  setElements,
  setRequiredRevision,
  waitForBlocklist,
  waitForEnforcement,
  withAddressCoverage,
  type OptOutCleanup,
} from '../helpers/opt-outs'
import { SMALL_SETTINGS } from '../helpers/scans'
import { newApiContext } from '../helpers/users'
import { expect, test as base, unique } from '../fixtures'

// Enforcement of the opt-out list (docs/nodes.md §9, §12; docs/architecture.md §11.11): both shared nodes apply the
// nftables table `inet scantor_optout` on their worker bridges, so a worker's connection to an opted-out address is
// rejected; in strict mode placement waits for nodes that enforce the required revision (fake daemons that report a
// failed table) and test runs wait for the built-in node; node reports and their transitions. These tests change what
// every node must enforce, so they run in the serial `optouts` project, each inside withAddressCoverage.

const test = extendRuntime(base).extend<{ optOuts: OptOutCleanup }>({ optOuts: optOutCleanupFixture })

test.describe.configure({ timeout: 600_000 })

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const REMOTE = { pool: 'remote', labels: {} }

interface ProbeResult {
  reachable: Record<string, boolean>
  errors: Record<string, string>
}

test(
  'both nodes apply the opt-out table; a worker connecting to an opted-out address is rejected and counted; a removal takes the element out',
  { tag: ['@OPTOUT-004', '@NODE-047'] },
  async ({ adminApi, api, shared, scans, optOuts }) => {
    await withAddressCoverage(optOuts, async () => {
      const { revision } = await shared.fixture('netprobe')
      const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
      const target = docIpv4()
      const optOut = await mustCreateOptOut(adminApi, optOuts, { target, note: 'enforcement test' })
      const blocklist = await waitForEnforcement(adminApi, `${target} compiled`, (current) => current.prefixes?.v4.includes(`${target}/32`) === true)

      // The nodes report the table they applied: the newest revision, its hash, and the worker networks it covers.
      const reports = Object.fromEntries(blocklist.nodes.map((node) => [node.name, node.optOut]))
      for (const name of ['builtin', 'remote-1']) {
        expect(reports[name], name).toMatchObject({
          state: 'applied',
          revision: blocklist.revision,
          sha256: blocklist.sha256,
          error: null,
          since: expect.stringMatching(ISO),
        })
        expect(reports[name]!.v4, name).toBeGreaterThanOrEqual(1)
      }
      // The built-in node covers the workers' and editors' network and the test runs' network.
      expect(reports.builtin!.networks).toEqual(expect.arrayContaining(['scantor-sandbox', 'scantor-egress']))
      expect(reports['remote-1']!.networks).toEqual(['scantor-workers'])

      // The kernel tables hold the element; their reject counters are read before the probes.
      const where = [
        ['builtin', { pool: builtin.pool, labels: {} }],
        ['remote', REMOTE],
      ] as const
      const before: Record<string, number> = {}
      for (const [node] of where) {
        const table = await readOptOutTable(node)
        expect(table.exists, node).toBe(true)
        expect(setElements(table.text, 'v4'), `${node}:\n${table.text}`).toContain(target)
        expect(table.text, node).toContain('reject with icmpx')
        before[node] = rejectCounter(table.text, 'v4')
      }

      // One connection per worker and node: rejected at once (EHOSTUNREACH), never a timeout. The kernel rate-limits
      // ICMP errors per destination, so more probes would not show more.
      const probe = `${target}:80`
      await Promise.all(
        where.map(async ([node, nodeSelector]) => {
          const scan = await scans.start({
            revision: revision.ref,
            taskConfig: { targets: [probe], timeout_seconds: 10 },
            settings: { ...SMALL_SETTINGS, nodeSelector },
          })
          await scans.wait(scan.id)
          const [analysis] = await allAnalyses(api, scan.id)
          expect(analysis?.status, JSON.stringify(analysis)).toBe('succeeded')
          const result = analysis!.result as unknown as ProbeResult
          expect(result.reachable[probe], node).toBe(false)
          expect(result.errors[probe], node).toMatch(/No route to host|Errno 113|unreachable/i)
        }),
      )
      for (const [node] of where) {
        const table = await readOptOutTable(node)
        expect(rejectCounter(table.text, 'v4'), `${node}:\n${table.text}`).toBeGreaterThan(before[node]!)
      }

      // Removed: the next revision no longer holds the element on either node.
      expect((await deleteOptOut(adminApi, optOut.id)).status).toBe(204)
      await waitForEnforcement(
        adminApi,
        `${target} removed`,
        (current) => current.revision > blocklist.revision && !current.prefixes?.v4.includes(`${target}/32`),
      )
      for (const [node] of where) {
        const table = await readOptOutTable(node)
        if (table.exists) expect(setElements(table.text, 'v4'), node).not.toContain(target)
      }
    })
  },
)

test(
  'in strict mode workers stay pending on a node that does not enforce the required revision, and test runs wait for the built-in node, then fail',
  { tag: ['@OPTOUT-006', '@PLACE-008'] },
  async ({ adminApi, api, shared, scans, fakeNodes, optOuts }) => {
    await withAddressCoverage(optOuts, async () => {
      const target = docIpv4()
      await mustCreateOptOut(adminApi, optOuts, { target })
      const blocklist = await waitForEnforcement(adminApi, `${target} compiled`, (current) => current.prefixes?.v4.includes(`${target}/32`) === true)
      expect(blocklist).toMatchObject({ enforcement: 'strict', gating: true, requiredRevision: blocklist.revision })

      // A node whose table failed, one that enforces any revision and a failed one of another architecture, each in a
      // pool of its own.
      const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
      const failed = fakeOptOutReport({ state: 'failed', revision: null, error: 'nftFailed' })
      const failing = await fakeNodes.start({ info: { optOut: failed } })
      const enforcing = await fakeNodes.start({ info: { optOut: fakeOptOutReport() } })
      const foreign = await fakeNodes.start({ info: { arch: builtin.info?.arch === 'arm64' ? 'amd64' : 'arm64', optOut: failed } })
      const { revision } = await shared.generated('probe', 'optouts')

      const blocked = await scans.start({ revision: revision.ref, scanConfig: { times: 1 }, settings: inPool(failing.pool) })
      const pending = await pollScan(
        api,
        blocked.id,
        (scan) => ((findCondition(scan, 'workersPending')?.details as { reasons?: Record<string, number> } | undefined)?.reasons?.optOutNotApplied ?? 0) > 0,
        { what: 'workersPending optOutNotApplied', timeoutMs: 90_000, intervalMs: 500 },
      )
      expect(findCondition(pending, 'workersPending')?.details).toMatchObject({ reasons: { optOutNotApplied: expect.any(Number) } })
      const workers = await scanWorkers(api, blocked.id)
      expect(workers.length).toBeGreaterThan(0)
      for (const worker of workers) expect([worker.state, worker.stateReason?.code]).toEqual(['pending', 'optOutNotApplied'])

      // The first filter that removes the last candidate names the reason: a node of another architecture never gets
      // as far as the enforcement check (the shared nodes of the right architecture leave the pool's selector to empty
      // the candidates).
      const mismatched = await scans.start({ revision: revision.ref, scanConfig: { times: 1 }, settings: inPool(foreign.pool) })
      const archPending = await pollScan(
        api,
        mismatched.id,
        (scan) => ((findCondition(scan, 'workersPending')?.details as { count?: number } | undefined)?.count ?? 0) > 0,
        { what: 'workersPending of the other architecture', timeoutMs: 90_000, intervalMs: 500 },
      )
      const reasons = Object.keys((findCondition(archPending, 'workersPending')?.details as { reasons: Record<string, number> }).reasons)
      expect(reasons).toHaveLength(1)
      expect(['archMismatch', 'selectorMismatch']).toContain(reasons[0])

      // The same scan on the enforcing node is placed.
      const placed = await scans.start({ revision: revision.ref, scanConfig: { times: 1 }, settings: inPool(enforcing.pool) })
      await pollUntil(
        'workers assigned to the enforcing node',
        () => scanWorkers(api, placed.id),
        (current) => current.length > 0 && current.every((worker) => worker.state === 'assigned' && worker.nodeId === enforcing.id),
        { timeoutMs: 90_000, intervalMs: 500 },
      )

      // Test runs wait (strict mode) until the built-in node enforces the required revision on scantor-egress: a
      // required revision above the compiled one is one no node can apply yet.
      const { task } = await shared.fixture('netprobe')
      const previous = await setRequiredRevision(blocklist.revision + 1000)
      try {
        const startedAt = Date.now()
        const created = await callLong<TestRun>(api, 'testTask', { path: { task: task.name }, body: { taskConfig: { mode: 'env' } } }, 60_000)
        expect(created.status, JSON.stringify(created.body)).toBe(201)
        // It waits without building or running anything.
        const state = async () =>
          ok(await api.call<TestRun>('getTestRun', { path: { testRunId: created.body.id }, query: { analyses: false } }), 'getTestRun').state
        expect(await expectStableFor('the waiting test run', state, { durationMs: 20_000 })).toBe('queued')
        const run = await settledTestRun(api, created.body.id, 300_000)
        expect(run.state).toBe('failed')
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(120_000)
        expect(run.errors).toContainEqual(
          expect.objectContaining({ phase: 'platform', message: expect.stringContaining('the opt-out list is not enforced on the built-in node') }),
        )
      } finally {
        await setRequiredRevision(previous)
      }
      await waitForEnforcement(adminApi, 'the required revision restored', (current) => current.requiredRevision === previous)
    })
  },
)

test(
  "a daemon's info.optOut is stored with its networks; a failed table and its recovery are node events, a stale list is not",
  { tag: ['@NODE-047'] },
  async ({ adminApi, openapi, optOuts }) => {
    await withAddressCoverage(optOuts, async () => {
      const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
      const created = ok(await adminApi.createNode({ name: unique('optout-node'), pool: unique('optout-pool') }), 'createNode')
      const context = await newApiContext()
      try {
        const daemon = new FakeDaemon(new ApiClient(context, openapi), created.token, await serverVersion(adminApi))
        const info: HostInfo = {
          hostname: created.node.name,
          os: builtin.info?.os ?? 'linux',
          arch: builtin.info?.arch ?? 'amd64',
          kernel: '6.8.0-scantor-test',
          dockerVersion: '29.9.2',
          cpus: 4,
          memoryBytes: 8 * 1024 ** 3,
          diskFreeBytes: 100 * 1024 ** 3,
          dindMode: 'disabled',
          maxWorkers: 4,
          egressDenyApplied: true,
          networkIsolated: true,
        }
        const getNode = async () => ok(await adminApi.call<Node>('getNode', { path: { nodeId: created.node.id } }), 'getNode')
        const events = async () =>
          ok(await adminApi.call<Page<Event>>('listNodeEvents', { path: { nodeId: created.node.id }, query: { limit: 200 } }), 'listNodeEvents').items.filter(
            (event) => event.type.startsWith('node.optOut'),
          )
        const status = (optOut?: unknown) =>
          daemon.call('postNodeStatus', {
            body: {
              instanceId: daemon.instanceId,
              appliedRev: 0,
              clockOffsetMs: 0,
              info: {
                version: daemon.version,
                cpus: info.cpus,
                memoryBytes: info.memoryBytes,
                diskFreeBytes: info.diskFreeBytes,
                dindMode: info.dindMode,
                maxWorkers: info.maxWorkers,
                egressDenyApplied: info.egressDenyApplied,
                networkIsolated: info.networkIsolated,
                ...(optOut === undefined ? {} : { optOut }),
              },
              workers: [],
            },
          })

        // hello stores the report as sent.
        const applied = fakeOptOutReport({ revision: 7, v4: 2, v6: 1, domains: 1, networks: ['scantor-workers'] })
        ok(await daemon.hello({ ...info, optOut: applied }), 'nodeHello')
        expect((await getNode()).info?.optOut).toEqual(applied)

        // A failed table is a warning event, once.
        const failed: NodeOptOutReport = { ...applied, state: 'failed', error: 'nftFailed', since: new Date().toISOString() }
        ok(await status(failed), 'postNodeStatus')
        ok(await status(failed), 'postNodeStatus')
        expect((await getNode()).info?.optOut).toMatchObject({ state: 'failed', error: 'nftFailed', revision: 7 })
        const [failure] = await pollUntil('node.optOutFailed', events, (list) => list.length >= 1, { timeoutMs: 30_000 })
        expect(failure).toMatchObject({
          type: 'node.optOutFailed',
          level: 'warning',
          nodeId: created.node.id,
          message: `the opt-out list is not applied on node ${created.node.name} (nftFailed)`,
          data: { state: 'failed', error: 'nftFailed', revision: 7 },
        })

        // Applied again, also with a stale list (a newer one could not be fetched): one info event for the recovery.
        const stale: NodeOptOutReport = { ...applied, revision: 8, error: 'fetchFailed', since: new Date().toISOString() }
        ok(await status(stale), 'postNodeStatus')
        ok(await status(stale), 'postNodeStatus')
        expect((await getNode()).info?.optOut).toMatchObject({ state: 'applied', revision: 8, error: 'fetchFailed', networks: ['scantor-workers'] })
        const transitions = await pollUntil('node.optOutApplied', events, (list) => list.length >= 2, { timeoutMs: 30_000 })
        expect(transitions.find((event) => event.type === 'node.optOutApplied')).toMatchObject({
          type: 'node.optOutApplied',
          level: 'info',
          message: `node ${created.node.name} applies the opt-out list again (revision 8)`,
          data: { revision: 8, v4: 2, v6: 1, domains: 1 },
        })

        // A status without the report keeps it; an invalid one is stored as null and never refuses the status.
        ok(await status(), 'postNodeStatus')
        expect((await getNode()).info?.optOut).toMatchObject({ state: 'applied', revision: 8 })
        ok(await status({ state: 'bogus', networks: 'scantor-workers' }), 'postNodeStatus')
        expect((await getNode()).info?.optOut).toBeNull()
        expect(await events()).toHaveLength(2)

        // The blocklist lists the node: a stale or invalid report never counts as the current revision.
        const blocklist = await waitForBlocklist(adminApi, 'the node listed', (current) => current.nodes.some((node) => node.id === created.node.id))
        expect(blocklist.nodes.find((node) => node.id === created.node.id)).toMatchObject({ optOut: null, current: false })
      } finally {
        await context.dispose()
        const deleted = await adminApi.deleteNode(created.node.id)
        expect([204, 404], `deleteNode answered ${deleted.status}`).toContain(deleted.status)
      }
    })
  },
)

import type { TestRun } from '#shared/types/test-runs'
import { ok, type ApiClient } from '../helpers/api-client'
import { callLong, settledTestRun } from '../helpers/api-results'
import { downloadArchive, ensureBundle, loadIntoRecipient, readRunDir, Recipient, removeArchive, removeFromRecipient } from '../helpers/bundles'
import { allAnalyses, pollUntil } from '../helpers/e2e-runtime'
import { extendRuntime } from '../helpers/e2e-runtime-fixtures'
import { FIXTURES_DNS_SERVER, FIXTURES_URL, fixturesRequests } from '../helpers/fixtures-server'
import {
  getNode,
  resolverOf,
  resolverOptOutDomains,
  waitForNode,
  waitForResolverReady,
  withDnsClient,
  withThrowawayNode,
  WORKER_NETWORK,
  type DnsClient,
  type ThrowawayNode,
} from '../helpers/node-resolver'
import { deleteOptOut, disclaimerUrl, mustCreateOptOut, optOutCleanupFixture, type OptOutCleanup } from '../helpers/opt-outs'
import { SMALL_SETTINGS } from '../helpers/scans'
import { expect, test as base } from '../fixtures'

// Responsible scanning end to end on the shared stack (docs/guide/responsible-scanning.md): what task code gets of the
// published disclaimer page (SCANTOR_DISCLAIMER_URL in workers, test runs and bundle runs; the User-Agent of the
// Python and TypeScript examples), and how a node resolver enforces a DNS-only opt-out. Opt-outs that cover addresses
// gate placement on every node, so they run in the serial `optouts` project (tests/optouts/); this file opts out one
// name below scantor.test without its addresses, which nothing else resolves.

const test = extendRuntime(base).extend<{ optOuts: OptOutCleanup }>({ optOuts: optOutCleanupFixture })

test.describe.configure({ timeout: 600_000 })

/** The fixtures DNS zone (tests/docker/fixtures/dns.go): the opted-out name, a name below it, a CNAME to it, a control. */
const OPTED_OUT = 'optout.scantor.test'
const BELOW = 'x.optout.scantor.test'
const ALIAS = 'to-optout.scantor.test'
const CONTROL = 'a.scantor.test'

interface NetprobeResult {
  env: string[]
}

/** A test run of a task's workspace (testTask, long-polled until it settled). */
async function testRun(api: ApiClient, task: string, body: Record<string, unknown>): Promise<TestRun> {
  const started = await callLong<TestRun>(api, 'testTask', { path: { task }, body }, 60_000)
  expect(started.status, JSON.stringify(started.body)).toBe(201)
  const run = await settledTestRun(api, started.body.id, 420_000)
  expect(run.state, JSON.stringify(run.errors)).toBe('completed')
  const settled = ok(await api.call<TestRun>('getTestRun', { path: { testRunId: run.id }, query: { analyses: true } }), 'getTestRun')
  expect(settled.analyses?.[0]?.status, JSON.stringify(settled.analyses?.[0])).toBe('succeeded')
  return settled
}

/** Waits until a lookup of `name` through the client gives the answer `accept` wants (a replacement can be in flight). */
function lookupUntil(client: DnsClient, name: string, what: string, accept: (lookup: Awaited<ReturnType<DnsClient['lookup']>>) => boolean) {
  return pollUntil(`${name}: ${what}`, () => client.lookup(name), accept, { timeoutMs: 180_000, intervalMs: 2000 })
}

/** The lookups a resolver must refuse while OPTED_OUT is opted out, with their question type. */
const REFUSED: readonly (readonly [string, string])[] = [
  [OPTED_OUT, 'a'],
  [OPTED_OUT, 'aaaa'],
  [BELOW, 'a'],
  // the answer of the alias leads to the opted-out name: refused as a whole
  [ALIAS, 'a'],
]

/**
 * Asks the REFUSED questions (each NXDOMAIN without records) and waits until the reported resolver's statistics count
 * refusals. Domain opt-outs of other specs replace the resolver now and then, and during a replacement two resolvers
 * share the address while a new one counts from zero (docs/testing.md §9 rule 19): a round whose resolver was replaced
 * or whose counter did not move is repeated.
 */
async function expectRefusalsCounted(adminApi: ApiClient, node: ThrowawayNode, client: DnsClient): Promise<void> {
  for (let round = 1; ; round++) {
    const reported = await waitForNode(adminApi, node.id, 'a ready resolver', (current) => current.info?.resolver?.state === 'ready', 120_000)
    const { spec } = resolverOf(reported)
    const before = resolverOf(reported).stats?.blocked ?? 0
    for (const [name, type] of REFUSED) {
      const lookup = await client.lookup(name, type)
      expect(lookup.error, `${name} ${type}: ${lookup.output}`).toBe('NXDOMAIN')
      expect(lookup.addresses, `${name} ${type}`).toEqual([])
    }
    const counted = await pollUntil(
      'the refusals in the resolver statistics',
      () => getNode(adminApi, node.id),
      (current) => current.info?.resolver?.spec !== spec || (current.info?.resolver?.stats?.blocked ?? 0) > before,
      { timeoutMs: 30_000, intervalMs: 1000 },
    ).catch(() => null)
    if (counted && resolverOf(counted).spec === spec) {
      expect(resolverOf(counted).stats!.optOutDomains).toBeGreaterThanOrEqual(1)
      return
    }
    if (round >= 5) throw new Error(`the resolver of ${node.name} counted no refusal in ${round} rounds of lookups`)
  }
}

test.describe('the disclaimer URL in task code', () => {
  test(
    'workers on the built-in node and on remote-1 get SCANTOR_DISCLAIMER_URL from their bootstrap',
    { tag: ['@RT-025'] },
    async ({ adminApi, api, shared, scans }) => {
      const { revision } = await shared.fixture('netprobe')
      const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
      const selectors = [
        ['builtin', { pool: builtin.pool, labels: {} }],
        ['remote-1', { pool: 'remote', labels: {} }],
      ] as const
      await Promise.all(
        selectors.map(async ([where, nodeSelector]) => {
          const scan = await scans.start({ revision: revision.ref, taskConfig: { mode: 'env' }, settings: { ...SMALL_SETTINGS, nodeSelector } })
          await scans.wait(scan.id)
          const [analysis] = await allAnalyses(api, scan.id)
          expect(analysis?.status, JSON.stringify(analysis)).toBe('succeeded')
          const { env } = analysis!.result as unknown as NetprobeResult
          expect(env, where).toContain('SCANTOR_DISCLAIMER_URL')
          // The runtime's own variables stay away from the connector.
          expect(env, where).not.toContain('SCANTOR_WORKER_TOKEN')
        }),
      )
    },
  )

  test(
    'test runs get the URL of the master; the Python and TypeScript examples put it into their User-Agent',
    { tag: ['@TRUN-014', '@CONN-014'] },
    async ({ api, shared }) => {
      const [origins, httpStatus, netprobe] = await Promise.all([shared.example('origins'), shared.example('http-status'), shared.fixture('netprobe')])
      const since = new Date(Date.now() - 2000)
      const target = `${FIXTURES_URL}/healthz`
      const [probe] = await Promise.all([
        testRun(api, netprobe.task.name, { taskConfig: { mode: 'env' } }),
        testRun(api, origins.task.name, { analysisConfig: { origin: target, rank: 1 } }),
        testRun(api, httpStatus.task.name, { analysisConfig: { origin: target, rank: 1000 } }),
      ])
      expect((probe.analyses![0]!.result as unknown as NetprobeResult).env).toContain('SCANTOR_DISCLAIMER_URL')

      // `<default user agent> (+<disclaimer URL>)`, observed by the fixtures server.
      const expected = [`scantor-origins/1.0 (+${disclaimerUrl()})`, `scantor-http-status/1.0 (+${disclaimerUrl()})`]
      const agents = await pollUntil(
        'the requests of both examples in the fixtures log',
        async () => (await fixturesRequests(since)).filter((request) => request.path === '/healthz').map((request) => request.userAgent),
        (seen) => expected.every((agent) => seen.includes(agent)),
        { timeoutMs: 30_000, intervalMs: 1000 },
      )
      expect(agents).toEqual(expect.arrayContaining(expected))
    },
  )

  test('bundle runs take the URL only from docker run -e: the bundle carries none', { tag: ['@BRUN-010'] }, async ({ shared, workerApi }) => {
    test.setTimeout(900_000)
    const netprobe = await shared.fixture('netprobe')
    const bundle = await ensureBundle(workerApi, netprobe.task.name, netprobe.revision.number)
    const archive = await downloadArchive(bundle)
    try {
      await loadIntoRecipient(archive.path, bundle.image)
    } finally {
      await removeArchive(archive)
    }
    const recipient = new Recipient()
    try {
      const cases: [Record<string, string>, boolean][] = [
        [{ SCANTOR_DISCLAIMER_URL: 'https://disclaimer.example.org' }, true],
        [{}, false],
      ]
      for (const [env, expected] of cases) {
        const work = await recipient.folder('disclaimer')
        const run = await recipient.run({ image: bundle.image, mount: work, network: 'none', env, args: ['--task-config', JSON.stringify({ mode: 'env' })] })
        expect(run.exitCode, run.output()).toBe(0)
        const [stamp] = await work.names('results')
        const dir = await readRunDir(work, `results/${stamp}`)
        expect(dir.lines).toHaveLength(1)
        const { env: names } = dir.lines[0]!.result as unknown as NetprobeResult
        expect(names.includes('SCANTOR_DISCLAIMER_URL'), JSON.stringify(env)).toBe(expected)
      }
      // A value that is no http(s) URL is refused before anything runs.
      const work = await recipient.folder('invalid')
      const refused = await recipient.run({
        image: bundle.image,
        mount: work,
        network: 'none',
        env: { SCANTOR_DISCLAIMER_URL: 'ftp://disclaimer.example.org' },
      })
      expect(refused.exitCode, refused.output()).not.toBe(0)
      expect(refused.output()).toContain('SCANTOR_DISCLAIMER_URL')
    } finally {
      await recipient.cleanup()
      await removeFromRecipient([bundle.image])
    }
  })
})

test.describe('DNS-only opt-outs', () => {
  test(
    'a node resolver refuses an opted-out name, the names below it and a CNAME to it, counts the refusals and resolves them again after removal',
    { tag: ['@OPTOUT-005'] },
    async ({ adminApi, optOuts }) => {
      // A node of its own whose resolver resolves iteratively from the fixtures server's root zone (like NODE-041).
      const env = { SCANTOR_NODE_DNS_MODE: 'iterative', SCANTOR_NODE_DNS_ROOT_SERVERS: FIXTURES_DNS_SERVER }
      await withThrowawayNode(adminApi, { prefix: 'optout-dns', env }, async (node) => {
        await waitForResolverReady(adminApi, node.id)
        const { gateway } = await node.workerNetwork()
        await withDnsClient(node.engine, WORKER_NETWORK, { dns: gateway }, async (client) => {
          // Before the opt-out every name resolves.
          for (const name of [OPTED_OUT, BELOW, ALIAS]) {
            const lookup = await client.lookup(name)
            expect(lookup, lookup.output).toMatchObject({ error: null, addresses: ['198.51.100.77'] })
          }

          // DNS-only: the name is refused, its addresses are not blocked (no address coverage, nothing gates). The
          // resolver that refuses it replaces the one before, and both answer until the old one is gone.
          const optOut = await mustCreateOptOut(adminApi, optOuts, { target: OPTED_OUT, blockAddresses: false })
          await pollUntil(
            'one resolver, which refuses the name',
            () => node.resolverContainers(),
            (containers) => containers.length === 1 && containers[0]!.State.Running && resolverOptOutDomains(containers[0]!).includes(OPTED_OUT),
            { timeoutMs: 180_000, intervalMs: 1000 },
          )
          await lookupUntil(client, OPTED_OUT, 'NXDOMAIN', (lookup) => lookup.error === 'NXDOMAIN')
          await expectRefusalsCounted(adminApi, node, client)
          const control = await client.lookup(CONTROL)
          expect(control, control.output).toMatchObject({ error: null, addresses: ['192.0.2.10'] })

          // Removed, the names resolve again.
          expect((await deleteOptOut(adminApi, optOut.id)).status).toBe(204)
          for (const name of [OPTED_OUT, ALIAS]) {
            const lookup = await lookupUntil(client, name, 'its address again', (current) => current.error === null)
            expect(lookup.addresses, lookup.output).toEqual(['198.51.100.77'])
          }
        })
      })
    },
  )
})

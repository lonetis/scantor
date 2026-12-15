import type { Node } from '#shared/types/nodes'
import { ok } from '../helpers/api-client'
import {
  EXCLUDED_INTERFACE,
  INTERFACE_NAME,
  metricsHelpers,
  parseMetricsSample,
  runningMetricsHelper,
  type MetricsHelperInspect,
} from '../helpers/node-metrics'
import { BUILTIN_ENGINE, engineDocker, REMOTE_ENGINE, waitForHealthyOn, withThrowawayNode, type Engine } from '../helpers/node-resolver'
import { expect, test } from '../fixtures'

// The metrics helper end to end (docs/nodes.md §6.13): the helpers of the shared nodes, which the tests only read
// (docs/testing.md §9 rule 4), and the helper's lifecycle on a node of its own whose daemon runs in a private Docker
// engine (helpers/node-resolver.ts ThrowawayNode), where the test may restart and replace the daemon. Node metrics
// describe the host the engine sees, which in the test stack is the CI host for every node: the tests assert shapes,
// never values.

test.describe.configure({ timeout: 600_000 })

/** The start time of a container as Docker reports it. */
const startedAt = (helper: MetricsHelperInspect) => Date.parse(helper.State.StartedAt)

test.describe('the metrics helper', () => {
  test('the built-in node and remote-1 run a healthy metrics helper of their daemon’s image', { tag: ['@NODE-048', '@OPS-008'] }, async ({ adminApi }) => {
    const nodes = ok(await adminApi.listNodes(), 'listNodes').items
    const cases: [Node, Engine][] = [
      [nodes.find((node) => node.builtIn)!, BUILTIN_ENGINE],
      [nodes.find((node) => node.name === 'remote-1')!, REMOTE_ENGINE],
    ]
    await Promise.all(
      cases.map(async ([node, engine]) => {
        const helper = await runningMetricsHelper(engine, node.id)
        const spec = helper.Config.Labels['scantor.spec-hash']!
        expect(helper.Name, node.name).toBe(`/scantor-metrics-${node.id}`)
        expect(helper.Config.Labels, node.name).toMatchObject({ 'scantor.managed': 'true', 'scantor.kind': 'metrics', 'scantor.node': node.id })
        const daemon = JSON.parse((await engineDocker(engine, ['inspect', 'scantor-node'])).stdout)[0] as { Image: string }
        expect(helper.Image, node.name).toBe(daemon.Image)
        expect(helper.HostConfig.NetworkMode, node.name).toBe('host')

        // Healthy, and the health output is the helper's newest sample: the counters of the host network namespace.
        const sample = parseMetricsSample(await waitForHealthyOn(engine, helper.Id), node.id, spec)
        expect(sample.error, node.name).toBeUndefined()
        expect(sample.net.length, `${node.name}: ${JSON.stringify(sample.net)}`).toBeGreaterThan(0)
        expect(sample.net.length, node.name).toBeLessThanOrEqual(16)
        const names = sample.net.map((i) => i.name)
        expect(new Set(names).size, node.name).toBe(names.length)
        for (const name of names) {
          expect(name, node.name).toMatch(INTERFACE_NAME)
          expect(name, node.name).not.toMatch(EXCLUDED_INTERFACE)
        }
        // Every node of the stack has a default route; its interfaces come first.
        expect(sample.net[0]!.default, `${node.name}: ${JSON.stringify(sample.net)}`).toBe(true)
        const firstOther = sample.net.findIndex((i) => !i.default)
        if (firstOther >= 0)
          expect(
            sample.net.slice(firstOther).every((i) => !i.default),
            node.name,
          ).toBe(true)
        for (const i of sample.net) {
          for (const counter of [i.rxBytes, i.txBytes, i.rxPackets, i.txPackets]) expect(Number.isSafeInteger(counter) && counter >= 0, node.name).toBe(true)
        }
      }),
    )
  })

  test(
    'the metrics helper lives and dies with its daemon: removed at shutdown, created again, restarted after a kill, gone when disabled',
    { tag: ['@NODE-049'] },
    async ({ adminApi }) => {
      await withThrowawayNode(adminApi, { prefix: 'metrics' }, async (node) => {
        const first = await runningMetricsHelper(node.engine, node.id)
        await waitForHealthyOn(node.engine, first.Id)

        // A daemon restart: the stopping daemon removes its helper, the new instance creates another one.
        await node.restartDaemon()
        await expect
          .poll(async () => (await node.docker(['inspect', first.Id], { allowFailure: true })).exitCode, {
            timeout: 60_000,
            message: 'the old helper is removed',
          })
          .not.toBe(0)
        const second = await runningMetricsHelper(node.engine, node.id, (helper) => helper.Id !== first.Id)
        await waitForHealthyOn(node.engine, second.Id)

        // A killed helper (restart policy `no`) is started again by the daemon: the same container, a new start.
        await node.docker(['kill', second.Id])
        const restarted = await runningMetricsHelper(node.engine, node.id, (helper) => helper.Id === second.Id && startedAt(helper) > startedAt(second), 90_000)
        await waitForHealthyOn(node.engine, restarted.Id)

        // A daemon killed outright leaves its helper behind; a daemon started with SCANTOR_NODE_METRICS_HELPER=false
        // removes it and creates none.
        await node.docker(['rm', '-f', 'scantor-node'])
        expect((await metricsHelpers(node.engine, node.id)).map((helper) => helper.Id)).toEqual([second.Id])
        const env = { ...node.daemonEnv, SCANTOR_NODE_METRICS_HELPER: 'false' }
        await node.docker([
          ...['run', '-d', '--name', 'scantor-node', '-v', '/var/run/docker.sock:/var/run/docker.sock'],
          ...Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
          ...[node.image, 'node'],
        ])
        await expect
          .poll(async () => (await metricsHelpers(node.engine, node.id)).length, {
            timeout: 90_000,
            message: 'the daemon without a metrics helper removes the one left behind',
          })
          .toBe(0)
        await node.waitFor('online with the new daemon', (current) => current.state === 'online', 60_000)
      })
    },
  )
})

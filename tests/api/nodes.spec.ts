import { randomUUID } from 'node:crypto'
import { parse as parseYaml } from 'yaml'
import type { Event } from '#shared/types/events'
import type { InstanceInfo } from '#shared/types/instance'
import type { Node, NodeJoin, NodeMetricsHistory, NodeMetricsPoint, NodeOverview, NodeWithToken } from '#shared/types/nodes'
import { ACTIVE_WORKER_STATES } from '#shared/utils/enums'
import { ok, type ApiClient } from '../helpers/api-client'
import { NodeTracker } from '../helpers/api-platform-nodes'
import { withPlatformAdmin, withWorkerTenant } from '../helpers/api-platform-tenant'
import { temporaryApiKey } from '../helpers/api-platform-users'
import { scantor } from '../helpers/cli'
import { stackEnv } from '../helpers/docker'
import { waitForNode } from '../helpers/node-resolver'
import { expect, test as base, unique } from '../fixtures'

// Node administration (docs/api.md §4.17, docs/nodes.md §4): listing, creating, joining, updating, rotating and
// revoking nodes as the admin. Every node a test creates is deleted by the `nodes` fixture; the built-in node and
// remote-1 are shared and only read (requests against the built-in node are either refused or repeat its current
// values).

const test = base.extend<{ nodes: NodeTracker }>({
  // An admin of the worker and a tenant with a uniquely named session (helpers/api-platform-tenant.ts).
  adminApi: [async ({ openapi }, use) => withPlatformAdmin(openapi, use), { scope: 'worker', timeout: 150_000 }],
  user: [
    async ({ adminApi, openapi }, use, workerInfo) => withWorkerTenant(adminApi, openapi, `w${workerInfo.workerIndex}`, use),
    { scope: 'worker', timeout: 150_000 },
  ],
  nodes: async ({ adminApi, openapi }, use) => {
    const tracker = new NodeTracker(adminApi, openapi)
    await use(tracker)
    await tracker.dispose()
  },
})

const TOKEN_PATTERN = /^snt_[A-Za-z0-9_-]{43}$/

/** `10s`, `2s`, `0` → milliseconds (the stack's .env values). */
function durationMs(value: string): number {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value.trim())
  if (!match) throw new Error(`not a duration: ${value}`)
  return Number(match[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(match[2] ?? 'ms') as 'ms' | 's' | 'm' | 'h']
}

/** The status interval nodes are asked to use while an admin reads node metrics (docs/nodes.md §7.2). */
function liveStatusIntervalMs(): number {
  const stack = stackEnv()
  const normal = durationMs(stack.SCANTOR_NODE_STATUS_INTERVAL!)
  const live = durationMs(stack.SCANTOR_NODE_LIVE_STATUS_INTERVAL!)
  return live > 0 ? Math.min(live, normal) : normal
}

/** The windows of getNodeMetrics and their length. */
const WINDOWS = { '15m': 15 * 60_000, '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000 } as const

/** Points of a history: step starts on the step grid, oldest first, within the window, their numbers in range. */
function expectHistory(points: readonly NodeMetricsPoint[], stepMs: number, windowMs: number, maxPoints: number): void {
  expect(points.length).toBeLessThanOrEqual(maxPoints)
  const times = points.map((point) => Date.parse(point.at))
  expect(times).toEqual([...new Set(times)].sort((a, b) => a - b))
  for (const [index, point] of points.entries()) {
    expect(times[index]! % stepMs, point.at).toBe(0)
    expect(times[index]!, point.at).toBeGreaterThan(Date.now() - windowMs - 2 * stepMs)
    if (point.cpuUsage !== null) expect(point.cpuUsage).toBeLessThanOrEqual(1)
    if (point.memoryUsedBytes !== null && point.memoryTotalBytes !== null) expect(point.memoryUsedBytes).toBeLessThanOrEqual(point.memoryTotalBytes)
    if (point.diskUsedBytes !== null && point.diskTotalBytes !== null) expect(point.diskUsedBytes).toBeLessThanOrEqual(point.diskTotalBytes)
    for (const [field, value] of Object.entries(point)) if (field !== 'at' && value !== null) expect(value, `${point.at} ${field}`).toBeGreaterThanOrEqual(0)
  }
}

/** getNodeOverview as the admin. */
async function nodeOverview(adminApi: ApiClient): Promise<NodeOverview> {
  return ok(await adminApi.call<NodeOverview>('getNodeOverview'), 'getNodeOverview')
}

function issuePaths(body: unknown): string[] {
  const issues = (body as { error?: { details?: { issues?: { path: string }[] } } }).error?.details?.issues ?? []
  return issues.map((issue) => String(issue.path))
}

test.describe('listing nodes', () => {
  test('lists the built-in node first, the others by name, and never their secrets', { tag: ['@NODE-001'] }, async ({ adminApi, api, nodes }) => {
    const pool = unique('pool-list')
    const base = unique('list')
    const second = ok(await nodes.create({ name: `${base}-b`, pool, labels: { zone: 'b' } }), 'createNode')
    const first = ok(await nodes.create({ name: `${base}-a`, pool }), 'createNode')

    const all = ok(await adminApi.listNodes(), 'listNodes').items
    expect(all[0]?.builtIn, 'the built-in node comes first').toBe(true)
    const others = all.slice(1).map((node) => node.name)
    expect(others).toEqual([...others].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    for (const node of all) {
      expect(node).toEqual(
        expect.objectContaining({
          state: expect.any(String),
          pool: expect.any(String),
          labels: expect.any(Object),
          cordoned: expect.any(Boolean),
          activeWorkers: expect.any(Number),
        }),
      )
      expect(node).toHaveProperty('maxWorkers')
      expect(node).toHaveProperty('info')
      expect(node).not.toHaveProperty('tokenHash')
      if (node.instance) expect(Object.keys(node.instance).sort()).toEqual(['lastSeenAt', 'startedAt', 'version'])
    }

    const builtin = all[0]!
    expect(builtin.info).toEqual(
      expect.objectContaining({
        os: expect.any(String),
        arch: expect.any(String),
        cpus: expect.any(Number),
        memoryBytes: expect.any(Number),
        diskFreeBytes: expect.any(Number),
        maxWorkers: expect.any(Number),
        egressDenyApplied: expect.any(Boolean),
        dindMode: expect.stringMatching(/^(disabled|sysbox|privileged)$/),
      }),
    )

    // Filters: by pool (only this test's nodes, sorted by name), by state within the pool.
    const inPool = ok(await adminApi.listNodes({ pool }), 'listNodes').items
    expect(inPool.map((node) => node.id)).toEqual([first.node.id, second.node.id])
    expect(inPool[1]!.labels).toEqual({ zone: 'b' })
    expect(ok(await adminApi.listNodes({ pool, state: 'pending' }), 'listNodes').items).toHaveLength(2)
    expect(ok(await adminApi.listNodes({ pool, state: 'online' }), 'listNodes').items).toEqual([])
    const pending = ok(await adminApi.listNodes({ state: 'pending' }), 'listNodes').items
    expect(pending.every((node) => node.state === 'pending')).toBe(true)

    // An online node shows its reported info and lease, but neither the token hash nor the instance id.
    const fake = await nodes.fake({ pool })
    await fake.online()
    const online = ok(await adminApi.listNodes({ pool, state: 'online' }), 'listNodes').items
    expect(online.map((node) => node.id)).toEqual([fake.id])
    expect(online[0]!.info).toEqual(expect.objectContaining({ os: fake.info.os, arch: fake.info.arch, cpus: 8, maxWorkers: 8, egressDenyApplied: true }))
    expect(online[0]!.instance).not.toBeNull()
    const serialized = JSON.stringify(online)
    expect(serialized).not.toContain(fake.daemon.instanceId)
    expect(serialized).not.toContain(fake.daemon.engineId)
    expect(serialized).not.toContain('tokenHash')

    const denied = await api.listNodes()
    expect(denied.status).toBe(403)
    expect(denied.body).toMatchObject({ error: { code: 'adminRequired' } })
  })
})

test.describe('creating nodes', () => {
  test('creates a pending node in pool shared whose token is shown only once', { tag: ['@NODE-002'] }, async ({ adminApi, api, nodes }) => {
    const name = unique('create')
    const response = await nodes.create({ name })
    expect(response.status).toBe(201)
    const created = response.body
    expect(created.node).toMatchObject({
      name,
      builtIn: false,
      state: 'pending',
      pool: 'shared',
      labels: {},
      maxWorkers: null,
      cordoned: false,
      endpointProfile: 'public',
    })
    expect(created.token).toMatch(TOKEN_PATTERN)
    expect(created.node.tokenPrefix).toBe(created.token.slice(0, 8))
    expect(created.join.env.SCANTOR_NODE_TOKEN).toBe(created.token)

    // No later read returns the token again.
    const node = ok(await adminApi.call<Node>('getNode', { path: { nodeId: created.node.id } }), 'getNode')
    const join = ok(await adminApi.call<NodeJoin>('getNodeJoin', { path: { nodeId: created.node.id } }), 'getNodeJoin')
    const listed = ok(await adminApi.listNodes(), 'listNodes')
    for (const later of [node, join, listed]) expect(JSON.stringify(later)).not.toContain(created.token)

    const custom = ok(
      await nodes.create({ name: unique('create-custom'), pool: unique('pool'), labels: { region: 'eu', 'disk.type': 'ssd' }, maxWorkers: 4 }),
      'createNode',
    )
    expect(custom.node).toMatchObject({ labels: { region: 'eu', 'disk.type': 'ssd' }, maxWorkers: 4, state: 'pending' })
    expect(custom.token).not.toBe(created.token)

    const denied = await api.createNode({ name: unique('create-denied') })
    expect(denied.status).toBe(403)
    expect(denied.body).toMatchObject({ error: { code: 'adminRequired' } })
  })

  test('rejects reserved, duplicate and malformed names and oversized labels', { tag: ['@NODE-003'] }, async ({ nodes }) => {
    const builtin = await nodes.create({ name: 'builtin' })
    expect(builtin.status).toBe(400)
    expect(builtin.body).toMatchObject({ error: { code: 'validationFailed' } })
    expect(issuePaths(builtin.body)).toContain('name')

    const name = unique('dup')
    expect((await nodes.create({ name })).status).toBe(201)
    const duplicate = await nodes.create({ name })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body).toMatchObject({ error: { code: 'alreadyExists' } })

    for (const bad of ['Upper-Case', 'under_score', '-leading', 'trailing-', 'x'.repeat(65)]) {
      const response = await nodes.create({ name: bad })
      expect(response.status, bad).toBe(400)
      expect(response.body, bad).toMatchObject({ error: { code: 'validationFailed' } })
    }

    const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 'v']))
    const badKey = { 'Not A Key': 'v' }
    const longValue = { region: 'x'.repeat(64) }
    for (const labels of [tooMany, badKey, longValue]) {
      const response = await nodes.create({ name: unique('labels'), labels })
      expect(response.status, JSON.stringify(labels).slice(0, 60)).toBe(400)
      expect(response.body).toMatchObject({ error: { code: 'validationFailed' } })
    }

    // The limits themselves are allowed: 32 keys with values of 63 characters.
    const atLimit = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`key-${i}`, 'v'.repeat(63)]))
    const accepted = await nodes.create({ name: unique('labels-max'), pool: unique('pool'), labels: atLimit })
    expect(accepted.status).toBe(201)
    expect(Object.keys(accepted.body.node.labels)).toHaveLength(32)
  })
})

test.describe('join instructions', () => {
  test('the join snippet runs the daemon image with the public URL and the new token', { tag: ['@NODE-004'] }, async ({ adminApi, env, nodes }) => {
    const created = ok(await nodes.create({ name: unique('join'), pool: unique('pool') }), 'createNode')
    const stack = stackEnv()
    const info = ok(await adminApi.call<InstanceInfo>('getInstanceInfo'), 'getInstanceInfo')
    const tag = /^\d+\.\d+\.\d+$/.test(info.version) ? info.version : stack.SCANTOR_IMAGE_TAG
    const image = `${stack.SCANTOR_IMAGE_PREFIX ?? ''}scantor:${tag}`
    expect(image).toBe(info.cliImage)

    expect(created.join.dockerRun).toBe(
      'docker run -d --name scantor-node --restart unless-stopped -v /var/run/docker.sock:/var/run/docker.sock ' +
        `-e SCANTOR_URL=${env.publicUrl} -e SCANTOR_NODE_TOKEN=${created.token} ${image} node`,
    )
    expect(created.join.env).toEqual({ SCANTOR_URL: env.publicUrl, SCANTOR_NODE_TOKEN: created.token })

    const compose = parseYaml(created.join.compose) as {
      services: Record<string, { image: string; command: string[]; environment: string[]; volumes: string[] }>
    }
    const services = Object.values(compose.services)
    expect(services).toHaveLength(1)
    const service = services[0]!
    expect(service.image).toBe(image)
    expect(service.command).toEqual(['node'])
    expect(service.environment).toEqual(expect.arrayContaining([`SCANTOR_URL=${env.publicUrl}`, `SCANTOR_NODE_TOKEN=${created.token}`]))
    expect(service.volumes).toContain('/var/run/docker.sock:/var/run/docker.sock')
  })

  test('the join instructions of an existing node carry a token placeholder', { tag: ['@NODE-005'] }, async ({ adminApi, env, nodes }) => {
    const created = ok(await nodes.create({ name: unique('join-get'), pool: unique('pool') }), 'createNode')
    const join = ok(await adminApi.call<NodeJoin>('getNodeJoin', { path: { nodeId: created.node.id } }), 'getNodeJoin')
    expect(join.env).toEqual({ SCANTOR_URL: env.publicUrl, SCANTOR_NODE_TOKEN: '${SCANTOR_NODE_TOKEN}' })
    expect(join.dockerRun).toBe(created.join.dockerRun.replace(created.token, '${SCANTOR_NODE_TOKEN}'))
    expect(join.compose).toBe(created.join.compose.replace(created.token, '${SCANTOR_NODE_TOKEN}'))
    expect(JSON.stringify(join)).not.toContain(created.token)

    const missing = await adminApi.call('getNodeJoin', { path: { nodeId: '00000000-0000-4000-8000-000000000000' } })
    expect(missing.status).toBe(404)
    expect(missing.body).toMatchObject({ error: { code: 'notFound' } })
  })
})

test.describe('updating nodes', () => {
  test('changes name, pool, labels, worker cap and cordon; validates the body', { tag: ['@NODE-006'] }, async ({ adminApi, nodes }) => {
    const created = ok(await nodes.create({ name: unique('update'), pool: unique('pool'), maxWorkers: 3 }), 'createNode')
    const other = ok(await nodes.create({ name: unique('update-other'), pool: unique('pool') }), 'createNode')
    const nodeId = created.node.id
    const update = (body: unknown) => adminApi.call<Node>('updateNode', { path: { nodeId }, body })

    const renamed = unique('renamed')
    const pool = unique('pool-new')
    const updated = ok(await update({ name: renamed, pool, labels: { tier: 'gold' }, maxWorkers: 7, cordoned: true }), 'updateNode')
    expect(updated).toMatchObject({ id: nodeId, name: renamed, pool, labels: { tier: 'gold' }, maxWorkers: 7, cordoned: true })
    expect(ok(await adminApi.call<Node>('getNode', { path: { nodeId } }), 'getNode')).toMatchObject({ name: renamed, pool, maxWorkers: 7, cordoned: true })

    const uncapped = ok(await update({ maxWorkers: null, cordoned: false }), 'updateNode')
    expect(uncapped).toMatchObject({ maxWorkers: null, cordoned: false, name: renamed, labels: { tier: 'gold' } })

    const empty = await update({})
    expect(empty.status).toBe(400)
    expect(empty.body).toMatchObject({ error: { code: 'validationFailed' } })

    const taken = await update({ name: other.node.name })
    expect(taken.status).toBe(409)
    expect(taken.body).toMatchObject({ error: { code: 'alreadyExists' } })

    const reserved = await update({ name: 'builtin' })
    expect(reserved.status).toBe(400)
    expect(reserved.body).toMatchObject({ error: { code: 'validationFailed' } })

    const unknown = await adminApi.call('updateNode', { path: { nodeId: '00000000-0000-4000-8000-000000000000' }, body: { cordoned: true } })
    expect(unknown.status).toBe(404)
  })

  test('the built-in node keeps its name but accepts its other attributes', { tag: ['@NODE-006'] }, async ({ adminApi }) => {
    const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
    const rename = await adminApi.call('updateNode', { path: { nodeId: builtin.id }, body: { name: unique('not-builtin') } })
    expect(rename.status).toBe(409)
    expect(rename.body).toMatchObject({ error: { code: 'builtInNode' } })

    // The shared built-in node must not change: the other attributes are accepted with their current values.
    const same = { pool: builtin.pool, labels: builtin.labels, maxWorkers: builtin.maxWorkers, cordoned: builtin.cordoned }
    const accepted = ok(await adminApi.call<Node>('updateNode', { path: { nodeId: builtin.id }, body: same }), 'updateNode')
    expect(accepted).toMatchObject({ name: builtin.name, ...same })
  })
})

test.describe('node tokens', () => {
  test('rotating replaces the token at once and brings a revoked node back to pending', { tag: ['@NODE-008'] }, async ({ adminApi, nodes }) => {
    const fake = await nodes.fake()
    await fake.online()
    const oldToken = fake.daemon.token

    const rotated = await adminApi.call<NodeWithToken>('rotateNodeToken', { path: { nodeId: fake.id } })
    expect(rotated.status).toBe(200)
    expect(rotated.body.token).toMatch(TOKEN_PATTERN)
    expect(rotated.body.token).not.toBe(oldToken)
    expect(rotated.body.node.id).toBe(fake.id)
    expect(rotated.body.node.tokenPrefix).toBe(rotated.body.token.slice(0, 8))
    expect(rotated.body.node.tokenRotatedAt).not.toBeNull()
    expect(rotated.body.join.env.SCANTOR_NODE_TOKEN).toBe(rotated.body.token)
    expect(rotated.body.join.dockerRun).toContain(`-e SCANTOR_NODE_TOKEN=${rotated.body.token} `)
    await fake.stopHeartbeat()

    // The old token is refused on every node route; the new one joins at once.
    for (const response of [await fake.daemon.hello(fake.info), await fake.daemon.status(fake.info, []), await fake.daemon.assignments()]) {
      expect(response.status).toBe(401)
      expect(response.body).toMatchObject({ error: { code: 'unauthorized' } })
    }
    fake.daemon.token = rotated.body.token
    expect((await fake.daemon.hello(fake.info)).status).toBe(200)

    const events = ok(
      await adminApi.call<{ items: Event[] }>('listNodeEvents', { path: { nodeId: fake.id }, query: { type: 'node.tokenRotated' } }),
      'listNodeEvents',
    )
    expect(events.items).toHaveLength(1)
    expect(events.items[0]).toMatchObject({ type: 'node.tokenRotated', nodeId: fake.id })

    // A revoked node returns to pending with a fresh token.
    const revoked = ok(await adminApi.call<Node>('revokeNodeToken', { path: { nodeId: fake.id } }), 'revokeNodeToken')
    expect(revoked.state).toBe('revoked')
    const back = ok(await adminApi.call<NodeWithToken>('rotateNodeToken', { path: { nodeId: fake.id } }), 'rotateNodeToken')
    expect(back.node.state).toBe('pending')
    fake.daemon.token = back.token
    const hello = await fake.daemon.hello(fake.info)
    expect(hello.status).toBe(200)
    expect(ok(await adminApi.call<Node>('getNode', { path: { nodeId: fake.id } }), 'getNode').state).toBe('online')
    expect(
      ok(await adminApi.call<{ items: Event[] }>('listNodeEvents', { path: { nodeId: fake.id }, query: { type: 'node.tokenRotated' } }), 'listNodeEvents')
        .items,
    ).toHaveLength(2)
  })
})

test.describe('the built-in node', () => {
  test('cannot be rotated, revoked or deleted', { tag: ['@NODE-010'] }, async ({ adminApi }) => {
    const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
    for (const operationId of ['rotateNodeToken', 'revokeNodeToken', 'deleteNode']) {
      const response = await adminApi.call(operationId, { path: { nodeId: builtin.id } })
      expect(response.status, operationId).toBe(409)
      expect(response.body, operationId).toMatchObject({ error: { code: 'builtInNode' } })
    }
    const after = ok(await adminApi.call<Node>('getNode', { path: { nodeId: builtin.id } }), 'getNode')
    expect(after).toMatchObject({ state: 'online', tokenRotatedAt: builtin.tokenRotatedAt })
  })

  test('scantor nodes exits 2 for rotate, revoke and delete of the built-in node', { tag: ['@NODE-010'] }, async ({ adminApi }) => {
    const key = await temporaryApiKey(adminApi, unique('nodes-cli'))
    try {
      for (const args of [
        ['nodes', 'token', 'rotate', 'builtin'],
        ['nodes', 'token', 'revoke', 'builtin'],
        ['nodes', 'delete', 'builtin'],
      ]) {
        const result = await scantor([...args, '-o', 'json'], { token: key.key, timeoutMs: 60_000 })
        expect(result.exitCode, `${args.join(' ')}: ${result.stdout}${result.stderr}`).toBe(2)
        expect(result.stdout + result.stderr).toContain('builtInNode')
      }
      const listed = await scantor(['nodes', 'list', '-o', 'json'], { token: key.key, timeoutMs: 60_000 })
      expect(listed.exitCode, listed.stderr).toBe(0)
      expect(JSON.stringify(listed.json)).toContain('"builtIn":true')
    } finally {
      await key.dispose()
    }
    const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
    expect(builtin.state).toBe('online')
  })

  test('is online in pool shared with the configured worker capacity and a clock offset near 0', { tag: ['@NODE-012'] }, async ({ adminApi }) => {
    const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
    expect(builtin).toMatchObject({ name: 'builtin', builtIn: true, endpointProfile: 'internal', pool: 'shared', state: 'online' })
    expect(builtin.info?.maxWorkers).toBe(Number(stackEnv().SCANTOR_BUILTIN_NODE_MAX_WORKERS))
    expect(builtin.lastSeenAt).not.toBeNull()
    expect(Date.now() - Date.parse(builtin.lastSeenAt!)).toBeLessThan(60_000)
    expect(typeof builtin.info?.clockOffsetMs).toBe('number')
    expect(Math.abs(builtin.info!.clockOffsetMs!)).toBeLessThan(2_000)
  })
})

test.describe('node metrics', () => {
  test(
    'the built-in node and remote-1 report the CPU, memory, disk and network of their host with their status',
    { tag: ['@NODE-050'] },
    async ({ adminApi }) => {
      const shared = ok(await adminApi.listNodes(), 'listNodes').items.filter((node) => node.builtIn || node.name === 'remote-1')
      expect(shared.map((node) => node.name).sort()).toEqual(['builtin', 'remote-1'])
      for (const { id, name } of shared) {
        // The first sample of a daemon has no rates and its metrics helper may still start; the next statuses carry
        // the CPU usage and the host network rates.
        const node = await waitForNode(
          adminApi,
          id,
          'node metrics with rates and host network',
          (candidate) =>
            typeof candidate.metrics?.cpu?.usage === 'number' &&
            candidate.metrics.helper?.state === 'ready' &&
            typeof candidate.metrics.network?.rxBytesPerSec === 'number' &&
            typeof candidate.metrics.network.txBytesPerSec === 'number',
          90_000,
        )
        const metrics = node.metrics!
        expect(Date.now() - Date.parse(metrics.receivedAt), name).toBeLessThan(60_000)
        expect(Number.isNaN(Date.parse(metrics.at)), name).toBe(false)
        expect(metrics.windowMs, name).toBeGreaterThan(0)
        expect(metrics.cpu!.cores, name).toBeGreaterThanOrEqual(1)
        expect(metrics.cpu!.usage, name).toBeLessThanOrEqual(1)
        expect(metrics.load?.load1, name).toBeGreaterThanOrEqual(0)
        expect(metrics.memory!.totalBytes, name).toBeGreaterThan(0)
        expect(metrics.memory!.availableBytes, name).toBeLessThanOrEqual(metrics.memory!.totalBytes!)
        // Docker's storage filesystem: the free disk the daemon reports for placement lies on it.
        expect(metrics.disk!.totalBytes, name).toBeGreaterThan(0)
        expect(metrics.disk!.freeBytes, name).toBeLessThanOrEqual(metrics.disk!.totalBytes!)
        expect(metrics.disk!.availBytes, name).toBeLessThanOrEqual(metrics.disk!.freeBytes!)
        expect(metrics.helper, name).toEqual({ state: 'ready' })
        // The host network as the metrics helper reads it: default-route interfaces first, never loopback or bridges.
        const network = metrics.network!
        expect(network.rxBytesPerSec, name).toBeGreaterThanOrEqual(0)
        expect(network.txBytesPerSec, name).toBeGreaterThanOrEqual(0)
        expect(network.interfaces.length, name).toBeGreaterThanOrEqual(1)
        expect(network.interfaces.length, name).toBeLessThanOrEqual(16)
        const defaults = network.interfaces.map((entry) => entry.default)
        expect(defaults, name).toEqual([...defaults].sort((a, b) => Number(b) - Number(a)))
        for (const entry of network.interfaces) {
          expect(entry.name, name).toMatch(/^[A-Za-z0-9_.:@-]{1,15}$/)
          expect(entry.name, name).not.toMatch(/^(lo|veth|br-|docker)/)
        }
        if (metrics.workers) expect(metrics.workers.count, name).toBeGreaterThanOrEqual(0)
        // listNodes carries the same latest sample (no history).
        const listed = ok(await adminApi.listNodes(), 'listNodes').items.find((candidate) => candidate.id === id)!
        expect(Date.parse(listed.metrics!.at), name).toBeGreaterThanOrEqual(Date.parse(metrics.at))
      }
    },
  )

  test(
    'getNodeMetrics returns the history of a node over a window in at most 180 averaged points',
    { tag: ['@NODE-051'] },
    async ({ adminApi, anonApi, api, nodes }) => {
      const builtin = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!
      const read = (nodeId: string, query: Record<string, string> = {}) => adminApi.call<NodeMetricsHistory>('getNodeMetrics', { path: { nodeId }, query })

      // Every status with a new sample adds to the history of the built-in node.
      let history: NodeMetricsHistory | undefined
      await expect
        .poll(
          async () => {
            history = ok(await read(builtin.id, { window: '15m' }), 'getNodeMetrics')
            return history.items.length
          },
          { timeout: 60_000, intervals: [2000] },
        )
        .toBeGreaterThanOrEqual(2)
      expect(history!).toMatchObject({ nodeId: builtin.id, window: '15m' })
      expectHistory(history!.items, history!.stepMs, WINDOWS['15m'], 180)
      expect(history!.items.some((point) => point.cpuUsage !== null && point.memoryTotalBytes !== null && point.diskTotalBytes !== null)).toBe(true)
      expect(history!.items.every((point) => point.activeWorkers !== null)).toBe(true)

      // Every window fits into 180 steps; the default is 1h.
      const defaulted = ok(await read(builtin.id), 'getNodeMetrics')
      expect(defaulted.window).toBe('1h')
      for (const window of Object.keys(WINDOWS) as (keyof typeof WINDOWS)[]) {
        const answer = ok(await read(builtin.id, { window }), `getNodeMetrics ${window}`)
        expect(answer.window).toBe(window)
        expect(answer.stepMs * 180, window).toBeGreaterThanOrEqual(WINDOWS[window])
        expect(answer.stepMs % 1000, window).toBe(0)
        expectHistory(answer.items, answer.stepMs, WINDOWS[window], 180)
        expect(answer.items.length, window).toBeGreaterThanOrEqual(1)
      }

      // A node that never reported has an empty history.
      const pending = ok(await nodes.create({ name: unique('metrics-pending'), pool: unique('pool-metrics') }), 'createNode')
      expect(ok(await read(pending.node.id), 'getNodeMetrics')).toMatchObject({ nodeId: pending.node.id, items: [] })

      for (const query of [{ window: '2h' }, { window: '15m', step: '1s' }] as Record<string, string>[]) {
        const rejected = await read(builtin.id, query)
        expect(rejected.status, JSON.stringify(query)).toBe(400)
        expect(rejected.body, JSON.stringify(query)).toMatchObject({ error: { code: 'validationFailed' } })
      }
      const missing = await read(randomUUID())
      expect(missing.status).toBe(404)
      expect(missing.body).toMatchObject({ error: { code: 'notFound' } })
      const denied = await api.call('getNodeMetrics', { path: { nodeId: builtin.id } })
      expect(denied.status).toBe(403)
      expect(denied.body).toMatchObject({ error: { code: 'adminRequired' } })
      expect((await anonApi.call('getNodeMetrics', { path: { nodeId: builtin.id } })).status).toBe(401)
    },
  )

  test(
    'getNodeOverview shows the master, every node with its metrics, history, workers and scans, and the pending workers',
    { tag: ['@NODE-052'] },
    async ({ adminApi, anonApi, api, nodes }) => {
      const record = ok(await nodes.create({ name: unique('overview'), pool: unique('pool-overview') }), 'createNode')
      const builtinId = ok(await adminApi.listNodes(), 'listNodes').items.find((node) => node.builtIn)!.id

      // The built-in node's history of the last 15 minutes fills with its statuses.
      let overview = await nodeOverview(adminApi)
      await expect
        .poll(
          async () => {
            overview = await nodeOverview(adminApi)
            return overview.nodes.find((entry) => entry.node.id === builtinId)?.history.length ?? 0
          },
          { timeout: 60_000, intervals: [2000] },
        )
        .toBeGreaterThan(0)

      // The master: its version and health as GET /api/health reports them, its compose services and the built-in node.
      const health = ok(await anonApi.getHealth(), 'getHealth')
      expect(overview.master.version).toBe(health.version)
      expect(Object.keys(overview.master.health.components).sort()).toEqual(Object.keys(health.components).sort())
      expect(overview.master.builtInNodeId).toBe(builtinId)
      expect(Math.abs(Date.now() - Date.parse(overview.generatedAt))).toBeLessThan(60_000)
      expect(overview.statusIntervalMs).toBe(liveStatusIntervalMs())
      const services = overview.master.services
      expect(services, 'the orchestrator reads its compose project from Docker').not.toBeNull()
      expect(services!.map((service) => service.name)).toEqual([...services!.map((service) => service.name)].sort((a, b) => a.localeCompare(b)))
      for (const name of ['mongo', 'node', 'orchestrator', 'rabbitmq', 'registry', 'rustfs']) {
        expect(
          services!.find((service) => service.name === name),
          name,
        ).toMatchObject({ state: 'running' })
      }
      for (const service of services!) {
        expect([null, 'healthy', 'unhealthy', 'starting'], service.name).toContain(service.health)
        if (service.memoryBytes !== null) expect(service.memoryBytes, service.name).toBeGreaterThanOrEqual(0)
        if (service.cpuCores !== null) expect(service.cpuCores, service.name).toBeGreaterThanOrEqual(0)
      }

      // The nodes as listNodes orders them, each with its daemon configuration, latest metrics and history.
      expect(overview.nodes[0]?.node.id).toBe(builtinId)
      const names = overview.nodes.slice(1).map((entry) => entry.node.name)
      expect(names).toEqual([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
      for (const entry of overview.nodes) {
        expect(entry.node, entry.node.name).toHaveProperty('daemonConfig')
        expect(entry.node, entry.node.name).toHaveProperty('metrics')
        expectHistory(entry.history, 10_000, WINDOWS['15m'], 90)
        expect(entry.workers.length, entry.node.name).toBeLessThanOrEqual(200)
        expect(entry.workersOmitted, entry.node.name).toBeGreaterThanOrEqual(0)
        for (const worker of entry.workers) expect(ACTIVE_WORKER_STATES as readonly string[], entry.node.name).toContain(worker.state)
        for (const scan of entry.scans) expect(scan.runners + scan.schedulers, `${entry.node.name} ${scan.id}`).toBeGreaterThanOrEqual(0)
      }
      const builtin = overview.nodes[0]!
      expect(builtin.node.metrics, 'the built-in node reports node metrics').not.toBeNull()
      expect(overview.nodes.some((entry) => entry.node.name === 'remote-1')).toBe(true)
      // A node without a daemon: no metrics, no history, no workers.
      expect(overview.nodes.find((entry) => entry.node.id === record.node.id)).toMatchObject({
        node: { state: 'pending', metrics: null, daemonConfig: null },
        history: [],
        workers: [],
        workersOmitted: 0,
        scans: [],
      })
      expect(overview.pending.workers).toBe(overview.pending.scans.reduce((sum, scan) => sum + scan.workers, 0))
      for (const scan of overview.pending.scans) {
        expect(
          Object.values(scan.reasons).reduce((sum, n) => sum + (n ?? 0), 0),
          scan.id,
        ).toBeLessThanOrEqual(scan.workers)
      }

      // Admins only.
      const denied = await api.call('getNodeOverview')
      expect(denied.status).toBe(403)
      expect(denied.body).toMatchObject({ error: { code: 'adminRequired' } })
      expect((await anonApi.call('getNodeOverview')).status).toBe(401)
    },
  )
})

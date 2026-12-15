import type { Node } from '#shared/types/nodes'
import { ok, type ApiClient } from '../helpers/api-client'
import { METRICS_HEALTHCHECK, METRICS_INTERVAL, runningMetricsHelper } from '../helpers/node-metrics'
import { BUILTIN_ENGINE, engineDocker, REMOTE_ENGINE, type Engine } from '../helpers/node-resolver'
import { expect, test } from '../fixtures'

// The metrics helper as a container scantor creates (docs/nodes.md §6.13, docs/security.md T28): the container spec
// of the shared nodes' helpers and what runs inside them. The tests only read the shared nodes (docs/testing.md §9
// rule 4): they inspect the helpers and read /proc through `docker exec`.

const MiB = 1024 * 1024
const MANAGED = { 'traefik.enable': 'false', 'com.docker.compose.project': 'scantor-managed', 'com.docker.compose.service': '', 'scantor.managed': 'true' }

/** Docker reports capabilities with or without the CAP_ prefix, depending on the engine version. */
const capabilities = (caps: string[] | null | undefined) => (caps ?? []).map((cap) => cap.replace(/^CAP_/, '')).sort()

/** Name → value of a list of `NAME=value` entries (a container's Env, or /proc/<pid>/environ split at NUL). */
const envMap = (env: string[] | null) =>
  Object.fromEntries((env ?? []).filter(Boolean).map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]))

/** The fields of /proc/<pid>/status. */
const procStatus = (status: string): Record<string, string> =>
  Object.fromEntries(
    status
      .split('\n')
      .filter((line) => line.includes(':'))
      .map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]),
  )

/** The built-in node and remote-1, each with the Docker engine it runs on. */
async function sharedNodes(adminApi: ApiClient): Promise<[Node, Engine][]> {
  const nodes = ok(await adminApi.listNodes(), 'listNodes').items
  return [
    [nodes.find((node) => node.builtIn)!, BUILTIN_ENGINE],
    [nodes.find((node) => node.name === 'remote-1')!, REMOTE_ENGINE],
  ]
}

test.describe('the metrics helper container', () => {
  test(
    'every node runs its metrics helper on the host network without privileges, mounts or ports',
    { tag: ['@SEC-030', '@SEC-007', '@OPS-008'] },
    async ({ adminApi }) => {
      test.setTimeout(240_000)
      for (const [node, engine] of await sharedNodes(adminApi)) {
        const helper = await runningMetricsHelper(engine, node.id)
        const spec = helper.Config.Labels['scantor.spec-hash']!
        expect(spec, node.name).toMatch(/^sha256:[0-9a-f]{64}$/)
        expect(helper.Name, node.name).toBe(`/scantor-metrics-${node.id}`)
        expect(helper.Config.Labels, node.name).toMatchObject({ ...MANAGED, 'scantor.kind': 'metrics', 'scantor.node': node.id, 'scantor.spec-hash': spec })

        // The daemon's own image and the helper's command: flags only, no credential.
        const daemon = JSON.parse((await engineDocker(engine, ['inspect', 'scantor-node'])).stdout)[0] as { Image: string }
        expect(helper.Image, node.name).toBe(daemon.Image)
        expect(helper.Config.Entrypoint, node.name).toEqual(['/usr/local/bin/scantor'])
        expect(helper.Config.Cmd, node.name).toEqual(['node', 'metrics', 'serve', '--node', node.id, '--interval', METRICS_INTERVAL, '--spec-hash', spec])
        expect(helper.Config.User, node.name).toBe('65534:65534')
        // GOMAXPROCS of the spec and the image's PATH, nothing else.
        const env = envMap(helper.Config.Env)
        expect(env.GOMAXPROCS, node.name).toBe('1')
        expect(
          Object.keys(env).filter((name) => name !== 'GOMAXPROCS' && name !== 'PATH'),
          node.name,
        ).toEqual([])
        expect(helper.Config.StopTimeout, node.name).toBe(2)
        // OPS-008: its own healthcheck, which checks the freshness of the helper's state file.
        expect(helper.Config.Healthcheck, node.name).toEqual(METRICS_HEALTHCHECK)

        // The hardening of docs/nodes.md §6.13.2.
        const host = helper.HostConfig
        expect(host.NetworkMode, node.name).toBe('host')
        expect(host.UsernsMode ?? '', node.name).toBe('')
        expect(host.CapDrop, node.name).toEqual(['ALL'])
        expect(capabilities(host.CapAdd), node.name).toEqual([])
        expect(host.SecurityOpt, node.name).toContain('no-new-privileges:true')
        expect(host.Privileged, node.name).toBe(false)
        expect(host.ReadonlyRootfs, node.name).toBe(true)
        expect(host.Tmpfs, node.name).toEqual({ '/run': 'size=1m,mode=1777' })
        expect(host.PidsLimit, node.name).toBe(64)
        expect(host.Memory, node.name).toBe(64 * MiB)
        expect(host.MemorySwap, node.name).toBe(host.Memory)
        expect(host.RestartPolicy.Name, node.name).toBe('no')
        expect(host.LogConfig, node.name).toEqual({ Type: 'local', Config: { 'max-size': '1m', 'max-file': '2', compress: 'false' } })
        expect(host.Init ?? false, node.name).toBe(false)
        expect(host.Binds ?? [], node.name).toEqual([])
        expect(host.Mounts ?? [], node.name).toEqual([])
        expect(helper.Mounts, node.name).toEqual([])
        expect(Object.keys(host.PortBindings ?? {}), node.name).toEqual([])
        expect(host.PublishAllPorts, node.name).toBe(false)
        // The host network only: neither the host's PID nor its IPC namespace.
        const modes = host as unknown as { PidMode?: string; IpcMode?: string }
        expect(modes.PidMode ?? '', node.name).not.toBe('host')
        expect(modes.IpcMode ?? '', node.name).not.toBe('host')
      }
    },
  )

  test('the metrics helper process has no capability, socket or credential and cannot write its root', { tag: ['@SEC-031'] }, async ({ adminApi }) => {
    test.setTimeout(240_000)
    for (const [node, engine] of await sharedNodes(adminApi)) {
      const helper = await runningMetricsHelper(engine, node.id)
      // `docker exec` runs as the container's user (65534) and reads the helper's process: PID 1, there is no init.
      const inHelper = (script: string) => engineDocker(engine, ['exec', helper.Id, 'sh', '-c', script], { allowFailure: true })

      const status = procStatus((await inHelper('cat /proc/1/status')).stdout)
      expect(status.Uid?.split(/\s+/), node.name).toEqual(['65534', '65534', '65534', '65534'])
      expect(status.Gid?.split(/\s+/), node.name).toEqual(['65534', '65534', '65534', '65534'])
      for (const set of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) expect(status[set], `${node.name} ${set}`).toBe('0000000000000000')
      expect(status.NoNewPrivs, node.name).toBe('1')

      // No socket at all: neither a listener nor a connection.
      const fds = await inHelper('for fd in /proc/1/fd/*; do readlink "$fd"; done')
      expect(fds.exitCode, `${node.name}: ${fds.stderr}`).toBe(0)
      const targets = fds.stdout.split('\n').filter(Boolean)
      expect(targets.length, node.name).toBeGreaterThan(0)
      expect(
        targets.filter((target) => target.startsWith('socket:')),
        node.name,
      ).toEqual([])

      // No credential: no SCANTOR_* variable in its environment, no token in its environment or command line.
      const environ = (await inHelper("tr '\\000' '\\n' < /proc/1/environ")).stdout
      expect(
        Object.keys(envMap(environ.split('\n'))).filter((name) => name.startsWith('SCANTOR_')),
        node.name,
      ).toEqual([])
      const cmdline = (await inHelper("tr '\\000' ' ' < /proc/1/cmdline")).stdout
      expect(cmdline, node.name).toContain('node metrics serve')
      expect(`${environ} ${cmdline}`, node.name).not.toMatch(/snt_|swt_|sk_scantor_/)

      // A read-only root: nothing outside the /run tmpfs can be written, not even the world-writable /tmp.
      for (const path of ['/probe', '/tmp/probe', '/usr/local/bin/scantor']) {
        const write = await inHelper(`touch ${path}`)
        expect(write.exitCode, `${node.name}: ${path} is writable`).not.toBe(0)
      }
    }
  })
})

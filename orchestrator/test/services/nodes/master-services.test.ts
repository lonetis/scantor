import type Docker from 'dockerode'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cpuCoresOf,
  healthOf,
  MASTER_SERVICES_CACHE_MS,
  MASTER_SERVICES_TIMEOUT_MS,
  MasterServicesReader,
  memoryOf,
  stateOf,
} from '../../../server/services/nodes/master-services'
import { recordingLogger } from './helpers'

// The compose services of the master (getNodeOverview): the containers of the orchestrator's own compose project with
// state, health, CPU and memory, cached for a few seconds; null when Docker or the project cannot be read in time.

const ZERO_TIME = '0001-01-01T00:00:00Z'

function stats(read: string, totalNs: number, memory: { usage?: number; stats?: Record<string, number> } = {}, pre?: { read: string; totalNs: number }) {
  return {
    read,
    preread: pre?.read ?? ZERO_TIME,
    cpu_stats: { cpu_usage: { total_usage: totalNs } },
    precpu_stats: { cpu_usage: { total_usage: pre?.totalNs ?? 0 } },
    memory_stats: memory,
  } as unknown as Docker.ContainerStats
}

describe('stateOf', () => {
  it('reports a one-shot service that exited with code 0 as completed and keeps every other state', () => {
    expect(stateOf({ State: 'exited', Status: 'Exited (0) 2 hours ago' })).toBe('completed')
    expect(stateOf({ State: 'exited', Status: 'Exited (1) 2 hours ago' })).toBe('exited')
    expect(stateOf({ State: 'exited', Status: 'Exited (137) 5 seconds ago' })).toBe('exited')
    expect(stateOf({ State: 'running', Status: 'Up 2 hours (healthy)' })).toBe('running')
  })
})

describe('healthOf', () => {
  it('reads the health of newer engines or the status suffix', () => {
    expect(healthOf({ Status: 'Up 2 hours (healthy)' })).toBe('healthy')
    expect(healthOf({ Status: 'Up 3 minutes (unhealthy)' })).toBe('unhealthy')
    expect(healthOf({ Status: 'Up 5 seconds (health: starting)' })).toBe('starting')
    expect(healthOf({ Status: 'Exited (0) 2 days ago' })).toBeNull()
    expect(healthOf({ Status: 'Up 1 hour', Health: { Status: 'healthy' } })).toBe('healthy')
    expect(healthOf({ Status: 'Up 1 hour', Health: { Status: 'none' } })).toBeNull()
  })
})

describe('memoryOf', () => {
  it('leaves out the inactive page cache of cgroup v2 or v1, never below 0', () => {
    expect(memoryOf(stats('2026-10-21T10:00:00Z', 0, { usage: 1000, stats: { inactive_file: 300 } }))).toBe(700)
    expect(memoryOf(stats('2026-10-21T10:00:00Z', 0, { usage: 1000, stats: { total_inactive_file: 400 } }))).toBe(600)
    expect(memoryOf(stats('2026-10-21T10:00:00Z', 0, { usage: 100, stats: { inactive_file: 300 } }))).toBe(0)
    expect(memoryOf(stats('2026-10-21T10:00:00Z', 0, { usage: 1000 }))).toBe(1000)
    expect(memoryOf(stats('2026-10-21T10:00:00Z', 0, {}))).toBeNull()
  })
})

describe('cpuCoresOf', () => {
  it('uses the previous sample Docker sends, or else the reader’s own recent one', () => {
    const pre = { read: '2026-10-21T10:00:00.000Z', totalNs: 1e9 }
    expect(cpuCoresOf(stats('2026-10-21T10:00:01.000Z', 1.5e9, {}, pre), undefined)).toBe(0.5)
    const previous = { totalNs: 2e9, readMs: Date.parse('2026-10-21T10:00:00.000Z') }
    expect(cpuCoresOf(stats('2026-10-21T10:00:10.000Z', 22e9), previous)).toBe(2)
  })

  it('is null without a usable previous sample', () => {
    expect(cpuCoresOf(stats('2026-10-21T10:00:10.000Z', 22e9), undefined)).toBeNull()
    expect(cpuCoresOf(stats('2026-10-21T10:05:00.000Z', 22e9), { totalNs: 2e9, readMs: Date.parse('2026-10-21T10:00:00.000Z') })).toBeNull()
    // a restarted container's counter went down
    expect(cpuCoresOf(stats('2026-10-21T10:00:10.000Z', 1e9), { totalNs: 2e9, readMs: Date.parse('2026-10-21T10:00:00.000Z') })).toBeNull()
    expect(cpuCoresOf(stats(ZERO_TIME, 22e9), undefined)).toBeNull()
  })
})

describe('MasterServicesReader', () => {
  const containers = [
    { Id: 'b'.repeat(64), Names: ['/scantor-rabbitmq'], Labels: { 'com.docker.compose.service': 'rabbitmq' }, State: 'running', Status: 'Up 1 hour (healthy)' },
    {
      Id: 'a'.repeat(64),
      Names: ['/scantor-data-init'],
      Labels: { 'com.docker.compose.service': 'data-init' },
      State: 'exited',
      Status: 'Exited (0) 1 hour ago',
    },
    { Id: 'c'.repeat(64), Names: ['/scantor-mongo'], Labels: { 'com.docker.compose.service': 'mongo' }, State: 'running', Status: 'Up 1 hour' },
  ]

  function fakeDocker(options: { project?: string | null; inspectFails?: boolean } = {}) {
    let reads = 0
    const docker = {
      listContainers: vi.fn(async () => containers),
      getContainer: vi.fn((id: string) => ({
        inspect: async () => {
          if (options.inspectFails) throw new Error('connect ENOENT /var/run/docker.sock')
          return { Id: id, Config: { Labels: options.project === null ? {} : { 'com.docker.compose.project': options.project ?? 'scantor' } } }
        },
        stats: async () => {
          reads++
          return stats(new Date(Date.parse('2026-10-21T10:00:00.000Z') + reads * 10_000).toISOString(), reads * 1e9, {
            usage: 2000,
            stats: { inactive_file: 500 },
          })
        },
      })),
    }
    return docker as unknown as Docker & { listContainers: ReturnType<typeof vi.fn>; getContainer: ReturnType<typeof vi.fn> }
  }

  it('lists the services of its compose project by name with state, health and usage, cached', async () => {
    const docker = fakeDocker()
    const reader = new MasterServicesReader(
      () => docker,
      () => 'orchestrator-id',
      recordingLogger(),
    )
    const first = await reader.read(0)
    expect(docker.getContainer).toHaveBeenCalledWith('orchestrator-id')
    expect(docker.listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { label: ['com.docker.compose.project=scantor'] },
      abortSignal: expect.any(AbortSignal),
    })
    expect(first).toEqual([
      { name: 'data-init', state: 'completed', health: null, cpuCores: null, memoryBytes: null },
      { name: 'mongo', state: 'running', health: null, cpuCores: null, memoryBytes: 1500 },
      { name: 'rabbitmq', state: 'running', health: 'healthy', cpuCores: null, memoryBytes: 1500 },
    ])
    expect(await reader.read(MASTER_SERVICES_CACHE_MS - 1)).toBe(first)
    expect(docker.listContainers).toHaveBeenCalledTimes(1)
    // The next refresh has a previous sample of each running container: CPU usage appears.
    const second = await reader.read(MASTER_SERVICES_CACHE_MS)
    expect(second?.filter((service) => service.state === 'running').every((service) => typeof service.cpuCores === 'number')).toBe(true)
  })

  it('is null when Docker cannot be read or the orchestrator runs outside compose, and logs the failure once', async () => {
    const log = recordingLogger()
    const reader = new MasterServicesReader(
      () => fakeDocker({ inspectFails: true }),
      () => 'orchestrator-id',
      log,
    )
    expect(await reader.read(0)).toBeNull()
    expect(await reader.read(MASTER_SERVICES_CACHE_MS)).toBeNull()
    expect(log.records.filter((record) => record.level === 'warn')).toHaveLength(1)
    const outside = new MasterServicesReader(
      () => fakeDocker({ project: null }),
      () => 'orchestrator-id',
      recordingLogger(),
    )
    expect(await outside.read(0)).toBeNull()
  })

  describe('with a hung Docker engine', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('gives up after the timeout, aborts the request, and tries again once the cache expired', async () => {
      vi.useFakeTimers()
      const docker = fakeDocker()
      const signals: AbortSignal[] = []
      docker.listContainers.mockImplementationOnce((options: { abortSignal: AbortSignal }) => {
        signals.push(options.abortSignal)
        return new Promise(() => {})
      })
      const log = recordingLogger()
      const reader = new MasterServicesReader(
        () => docker,
        () => 'orchestrator-id',
        log,
      )
      const pending = reader.read(0)
      await vi.advanceTimersByTimeAsync(MASTER_SERVICES_TIMEOUT_MS)
      expect(await pending).toBeNull()
      expect(signals[0]?.aborted).toBe(true)
      expect(log.records.filter((record) => record.level === 'warn')).toHaveLength(1)
      expect(await reader.read(MASTER_SERVICES_CACHE_MS - 1)).toBeNull()
      expect(docker.listContainers).toHaveBeenCalledTimes(1)
      expect(await reader.read(MASTER_SERVICES_CACHE_MS)).toHaveLength(3)
      expect(docker.listContainers).toHaveBeenCalledTimes(2)
    })
  })

  it('runs one refresh at a time', async () => {
    const docker = fakeDocker()
    const reader = new MasterServicesReader(
      () => docker,
      () => 'orchestrator-id',
      recordingLogger(),
    )
    const [a, b] = await Promise.all([reader.read(0), reader.read(0)])
    expect(a).toBe(b)
    expect(docker.listContainers).toHaveBeenCalledTimes(1)
  })
})

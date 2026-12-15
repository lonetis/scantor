import { hostname } from 'node:os'
import type Docker from 'dockerode'
import type { MasterService } from '#shared/types/nodes'
import { useDocker } from '../../utils/docker'
import { type Logger, useLogger } from '../../utils/logger'

// The compose services of the master (docs/api.md §4.17 getNodeOverview): the containers of the orchestrator's own
// compose project on the master's Docker engine (mongo, rabbitmq, rustfs, registry, …) with their state, health and
// usage, read through the orchestrator's Docker socket and cached for a few seconds. The project is the label of the
// orchestrator's own container (its host name is its container id); without it, or when Docker cannot be read within
// MASTER_SERVICES_TIMEOUT_MS (a hung engine must not hang the canvas's read), the services are null. CPU usage needs
// two samples of a container: one-shot stats carry no previous sample, so the first read of a container has none.

export const MASTER_SERVICES_CACHE_MS = 10_000
/** The longest one refresh may take; its Docker requests are aborted then. */
export const MASTER_SERVICES_TIMEOUT_MS = 5000
const STATS_TIMEOUT_MS = 2000
/** A previous CPU sample older than this no longer gives a current rate. */
const CPU_SAMPLE_MAX_AGE_MS = 60_000
const FAILURE_LOG_INTERVAL_MS = 10 * 60_000
const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project'
const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service'

interface CpuSample {
  totalNs: number
  readMs: number
}

/** The health of a listed container: from `Health` (newer engines) or the `(healthy)` suffix of its status. */
/**
 * The state of a compose service's container: Docker's, except `completed` for one that exited with code 0 (a one-shot
 * service such as data-init, whose dependents wait for exactly that), so it never looks like a failure.
 */
export function stateOf(container: Pick<Docker.ContainerInfo, 'State' | 'Status'>): string {
  if (container.State === 'exited' && /^Exited \(0\)/.test(container.Status ?? '')) return 'completed'
  return container.State
}

export function healthOf(container: Pick<Docker.ContainerInfo, 'Status'> & { Health?: { Status?: string } }): string | null {
  const status = container.Health?.Status
  if (status && status !== 'none') return status
  const match = /\((healthy|unhealthy|health: starting)\)/.exec(container.Status ?? '')
  if (!match) return null
  return match[1] === 'health: starting' ? 'starting' : match[1]!
}

/** Memory in use without the page cache that can be reclaimed (as `docker stats` shows it); null when not reported. */
export function memoryOf(stats: Pick<Docker.ContainerStats, 'memory_stats'>): number | null {
  const usage = stats.memory_stats?.usage
  if (typeof usage !== 'number') return null
  const counters = (stats.memory_stats.stats ?? {}) as Record<string, number | undefined>
  const inactive = counters.inactive_file ?? counters.total_inactive_file ?? 0
  return Math.max(0, usage - inactive)
}

function readTime(value: string | undefined): number | null {
  const ms = value ? Date.parse(value) : Number.NaN
  // Docker sends the zero time 0001-01-01T00:00:00Z for a missing previous sample.
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

/**
 * CPU cores in use: from the previous sample Docker includes, or else from `previous` (this reader's last sample of
 * the same container, when recent). Null without a usable previous sample.
 */
export function cpuCoresOf(
  stats: Pick<Docker.ContainerStats, 'cpu_stats' | 'precpu_stats' | 'read' | 'preread'>,
  previous: CpuSample | undefined,
): number | null {
  const totalNs = stats.cpu_stats?.cpu_usage?.total_usage
  const readMs = readTime(stats.read)
  if (typeof totalNs !== 'number' || readMs === null) return null
  const preTotal = stats.precpu_stats?.cpu_usage?.total_usage
  const preRead = readTime(stats.preread)
  let base: CpuSample | undefined
  if (typeof preTotal === 'number' && preTotal > 0 && preRead !== null) base = { totalNs: preTotal, readMs: preRead }
  else if (previous && readMs - previous.readMs <= CPU_SAMPLE_MAX_AGE_MS) base = previous
  if (!base || readMs <= base.readMs || totalNs < base.totalNs) return null
  return Math.round(((totalNs - base.totalNs) / ((readMs - base.readMs) * 1e6)) * 1000) / 1000
}

/**
 * Runs `run` with a signal that aborts after `ms` or with `parent`, and rejects after `ms` even when `run` does not
 * honour the signal.
 */
function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, parent?: AbortSignal): Promise<T> {
  const abort = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`timed out after ${ms} ms`)
      abort.abort(error)
      reject(error)
    }, ms)
  })
  const signal = parent ? AbortSignal.any([parent, abort.signal]) : abort.signal
  return Promise.race([run(signal), timeout]).finally(() => clearTimeout(timer))
}

export class MasterServicesReader {
  private cached: { at: number; services: MasterService[] | null } | null = null
  private refreshing: Promise<MasterService[] | null> | null = null
  private project: string | null = null
  private readonly cpu = new Map<string, CpuSample>()
  private failureLoggedAt: number | null = null

  constructor(
    private readonly docker: () => Docker,
    private readonly selfId: () => string,
    private readonly log: Logger,
  ) {}

  /** The services, at most MASTER_SERVICES_CACHE_MS old; one refresh at a time. */
  read(now = Date.now()): Promise<MasterService[] | null> {
    if (this.cached && now - this.cached.at < MASTER_SERVICES_CACHE_MS) return Promise.resolve(this.cached.services)
    this.refreshing ??= this.refresh(now).finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async refresh(now: number): Promise<MasterService[] | null> {
    let services: MasterService[] | null = null
    try {
      services = await withTimeout((signal) => this.load(signal), MASTER_SERVICES_TIMEOUT_MS)
    } catch (error) {
      if (this.failureLoggedAt === null || now - this.failureLoggedAt >= FAILURE_LOG_INTERVAL_MS) {
        this.failureLoggedAt = now
        this.log.warn('cannot read the compose services of the master from Docker', { err: error })
      }
    }
    this.cached = { at: now, services }
    return services
  }

  /** The compose project of the orchestrator's own container (cached once known). */
  private async composeProject(signal: AbortSignal): Promise<string | null> {
    if (this.project) return this.project
    const self = await this.docker().getContainer(this.selfId()).inspect({ abortSignal: signal })
    this.project = self.Config?.Labels?.[COMPOSE_PROJECT_LABEL] || null
    return this.project
  }

  private async load(signal: AbortSignal): Promise<MasterService[] | null> {
    const project = await this.composeProject(signal)
    if (!project) return null
    const containers = await this.docker().listContainers({
      all: true,
      filters: { label: [`${COMPOSE_PROJECT_LABEL}=${project}`] },
      abortSignal: signal,
    })
    const services = await Promise.all(containers.map((container) => this.service(container, signal)))
    const current = new Set(containers.map((container) => container.Id))
    for (const id of this.cpu.keys()) if (!current.has(id)) this.cpu.delete(id)
    return services.sort((a, b) => a.name.localeCompare(b.name))
  }

  private async service(container: Docker.ContainerInfo, signal: AbortSignal): Promise<MasterService> {
    const usage = container.State === 'running' ? await this.usage(container.Id, signal) : null
    return {
      name: container.Labels?.[COMPOSE_SERVICE_LABEL] || container.Names?.[0]?.replace(/^\//, '') || container.Id.slice(0, 12),
      state: stateOf(container),
      health: healthOf(container),
      cpuCores: usage?.cpuCores ?? null,
      memoryBytes: usage?.memoryBytes ?? null,
    }
  }

  private async usage(id: string, signal: AbortSignal): Promise<{ cpuCores: number | null; memoryBytes: number | null } | null> {
    try {
      const stats = await withTimeout(
        // dockerode honours abortSignal on stats, but its types leave it out.
        (statsSignal) =>
          this.docker()
            .getContainer(id)
            .stats({ stream: false, 'one-shot': true, abortSignal: statsSignal } as { stream: false; 'one-shot': boolean }),
        STATS_TIMEOUT_MS,
        signal,
      )
      const cpuCores = cpuCoresOf(stats, this.cpu.get(id))
      const totalNs = stats.cpu_stats?.cpu_usage?.total_usage
      const readMs = readTime(stats.read)
      if (typeof totalNs === 'number' && readMs !== null) this.cpu.set(id, { totalNs, readMs })
      return { cpuCores, memoryBytes: memoryOf(stats) }
    } catch {
      return null
    }
  }
}

let reader: MasterServicesReader | null = null

/** The compose services of the master; null when Docker or the orchestrator's compose project cannot be read. */
export function masterServices(now = Date.now()): Promise<MasterService[] | null> {
  reader ??= new MasterServicesReader(useDocker, hostname, useLogger('nodes'))
  return reader.read(now)
}

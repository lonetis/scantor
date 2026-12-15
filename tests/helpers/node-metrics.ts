import { engineDocker, type Engine, type ResolverInspect } from './node-resolver'
import { pollFor, type HealthcheckInspect } from './security'

// The metrics helper from outside (docs/nodes.md §6.13): the containers of kind `metrics` of a node on a Docker
// engine (an engine as in helpers/node-resolver.ts), its healthcheck and its sample line.

const SECOND_NS = 1_000_000_000

/** The healthcheck of the metrics helper container: its own check of the state file (container.MetricsHealthcheck). */
export const METRICS_HEALTHCHECK: HealthcheckInspect = {
  Test: ['CMD', '/usr/local/bin/scantor', 'node', 'metrics', 'healthcheck'],
  Interval: 10 * SECOND_NS,
  Timeout: 5 * SECOND_NS,
  Retries: 3,
  StartPeriod: 30 * SECOND_NS,
  StartInterval: 1 * SECOND_NS,
}

/** The interval the daemon passes to `scantor node metrics serve`. */
export const METRICS_INTERVAL = '2s'

/** The interface names a sample may list (hostmetrics.ValidInterfaceName). */
export const INTERFACE_NAME = /^[A-Za-z0-9_.:@-]{1,15}$/

/** Interfaces a sample never lists: loopback, containers, virtual bridges and overlays (hostmetrics.Excluded). */
export const EXCLUDED_INTERFACE = /^(lo$|veth|br-|docker|virbr|cni|flannel|cali)/

/** `docker inspect` of a metrics helper container (the same fields as a node resolver's). */
export type MetricsHelperInspect = ResolverInspect

/** One interface of a sample: cumulative counters of the host network namespace. */
export interface MetricsInterface {
  name: string
  default: boolean
  rxBytes: number
  txBytes: number
  rxPackets: number
  txPackets: number
}

/** The sample line the helper prints and its healthcheck outputs. */
export interface MetricsSample {
  v: number
  node: string
  spec: string
  at: string
  net: MetricsInterface[]
  error?: string
}

/** The metrics helper containers of a node on an engine (running or not). */
export async function metricsHelpers(engine: Engine, nodeId: string): Promise<MetricsHelperInspect[]> {
  const ids = (await engineDocker(engine, ['ps', '-a', '-q', '--filter', 'label=scantor.kind=metrics', '--filter', `label=scantor.node=${nodeId}`])).stdout
    .split('\n')
    .filter(Boolean)
  const inspected: MetricsHelperInspect[] = []
  for (const id of ids) {
    const result = await engineDocker(engine, ['inspect', id], { allowFailure: true })
    // A helper can be removed between the listing and its inspection (a daemon restart).
    if (result.exitCode === 0) inspected.push((JSON.parse(result.stdout) as MetricsHelperInspect[])[0]!)
  }
  return inspected
}

/**
 * The one running metrics helper of a node, once there is exactly one; `accept` narrows it further (another container
 * than before, a later start).
 */
export async function runningMetricsHelper(
  engine: Engine,
  nodeId: string,
  accept: (helper: MetricsHelperInspect) => boolean = () => true,
  timeoutMs = 120_000,
): Promise<MetricsHelperInspect> {
  let last: MetricsHelperInspect[] = []
  return pollFor(
    async () => {
      last = await metricsHelpers(engine, nodeId)
      const [only] = last
      return last.length === 1 && only!.State.Running && accept(only!) ? only : undefined
    },
    timeoutMs,
    () =>
      `node ${nodeId} has not exactly one running metrics helper: ${JSON.stringify(last.map((c) => [c.Id.slice(0, 12), c.Name, c.State.Status, c.State.StartedAt]))}`,
  )
}

/** Checks a sample line of the helper of `nodeId` with spec hash `spec` and returns it parsed. */
export function parseMetricsSample(line: string, nodeId: string, spec: string): MetricsSample {
  const sample = JSON.parse(line) as MetricsSample
  if (sample.v !== 1 || sample.node !== nodeId || sample.spec !== spec || Number.isNaN(Date.parse(sample.at))) {
    throw new Error(`not a sample of the metrics helper of node ${nodeId} with spec ${spec}: ${line}`)
  }
  return sample
}

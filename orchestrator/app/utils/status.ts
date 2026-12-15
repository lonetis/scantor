// Status colors, icons and labels for every state machine of the data model (docs/data-model.md §6, docs/ui.md §10),
// the node resolver states, the sources of a daemon configuration value, opt-out requests and resolutions, the
// opt-out table and the metrics helper of a node, the master's health and compose services, and the usage levels of
// the node canvas gauges. Components never pick status colors themselves.

export type StatusColor = 'primary' | 'secondary' | 'success' | 'info' | 'warning' | 'error' | 'neutral'

export type StatusKind =
  | 'scan'
  | 'scheduling'
  | 'analysis'
  | 'revision'
  | 'testRun'
  | 'scriptRun'
  | 'worker'
  | 'node'
  | 'resolver'
  | 'daemonConfigSource'
  | 'export'
  | 'bundle'
  | 'job'
  | 'editor'
  | 'conditionSeverity'
  | 'eventLevel'
  | 'optOutRequest'
  | 'optOutResolution'
  | 'nodeOptOut'
  | 'metricsHelper'
  | 'health'
  | 'masterService'
  | 'usage'

export interface StatusMeta {
  color: StatusColor
  icon: string
  /** Always the state value itself, so a badge never relies on color alone. */
  label: string
  /** Pulsing indicator (rendered with `motion-safe:`). */
  pulse: boolean
}

interface StatusStyle {
  color: StatusColor
  icon: string
  pulse?: boolean
}

const STATUS_STYLES = {
  scan: {
    creating: { color: 'info', icon: 'i-lucide-loader-circle' },
    running: { color: 'success', icon: 'i-lucide-circle-play', pulse: true },
    paused: { color: 'warning', icon: 'i-lucide-circle-pause' },
    completed: { color: 'primary', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    cancelled: { color: 'neutral', icon: 'i-lucide-ban' },
    deleting: { color: 'neutral', icon: 'i-lucide-trash-2' },
    deleted: { color: 'neutral', icon: 'i-lucide-trash' },
  },
  scheduling: {
    pending: { color: 'neutral', icon: 'i-lucide-clock' },
    running: { color: 'info', icon: 'i-lucide-loader-circle' },
    done: { color: 'success', icon: 'i-lucide-circle-check' },
    retrying: { color: 'warning', icon: 'i-lucide-rotate-cw' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
  },
  analysis: {
    pending: { color: 'neutral', icon: 'i-lucide-clock' },
    retrying: { color: 'warning', icon: 'i-lucide-rotate-cw' },
    succeeded: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    lost: { color: 'warning', icon: 'i-lucide-circle-help' },
    cancelled: { color: 'neutral', icon: 'i-lucide-ban' },
  },
  revision: {
    queued: { color: 'neutral', icon: 'i-lucide-clock' },
    building: { color: 'info', icon: 'i-lucide-loader-circle' },
    ready: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
  },
  testRun: {
    queued: { color: 'neutral', icon: 'i-lucide-clock' },
    building: { color: 'info', icon: 'i-lucide-loader-circle' },
    running: { color: 'info', icon: 'i-lucide-circle-play' },
    completed: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    cancelled: { color: 'neutral', icon: 'i-lucide-ban' },
  },
  scriptRun: {
    queued: { color: 'neutral', icon: 'i-lucide-clock' },
    building: { color: 'info', icon: 'i-lucide-loader-circle' },
    running: { color: 'info', icon: 'i-lucide-circle-play' },
    completed: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    cancelled: { color: 'neutral', icon: 'i-lucide-ban' },
  },
  worker: {
    pending: { color: 'warning', icon: 'i-lucide-clock' },
    assigned: { color: 'info', icon: 'i-lucide-circle-dot' },
    pulling: { color: 'info', icon: 'i-lucide-download' },
    starting: { color: 'info', icon: 'i-lucide-loader-circle' },
    running: { color: 'success', icon: 'i-lucide-circle-play', pulse: true },
    backoff: { color: 'error', icon: 'i-lucide-rotate-ccw' },
    draining: { color: 'warning', icon: 'i-lucide-circle-pause' },
    stopped: { color: 'neutral', icon: 'i-lucide-circle-stop' },
    lost: { color: 'error', icon: 'i-lucide-circle-help' },
  },
  node: {
    pending: { color: 'neutral', icon: 'i-lucide-clock' },
    online: { color: 'success', icon: 'i-lucide-server', pulse: true },
    offline: { color: 'error', icon: 'i-lucide-server-off' },
    revoked: { color: 'neutral', icon: 'i-lucide-shield-off' },
  },
  resolver: {
    starting: { color: 'info', icon: 'i-lucide-loader-circle' },
    ready: { color: 'success', icon: 'i-lucide-circle-check' },
    degraded: { color: 'warning', icon: 'i-lucide-triangle-alert' },
    unreachable: { color: 'warning', icon: 'i-lucide-unplug' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    disabled: { color: 'neutral', icon: 'i-lucide-circle-off' },
  },
  daemonConfigSource: {
    env: { color: 'info', icon: 'i-lucide-variable' },
    default: { color: 'neutral', icon: 'i-lucide-circle-dot' },
    override: { color: 'warning', icon: 'i-lucide-pencil' },
  },
  export: {
    queued: { color: 'neutral', icon: 'i-lucide-clock' },
    running: { color: 'info', icon: 'i-lucide-loader-circle' },
    ready: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    cancelled: { color: 'neutral', icon: 'i-lucide-ban' },
  },
  bundle: {
    queued: { color: 'neutral', icon: 'i-lucide-clock' },
    running: { color: 'info', icon: 'i-lucide-loader-circle' },
    ready: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
  },
  job: {
    queued: { color: 'neutral', icon: 'i-lucide-clock' },
    running: { color: 'info', icon: 'i-lucide-loader-circle' },
    succeeded: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    cancelled: { color: 'neutral', icon: 'i-lucide-ban' },
  },
  editor: {
    starting: { color: 'info', icon: 'i-lucide-loader-circle' },
    running: { color: 'success', icon: 'i-lucide-circle-play', pulse: true },
    stopping: { color: 'warning', icon: 'i-lucide-circle-pause' },
    stopped: { color: 'neutral', icon: 'i-lucide-circle-stop' },
  },
  conditionSeverity: {
    info: { color: 'info', icon: 'i-lucide-info' },
    warning: { color: 'warning', icon: 'i-lucide-triangle-alert' },
    error: { color: 'error', icon: 'i-lucide-circle-alert' },
  },
  eventLevel: {
    info: { color: 'info', icon: 'i-lucide-info' },
    warning: { color: 'warning', icon: 'i-lucide-triangle-alert' },
    error: { color: 'error', icon: 'i-lucide-circle-alert' },
  },
  optOutRequest: {
    pending: { color: 'warning', icon: 'i-lucide-clock' },
    approved: { color: 'success', icon: 'i-lucide-check' },
    rejected: { color: 'neutral', icon: 'i-lucide-x' },
  },
  optOutResolution: {
    pending: { color: 'neutral', icon: 'i-lucide-clock' },
    resolved: { color: 'success', icon: 'i-lucide-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-alert' },
  },
  nodeOptOut: {
    applied: { color: 'success', icon: 'i-lucide-shield-check' },
    failed: { color: 'error', icon: 'i-lucide-shield-alert' },
    disabled: { color: 'neutral', icon: 'i-lucide-circle-off' },
  },
  // The metrics helper of a node (`metrics.helper.state`, docs/nodes.md §6.13).
  metricsHelper: {
    starting: { color: 'info', icon: 'i-lucide-loader-circle' },
    ready: { color: 'success', icon: 'i-lucide-circle-check' },
    failed: { color: 'error', icon: 'i-lucide-circle-x' },
    disabled: { color: 'neutral', icon: 'i-lucide-circle-off' },
  },
  // The master's health and its components (GET /api/health).
  health: {
    ok: { color: 'success', icon: 'i-lucide-circle-check' },
    degraded: { color: 'warning', icon: 'i-lucide-triangle-alert' },
    down: { color: 'error', icon: 'i-lucide-circle-x' },
  },
  // A compose service of the master: Docker's health while it runs with a healthcheck, else its container state.
  masterService: {
    created: { color: 'neutral', icon: 'i-lucide-circle-dot' },
    starting: { color: 'info', icon: 'i-lucide-loader-circle' },
    running: { color: 'success', icon: 'i-lucide-circle-play' },
    healthy: { color: 'success', icon: 'i-lucide-circle-check' },
    unhealthy: { color: 'error', icon: 'i-lucide-heart-crack' },
    restarting: { color: 'warning', icon: 'i-lucide-rotate-cw' },
    paused: { color: 'warning', icon: 'i-lucide-circle-pause' },
    removing: { color: 'neutral', icon: 'i-lucide-trash-2' },
    exited: { color: 'error', icon: 'i-lucide-circle-stop' },
    // A one-shot service (data-init) that exited with code 0.
    completed: { color: 'neutral', icon: 'i-lucide-circle-check-big' },
    dead: { color: 'error', icon: 'i-lucide-circle-x' },
  },
  // How full a node's CPU, memory or disk is (the gauges of the node canvas, docs/ui.md §5.15).
  usage: {
    normal: { color: 'primary', icon: 'i-lucide-gauge' },
    high: { color: 'warning', icon: 'i-lucide-triangle-alert' },
    critical: { color: 'error', icon: 'i-lucide-circle-alert' },
  },
} satisfies Record<StatusKind, Record<string, StatusStyle>>

const UNKNOWN_STYLE: StatusStyle = { color: 'neutral', icon: 'i-lucide-circle-dashed' }

/** Every state of every kind, in state-machine order (filters, tests). */
export const STATUS_STATES = Object.fromEntries(
  Object.entries(STATUS_STYLES).map(([kind, styles]) => [kind, Object.keys(styles)]),
) as unknown as Readonly<Record<StatusKind, readonly string[]>>

export function statusMeta(kind: StatusKind, state: string | null | undefined): StatusMeta {
  const value = state ?? 'unknown'
  const styles: Record<string, StatusStyle> = STATUS_STYLES[kind]
  const style = Object.hasOwn(styles, value) ? styles[value]! : UNKNOWN_STYLE
  return { color: style.color, icon: style.icon, label: value, pulse: style.pulse ?? false }
}

/** Condition severity sort order: errors first. */
export function severityRank(severity: string): number {
  return severity === 'error' ? 0 : severity === 'warning' ? 1 : 2
}

// The live interval (docs/nodes.md §7.2): while an admin watches node metrics (getNodeOverview or getNodeMetrics was
// served less than a minute ago), the status response asks every node for its next status after
// SCANTOR_NODE_LIVE_STATUS_INTERVAL instead of SCANTOR_NODE_STATUS_INTERVAL, so the node canvas and the metrics card
// show fresh samples; the daemon already honours `nextStatusMs`. The watch is process-local, like the worker metrics:
// the status and the admin reads are both served by the api component.

/** How long one read of node metrics keeps the live interval on. */
export const LIVE_WATCH_MS = 60_000

let watchedUntil = 0

/** A read of node metrics was served: nodes report at the live interval for the next minute. */
export function markNodeMetricsWatched(now = Date.now()): void {
  watchedUntil = Math.max(watchedUntil, now + LIVE_WATCH_MS)
}

export interface StatusIntervalSettings {
  nodeStatusIntervalMs: number
  /** 0 (or absent) disables the live interval */
  nodeLiveStatusIntervalMs?: number
}

/** The status interval nodes are asked to use now: the live interval while watched (never longer than the normal one). */
export function statusIntervalInUse(settings: StatusIntervalSettings, now = Date.now()): number {
  const live = settings.nodeLiveStatusIntervalMs ?? 0
  if (live > 0 && now < watchedUntil) return Math.min(live, settings.nodeStatusIntervalMs)
  return settings.nodeStatusIntervalMs
}

/** Ends the watch (tests). */
export function resetNodeMetricsWatch(): void {
  watchedUntil = 0
}

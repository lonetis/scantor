import type { Logger } from '../../utils/logger'
import { LeaseLock } from '../../utils/locks'
import { useCollections } from '../../utils/mongo'
import { BLOCKLIST_ID } from './blocklist'
import { createPreviewJob, createRefreshJob } from './index'
import { PREVIEW_NEEDED } from './preview'
import { refreshSelection } from './refresh'

// The opt-out refresh loop (docs/architecture.md §4.1): a reconciler component task under the lock `optOutRefresh` that
// every 15 s creates the `optOutRefresh` job when the daily full refresh is due or opt-outs changed, are unresolved or
// failed long enough ago, and the `optOutPreview` job when a pending request has a target without preview. Both jobs
// are singletons (one active job per subject), so a tick never queues a second one. The decision reads only persisted
// state (`refreshedAt`, `entriesRev` of the blocklist document), so restarts never postpone the daily refresh.

export const OPT_OUT_LOOP_TICK_MS = 15_000
/** How often every domain and AS number is resolved again. */
export const FULL_REFRESH_INTERVAL_MS = 86_400_000

/** The refresh a tick creates, or null when nothing is due. */
export async function decideRefresh(now: Date): Promise<{ full: boolean } | null> {
  const { blocklistMeta, optOuts } = useCollections()
  const meta = await blocklistMeta.findOne({ _id: BLOCKLIST_ID }, { projection: { refreshedAt: 1, entriesRev: 1, compiledEntriesRev: 1 } })
  if (!meta || !meta.refreshedAt || now.getTime() - meta.refreshedAt.getTime() >= FULL_REFRESH_INTERVAL_MS) return { full: true }
  if (meta.entriesRev !== meta.compiledEntriesRev) return { full: false }
  const due = await optOuts.findOne(refreshSelection(false, now), { projection: { _id: 1 } })
  return due ? { full: false } : null
}

/** Whether a pending opt-out request has a target without preview. */
export async function previewNeeded(): Promise<boolean> {
  return (await useCollections().optOutRequests.findOne(PREVIEW_NEEDED, { projection: { _id: 1 } })) !== null
}

/** One tick: creates the jobs that are due (idempotent while they are active). */
export async function optOutLoopTick(now = new Date()): Promise<void> {
  const refresh = await decideRefresh(now)
  if (refresh) await createRefreshJob(refresh)
  if (await previewNeeded()) await createPreviewJob()
}

export class OptOutRefreshLoop {
  private readonly lock: LeaseLock
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null

  constructor(
    private readonly log: Logger,
    private readonly tickMs = OPT_OUT_LOOP_TICK_MS,
  ) {
    this.lock = new LeaseLock(useCollections().locks, 'optOutRefresh', { logger: log })
  }

  /** Starts the lock; the first tick follows one interval later. */
  start(): void {
    this.lock.start()
    this.timer = setInterval(() => this.tick(), this.tickMs)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running
    await this.lock.stop()
  }

  private tick(): void {
    if (this.running || !this.lock.held) return
    this.running = optOutLoopTick()
      .catch((error: unknown) => this.log.error('opt-out refresh loop tick failed', { err: error }))
      .finally(() => {
        this.running = null
      })
  }
}

import { useConfig } from '../../utils/config'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { Release } from '../helpers/concurrency'

// Export writer slots (docs/data-model.md §6.9, docs/deployment.md sizing): at most SCANTOR_EXPORT_PARQUET_WRITERS
// `scantor exports write-parquet` subprocesses run at once in one orchestrator process. A parquet export takes a slot
// per part with tryAcquire and defers its job (JobDeferredError) when none is free, so a waiting export never holds
// one of the export job kind's slots and JSONL and CSV exports never wait for a writer.
//
// The slots go round part by part: an export that was refused joins a queue in arrival order, and a free slot goes to
// the exports at its head, also when the export that just released it asks again for its next part (that one then
// joins the end of the queue and defers). Releasing a slot wakes the jobs of the waiters it is meant for (their
// `notBefore` becomes now), so the slot stays idle only until the runner claims one of them, not for the rest of a
// deferral. A waiter that stops asking (its export was deleted or failed, another process claimed its job) leaves the
// queue once its place expires: EXPORT_WRITER_WAITER_TTL_MS after it last asked, or EXPORT_WRITER_WAKE_GRACE_MS after
// it was woken.

/** How long a refused export keeps its place without asking again (it asks again within EXPORT_WRITER_DEFER_MS). */
export const EXPORT_WRITER_WAITER_TTL_MS = 45_000
/** How long a woken export keeps its place until its job asks again. */
export const EXPORT_WRITER_WAKE_GRACE_MS = 10_000

interface Waiter {
  exportId: string
  jobId: string
  /** ms; the waiter leaves the queue after this */
  expiresAt: number
  woken: boolean
}

export interface ExportWriterSlotsOptions {
  /** wakes the deferred job of a waiter a slot is meant for (default: its `notBefore` becomes now) */
  wake?: (jobId: string) => Promise<void>
  now?: () => number
}

/** Wakes a deferred export job: the runner claims it at its next poll instead of after its deferral. */
async function wakeDeferredJob(jobId: string): Promise<void> {
  const now = new Date()
  await useCollections().jobs.updateOne({ _id: jobId, kind: 'export', state: 'queued' }, { $set: { notBefore: now, updatedAt: now } })
}

export class ExportWriterSlots {
  private active = 0
  private readonly waiters: Waiter[] = []
  private readonly wake: (jobId: string) => Promise<void>
  private readonly now: () => number

  constructor(
    private readonly capacity: number,
    options: ExportWriterSlotsOptions = {},
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error(`writer slot capacity must be a positive integer, got ${capacity}`)
    this.wake = options.wake ?? wakeDeferredJob
    this.now = options.now ?? Date.now
  }

  get inUse(): number {
    return this.active
  }

  /** The exports waiting for a slot, in queue order (tests). */
  get waiting(): string[] {
    this.prune(this.now())
    return this.waiters.map((waiter) => waiter.exportId)
  }

  /**
   * A slot for the next part of export `exportId` (job `jobId`), or null: then the export holds its place in the queue
   * and its job defers itself. It gets a slot when there are more free slots than waiters ahead of it.
   */
  tryAcquire(exportId: string, jobId: string): Release | null {
    const now = this.now()
    this.prune(now)
    const index = this.waiters.findIndex((waiter) => waiter.exportId === exportId)
    const ahead = index >= 0 ? index : this.waiters.length
    if (this.capacity - this.active > ahead) {
      if (index >= 0) this.waiters.splice(index, 1)
      this.active++
      return this.releaser()
    }
    if (index >= 0) Object.assign(this.waiters[index]!, { jobId, expiresAt: now + EXPORT_WRITER_WAITER_TTL_MS, woken: false })
    else this.waiters.push({ exportId, jobId, expiresAt: now + EXPORT_WRITER_WAITER_TTL_MS, woken: false })
    return null
  }

  private releaser(): Release {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active--
      this.wakeHead()
    }
  }

  /** Wakes the waiters the free slots are meant for (each once per wait). */
  private wakeHead(): void {
    const now = this.now()
    this.prune(now)
    const free = this.capacity - this.active
    for (const waiter of this.waiters.slice(0, Math.max(0, free))) {
      if (waiter.woken) continue
      waiter.woken = true
      waiter.expiresAt = Math.min(waiter.expiresAt, now + EXPORT_WRITER_WAKE_GRACE_MS)
      this.wake(waiter.jobId).catch((error: unknown) =>
        useLogger('exports').warn('waking a parquet export waiting for a writer slot failed', { jobId: waiter.jobId, err: error }),
      )
    }
  }

  private prune(now: number): void {
    for (let index = this.waiters.length - 1; index >= 0; index--) if (this.waiters[index]!.expiresAt <= now) this.waiters.splice(index, 1)
  }
}

let slots: ExportWriterSlots | null = null

export function useExportWriterSlots(): ExportWriterSlots {
  slots ??= new ExportWriterSlots(useConfig().exportParquetWriters)
  return slots
}

/** Test seam. */
export function setExportWriterSlotsForTesting(value: ExportWriterSlots | null): void {
  slots = value
}

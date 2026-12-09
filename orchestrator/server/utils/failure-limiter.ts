/*
 * A sliding-window limiter per key: more than `limit` recorded events within `windowMs` block the key until old events
 * leave the window. Used for the failed `/_auth` redemptions of the editor listener (docs/editor.md §8.2) and the
 * request limits of the disclaimer listener (docs/security.md DSC-6). An owner sweeps it every minute.
 *
 * `maxKeys` bounds the memory a flood of distinct keys (client networks) can take. Keys are kept in the order they were
 * last seen; a new key that finds `maxKeys` keys tracked evicts the one seen least recently. A full limiter therefore
 * never refuses a key it does not track: refusing them would lock every new visitor out while a flood from many
 * networks (an attacker's IPv6 /48 holds 65 536 client networks) keeps the table full. Eviction costs a key only its own
 * history, and only once `maxKeys` other keys were seen after it; a key that keeps asking, blocked or not, is never the
 * one evicted. Resetting one key's window this way takes `maxKeys` requests from other keys, each of which has its own
 * full budget anyway, so eviction gains a flood nothing.
 */

export class FailureLimiter {
  private readonly failures = new Map<string, number[]>()
  /*
   * One iterator kept across evictions. A fresh iterator per eviction would step over every deleted slot at the front
   * of the Map (V8 compacts deleted entries only on a rehash), which made each new key cost O(evictions) during a flood.
   * Every live key lies at or after this cursor: evicted keys lie before it, and a touched key is re-inserted at the end.
   */
  private cursor: Iterator<string> | null = null

  constructor(
    readonly limit = 30,
    readonly windowMs = 60_000,
    readonly maxKeys = Number.POSITIVE_INFINITY,
  ) {}

  /** The events of `key` within the window; a key with any is moved to the end of the order (seen last). */
  private recent(key: string, now: number): number[] {
    const events = this.failures.get(key)
    if (events === undefined) return []
    this.failures.delete(key)
    const kept = events.filter((at) => at > now - this.windowMs)
    if (kept.length > 0) this.failures.set(key, kept)
    return kept
  }

  isBlocked(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length >= this.limit
  }

  recordFailure(key: string, now = Date.now()): void {
    const kept = this.recent(key, now)
    if (kept.length === 0) {
      // A new key: make room by evicting the keys seen least recently (Map order is the order they were last seen).
      while (this.failures.size >= this.maxKeys) {
        const oldest = this.nextOldest()
        if (oldest === undefined) break
        this.failures.delete(oldest)
      }
    }
    kept.push(now)
    // Only the newest `limit` timestamps matter for the decision.
    this.failures.set(key, kept.slice(-this.limit))
  }

  /** The key seen least recently, through the kept cursor (a finished iterator stays finished, so it is replaced). */
  private nextOldest(): string | undefined {
    let next = (this.cursor ??= this.failures.keys()).next()
    if (next.done) {
      this.cursor = this.failures.keys()
      next = this.cursor.next()
    }
    return next.done ? undefined : next.value
  }

  sweep(now = Date.now()): void {
    for (const key of [...this.failures.keys()]) this.recent(key, now)
  }

  /** The number of keys tracked. */
  get size(): number {
    return this.failures.size
  }
}

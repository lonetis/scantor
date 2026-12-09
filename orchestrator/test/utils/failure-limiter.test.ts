import { describe, expect, it } from 'vitest'
import { FailureLimiter as EditorFailureLimiter } from '../../server/services/editor/codes'
import { FailureLimiter } from '../../server/utils/failure-limiter'
import { clientNetworks } from '../../shared/utils/ip'

// The sliding-window limiter of the editor listener (docs/editor.md §8.2) and the disclaimer listener (security.md
// DSC-6): `limit` events per key and window, and at most `maxKeys` keys, so a flood of distinct client networks cannot
// grow it without bound; a full limiter evicts the key seen least recently and never refuses a new one.

describe('FailureLimiter', () => {
  it('is the class the editor imports', () => {
    expect(EditorFailureLimiter).toBe(FailureLimiter)
    const limiter = new FailureLimiter()
    expect([limiter.limit, limiter.windowMs, limiter.maxKeys]).toEqual([30, 60_000, Number.POSITIVE_INFINITY])
  })

  it('blocks a key after `limit` events within the window until they leave it', () => {
    const limiter = new FailureLimiter(3, 1_000)
    for (let i = 0; i < 3; i++) {
      expect(limiter.isBlocked('a', 100 + i)).toBe(false)
      limiter.recordFailure('a', 100 + i)
    }
    expect(limiter.isBlocked('a', 500)).toBe(true)
    expect(limiter.isBlocked('b', 500)).toBe(false)
    expect(limiter.isBlocked('a', 1_099)).toBe(true)
    expect(limiter.isBlocked('a', 1_100)).toBe(false)
  })

  it('evicts the key seen least recently for a new key while it tracks `maxKeys`, and never refuses a new key', () => {
    const limiter = new FailureLimiter(5, 60_000, 2)
    limiter.recordFailure('a', 0)
    limiter.recordFailure('b', 10)
    expect(limiter.size).toBe(2)
    // A new key is never refused, however full the limiter is.
    expect(limiter.isBlocked('c', 20)).toBe(false)
    // 'a' was seen least recently: recording 'c' evicts it, and the size stays at the bound.
    limiter.recordFailure('c', 20)
    expect(limiter.size).toBe(2)
    // Asking about 'b' counts as seeing it, so the next new key evicts 'c', not 'b'.
    expect(limiter.isBlocked('b', 30)).toBe(false)
    limiter.recordFailure('d', 40)
    expect(limiter.size).toBe(2)
    for (const at of [50, 51, 52, 53]) limiter.recordFailure('b', at)
    expect(limiter.isBlocked('b', 60)).toBe(true)
    // 'c' was evicted: it starts over with one event.
    limiter.recordFailure('c', 70)
    for (const at of [71, 72, 73]) limiter.recordFailure('c', at)
    expect(limiter.isBlocked('c', 74)).toBe(false)
  })

  it('keeps a blocked key that keeps asking, while a flood of new keys passes through the other slots', () => {
    const limiter = new FailureLimiter(3, 60_000, 3)
    for (const at of [0, 1, 2]) limiter.recordFailure('attacker', at)
    for (let i = 0; i < 100; i++) {
      expect(limiter.isBlocked('attacker', 10 + i)).toBe(true)
      expect(limiter.isBlocked(`flood-${i}`, 10 + i)).toBe(false)
      limiter.recordFailure(`flood-${i}`, 10 + i)
      expect(limiter.size).toBeLessThanOrEqual(3)
    }
  })

  it('serves every new client network while more than `maxKeys` networks of a few IPv6 /48s flood it (DSC-6)', () => {
    // The disclaimer listener keys on the client network (an IPv6 /64); a flood from two /48s has 131 072 of them.
    const maxKeys = 1_000
    const limiter = new FailureLimiter(600, 60_000, maxKeys)
    let now = 0
    for (let i = 0; i < 3 * maxKeys; i++) {
      const block = i % 2 === 0 ? '2001:db8:aaaa' : '2001:db8:bbbb'
      const key = clientNetworks(`${block}:${(i >> 1).toString(16)}::1`).net
      if (!limiter.isBlocked(key, now)) limiter.recordFailure(key, now)
      now++
    }
    expect(limiter.size).toBe(maxKeys)
    // A legitimate visitor from another network, during the flood, is served and tracked.
    const visitor = clientNetworks('198.51.100.7').net
    expect(limiter.isBlocked(visitor, now)).toBe(false)
    limiter.recordFailure(visitor, now)
    expect(limiter.isBlocked(visitor, now + 1)).toBe(false)
    expect(limiter.size).toBe(maxKeys)
  })

  it('keeps the least-recently-seen order across many evictions interleaved with touches and sweeps', () => {
    const limiter = new FailureLimiter(1_000, 1_000_000, 4)
    for (const key of ['a', 'b', 'c', 'd']) limiter.recordFailure(key, 0)
    for (let round = 0; round < 50; round++) {
      // Touching 'a' keeps it; each new key then evicts the oldest of the others.
      expect(limiter.isBlocked('a', round)).toBe(false)
      limiter.recordFailure(`n${round}`, round)
      expect(limiter.size).toBe(4)
      if (round % 7 === 0) limiter.sweep(round)
    }
    // 'a' survived 50 evictions; the other three slots hold the three newest keys.
    limiter.recordFailure('a', 100)
    expect(limiter.size).toBe(4)
    for (const key of ['n47', 'n48', 'n49']) {
      for (let i = 0; i < 999; i++) limiter.recordFailure(key, 200)
      expect(limiter.isBlocked(key, 201), key).toBe(true)
    }
  })

  it('evicts in constant time while a flood keeps a 100 000-key limiter full (no rescan of deleted slots)', () => {
    const limiter = new FailureLimiter(600, 60_000, 100_000)
    for (let i = 0; i < 100_000; i++) limiter.recordFailure(`fill-${i}`, 0)
    const started = performance.now()
    for (let i = 0; i < 200_000; i++) {
      const key = `flood-${i}`
      if (!limiter.isBlocked(key, 1)) limiter.recordFailure(key, 1)
    }
    // A fresh iterator per eviction costs ~30 µs per new key here (~6 s); the kept cursor well under 1 µs.
    expect(performance.now() - started).toBeLessThan(3_000)
    expect(limiter.size).toBe(100_000)
  })

  it("frees the slots of keys whose events left the window on the owner's sweep, keeping the order of the rest", () => {
    const limiter = new FailureLimiter(5, 1_000, 2)
    limiter.recordFailure('a', 0)
    limiter.recordFailure('b', 500)
    limiter.sweep(1_200)
    expect(limiter.size).toBe(1)
    limiter.recordFailure('c', 1_300)
    expect(limiter.size).toBe(2)
    // 'b' is still the key seen least recently: a new key evicts it, not 'c'.
    limiter.recordFailure('d', 1_400)
    for (const at of [1_401, 1_402, 1_403, 1_404]) limiter.recordFailure('c', at)
    expect(limiter.isBlocked('c', 1_405)).toBe(true)
    limiter.sweep(3_001)
    expect(limiter.size).toBe(0)
  })

  it('keeps only the newest `limit` events of a key', () => {
    const limiter = new FailureLimiter(2, 1_000)
    for (let at = 0; at < 10; at++) limiter.recordFailure('a', at)
    expect(limiter.isBlocked('a', 1_007)).toBe(true)
    expect(limiter.isBlocked('a', 1_008)).toBe(false)
  })
})

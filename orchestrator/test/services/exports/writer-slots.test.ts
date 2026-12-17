import { describe, expect, it, vi } from 'vitest'
import { EXPORT_WRITER_WAITER_TTL_MS, EXPORT_WRITER_WAKE_GRACE_MS, ExportWriterSlots } from '../../../server/services/exports/writer-slots'
import { FakeCollection } from '../../helpers/fake-collection'
import type { JobDoc } from '../../../server/types/documents'

// Export writer slots (docs/data-model.md §6.9): a parquet export takes a slot per part without waiting; one that finds
// none holds its place in a queue and defers its job. A free slot goes to the waiters at the head of the queue, also
// when the export that just released it asks again, so the parts of different exports interleave; releasing a slot
// wakes the deferred job it is meant for, and a waiter that stops asking loses its place.

const jobs = new FakeCollection<JobDoc>('jobs')
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => ({ jobs: jobs.asCollection() }) }))

function slots(capacity = 1) {
  const clock = { now: 0 }
  const woken: string[] = []
  const value = new ExportWriterSlots(capacity, { now: () => clock.now, wake: async (jobId) => void woken.push(jobId) })
  return { value, clock, woken }
}

describe('ExportWriterSlots', () => {
  it('grants free slots at once while nobody waits', () => {
    const { value, woken } = slots(2)
    const a = value.tryAcquire('a', 'job-a')
    const b = value.tryAcquire('b', 'job-b')
    expect(a).toBeTypeOf('function')
    expect(b).toBeTypeOf('function')
    expect(value.inUse).toBe(2)
    expect(value.tryAcquire('c', 'job-c')).toBeNull()
    expect(value.waiting).toEqual(['c'])
    a!()
    a!()
    expect(value.inUse).toBe(1)
    expect(woken).toEqual(['job-c'])
  })

  it('hands the slot to the waiting export when the running one asks for its next part, and back again', () => {
    const { value, woken } = slots(1)
    let running = value.tryAcquire('big', 'job-big')!
    // a second export finds the slot taken and waits for it
    expect(value.tryAcquire('small', 'job-small')).toBeNull()
    // the big export finishes its part: the slot is meant for the waiter, whose job is woken
    running()
    expect(woken).toEqual(['job-small'])
    expect(value.tryAcquire('big', 'job-big')).toBeNull()
    expect(value.waiting).toEqual(['small', 'big'])
    // the woken export takes it; after its part the big export is next
    running = value.tryAcquire('small', 'job-small')!
    expect(running).toBeTypeOf('function')
    expect(value.waiting).toEqual(['big'])
    running()
    expect(woken).toEqual(['job-small', 'job-big'])
    expect(value.tryAcquire('small', 'job-small')).toBeNull()
    expect(value.tryAcquire('big', 'job-big')).toBeTypeOf('function')
    expect(value.waiting).toEqual(['small'])
  })

  it('keeps every export to its place in the queue, never letting a later one jump it', () => {
    const { value } = slots(1)
    const held = value.tryAcquire('a', 'job-a')!
    for (const id of ['b', 'c', 'd']) expect(value.tryAcquire(id, `job-${id}`)).toBeNull()
    held()
    expect(value.tryAcquire('e', 'job-e')).toBeNull()
    expect(value.tryAcquire('d', 'job-d')).toBeNull()
    expect(value.tryAcquire('c', 'job-c')).toBeNull()
    expect(value.tryAcquire('b', 'job-b')).toBeTypeOf('function')
    expect(value.waiting).toEqual(['c', 'd', 'e'])
  })

  it('serves as many waiters as slots are free', () => {
    const { value, woken } = slots(2)
    const first = value.tryAcquire('a', 'job-a')!
    const second = value.tryAcquire('b', 'job-b')!
    expect(value.tryAcquire('c', 'job-c')).toBeNull()
    expect(value.tryAcquire('d', 'job-d')).toBeNull()
    first()
    second()
    expect(woken).toEqual(['job-c', 'job-d'])
    // d is second in line and two slots are free
    expect(value.tryAcquire('d', 'job-d')).toBeTypeOf('function')
    expect(value.tryAcquire('a', 'job-a')).toBeNull()
    expect(value.tryAcquire('c', 'job-c')).toBeTypeOf('function')
  })

  it('drops a waiter that stopped asking or did not come after its wake', () => {
    const { value, clock } = slots(1)
    const held = value.tryAcquire('a', 'job-a')!
    expect(value.tryAcquire('gone', 'job-gone')).toBeNull()
    clock.now = EXPORT_WRITER_WAITER_TTL_MS - 1
    expect(value.tryAcquire('b', 'job-b')).toBeNull()
    expect(value.waiting).toEqual(['gone', 'b'])
    clock.now = EXPORT_WRITER_WAITER_TTL_MS
    expect(value.waiting).toEqual(['b'])

    // b is woken by the release but never asks again: after the grace the slot goes to whoever asks
    held()
    clock.now += EXPORT_WRITER_WAKE_GRACE_MS - 1
    expect(value.tryAcquire('c', 'job-c')).toBeNull()
    clock.now += 1
    expect(value.waiting).toEqual(['c'])
    expect(value.tryAcquire('c', 'job-c')).toBeTypeOf('function')
  })

  it('wakes a deferred export job by default: its notBefore becomes now', async () => {
    await jobs.deleteMany({})
    const later = new Date(Date.now() + 60_000)
    await jobs.insertOne({ _id: 'job-b', kind: 'export', state: 'queued', notBefore: later } as unknown as JobDoc)
    await jobs.insertOne({ _id: 'job-c', kind: 'export', state: 'running', notBefore: later } as unknown as JobDoc)
    const value = new ExportWriterSlots(1)
    const held = value.tryAcquire('a', 'job-a')!
    expect(value.tryAcquire('b', 'job-b')).toBeNull()
    held()
    await vi.waitFor(async () => expect((await jobs.findOne({ _id: 'job-b' }))!.notBefore.getTime()).toBeLessThanOrEqual(Date.now()))
    expect((await jobs.findOne({ _id: 'job-c' }))!.notBefore).toEqual(later)
  })

  it('refuses a capacity that is not a positive integer', () => {
    for (const capacity of [0, -1, 1.5]) expect(() => new ExportWriterSlots(capacity)).toThrow(/positive integer/)
  })
})

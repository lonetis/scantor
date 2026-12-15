import type { ChangeStreamDocument } from 'mongodb'
import { describe, expect, it } from 'vitest'
import { relevantChange, SCAN_FIELDS } from '../../../server/services/reconciler'

// The change-stream triggers of the scans reconciler (docs/nodes.md §12): a change of a field placement or topology
// depends on kicks a tick at once instead of waiting for the 10 s interval.

function update(updatedFields: Record<string, unknown>, removedFields: string[] = []): ChangeStreamDocument {
  return { operationType: 'update', updateDescription: { updatedFields, removedFields } } as unknown as ChangeStreamDocument
}

describe('relevantChange of scans', () => {
  it.each([
    ['a state change', update({ state: 'paused' })],
    ['a scale (settings)', update({ 'settings.workers': 4 })],
    ['a scheduling state change', update({ 'scheduling.state': 'done' })],
    ['new node allocations', update({ nodeAllocations: [{ nodeId: 'n1', workers: 2, maxWorkers: null }] })],
    ['a changed node allocation (element path)', update({ 'nodeAllocations.0.workers': 3 })],
    ['removed node allocations', update({}, ['nodeAllocations'])],
  ])('kicks placement on %s', (_name, event) => {
    expect(relevantChange(event, SCAN_FIELDS)).toBe(true)
  })

  it('ignores fields placement does not read', () => {
    expect(relevantChange(update({ 'stats.succeeded': 10, updatedAt: new Date() }), SCAN_FIELDS)).toBe(false)
    expect(relevantChange(update({ name: 'renamed' }), SCAN_FIELDS)).toBe(false)
  })
})

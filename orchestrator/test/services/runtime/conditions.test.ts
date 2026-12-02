import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearScanCondition, MAX_CONDITIONS, raiseConditionPipeline, raiseScanCondition } from '../../../server/services/runtime/conditions'
import { T0 } from '../nodes/helpers'

// Scan conditions raised from node and runtime reports (docs/data-model.md §4.5.4): one atomic pipeline update that
// replaces the entry of its type (keeping `since`), caps the list at 16 and never evaluates report texts. The events
// take the creator and the space from the scan the update returns, so they follow the scan's current space.

const scans = vi.hoisted(() => ({ findOneAndUpdate: vi.fn() }))
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => ({ scans }) }))
const events = vi.hoisted(() => ({ recordEvent: vi.fn(async () => undefined) }))
vi.mock('../../../server/services/nodes/events', () => events)

beforeEach(() => vi.clearAllMocks())

describe('raiseConditionPipeline', () => {
  it('replaces the entry of the type, keeps since and caps the list', () => {
    const [stage] = raiseConditionPipeline(
      { type: 'crashLoop', severity: 'error', reason: 'exitCode', message: '$fieldPath looking text', details: { logTail: '$$ROOT' } },
      T0,
    )
    const set = (stage as { $set: Record<string, unknown> }).$set
    expect(set.updatedAt).toEqual(T0)
    const conditions = set.conditions as { $let: { vars: Record<string, unknown>; in: { $slice: [Record<string, unknown>, number] } } }
    expect(conditions.$let.in.$slice[1]).toBe(-MAX_CONDITIONS)
    const entry = (conditions.$let.in.$slice[0] as { $concatArrays: [unknown, [Record<string, unknown>]] }).$concatArrays[1][0]!
    expect(entry).toEqual({
      type: 'crashLoop',
      severity: 'error',
      reason: { $literal: 'exitCode' },
      message: { $literal: '$fieldPath looking text' },
      since: { $ifNull: ['$$existing.since', T0] },
      updatedAt: T0,
      details: { $literal: { logTail: '$$ROOT' } },
    })
  })

  it('omits details when there are none', () => {
    const [stage] = raiseConditionPipeline({ type: 'imagePullFailed', severity: 'error', reason: 'imagePullFailed', message: 'm' }, T0)
    expect(JSON.stringify(stage)).not.toContain('details')
  })
})

describe('condition events', () => {
  const subject = { userId: 'user-a', spaceId: 'group-a', groupId: 'group-a' }

  it('records scan.conditionRaised with the scan’s creator and space when the type was not active', async () => {
    scans.findOneAndUpdate.mockResolvedValueOnce({ conditions: [], ...subject })
    expect(await raiseScanCondition('s-1', { type: 'crashLoop', severity: 'error', reason: 'exitCode', message: 'm' }, T0)).toBe(true)
    expect(scans.findOneAndUpdate.mock.calls[0]![2]).toMatchObject({ projection: { conditions: 1, userId: 1, spaceId: 1, groupId: 1 } })
    expect(events.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'scan.conditionRaised', scanId: 's-1', ...subject }))
  })

  it('records scan.conditionCleared with the scan’s creator and space, and nothing when no entry matched', async () => {
    scans.findOneAndUpdate.mockResolvedValueOnce(subject)
    expect(await clearScanCondition('s-1', 'imagePullFailed', {}, T0)).toBe(true)
    expect(events.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'scan.conditionCleared', scanId: 's-1', ...subject }))
    scans.findOneAndUpdate.mockResolvedValueOnce(null)
    expect(await clearScanCondition('s-1', 'imagePullFailed', {}, T0)).toBe(false)
    expect(events.recordEvent).toHaveBeenCalledTimes(1)
  })
})

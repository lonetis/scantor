import { describe, expect, it } from 'vitest'
import type { NodeInfo, ScantorNode } from '../../shared/types/nodes'
import { PENDING_REASONS } from '../../shared/utils/enums'
import {
  BUILTIN_NODE_TOKEN_HINT,
  NODE_CLOCK_SKEW_MS,
  PENDING_REASON_LABELS,
  nodeActionItems,
  nodeCapacity,
  nodeWarnings,
  pendingReasonLabel,
  type NodeAction,
} from '../../app/utils/nodes'

// Shared node helpers of the nodes table, the node canvas and the overview (docs/ui.md §5.15).

function withInfo(info: Partial<NodeInfo> | null, maxWorkers: number | null = null): Pick<ScantorNode, 'info' | 'maxWorkers'> {
  return { info: info as NodeInfo | null, maxWorkers }
}

describe('nodeCapacity', () => {
  it('is the smaller of the reported max workers and the admin worker limit', () => {
    expect(nodeCapacity(withInfo({ maxWorkers: 8 }))).toBe(8)
    expect(nodeCapacity(withInfo({ maxWorkers: 8 }, 3))).toBe(3)
    expect(nodeCapacity(withInfo({ maxWorkers: 2 }, 3))).toBe(2)
  })

  it('falls back to the admin worker limit before the daemon reported', () => {
    expect(nodeCapacity(withInfo(null, 4))).toBe(4)
    expect(nodeCapacity(withInfo(null))).toBeNull()
  })
})

describe('nodeWarnings', () => {
  it('lists egress, isolation, clock, resolver and opt-out problems', () => {
    const warnings = nodeWarnings(
      withInfo({
        egressDenyApplied: false,
        networkIsolated: false,
        clockOffsetMs: -(NODE_CLOCK_SKEW_MS + 1000),
        resolver: { state: 'failed', error: 'bindInUse' } as NodeInfo['resolver'],
        optOut: { state: 'failed', error: null } as NodeInfo['optOut'],
      }),
    )
    expect(warnings).toEqual([
      'Egress deny list not applied',
      'Network not isolated',
      'Clock off by 3.0s',
      "Node resolver failed: another process holds port 53 on the worker network's gateway",
      'Opt-out list not applied',
    ])
  })

  it('has none for a healthy node or one that has not reported', () => {
    expect(nodeWarnings(withInfo({ egressDenyApplied: true, networkIsolated: true, clockOffsetMs: NODE_CLOCK_SKEW_MS }))).toEqual([])
    expect(nodeWarnings(withInfo(null))).toEqual([])
  })
})

describe('pending reasons', () => {
  it('labels every reason placement knows', () => {
    for (const reason of PENDING_REASONS) expect(PENDING_REASON_LABELS[reason], reason).toMatch(/^[A-Z]/)
    expect(pendingReasonLabel('scanNodeLimit')).toBe("Every matching node holds the scan's node limit")
  })

  it('shows an unknown reason as plain text', () => {
    expect(pendingReasonLabel('futureReason\u001b[1m')).toBe('futureReason')
    expect(pendingReasonLabel('toString')).toBe('toString')
  })
})

describe('nodeActionItems', () => {
  type Item = { label?: string; type?: string; disabled?: boolean; onSelect?: () => void }
  const flat = (items: unknown[][]) => items.flat() as Item[]
  const labels = (items: unknown[][]) => flat(items).map((item) => item.label)
  const disabled = (items: unknown[][]) =>
    flat(items)
      .filter((item) => item.disabled)
      .map((item) => item.label)

  it('offers edit, the join command, the token actions and delete, and reports the chosen action', () => {
    const chosen: NodeAction[] = []
    const items = nodeActionItems({ builtIn: false, state: 'online' }, (action) => chosen.push(action))
    expect(labels(items)).toEqual(['Edit', 'Show join command', 'Rotate token', 'Revoke token', 'Delete'])
    expect(disabled(items)).toEqual([])
    for (const item of flat(items)) item.onSelect?.()
    expect(chosen).toEqual(['edit', 'join', 'rotate', 'revoke', 'delete'])
  })

  it('leaves Edit out where the node has a button of its own', () => {
    expect(labels(nodeActionItems({ builtIn: false, state: 'online' }, () => {}, { edit: false }))).toEqual([
      'Show join command',
      'Rotate token',
      'Revoke token',
      'Delete',
    ])
  })

  it("disables the built-in node's token actions and delete, and says why above them", () => {
    const items = nodeActionItems({ builtIn: true, state: 'online' }, () => {})
    expect(disabled(items)).toEqual(['Rotate token', 'Revoke token', 'Delete'])
    expect(flat(items).find((item) => item.type === 'label')?.label).toBe(BUILTIN_NODE_TOKEN_HINT)
  })

  it('disables revoking a revoked token only', () => {
    expect(disabled(nodeActionItems({ builtIn: false, state: 'revoked' }, () => {}))).toEqual(['Revoke token'])
  })
})

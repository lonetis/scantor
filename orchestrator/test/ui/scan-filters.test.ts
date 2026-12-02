import { describe, expect, it } from 'vitest'
import { initialScanFilters } from '../../app/composables/useScans'

// The scans list (docs/ui.md §5.11): `?task=`, `?state=` and `?group=` preselect the filters, so the taskInUse toast's
// "Show active scans" (/scans?task=<id>&state=creating,running,paused) lists the active scans of that task and a group
// badge (/scans?group=<id>) the group's scans; otherwise the remembered filters apply (§14).

const TASK = '7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c'
const GROUP = '0b9d4c3e-1a2f-4e5d-8c7b-6a5f4e3d2c1b'

describe('initialScanFilters', () => {
  it('uses the remembered filters without a query', () => {
    expect(initialScanFilters({}, { state: ['completed'], task: 'other', group: GROUP })).toEqual({ state: ['completed'], task: 'other', group: GROUP })
    expect(initialScanFilters({}, {})).toEqual({ state: [], task: null, group: 'all' })
  })

  it('lets ?task=, ?state= and ?group= win over the remembered filters', () => {
    expect(initialScanFilters({ task: TASK, state: 'creating,running,paused', group: 'personal' }, { state: ['completed'], task: 'other', group: GROUP })).toEqual({
      state: ['creating', 'running', 'paused'],
      task: TASK,
      group: 'personal',
    })
    expect(initialScanFilters({ group: GROUP }, { group: 'mine' }).group).toBe(GROUP)
  })

  it('keeps the remembered states and group when only ?task= is given', () => {
    expect(initialScanFilters({ task: TASK }, { state: ['failed'], group: 'personal' })).toEqual({ state: ['failed'], task: TASK, group: 'personal' })
  })

  it('reads repeated keys, drops unknown states and ignores empty values', () => {
    expect(initialScanFilters({ task: [TASK, 'second'], state: ['paused', 'bogus,running', null] }, {})).toEqual({ state: ['running', 'paused'], task: TASK, group: 'all' })
    expect(initialScanFilters({ task: '', state: '', group: '' }, { task: 'kept', state: ['completed'], group: 'mine' })).toEqual({ state: [], task: 'kept', group: 'mine' })
  })

  it('sanitizes remembered values and turns the former "Only mine" switch into the mine filter', () => {
    expect(initialScanFilters({}, { state: ['running', 'nope'] as never, task: 3 as never, group: 5 as never })).toEqual({ state: ['running'], task: null, group: 'all' })
    expect(initialScanFilters({}, { onlyMine: true }).group).toBe('mine')
    expect(initialScanFilters({}, { onlyMine: 'yes' }).group).toBe('all')
  })
})

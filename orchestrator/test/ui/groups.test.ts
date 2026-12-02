import type { Ref } from 'vue'
import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../app/utils/errors'
import {
  GROUP_FILTER_ALL,
  GROUP_FILTER_MINE,
  GROUP_FILTER_PERSONAL,
  defaultScanGroup,
  editorLink,
  foreignPersonalOwner,
  groupDeleteAction,
  groupFilterQuery,
  groupInUse,
  groupListLink,
  groupSearchQuery,
  groupUsageText,
  linkedGroupChoice,
  inSpace,
  isCurrentSpace,
  moveErrorMessage,
  moveNotice,
  movePath,
  parseGroupFilter,
  qualifiedLabel,
  referenceQuery,
  referenceSpaceText,
  resumeGroupDeletionConfirm,
  sanitizeGroupFilter,
  scanStartProblem,
  spaceLabel,
  spaceQuery,
} from '../../app/utils/groups'

// Groups in the UI (docs/ui.md §5, §5.25): the group filter of the lists, the space of pickers, qualified labels, the
// new-scan default, the move dialog's texts, and the singleton group list (useGroups).

const ME = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const TEAM_A = { id: '0b9d4c3e-1a2f-4e5d-8c7b-6a5f4e3d2c1b', name: 'team-a' }
const TEAM_B = { id: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f', name: 'team-b' }
const GROUPS = [TEAM_A, TEAM_B]

describe('group filter of the lists', () => {
  it('maps every filter value to exactly one space selector', () => {
    expect(groupFilterQuery(GROUP_FILTER_ALL, ME)).toEqual({})
    expect(groupFilterQuery(GROUP_FILTER_PERSONAL, ME)).toEqual({ userId: ME })
    expect(groupFilterQuery(GROUP_FILTER_MINE, ME)).toEqual({ mine: true })
    expect(groupFilterQuery(TEAM_A.id, ME)).toEqual({ group: TEAM_A.id })
    // Without a known caller, "personal" cannot name a space and lists everything accessible.
    expect(groupFilterQuery(GROUP_FILTER_PERSONAL, null)).toEqual({})
  })

  it('reads ?group= links: keywords, ids and known group names', () => {
    expect(parseGroupFilter('personal', GROUPS)).toBe(GROUP_FILTER_PERSONAL)
    expect(parseGroupFilter(['mine', 'all'], GROUPS)).toBe(GROUP_FILTER_MINE)
    expect(parseGroupFilter(TEAM_A.id.toUpperCase(), GROUPS)).toBe(TEAM_A.id)
    expect(parseGroupFilter('team-b', GROUPS)).toBe(TEAM_B.id)
    expect(parseGroupFilter('team-c', GROUPS)).toBeNull()
    expect(parseGroupFilter('Not A Name', GROUPS)).toBeNull()
    expect(parseGroupFilter('', GROUPS)).toBeNull()
    expect(parseGroupFilter(undefined, GROUPS)).toBeNull()
  })

  it('falls back to all spaces for a group the caller left and for "Only mine" of a non-admin', () => {
    expect(sanitizeGroupFilter(TEAM_A.id, { groups: GROUPS, isAdmin: false })).toBe(TEAM_A.id)
    expect(sanitizeGroupFilter(OTHER, { groups: GROUPS, isAdmin: false })).toBe(GROUP_FILTER_ALL)
    expect(sanitizeGroupFilter(GROUP_FILTER_MINE, { groups: [], isAdmin: true })).toBe(GROUP_FILTER_MINE)
    expect(sanitizeGroupFilter(GROUP_FILTER_MINE, { groups: GROUPS, isAdmin: false })).toBe(GROUP_FILTER_ALL)
    expect(sanitizeGroupFilter(GROUP_FILTER_PERSONAL, { groups: [], isAdmin: false })).toBe(GROUP_FILTER_PERSONAL)
    expect(sanitizeGroupFilter(42, { groups: GROUPS, isAdmin: true })).toBe(GROUP_FILTER_ALL)
  })

  it('preselects the group of a create form from its link, else the personal space', () => {
    expect(linkedGroupChoice(TEAM_A.id, GROUPS, true)).toBe(TEAM_A.id)
    expect(linkedGroupChoice('team-b', GROUPS, true)).toBe(TEAM_B.id)
    expect(linkedGroupChoice(['team-b'], GROUPS, true)).toBe(TEAM_B.id)
    expect(linkedGroupChoice('personal', GROUPS, true)).toBeNull()
    expect(linkedGroupChoice('mine', GROUPS, true)).toBeNull()
    expect(linkedGroupChoice(undefined, GROUPS, true)).toBeNull()
    // A group the caller cannot bind to (left, deleted, never a member) is the personal space once the groups are known.
    expect(linkedGroupChoice(OTHER, GROUPS, true)).toBeNull()
    expect(linkedGroupChoice('team-c', GROUPS, true)).toBeNull()
  })

  it('keeps a link pending while the groups are not loaded: an id as is, a name unresolved', () => {
    expect(linkedGroupChoice(TEAM_A.id, [], false)).toBe(TEAM_A.id)
    expect(linkedGroupChoice('team-b', [], false)).toBeUndefined()
    expect(linkedGroupChoice('personal', [], false)).toBeNull()
    expect(linkedGroupChoice('Not A Name', [], false)).toBeNull()
    expect(linkedGroupChoice(undefined, [], false)).toBeNull()
  })

  it('links a badge to the list of its kind filtered to the space', () => {
    expect(groupListLink('tasks', TEAM_A.id)).toBe(`/tasks?group=${TEAM_A.id}`)
    expect(groupListLink('credentials', TEAM_A.id)).toBe(`/account/credentials?group=${TEAM_A.id}`)
    expect(groupListLink('scans', null)).toBe('/scans?group=personal')
  })
})

describe('spaces of pickers and labels', () => {
  it('lists one space by its group, or a personal space by its owner (never the creator)', () => {
    expect(spaceQuery({ groupId: TEAM_A.id, ownerId: null })).toEqual({ group: TEAM_A.id })
    expect(spaceQuery({ groupId: null, ownerId: OTHER })).toEqual({ userId: OTHER })
    expect(spaceQuery({ groupId: null, ownerId: null })).toEqual({})
  })

  it('tells whether a resource lives in a space', () => {
    expect(inSpace({ groupId: TEAM_A.id, ownerId: null }, { groupId: TEAM_A.id, ownerId: null })).toBe(true)
    expect(inSpace({ groupId: TEAM_B.id, ownerId: null }, { groupId: TEAM_A.id, ownerId: null })).toBe(false)
    expect(inSpace({ groupId: null, ownerId: ME }, { groupId: null, ownerId: ME })).toBe(true)
    expect(inSpace({ groupId: null, ownerId: OTHER }, { groupId: null, ownerId: ME })).toBe(false)
    expect(inSpace({ groupId: TEAM_A.id, ownerId: null }, { groupId: null, ownerId: ME })).toBe(false)
  })

  it('qualifies the names of group resources', () => {
    expect(qualifiedLabel({ name: 'echo', group: TEAM_A })).toBe('team-a/echo')
    expect(qualifiedLabel({ name: 'echo', group: null })).toBe('echo')
    expect(qualifiedLabel({ name: 'echo' })).toBe('echo')
  })

  it('opens editor folders of groups with the group name', () => {
    expect(editorLink('task', { name: 'echo', group: TEAM_A })).toBe('/editor?task=echo&group=team-a')
    expect(editorLink('script', { name: 'csp-report', group: null })).toBe('/editor?script=csp-report')
  })

  it('names the target of a create or move', () => {
    expect(spaceLabel(TEAM_B.id, GROUPS)).toBe('team-b')
    expect(spaceLabel(null, GROUPS)).toBe('your personal space')
    expect(spaceLabel(OTHER, GROUPS)).toBe('the group')
  })

  it('tells another user’s personal space apart from groups and the caller’s own space', () => {
    expect(foreignPersonalOwner({ groupId: null, ownerId: OTHER }, ME)).toBe(OTHER)
    expect(foreignPersonalOwner({ groupId: null, ownerId: ME }, ME)).toBeNull()
    expect(foreignPersonalOwner({ groupId: TEAM_A.id, ownerId: null }, ME)).toBeNull()
    expect(foreignPersonalOwner(null, ME)).toBeNull()
    // without a known caller nothing is foreign: the server decides
    expect(foreignPersonalOwner({ groupId: null, ownerId: OTHER }, null)).toBeNull()
  })
})

describe('reference pickers', () => {
  it('list the uploads and credentials the server accepts for the resource: its group, or its owner’s personal space', () => {
    expect(referenceQuery({ groupId: TEAM_A.id, ownerId: null }, ME)).toEqual({ group: TEAM_A.id })
    expect(referenceQuery({ groupId: null, ownerId: ME }, ME)).toEqual({})
    expect(referenceQuery(null, ME)).toEqual({})
    // an admin's test run or pull of another user's personal task lists that user's references, not the admin's own
    expect(referenceQuery({ groupId: null, ownerId: OTHER }, ME)).toEqual({ userId: OTHER })
  })

  it('name the space the references come from', () => {
    expect(referenceSpaceText({ groupId: TEAM_A.id, ownerId: null }, ME)).toBe('this group')
    expect(referenceSpaceText({ groupId: null, ownerId: ME }, ME)).toBe('your personal space')
    expect(referenceSpaceText(null, ME)).toBe('your personal space')
    expect(referenceSpaceText({ groupId: null, ownerId: OTHER }, ME)).toBe('the owner’s personal space')
  })
})

describe('new scan group', () => {
  it("defaults to the revision's group, else the caller's personal space", () => {
    expect(defaultScanGroup({ groupId: TEAM_A.id, ownerId: null })).toBe(TEAM_A.id)
    expect(defaultScanGroup({ groupId: null, ownerId: ME })).toBeNull()
  })

  it("refuses a revision of another user's personal task, which startScan answers with 404 also for admins", () => {
    expect(scanStartProblem({ groupId: null, ownerId: OTHER }, ME)).toMatch(/another user’s personal space/)
    expect(scanStartProblem({ groupId: null, ownerId: ME }, ME)).toBeNull()
    expect(scanStartProblem({ groupId: TEAM_A.id, ownerId: null }, ME)).toBeNull()
    expect(scanStartProblem({ groupId: null, ownerId: OTHER }, undefined)).toBeNull()
  })
})

describe('move', () => {
  it('posts to the move route of the kind, by id', () => {
    expect(movePath('task', 'a')).toBe('/api/tasks/a/move')
    expect(movePath('script', 'b')).toBe('/api/scripts/b/move')
    expect(movePath('scan', 'c')).toBe('/api/scans/c/move')
    expect(movePath('credential', 'd')).toBe('/api/credentials/d/move')
  })

  it('knows when the target is the current space', () => {
    expect(isCurrentSpace({ groupId: TEAM_A.id, ownerId: null }, TEAM_A.id, ME)).toBe(true)
    expect(isCurrentSpace({ groupId: TEAM_A.id, ownerId: null }, null, ME)).toBe(false)
    expect(isCurrentSpace({ groupId: null, ownerId: ME }, null, ME)).toBe(true)
    // An admin moving another user's personal resource into the admin's own personal space moves it.
    expect(isCurrentSpace({ groupId: null, ownerId: OTHER }, null, ME)).toBe(false)
  })

  it('explains each kind and words the errors', () => {
    expect(moveNotice('scan')).toContain('analyses, workers, exports')
    expect(moveNotice('task')).toContain('Scans of the task keep their space')
    expect(moveNotice('credential')).toContain('refused while a task of another space uses it')
    const exists = new ApiError({ status: 409, code: 'alreadyExists', message: 'a task named echo already exists' })
    expect(moveErrorMessage('task', 'echo', 'team-a', exists)).toMatch(/^A task named echo already exists in team-a\./)
    const missing = new ApiError({ status: 404, code: 'notFound', message: 'group not found' })
    expect(moveErrorMessage('scan', 'x', 'team-a', missing)).toContain('lost access')
    const busy = new ApiError({ status: 409, code: 'invalidState', message: 'a script run reads the scan' })
    expect(moveErrorMessage('scan', 'x', 'team-a', busy)).toBe('a script run reads the scan')
  })
})

describe('group administration helpers', () => {
  it('keeps the search to a group name prefix', () => {
    expect(groupSearchQuery('  Team_A ')).toBe('teama')
    expect(groupSearchQuery('team-a')).toBe('team-a')
    expect(groupSearchQuery('  ')).toBeNull()
    expect(groupSearchQuery('x'.repeat(80))).toHaveLength(64)
  })

  it('summarises the resources a group holds (also the details of 409 groupInUse)', () => {
    expect(groupUsageText({ tasks: 2, scripts: 0, scans: 1, uploads: 0, credentials: 3 })).toBe('2 tasks, 1 scan, 3 credentials')
    expect(groupUsageText({ tasks: 0, scripts: 0, scans: 0, uploads: 0, credentials: 0 })).toBeNull()
    expect(groupUsageText(null)).toBeNull()
    expect(groupInUse({ tasks: 0, scripts: 0, scans: 0, uploads: 1, credentials: 0 })).toBe(true)
    expect(groupInUse(undefined)).toBe(false)
  })

  it('offers "Resume deletion" for a group marked for deletion, also while it holds resources', () => {
    const holding = { tasks: 1, scripts: 0, scans: 0, uploads: 0, credentials: 0 }
    // the server answers with the running job, resumes a deletion that stopped before its job, or clears the mark (409)
    expect(groupDeleteAction({ deleting: true, usage: holding })).toEqual({ label: 'Resume deletion', resume: true, disabled: false })
    expect(groupDeleteAction({ deleting: true })).toEqual({ label: 'Resume deletion', resume: true, disabled: false })
    expect(groupDeleteAction({ deleting: false, usage: holding })).toEqual({ label: 'Delete group', resume: false, disabled: true })
    // the list does not know the usage: the server decides
    expect(groupDeleteAction({ deleting: false })).toEqual({ label: 'Delete group', resume: false, disabled: false })
    const confirm = resumeGroupDeletionConfirm('team-a')
    expect(confirm).toMatchObject({ title: 'Resume deleting group team-a', confirmLabel: 'Resume deletion' })
    expect(confirm).not.toHaveProperty('typeToConfirm')
  })
})

describe('useGroups', () => {
  type Summary = { id: string; name: string; deleting: boolean; memberCount: number }
  let pages: Record<string, { items: Summary[]; nextCursor: string | null }>
  let requests: { cursor: string | null; background: boolean | undefined }[]
  let failure: ApiError | null

  beforeEach(() => {
    vi.resetModules()
    requests = []
    failure = null
    pages = {
      first: {
        items: [
          { ...TEAM_A, deleting: false, memberCount: 2 },
          { id: 'gone', name: 'gone', deleting: true, memberCount: 0 },
        ],
        nextCursor: 'c1',
      },
      c1: { items: [{ ...TEAM_B, deleting: false, memberCount: 5 }], nextCursor: null },
    }
    vi.stubGlobal('apiQuery', (query: Record<string, unknown>) => query)
    vi.stubGlobal('toApiError', (cause: unknown) => cause)
    vi.stubGlobal('usePoll', () => ({ running: ref(false), refresh: async () => {} }))
    vi.stubGlobal('useApi', () => async (path: string, options: { query?: { cursor?: string | null }; background?: boolean } = {}) => {
      expect(path).toBe('/api/groups')
      if (failure) throw failure
      const cursor = options.query?.cursor ?? null
      requests.push({ cursor, background: options.background })
      return pages[cursor ?? 'first']
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function load() {
    const { useGroups } = await import('../../app/composables/useGroups')
    return { useGroups, groups: effectScope().run(() => useGroups())! }
  }

  it('reads every page once, hides groups being deleted and resolves names', async () => {
    const { groups } = await load()
    await vi.waitFor(() => expect(groups.loaded.value).toBe(true))
    expect(requests.map((request) => request.cursor)).toEqual([null, 'c1'])
    expect(requests.every((request) => request.background === true)).toBe(true)
    expect(groups.groups.value.map((group) => group.name)).toEqual(['team-a', 'team-b'])
    expect(groups.nameOf(TEAM_B.id)).toBe('team-b')
    expect(groups.nameOf('gone')).toBeNull()
    expect(groups.byId(null)).toBeNull()
  })

  it('shares one list between callers and re-reads it on refresh', async () => {
    const { useGroups, groups } = await load()
    await vi.waitFor(() => expect(groups.loaded.value).toBe(true))
    const second = effectScope().run(() => useGroups())!
    expect(requests).toHaveLength(2)
    expect(second.groups.value).toHaveLength(2)
    pages.first = { items: [{ ...TEAM_A, deleting: false, memberCount: 3 }], nextCursor: null }
    await second.refresh()
    expect(requests.at(-1)).toEqual({ cursor: null, background: false })
    expect(groups.groups.value.map((group) => group.memberCount)).toEqual([3])
  })

  it('keeps the last list and reports the error when a read fails', async () => {
    const { groups } = await load()
    await vi.waitFor(() => expect(groups.loaded.value).toBe(true))
    failure = new ApiError({ status: 503, code: 'unavailable', message: 'down' })
    await expect(groups.refresh()).rejects.toBe(failure)
    expect(groups.error.value).toBe(failure)
    expect(groups.groups.value).toHaveLength(2)
  })
})

describe('useLinkedGroupChoice', () => {
  let groups: Ref<{ id: string; name: string }[]>
  let loaded: Ref<boolean>

  beforeEach(() => {
    vi.resetModules()
    groups = ref<{ id: string; name: string }[]>([])
    loaded = ref(false)
    vi.stubGlobal('useGroups', () => ({ groups, loaded }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function choiceOf(link: unknown) {
    const { useLinkedGroupChoice } = await import('../../app/composables/useLinkedGroupChoice')
    return effectScope().run(() => useLinkedGroupChoice(link))!
  }

  async function loadGroups(): Promise<void> {
    groups.value = GROUPS
    loaded.value = true
    await nextTick()
  }

  it('resolves a group name once the groups are loaded (a cold load renders before them)', async () => {
    const choice = await choiceOf('team-b')
    expect(choice.value).toBeNull()
    await loadGroups()
    expect(choice.value).toBe(TEAM_B.id)
  })

  it('drops a linked id the caller cannot bind to once the groups are loaded', async () => {
    const choice = await choiceOf(OTHER)
    expect(choice.value).toBe(OTHER)
    await loadGroups()
    expect(choice.value).toBeNull()
  })

  it('never overrides a space the user chose before the groups were loaded', async () => {
    const choice = await choiceOf('team-b')
    choice.value = TEAM_A.id
    choice.value = null
    await loadGroups()
    expect(choice.value).toBeNull()
  })

  it('resolves at once when the groups are already loaded', async () => {
    groups.value = GROUPS
    loaded.value = true
    expect((await choiceOf('team-a')).value).toBe(TEAM_A.id)
    expect((await choiceOf(undefined)).value).toBeNull()
  })
})

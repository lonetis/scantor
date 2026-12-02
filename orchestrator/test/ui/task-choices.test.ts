import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TASK_SEARCH_DEBOUNCE_MS, taskChoiceLabel, useTaskChoices } from '../../app/composables/useTasks'

// The task choices of the new-scan picker and the scans list's task filter (docs/ui.md §5.11, §5.12): a server search
// over every task, not one page filtered in the browser, with the chosen task always among the items. Names repeat
// across spaces, so group tasks are labelled <group>/<name> and resolved by a listTasks query, never with the
// qualified name in a path (its `/` would travel as %2F).

interface Request {
  path: string
  q: string | null
  group: string | null
}

const TEAM = { id: '0b9d4c3e-1a2f-4e5d-8c7b-6a5f4e3d2c1b', name: 'team-a' }
const task = (id: string, group: typeof TEAM | null = null) => ({ id, name: `task-${id}`, group, groupId: group?.id ?? null })
let requests: Request[]

beforeEach(() => {
  vi.useFakeTimers()
  requests = []
  vi.stubGlobal('apiQuery', (query: Record<string, unknown>) => query)
  vi.stubGlobal('useApi', () => async (path: string, options: { query?: { q?: string | null; group?: string } } = {}) => {
    requests.push({ path, q: options.query?.q ?? null, group: options.query?.group ?? null })
    if (path !== '/api/tasks') return task(decodeURIComponent(path.slice('/api/tasks/'.length)))
    if (options.query?.group === 'team-a')
      return {
        items: [
          { ...task('shared', TEAM), name: 'echo' },
          { ...task('other', TEAM), name: 'echo-2' },
        ],
        nextCursor: null,
      }
    return { items: options.query?.q ? [task(`match-${options.query.q}`)] : [task('newest'), task('older')], nextCursor: null }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(TASK_SEARCH_DEBOUNCE_MS + 1)
}

function setup() {
  const scope = effectScope()
  const choices = scope.run(() => useTaskChoices())!
  return { choices, ids: () => choices.tasks.value.map((item) => item.id) }
}

describe('useTaskChoices', () => {
  it('asks the server for the typed text instead of filtering one page', async () => {
    const { choices, ids } = setup()
    await choices.load()
    expect(ids()).toEqual(['newest', 'older'])
    choices.search.value = '  old-task  '
    await settle()
    expect(requests.at(-1)).toEqual({ path: '/api/tasks', q: 'old-task', group: null })
    expect(ids()).toEqual(['match-old-task'])
  })

  it('keeps the chosen task among the items while the search shows others', async () => {
    const { choices, ids } = setup()
    await choices.load()
    choices.choose('older')
    choices.search.value = 'x'
    await settle()
    expect(ids()).toEqual(['older', 'match-x'])
    choices.choose(null)
    expect(ids()).toEqual(['match-x'])
  })

  it('loads a preselected task by id or name, also one beyond the first page', async () => {
    const { choices, ids } = setup()
    await choices.load()
    const resolved = await choices.resolve('ancient')
    expect(resolved.id).toBe('ancient')
    expect(requests.at(-1)).toEqual({ path: '/api/tasks/ancient', q: null, group: null })
    expect(ids()).toEqual(['ancient', 'newest', 'older'])
  })

  it('resolves a qualified name with listTasks?group=&q= and an exact name match, never with %2F in a path', async () => {
    const { choices } = setup()
    const resolved = await choices.resolve('team-a/echo')
    expect(resolved.id).toBe('shared')
    expect(requests.at(-1)).toEqual({ path: '/api/tasks', q: 'echo', group: 'team-a' })
    expect(requests.every((request) => !request.path.includes('%2F') && !request.path.slice('/api/tasks'.length).includes('/'))).toBe(true)
  })

  it('answers notFound for a qualified name without an exact match and for a malformed reference', async () => {
    const { choices } = setup()
    await expect(choices.resolve('team-a/ech')).rejects.toMatchObject({ code: 'notFound' })
    const before = requests.length
    await expect(choices.resolve('Team A/echo')).rejects.toMatchObject({ code: 'notFound' })
    expect(requests).toHaveLength(before)
  })

  it('labels group tasks with their qualified name', () => {
    expect(taskChoiceLabel({ name: 'echo', group: TEAM })).toBe('team-a/echo')
    expect(taskChoiceLabel({ name: 'echo', group: null })).toBe('echo')
  })
})

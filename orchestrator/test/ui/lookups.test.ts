import { computed, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiError as ApiErrorClass } from '../../app/utils/errors'

// Lookups the tables make while they render (docs/ui.md §5.5, §5.11, §5.13): the creator labels (useUserLabels) and
// whether a scan's task can be opened (useTaskAccess). Both are shared by the tab, retry a failed lookup after a short
// delay and repeat an answer after a while, so a member who joins later or a task that moves is picked up.

const ME = '11111111-1111-4111-8111-111111111111'
const ALICE = '22222222-2222-4222-8222-222222222222'
const BOB = '33333333-3333-4333-8333-333333333333'
const TEAM_A = '0b9d4c3e-1a2f-4e5d-8c7b-6a5f4e3d2c1b'
const TASK = '44444444-4444-4444-8444-444444444444'

type Answer = () => unknown

let ApiError: typeof ApiErrorClass

let answers: Map<string, Answer>
let requests: string[]
const admin = ref(false)

beforeEach(async () => {
  vi.resetModules()
  // The composables throw and recognise the ApiError of the module graph they were imported with.
  ApiError = (await import('../../app/utils/errors')).ApiError
  vi.useFakeTimers()
  answers = new Map()
  requests = []
  admin.value = false
  vi.stubGlobal('useAuth', () => ({ user: ref({ id: ME }), isAdmin: computed(() => admin.value) }))
  vi.stubGlobal('useApi', () => async (path: string) => {
    requests.push(path)
    const answer = answers.get(path)
    if (!answer) throw new ApiError({ status: 404, code: 'notFound', message: 'not found' })
    return answer()
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Lets the queued lookups and their requests finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const unavailable = () => {
  throw new ApiError({ status: 503, code: 'unavailable', message: 'down' })
}

describe('useUserLabels', () => {
  async function labels() {
    const { useUserLabels, USER_LABEL_RETRY_MS, USER_LABEL_STALE_MS } = await import('../../app/composables/useUserLabels')
    return { users: useUserLabels(), USER_LABEL_RETRY_MS, USER_LABEL_STALE_MS }
  }

  const groupPath = `/api/groups/${TEAM_A}`

  it('names the caller "you" and members by the group member list, one request per group', async () => {
    const { users } = await labels()
    answers.set(groupPath, () => ({ members: [{ id: ALICE, name: 'Alice' }] }))
    expect(users.label(ME, TEAM_A)).toBe('you')
    expect(users.label(ALICE, TEAM_A)).toBe('22222222')
    expect(users.label(ALICE, TEAM_A)).toBe('22222222')
    await settle()
    expect(users.label(ALICE, TEAM_A)).toBe('Alice')
    expect(requests).toEqual([groupPath])
  })

  it('retries a failed lookup after a short delay instead of keeping the short id forever', async () => {
    const { users, USER_LABEL_RETRY_MS } = await labels()
    answers.set(groupPath, unavailable)
    users.label(ALICE, TEAM_A)
    await settle()
    expect(requests).toHaveLength(1)
    users.label(ALICE, TEAM_A)
    await settle()
    expect(requests).toHaveLength(1)

    answers.set(groupPath, () => ({ members: [{ id: ALICE, name: 'Alice' }] }))
    vi.advanceTimersByTime(USER_LABEL_RETRY_MS)
    users.label(ALICE, TEAM_A)
    await settle()
    expect(requests).toHaveLength(2)
    expect(users.label(ALICE, TEAM_A)).toBe('Alice')
  })

  it('looks a group up again for a member who joined after the last lookup, after a while or on refresh', async () => {
    const { users, USER_LABEL_STALE_MS } = await labels()
    answers.set(groupPath, () => ({ members: [{ id: ALICE, name: 'Alice' }] }))
    users.label(ALICE, TEAM_A)
    await settle()
    answers.set(groupPath, () => ({
      members: [
        { id: ALICE, name: 'Alice' },
        { id: BOB, name: 'Bob' },
      ],
    }))

    expect(users.label(BOB, TEAM_A)).toBe('33333333')
    await settle()
    expect(requests).toHaveLength(1)

    users.refresh()
    users.label(BOB, TEAM_A)
    await settle()
    expect(requests).toHaveLength(2)
    expect(users.label(BOB, TEAM_A)).toBe('Bob')

    // Without a refresh, an unknown user is looked up again once the answer is stale.
    const CAROL = '55555555-5555-4555-8555-555555555555'
    users.label(CAROL, TEAM_A)
    await settle()
    expect(requests).toHaveLength(2)
    vi.advanceTimersByTime(USER_LABEL_STALE_MS)
    users.label(CAROL, TEAM_A)
    await settle()
    expect(requests).toHaveLength(3)
  })

  it('resolves any user for admins by email and treats a deleted user as an answer, not a failure', async () => {
    admin.value = true
    const { users, USER_LABEL_RETRY_MS } = await labels()
    answers.set(`/api/users/${ALICE}`, () => ({ email: 'alice@example.com' }))
    users.label(ALICE, null)
    users.label(BOB, null)
    await settle()
    expect(users.label(ALICE, null)).toBe('alice@example.com')
    expect(users.label(BOB, null)).toBe('33333333')
    vi.advanceTimersByTime(USER_LABEL_RETRY_MS)
    users.label(BOB, null)
    await settle()
    expect(requests).toEqual([`/api/users/${ALICE}`, `/api/users/${BOB}`])
  })
})

describe('useTaskAccess', () => {
  async function access() {
    const { useTaskAccess, TASK_ACCESS_RETRY_MS, TASK_ACCESS_STALE_MS } = await import('../../app/composables/useTaskAccess')
    return { tasks: useTaskAccess(), TASK_ACCESS_RETRY_MS, TASK_ACCESS_STALE_MS }
  }

  const taskPath = `/api/tasks/${TASK}`

  it('opens a task getTask answers, and not one it answers 404 for (another space)', async () => {
    const { tasks } = await access()
    answers.set(taskPath, () => ({ id: TASK }))
    expect(tasks.canOpen(TASK)).toBe(false)
    await settle()
    expect(tasks.canOpen(TASK)).toBe(true)

    const OTHER_TASK = '66666666-6666-4666-8666-666666666666'
    tasks.canOpen(OTHER_TASK)
    await settle()
    expect(tasks.canOpen(OTHER_TASK)).toBe(false)
    expect(requests).toEqual([taskPath, `/api/tasks/${OTHER_TASK}`])
  })

  it('lets admins open every task without a lookup', async () => {
    admin.value = true
    const { tasks } = await access()
    expect(tasks.canOpen(TASK)).toBe(true)
    await settle()
    expect(requests).toEqual([])
  })

  it('retries a failed lookup and repeats an answer once it is stale (a task moved out of the caller spaces)', async () => {
    const { tasks, TASK_ACCESS_RETRY_MS, TASK_ACCESS_STALE_MS } = await access()
    answers.set(taskPath, unavailable)
    tasks.canOpen(TASK)
    await settle()
    tasks.canOpen(TASK)
    await settle()
    expect(requests).toHaveLength(1)
    expect(tasks.canOpen(TASK)).toBe(false)

    answers.set(taskPath, () => ({ id: TASK }))
    vi.advanceTimersByTime(TASK_ACCESS_RETRY_MS)
    tasks.canOpen(TASK)
    await settle()
    expect(tasks.canOpen(TASK)).toBe(true)
    expect(requests).toHaveLength(2)

    answers.delete(taskPath)
    vi.advanceTimersByTime(TASK_ACCESS_STALE_MS)
    // The last answer stays while the new lookup runs.
    expect(tasks.canOpen(TASK)).toBe(true)
    await settle()
    expect(tasks.canOpen(TASK)).toBe(false)
    expect(requests).toHaveLength(3)
  })
})

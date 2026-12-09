import { computed, effectScope, nextTick, ref, shallowRef, toValue, type EffectScope, type MaybeRefOrGetter } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OptOutBlocklist, OptOutRequest } from '../../shared/types/opt-outs'
import type { ApiError as ApiErrorClass } from '../../app/utils/errors'

// The data of /admin/opt-outs and of the sidebar badge (docs/ui.md §3.2, §5.27, §9): a request dialog tells a deleted
// request (404) from one that still loads, the enforcement tab follows the refresh job it started and then the one the
// blocklist names, and the badge counts the pending requests without reading them.

const REQUEST_A = '0f8a4f7e-5b6c-4d3e-9a2b-1c0d9e8f7a6b'
const REQUEST_B = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'

let ApiError: typeof ApiErrorClass
/** Every GET the composables sent, in order. */
let requests: string[]
/** The answer per path; a missing path answers 404. */
let answers: Map<string, () => unknown>
/** Answers held back until the test releases them. */
let held: Map<string, () => void>
let scope: EffectScope

beforeEach(async () => {
  vi.resetModules()
  // The composables throw and recognise the ApiError of the module graph they were imported with.
  ApiError = (await import('../../app/utils/errors')).ApiError
  requests = []
  answers = new Map()
  held = new Map()
  scope = effectScope()
  vi.stubGlobal('useApi', () => async (path: string) => {
    requests.push(path)
    const gate = held.has(path) ? new Promise<void>((release) => held.set(path, release)) : null
    if (gate) await gate
    const answer = answers.get(path)
    if (!answer) throw new ApiError({ status: 404, code: 'notFound', message: 'not found' })
    return answer()
  })
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
})

async function settle(): Promise<void> {
  for (let tick = 0; tick < 10; tick++) await nextTick()
}

function requestOf(id: string, state: OptOutRequest['state'] = 'pending'): OptOutRequest {
  return { id, state } as OptOutRequest
}

const pathOf = (id: string) => `/api/opt-out-requests/${id}`

describe('useOptOutRequest', () => {
  async function load(id: MaybeRefOrGetter<string | null>) {
    const { useOptOutRequest } = await import('../../app/composables/useOptOuts')
    return scope.run(() => useOptOutRequest(id))!
  }

  it('reports a deleted request as notFound and shows no copy of it', async () => {
    const loaded = await load(REQUEST_A)
    await settle()
    expect(requests).toEqual([pathOf(REQUEST_A)])
    expect(loaded.notFound.value).toBe(true)
    expect(loaded.error.value?.code).toBe('notFound')
    expect(loaded.request.value).toBeNull()
  })

  it('drops a copy it loaded once a later read of the same id answers 404', async () => {
    answers.set(pathOf(REQUEST_A), () => requestOf(REQUEST_A))
    const loaded = await load(REQUEST_A)
    await settle()
    expect(loaded.request.value?.id).toBe(REQUEST_A)
    answers.delete(pathOf(REQUEST_A))
    await loaded.refresh()
    await settle()
    expect(loaded.notFound.value).toBe(true)
    expect(loaded.request.value).toBeNull()
  })

  it("never reports the 404 of a previous id, nor one while the current id's read still runs", async () => {
    const id = ref<string | null>(REQUEST_A)
    answers.set(pathOf(REQUEST_B), () => requestOf(REQUEST_B))
    held.set(pathOf(REQUEST_B), () => {})
    const loaded = await load(id)
    await settle()
    expect(loaded.notFound.value).toBe(true)

    id.value = REQUEST_B
    await settle()
    expect(requests).toEqual([pathOf(REQUEST_A), pathOf(REQUEST_B)])
    expect(loaded.notFound.value).toBe(false)
    expect(loaded.error.value).toBeNull()
    expect(loaded.request.value).toBeNull()

    held.get(pathOf(REQUEST_B))!()
    await settle()
    expect(loaded.request.value?.id).toBe(REQUEST_B)
    expect(loaded.notFound.value).toBe(false)
  })

  it('forgets the copy of a closed dialog: reopened, it shows no older copy while the new read fails', async () => {
    const id = ref<string | null>(REQUEST_A)
    answers.set(pathOf(REQUEST_A), () => requestOf(REQUEST_A))
    const loaded = await load(id)
    await settle()
    expect(loaded.request.value?.id).toBe(REQUEST_A)

    id.value = null
    await settle()
    answers.set(pathOf(REQUEST_A), () => {
      throw new ApiError({ status: 503, code: 'unavailable', message: 'down' })
    })
    id.value = REQUEST_A
    await settle()
    // The dialog falls back to the row it was opened from (shownOptOutRequest) and shows the error.
    expect(loaded.request.value).toBeNull()
    expect(loaded.error.value?.code).toBe('unavailable')
  })

  it('keeps an error other than 404 apart from notFound', async () => {
    answers.set(pathOf(REQUEST_A), () => {
      throw new ApiError({ status: 503, code: 'unavailable', message: 'down' })
    })
    const loaded = await load(REQUEST_A)
    await settle()
    expect(loaded.error.value?.code).toBe('unavailable')
    expect(loaded.notFound.value).toBe(false)
  })
})

describe('useOptOutRefreshJob', () => {
  /** The states getJob answers, by job id. */
  const jobs = ref<Record<string, string>>({})
  const TERMINAL = ['succeeded', 'failed', 'cancelled']

  beforeEach(() => {
    jobs.value = {}
    vi.stubGlobal('useJob', (jobId: MaybeRefOrGetter<string | null>) => {
      const job = computed(() => {
        const id = toValue(jobId)
        const state = id ? jobs.value[id] : undefined
        return id && state ? { id, state } : null
      })
      return { job, settled: computed(() => job.value !== null && TERMINAL.includes(job.value.state)) }
    })
  })

  async function follow(blocklist: MaybeRefOrGetter<Pick<OptOutBlocklist, 'refresh'> | null>) {
    const { useOptOutRefreshJob } = await import('../../app/composables/useOptOuts')
    const settledJobs: string[] = []
    const job = scope.run(() => useOptOutRefreshJob(blocklist as MaybeRefOrGetter<OptOutBlocklist | null>, () => settledJobs.push('settled')))!
    return { job, settledJobs }
  }

  it('follows the job it started until it settles, then a later job the blocklist names', async () => {
    const blocklist = shallowRef<Pick<OptOutBlocklist, 'refresh'> | null>({ refresh: null })
    const { job, settledJobs } = await follow(blocklist)
    expect(job.jobId.value).toBeNull()
    expect(job.active.value).toBe(false)

    job.follow('job-1')
    jobs.value = { 'job-1': 'running' }
    await settle()
    expect(job.jobId.value).toBe('job-1')
    expect(job.active.value).toBe(true)

    jobs.value = { 'job-1': 'succeeded' }
    await settle()
    expect(settledJobs).toHaveLength(1)
    expect(job.active.value).toBe(false)

    // The daily loop starts the next refresh while the tab stays open.
    blocklist.value = { refresh: { id: 'job-2', kind: 'optOutRefresh', state: 'queued' } }
    await settle()
    expect(job.jobId.value).toBe('job-2')
    expect(job.state.value).toBe('queued')
    expect(job.active.value).toBe(true)

    jobs.value = { 'job-1': 'succeeded', 'job-2': 'running' }
    await settle()
    expect(job.state.value).toBe('running')
    jobs.value = { 'job-1': 'succeeded', 'job-2': 'succeeded' }
    await settle()
    expect(settledJobs).toHaveLength(2)
    expect(job.active.value).toBe(false)
  })

  it('stays on a settled job while the blocklist still names it', async () => {
    const blocklist = shallowRef<Pick<OptOutBlocklist, 'refresh'> | null>({ refresh: { id: 'job-1', kind: 'optOutRefresh', state: 'running' } })
    const { job, settledJobs } = await follow(blocklist)
    job.follow('job-1')
    jobs.value = { 'job-1': 'succeeded' }
    await settle()
    expect(job.jobId.value).toBe('job-1')
    expect(job.state.value).toBe('succeeded')
    expect(settledJobs).toHaveLength(1)
  })
})

describe('useSidebarCounts', () => {
  const admin = ref(true)
  let poll: (() => Promise<void>) | null

  beforeEach(() => {
    admin.value = true
    poll = null
    vi.stubGlobal('apiQuery', (query: Record<string, unknown>) => query)
    vi.stubGlobal('ACTIVE_SCAN_STATES', ['creating', 'running', 'paused'])
    vi.stubGlobal('useAuth', () => ({ user: ref({ id: 'admin' }), isAdmin: computed(() => admin.value) }))
    vi.stubGlobal('usePoll', (fn: () => Promise<void>) => {
      poll = fn
      return { running: ref(false), refresh: fn }
    })
    answers.set('/api/scans', () => ({ items: [], nextCursor: null }))
    answers.set('/api/nodes', () => ({ items: [] }))
  })

  async function counts() {
    const { useSidebarCounts } = await import('../../app/composables/useSidebarCounts')
    return useSidebarCounts()
  }

  it('counts the pending opt-out requests from the blocklist, never by listing the requests', async () => {
    let pending = 4
    answers.set('/api/opt-outs/blocklist', () => ({ pendingRequests: pending }))
    const sidebar = await counts()
    await poll!()
    expect(requests).toContain('/api/opt-outs/blocklist')
    expect(requests.some((path) => path.startsWith('/api/opt-out-requests'))).toBe(false)
    expect(sidebar.pendingOptOutsLabel.value).toBe('4')

    pending = 1000
    await poll!()
    expect(sidebar.pendingOptOuts.value).toBe(1000)
    expect(sidebar.pendingOptOutsLabel.value).toBe('200+')

    pending = 200
    await poll!()
    expect(sidebar.pendingOptOutsLabel.value).toBe('200')

    pending = 0
    await poll!()
    expect(sidebar.pendingOptOutsLabel.value).toBeNull()
  })

  it('reads no opt-out data for a user who is not an admin', async () => {
    admin.value = false
    const sidebar = await counts()
    await poll!()
    expect(requests).toEqual(['/api/scans'])
    expect(sidebar.pendingOptOutsLabel.value).toBeNull()
  })
})

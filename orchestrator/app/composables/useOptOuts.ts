import { computed, ref, toValue, watch, type MaybeRefOrGetter } from 'vue'
import type { z } from 'zod'
import { OPT_OUT_QUERY_MAX_LENGTH } from '#shared/schemas/opt-outs'
import type { createOptOutBody, rejectOptOutRequestBody, UpdateOptOutBody } from '#shared/schemas/opt-outs'
import type { OptOut, OptOutBlocklist, OptOutCheck, OptOutImportResult, OptOutRequest } from '#shared/types/opt-outs'
import type { OptOutExportFormat, OptOutRequestState, OptOutTargetKind } from '#shared/utils/enums'
import { toApiError } from '../utils/errors'
import type { ApproveRequestInput, ImportOptOutsInput } from '../utils/opt-outs'
import type { ApiRequestOptions } from './useApi'
import { useApiFetch } from './useApiFetch'

// Opt-outs of /admin/opt-outs (docs/api.md tag opt-outs, docs/ui.md §5.27, §7, §9). The request list polls every 30 s
// and the opt-out list every 60 s while their tab is open, the blocklist every 15 s while the enforcement tab is open;
// a list loads when its tab first opens and again when its filters change. The lists carry what their rows link to
// (OptOut.optOutRequestState, OptOutRequest.optOuts), so no row reads another resource. Mutations (useOptOutActions)
// throw ApiError for inline errors and never toast on their own; the pages patch the lists with the answers. The export
// of the list is a download link (an anchor, never fetched: docs/ui.md §8).

export const OPT_OUT_REQUESTS_POLL_MS = 30_000
export const OPT_OUTS_POLL_MS = 60_000
export const OPT_OUT_BLOCKLIST_POLL_MS = 15_000
const PAGE_LIMIT = 50
/** Largest page listOptOutRequests returns; a full page of a block's pending requests shows as "200+". */
const COUNT_LIMIT = 200

export interface OptOutRequestFilters {
  /** null lists every state */
  state: OptOutRequestState | null
  q: string
}

export interface OptOutListFilters {
  /** null lists every kind */
  kind: OptOutTargetKind | null
  q: string
}

/** createOptOut as the UI sends it: the raw target (the server parses and canonicalizes it). */
export type CreateOptOutInput = z.input<typeof createOptOutBody>
export type RejectOptOutRequestInput = z.input<typeof rejectOptOutRequestBody>

/** The `q` of a list query: trimmed and cut to the server's bound; empty sends none. */
function searchQuery(text: string): string | null {
  const value = text.trim().slice(0, OPT_OUT_QUERY_MAX_LENGTH).trim()
  return value === '' ? null : value
}

function requestPath(optOutRequestId: string): string {
  return `/api/opt-out-requests/${encodeURIComponent(optOutRequestId)}`
}

function optOutPath(optOutId: string): string {
  return `/api/opt-outs/${encodeURIComponent(optOutId)}`
}

/**
 * A cursor list of one tab: loads when the tab is enabled for the first time and on every filter change while it is,
 * and polls while it is enabled.
 */
function useTabList<T extends { id: string }>(
  path: string,
  query: () => Record<string, string | null>,
  options: { enabled?: MaybeRefOrGetter<boolean>; intervalMs: number; label: string },
) {
  const api = useApi()
  const list = useCursorList<T>(
    (cursor, { background }) => api<Page<T>>(path, { query: apiQuery({ ...query(), cursor, limit: PAGE_LIMIT }), background, toast: false }),
    { immediate: false },
  )
  const enabled = computed(() => toValue(options.enabled ?? true))
  const key = computed(() => JSON.stringify(query()))
  let loadedKey: string | null = null

  /** Reads the first page for the current filters; a failed read is tried again by the next tick or tab change. */
  async function load(): Promise<void> {
    loadedKey = key.value
    try {
      await list.reset()
    } catch (cause) {
      loadedKey = null
      throw cause
    }
  }

  watch(
    [key, enabled],
    () => {
      if (!enabled.value || loadedKey === key.value) return
      load().catch((cause: unknown) => console.error(`[opt-outs] loading the ${options.label} failed`, cause))
    },
    { immediate: true },
  )

  // A tab that opens again re-reads its pages (the poll's first tick); until a first page loaded, the poll reads it.
  const poll = usePoll(
    () => {
      if (list.loaded.value) return list.refresh({ background: true })
      return list.loading.value ? Promise.resolve() : load()
    },
    { intervalMs: options.intervalMs, enabled, immediate: false },
  )

  /** Replaces an item with a newer copy, or drops it when it no longer matches the filters. */
  function replace(item: T, matches = true): void {
    list.items.value = matches
      ? list.items.value.map((entry) => (entry.id === item.id ? item : entry))
      : list.items.value.filter((entry) => entry.id !== item.id)
  }

  function drop(id: string): void {
    list.items.value = list.items.value.filter((entry) => entry.id !== id)
  }

  /** "Refresh": re-reads the loaded pages, or the first page when nothing loaded yet. */
  async function refresh(): Promise<void> {
    await (list.loaded.value ? list.refresh() : load())
  }

  return { ...list, polling: poll.running, refresh, replace, drop }
}

/** The opt-out requests (listOptOutRequests), newest first, filtered by state and a search text. */
export function useOptOutRequests(filters: MaybeRefOrGetter<OptOutRequestFilters>, options: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const list = useTabList<OptOutRequest>(
    '/api/opt-out-requests',
    () => {
      const current = toValue(filters)
      return { state: current.state, q: searchQuery(current.q) }
    },
    { enabled: options.enabled, intervalMs: OPT_OUT_REQUESTS_POLL_MS, label: 'opt-out requests' },
  )

  /** Takes over a decided request: it stays only while it matches the state filter. */
  function update(request: OptOutRequest): void {
    const state = toValue(filters).state
    list.replace(request, state === null || state === request.state)
  }

  return { ...list, update }
}

/** The opt-out list (listOptOuts), newest first, filtered by kind and a search text. */
export function useOptOutList(filters: MaybeRefOrGetter<OptOutListFilters>, options: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const list = useTabList<OptOut>(
    '/api/opt-outs',
    () => {
      const current = toValue(filters)
      return { kind: current.kind, q: searchQuery(current.q) }
    },
    { enabled: options.enabled, intervalMs: OPT_OUTS_POLL_MS, label: 'opt-outs' },
  )

  /** Puts a created opt-out first (when it matches the kind filter; the next read applies the search). */
  function add(optOut: OptOut): void {
    const kind = toValue(filters).kind
    if (kind !== null && kind !== optOut.kind) return
    list.items.value = [optOut, ...list.items.value.filter((entry) => entry.id !== optOut.id)]
  }

  return { ...list, add }
}

/**
 * One opt-out request (getOptOutRequest) while `optOutRequestId` is set. `request` is null while another one loads and
 * once the last read of this id answered 404 (`notFound`: deleted, or expired after its retention period); `error` is
 * the error of the last finished read of this id, never one of a previous id or of a read that still runs.
 */
export function useOptOutRequest(optOutRequestId: MaybeRefOrGetter<string | null>) {
  const fetch = useApiFetch<OptOutRequest>(
    () => {
      const id = toValue(optOutRequestId)
      return id ? requestPath(id) : null
    },
    { toast: false },
  )
  // A closed dialog forgets its copy: reopened for the same id, it shows the (possibly newer) row it was opened from until
  // the fresh read arrives, never the copy of an earlier opening (useApiFetch keeps `data` while the path is null).
  watch(
    () => toValue(optOutRequestId),
    (id) => {
      if (!id) fetch.data.value = undefined
    },
  )
  // useApiFetch keeps an error until a later read succeeds and drops the answers of superseded reads, so a settled
  // fetch's error belongs to the id of its last read: the current one.
  const error = computed(() => (toValue(optOutRequestId) && !fetch.pending.value ? fetch.error.value : null))
  const notFound = computed(() => error.value?.code === 'notFound')
  const request = computed(() => {
    const id = toValue(optOutRequestId)
    return id && !notFound.value && fetch.data.value?.id === id ? fetch.data.value : null
  })

  return { request, error, notFound, pending: fetch.pending, refresh: () => fetch.refresh() }
}

/** The compiled blocklist and its enforcement by node (getOptOutBlocklist), polled every 15 s while enabled. */
export function useOptOutBlocklist(options: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const fetch = useApiFetch<OptOutBlocklist>('/api/opt-outs/blocklist', { toast: false, immediate: false })
  const poll = usePoll(() => fetch.execute({ background: true }), { intervalMs: OPT_OUT_BLOCKLIST_POLL_MS, enabled: options.enabled })
  return { blocklist: fetch.data, error: fetch.error, refreshing: poll.running, refresh: poll.refresh }
}

/**
 * The refresh job the enforcement tab follows: the one the tab started (`follow`) until it settles, then the active one
 * the blocklist names (the daily loop's, a change's or another admin's), so a later job shows its state and its end
 * too. `onSettled` runs whenever the followed job ends (the tab re-reads the blocklist).
 */
export function useOptOutRefreshJob(blocklist: MaybeRefOrGetter<OptOutBlocklist | null | undefined>, onSettled: () => void) {
  const startedJobId = ref<string | null>(null)
  const jobId = computed(() => startedJobId.value ?? toValue(blocklist)?.refresh?.id ?? null)
  const { job, settled } = useJob(jobId)
  /** The job's state: getJob's answer, else the blocklist's while it names this job. */
  const state = computed(() => {
    const listed = toValue(blocklist)?.refresh
    return job.value?.state ?? (listed && listed.id === jobId.value ? listed.state : null)
  })
  const active = computed(() => state.value === 'queued' || state.value === 'running')

  watch(settled, (done) => {
    if (!done) return
    // Back to the blocklist's job: while it still names the settled one, nothing changes; a later one is followed.
    startedJobId.value = null
    onSettled()
  })

  function follow(id: string): void {
    startedJobId.value = id
  }

  return { jobId, state, active, follow }
}

/** The opt-out mutations; each throws ApiError and never toasts. */
export function useOptOutActions() {
  const api = useApi()

  async function call<T>(path: string, options: ApiRequestOptions): Promise<T> {
    try {
      return await api<T>(path, { ...options, toast: false })
    } catch (cause) {
      throw toApiError(cause)
    }
  }

  return {
    /** approveOptOutRequest: 422 confirmationRequired for a broad selection without `confirm`. */
    approve: (optOutRequestId: string, body: ApproveRequestInput) => call<OptOutRequest>(`${requestPath(optOutRequestId)}/approve`, { method: 'POST', body }),
    reject: (optOutRequestId: string, body: RejectOptOutRequestInput) =>
      call<OptOutRequest>(`${requestPath(optOutRequestId)}/reject`, { method: 'POST', body }),
    deleteRequest: async (optOutRequestId: string): Promise<void> => {
      await call<unknown>(requestPath(optOutRequestId), { method: 'DELETE' })
    },
    /** deleteOptOutRequests: every pending request of one client block; the number deleted. */
    deleteRequestsOfBlock: async (clientBlock: string) =>
      (await call<{ deleted: number }>('/api/opt-out-requests', { method: 'DELETE', query: { state: 'pending', clientBlock } })).deleted,
    /** The pending requests of one client block (at most one page: `capped` when there are more). */
    countPendingOfBlock: async (clientBlock: string) => {
      const page = await call<Page<OptOutRequest>>('/api/opt-out-requests', { query: { state: 'pending', clientBlock, limit: COUNT_LIMIT } })
      return { count: page.items.length, capped: page.nextCursor !== null && page.nextCursor !== undefined }
    },
    create: (body: CreateOptOutInput) => call<OptOut>('/api/opt-outs', { method: 'POST', body }),
    update: (optOutId: string, body: UpdateOptOutBody) => call<OptOut>(optOutPath(optOutId), { method: 'PATCH', body }),
    remove: async (optOutId: string): Promise<void> => {
      await call<unknown>(optOutPath(optOutId), { method: 'DELETE' })
    },
    /** refreshOptOuts: the (new or already active) refresh job. */
    refresh: async (full = true) => (await call<JobAccepted>('/api/opt-outs/refresh', { method: 'POST', body: { full } })).job,
    check: (target: string) => call<OptOutCheck>('/api/opt-outs/check', { method: 'POST', body: { target } }),
    /**
     * importOptOuts: 400 with the issues of refused entries (at most 100, `details.issueCount`), 422
     * confirmationRequired for broad new coverage without `confirm`; nothing is written then.
     */
    importList: (body: ImportOptOutsInput) => call<OptOutImportResult>('/api/opt-outs/import', { method: 'POST', body }),
    /** The download of exportOptOuts, for an anchor with `download`. */
    exportUrl: (format: OptOutExportFormat) => `/api/opt-outs/export?format=${format}`,
  }
}

export type OptOutActions = ReturnType<typeof useOptOutActions>

import type { MaybeRefOrGetter } from 'vue'
import { SCAN_STATES, type ScanState } from '#shared/utils/enums'
import { GROUP_FILTER_ALL, GROUP_FILTER_MINE, type SpaceListQuery } from '../utils/groups'

// The scans list (docs/ui.md §5.11): listScans with cursor paging ("Load more") and a 10 s poll of the loaded
// pages while the page is visible. A filter change reloads from the first page.

const SCANS_POLL_MS = 10_000

/** The filters of the scans list that the UI prefs remember (docs/ui.md §14). */
export interface StoredScanFilters extends Record<string, unknown> {
  state: ScanState[]
  task: string | null
  /** the group filter: `all`, `personal`, `mine` or a group id (sanitized against the current groups on load) */
  group: string
}

type QueryValue = string | null | (string | null)[] | undefined

function firstQueryValue(value: QueryValue): string | null {
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' && first !== '' ? first : null
}

function scanStatesOf(value: unknown): ScanState[] {
  const values = Array.isArray(value) ? value : [value]
  const requested = new Set(values.flatMap((entry) => (typeof entry === 'string' ? entry.split(',') : [])))
  return SCAN_STATES.filter((state) => requested.has(state))
}

/** A remembered group filter; the "Only mine" switch of earlier versions becomes `mine`. */
function storedGroupOf(stored: Partial<StoredScanFilters> & { onlyMine?: unknown }): string {
  if (typeof stored.group === 'string' && stored.group !== '') return stored.group
  return stored.onlyMine === true ? GROUP_FILTER_MINE : GROUP_FILTER_ALL
}

/**
 * The filters the scans list opens with: `?task=<taskId>`, `?state=<state,…>` and `?group=<id|personal|mine|all>`
 * (links such as the taskInUse toast's "Show active scans" or a group badge) take precedence over the remembered
 * filters, which fill in the rest. A group filter is checked against the caller's groups later (sanitizeGroupFilter).
 */
export function initialScanFilters(
  query: { task?: QueryValue; state?: QueryValue; group?: QueryValue },
  stored: Partial<StoredScanFilters> & { onlyMine?: unknown },
): StoredScanFilters {
  const task = firstQueryValue(query.task)
  const states = query.state === undefined ? null : scanStatesOf(query.state)
  return {
    state: states ?? scanStatesOf(stored.state),
    task: task ?? (typeof stored.task === 'string' ? stored.task : null),
    group: firstQueryValue(query.group) ?? storedGroupOf(stored),
  }
}

export interface ScanListFilters {
  /** scan states; empty = every state except deleting/deleted (the server default) */
  state: readonly ScanState[]
  /** task id */
  task: string | null
  /** the space selector (groupFilterQuery) */
  space: SpaceListQuery
}

export function useScans(filters: MaybeRefOrGetter<ScanListFilters>) {
  const api = useApi()

  const list = useCursorList<ScanSummary>(
    (cursor, { background }) => {
      const current = toValue(filters)
      return api<Page<ScanSummary>>('/api/scans', {
        query: apiQuery({ state: current.state, task: current.task, ...current.space, cursor, limit: 50 }),
        background,
        toast: !background,
      })
    },
    { immediate: false },
  )

  watch(() => JSON.stringify(toValue(filters)), () => {
    list.reset().catch((error: unknown) => console.error('[scans] loading the scans failed', error))
  }, { immediate: true })

  const poll = usePoll(() => list.refresh({ background: true }), { intervalMs: SCANS_POLL_MS, immediate: false })

  return { ...list, polling: poll.running, refresh: poll.refresh }
}

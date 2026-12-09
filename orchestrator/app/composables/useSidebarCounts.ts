import { computed, effectScope, readonly, ref, type EffectScope } from 'vue'
import type { OptOutBlocklist } from '#shared/types/opt-outs'

// Singleton poll for the sidebar badges (docs/ui.md §3.2, §9): the scans of the caller's spaces (personal and the
// caller's groups, `mine=true`, also for admins) in creating/running/paused and, for admins, the offline nodes and the
// pending opt-out requests (the `pendingRequests` count of getOptOutBlocklist: never the requests themselves, which
// carry the submitters' data). One poll for every consumer; it lives until the next full page load.

const SIDEBAR_POLL_MS = 15_000
/** Largest page the list APIs return; a full page, or a larger count, shows as "200+". */
const COUNT_LIMIT = 200

const activeScans = ref<number | null>(null)
const activeScansCapped = ref(false)
const offlineNodes = ref<number | null>(null)
const pendingOptOuts = ref<number | null>(null)
let scope: EffectScope | null = null
let refreshNow: (() => Promise<void>) | null = null

export function useSidebarCounts() {
  if (!scope) {
    const api = useApi()
    const { user, isAdmin } = useAuth()
    scope = effectScope(true)
    scope.run(() => {
      const poll = usePoll(async () => {
        if (!user.value?.id) return
        const scans = await api<Page<ScanSummary>>('/api/scans', {
          query: apiQuery({ state: [...ACTIVE_SCAN_STATES], mine: true, limit: COUNT_LIMIT }),
          background: true,
        })
        activeScans.value = scans.items.length
        activeScansCapped.value = scans.nextCursor !== null
        if (isAdmin.value) {
          const nodes = await api<ItemList<ScantorNode>>('/api/nodes', { query: { state: 'offline' }, background: true })
          offlineNodes.value = nodes.items.length
          const blocklist = await api<OptOutBlocklist>('/api/opt-outs/blocklist', { background: true })
          pendingOptOuts.value = blocklist.pendingRequests
        }
      }, { intervalMs: SIDEBAR_POLL_MS, enabled: () => user.value !== null })
      refreshNow = poll.refresh
    })
  }

  const activeScansLabel = computed(() => {
    if (activeScans.value === null || activeScans.value === 0) return null
    return activeScansCapped.value ? `${activeScans.value}+` : String(activeScans.value)
  })

  const pendingOptOutsLabel = computed(() => {
    if (pendingOptOuts.value === null || pendingOptOuts.value === 0) return null
    return pendingOptOuts.value > COUNT_LIMIT ? `${COUNT_LIMIT}+` : String(pendingOptOuts.value)
  })

  return {
    activeScans: readonly(activeScans),
    activeScansLabel,
    offlineNodes: readonly(offlineNodes),
    pendingOptOuts: readonly(pendingOptOuts),
    pendingOptOutsLabel,
    refresh: () => refreshNow?.() ?? Promise.resolve(),
  }
}

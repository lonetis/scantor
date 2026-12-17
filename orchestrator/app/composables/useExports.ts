import { computed, defineAsyncComponent, shallowRef, toValue, type MaybeRefOrGetter } from 'vue'
import type { Page } from '#shared/types/common'
import type { ExportLinks } from '#shared/types/export-links'
import type { Export } from '#shared/types/exports'
import type { Scan } from '#shared/types/scans'
import type { AnalysisStatus, ExportFormat } from '#shared/utils/enums'

// Background exports of a scan (docs/ui.md §5.13.6; docs/api.md §4.15). The UI always uses exportScan (never the
// inline export). A created export is followed with getExport every 2 s until it is ready or failed, then a toast
// offers the download (without the downloads feature it only announces the export), or for a parquet export its
// download links (also through the tunnel URL: the links name the public URL, ExportLinksModal says so). Following is
// module-wide, so an export started from the scan controls is still followed when the exports tab is not open; like
// every poll (docs/ui.md §9) it pauses while the tab is hidden and doubles its interval after each failure up to 60 s,
// and it ends when the export expired or was deleted or the API refuses it. Export links are read only by the open
// ExportLinksModal (getExportLinks on every open) and never kept here: they are a secret bound to the signed-in user.

export const EXPORT_POLL_MS = 2000
const EXPORT_POLL_MAX_MS = 60_000

/** The delay before the next read of a followed export after `failures` consecutive failed reads. */
export function exportPollDelay(failures: number): number {
  return Math.min(EXPORT_POLL_MAX_MS, EXPORT_POLL_MS * 2 ** failures)
}

/** Resolves once the tab is visible; reads of followed exports wait while it is hidden. */
function whenVisible(): Promise<void> {
  if (typeof document === 'undefined' || document.visibilityState === 'visible') return Promise.resolve()
  return new Promise((resolve) => {
    const onChange = (): void => {
      if (document.visibilityState !== 'visible') return
      document.removeEventListener('visibilitychange', onChange)
      resolve()
    }
    document.addEventListener('visibilitychange', onChange)
  })
}

/** True for an answer that retrying cannot change (4xx except 429); 404 means the export is gone. */
function isFinalRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429
}
const EXPORTS_PAGE_SIZE = 50

export interface ExportRequest {
  format: ExportFormat
  filter?: Record<string, unknown>
  fields?: string[]
  afterSeq?: number
}

/** Prefill of the export modal. */
export interface ExportModalOptions {
  filter?: Record<string, unknown>
  status?: AnalysisStatus[]
}

export function exportSettled(state: Export['state']): boolean {
  return state === 'ready' || state === 'failed'
}

/** Exports followed by this browser tab, newest state per id (shared by every ExportsPanel). */
const followed = shallowRef<ReadonlyMap<string, Export>>(new Map())
const following = new Set<string>()

function remember(item: Export): void {
  const next = new Map(followed.value)
  next.set(item.id, item)
  followed.value = next
}

/**
 * The rows of an exports list: the listed exports in their latest followed state, after the followed exports of the
 * scan that are not listed and are newer than the newest listed one (the list is newest first; an older followed
 * export that is not listed lies beyond the loaded pages).
 */
export function exportRows(listed: readonly Export[], followedExports: ReadonlyMap<string, Export>, scanId: string | null): Export[] {
  const listedIds = new Set(listed.map((item) => item.id))
  const newest = listed[0] ? Date.parse(listed[0].createdAt) : Number.NEGATIVE_INFINITY
  const unlisted = [...followedExports.values()]
    .filter((item) => !listedIds.has(item.id) && (scanId === null || item.scanId === scanId) && Date.parse(item.createdAt) >= newest)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  return [...unlisted, ...listed.map((item) => followedExports.get(item.id) ?? item)]
}

function forget(id: string): void {
  if (!followed.value.has(id)) return
  const next = new Map(followed.value)
  next.delete(id)
  followed.value = next
}

export function useExports(scanId: MaybeRefOrGetter<string | null | undefined> = null) {
  const api = useApi()
  const toast = useToast()
  const overlay = useOverlay()
  const { features, downloadsAvailable } = useInstance()

  const list = useCursorList<Export>(
    (cursor) => api<Page<Export>>('/api/exports', {
      query: apiQuery({ scanId: toValue(scanId) ?? null, cursor, limit: EXPORTS_PAGE_SIZE }),
      background: cursor !== null,
    }),
    { immediate: false },
  )

  /**
   * The listed exports with the latest state of followed ones, after the followed exports of this scan that the list
   * does not hold yet: an export started elsewhere (the scan controls, the query console) shows up without a reload.
   */
  const items = computed(() => (list.loaded.value ? exportRows(list.items.value, followed.value, toValue(scanId) ?? null) : []))

  function announce(item: Export): void {
    if (item.state === 'ready' && item.format === 'parquet') {
      const files = item.parquet?.files
      toast.add({
        title: 'Export ready',
        description: files
          ? `${formatCount(item.rows)} rows, ${formatCount(files.listed)} files (${formatBytes(files.listedBytes)})`
          : `${formatCount(item.rows)} rows`,
        color: 'success',
        icon: 'i-lucide-link',
        actions: [{ label: 'Show download links', icon: 'i-lucide-link', color: 'neutral', variant: 'outline', onClick: () => void openLinks(item) }],
      })
    } else if (item.state === 'ready') {
      toast.add({
        title: 'Export ready',
        description: `${formatCount(item.rows)} rows, ${formatBytes(item.bytes)}`,
        color: 'success',
        icon: 'i-lucide-download',
        actions: features.value.downloads
          ? [{ label: 'Download', icon: 'i-lucide-download', color: 'neutral', variant: 'outline', onClick: () => void download(item) }]
          : undefined,
      })
    } else {
      toast.add({ title: 'Export failed', description: item.error?.message ?? 'The export could not be written.', color: 'error', icon: 'i-lucide-circle-alert' })
    }
  }

  /** Follows an export until it settles, expires, is deleted or refused (once per export and tab). */
  function follow(item: Export): void {
    remember(item)
    if (exportSettled(item.state) || following.has(item.id)) return
    following.add(item.id)
    let failures = 0
    const schedule = (): void => {
      setTimeout(() => void whenVisible().then(tick), exportPollDelay(failures))
    }
    const tick = async (): Promise<void> => {
      // remove() stops following; an expired export is never settled.
      if (!following.has(item.id)) return
      if (Date.parse(item.expiresAt) <= Date.now()) {
        following.delete(item.id)
        return
      }
      try {
        const current = await api<Export>(`/api/exports/${encodeURIComponent(item.id)}`, { background: true })
        failures = 0
        remember(current)
        if (exportSettled(current.state)) {
          following.delete(item.id)
          announce(current)
          return
        }
      } catch (cause) {
        const error = toApiError(cause)
        if (isFinalRefusal(error.status)) {
          following.delete(item.id)
          if (error.status === 404) forget(item.id)
          else console.warn('[exports] following an export stopped', error)
          return
        }
        failures++
        console.warn('[exports] polling an export failed; retrying', error)
      }
      schedule()
    }
    schedule()
  }

  async function create(targetScanId: string, request: ExportRequest): Promise<Export> {
    const created = await api<Export>(`/api/scans/${encodeURIComponent(targetScanId)}/exports`, { method: 'POST', body: request, toast: false })
    follow(created)
    return created
  }

  /** Opens the export modal; resolves with the created export (already followed), or null when cancelled. */
  async function openExportModal(scan: Pick<Scan, 'id' | 'name'>, options: ExportModalOptions = {}): Promise<Export | null> {
    // Loaded lazily: the modal itself uses this composable.
    const modal = overlay.create(defineAsyncComponent(() => import('~/components/ExportModal.vue')), { destroyOnClose: true })
    const result = (await modal.open({ scan, filter: options.filter, status: options.status })) as Export | null | undefined
    if (result && list.loaded.value) await list.reset().catch((error: unknown) => console.error('[exports] reloading the list failed', error))
    return result ?? null
  }

  /**
   * Opens the download links dialog of a ready parquet export, which reads the links itself; available through the
   * tunnel URL too. Resolves when the dialog closed.
   */
  async function openLinks(item: Export): Promise<void> {
    // Loaded lazily: the dialog itself uses this composable.
    const modal = overlay.create(
      defineAsyncComponent(() => import('~/components/ExportLinksModal.vue')),
      { destroyOnClose: true },
    )
    await modal.open({ item })
  }

  /** getExportLinks: minted for the signed-in user on every call; errors are shown by the caller. */
  function links(item: Pick<Export, 'id'>): Promise<ExportLinks> {
    return api<ExportLinks>(`/api/exports/${encodeURIComponent(item.id)}/links`, { toast: false })
  }

  /** revokeExportLinks: every link of the export stops working, also those other members hold. */
  async function revokeLinks(item: Pick<Export, 'id'>): Promise<void> {
    await api(`/api/exports/${encodeURIComponent(item.id)}/links`, { method: 'DELETE' })
  }

  /** Downloads the export manifest of a ready parquet export; its presigned link is read again when it expires soon. */
  async function downloadManifest(item: Export): Promise<void> {
    if (!(await downloadsAvailable())) return
    const url = freshManifestUrl(item) ?? (await api<Export>(`/api/exports/${encodeURIComponent(item.id)}`)).parquet?.manifest?.download.url
    if (url) navigateToDownload(url)
  }

  /** Downloads a ready export; the link is presigned anew on every getExport. */
  async function download(item: Export): Promise<void> {
    if (!(await downloadsAvailable())) return
    const fresh = item.download && Date.parse(item.download.expiresAt) - Date.now() > 30_000
      ? item
      : await api<Export>(`/api/exports/${encodeURIComponent(item.id)}`)
    if (fresh.download) navigateToDownload(fresh.download.url)
  }

  async function remove(item: Export): Promise<void> {
    await api(`/api/exports/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
    forget(item.id)
    following.delete(item.id)
    list.items.value = list.items.value.filter((entry) => entry.id !== item.id)
  }

  /** Re-reads the listed exports and follows the unsettled ones. */
  async function refresh(): Promise<void> {
    await list.refresh()
    for (const item of list.items.value) if (!exportSettled(item.state)) follow(item)
  }

  async function reset(): Promise<void> {
    await list.reset()
    for (const item of list.items.value) if (!exportSettled(item.state)) follow(item)
  }

  return {
    items,
    hasMore: list.hasMore,
    loading: list.loading,
    refreshing: list.refreshing,
    loaded: list.loaded,
    loadMore: list.loadMore,
    reset,
    refresh,
    create,
    remove,
    download,
    downloadManifest,
    openExportModal,
    openLinks,
    links,
    revokeLinks,
  }
}

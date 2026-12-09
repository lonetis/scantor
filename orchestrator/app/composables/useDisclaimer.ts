import type { PreviewDisclaimerBody, UpdateDisclaimerBody } from '#shared/schemas/disclaimer'
import type { Disclaimer, DisclaimerPreview } from '#shared/types/disclaimer'

// The disclaimer page of /admin/disclaimer (docs/api.md tag disclaimer, docs/ui.md §5.26). Never polled: `load()` runs
// on mount and on "Refresh" only, because a poll could not merge with what the admin types. `save` sends the changed
// fields with the revision they are based on (409 invalidState when another admin saved meanwhile); `preview` renders
// unsaved content with the server's renderer. Both throw ApiError for inline errors and never toast.

export function useDisclaimer() {
  const api = useApi()
  const disclaimer = shallowRef<Disclaimer | null>(null)
  const error = shallowRef<ApiError | null>(null)
  const loading = ref(false)
  /** Counts loads and saves: only the latest read is applied, so a slow load never replaces a newer save. */
  let generation = 0

  async function load(): Promise<Disclaimer> {
    const read = ++generation
    loading.value = true
    try {
      const current = await api<Disclaimer>('/api/disclaimer', { toast: false })
      if (read === generation) {
        disclaimer.value = current
        error.value = null
      }
      return current
    } catch (cause) {
      const apiError = toApiError(cause)
      if (read === generation) error.value = apiError
      throw apiError
    } finally {
      if (read === generation) loading.value = false
    }
  }

  /** updateDisclaimer; `body.revision` is the revision the changes are based on. */
  async function save(body: UpdateDisclaimerBody): Promise<Disclaimer> {
    try {
      const saved = await api<Disclaimer>('/api/disclaimer', { method: 'PATCH', body, toast: false })
      generation++
      loading.value = false
      disclaimer.value = saved
      error.value = null
      return saved
    } catch (cause) {
      throw toApiError(cause)
    }
  }

  /** previewDisclaimer: the complete HTML document of the unsaved content. */
  async function preview(body: PreviewDisclaimerBody): Promise<string> {
    try {
      const result = await api<DisclaimerPreview>('/api/disclaimer/preview', { method: 'POST', body, toast: false })
      return result.html
    } catch (cause) {
      throw toApiError(cause)
    }
  }

  return { disclaimer, error, loading, load, save, preview }
}

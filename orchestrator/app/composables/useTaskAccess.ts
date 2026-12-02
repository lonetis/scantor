import { shallowRef } from 'vue'
import { toApiError } from '../utils/errors'

// Whether the caller can open a task (docs/ui.md §5.11, §5.13): a scan's task may live in a space the caller cannot
// access (another member's personal task a group scan was started from, a task moved out of the caller's spaces), and a
// link to it would end on "not found". The scan representation does not say where its task lives, so getTask answers
// it (404: no). Admins access every space without a lookup. Lookups are shared by every component of the tab, one in
// flight per task; an answer is repeated after TASK_ACCESS_STALE_MS (moves, membership changes), a failed lookup after
// TASK_ACCESS_RETRY_MS. A task not looked up yet counts as not accessible.

/** A failed lookup (network, 5xx) may run again after this. */
export const TASK_ACCESS_RETRY_MS = 5_000
/** An answered lookup may run again after this. */
export const TASK_ACCESS_STALE_MS = 60_000

const known = shallowRef<Record<string, boolean>>({})
/** Lookups by task id: the time from which the lookup may run again (Infinity while in flight). */
const lookups = new Map<string, number>()

export function useTaskAccess() {
  const api = useApi()
  const { isAdmin } = useAuth()

  async function lookup(taskId: string): Promise<void> {
    if ((lookups.get(taskId) ?? 0) > Date.now()) return
    lookups.set(taskId, Number.POSITIVE_INFINITY)
    let accessible: boolean
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, { background: true, toast: false })
      accessible = true
    } catch (cause) {
      if (toApiError(cause).code !== 'notFound') {
        lookups.set(taskId, Date.now() + TASK_ACCESS_RETRY_MS)
        throw cause
      }
      accessible = false
    }
    lookups.set(taskId, Date.now() + TASK_ACCESS_STALE_MS)
    if (known.value[taskId] !== accessible) known.value = { ...known.value, [taskId]: accessible }
  }

  /** Whether a link to the task (its page, its revisions) opens for the caller; false until known. */
  function canOpen(taskId: string): boolean {
    if (isAdmin.value) return true
    if ((lookups.get(taskId) ?? 0) <= Date.now()) {
      queueMicrotask(() => {
        lookup(taskId).catch((cause: unknown) => console.warn('[tasks] checking access to a task failed', cause))
      })
    }
    return known.value[taskId] === true
  }

  return { canOpen }
}

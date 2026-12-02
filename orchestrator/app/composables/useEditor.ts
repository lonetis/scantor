import { computed, readonly, ref, shallowRef } from 'vue'
import { toApiError } from '../utils/errors'

// The caller's browser editor (docs/ui.md §5.10, §5.17; docs/api.md §4.18): its state, one-time session URLs for
// the iframe or a new tab, and stopping it. The editor page and the account section each hold their own instance.

/** Poll intervals of getEditor (docs/ui.md §9): fast while a transition runs, slow otherwise. */
export const EDITOR_TRANSITION_POLL_MS = 2_000
export const EDITOR_IDLE_POLL_MS = 30_000
/** How long a restart waits at most for the stopped editor before it gives up (a stop that tears down slowly). */
export const EDITOR_RESTART_WAIT_MS = 60_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The folder an editor session opens: a task's (`open`) or a script's (`openScript`), by name in the caller's personal
 * workspace, or with `group` (a group name) in that group's workspace (/home/coder/groups/<group>).
 */
export interface EditorFolder {
  kind: 'task' | 'script'
  name: string
  group?: string | null
}

/** The createEditorSession body that opens `folder` (the workspace root without one). */
export function editorSessionBody(folder: EditorFolder | null | undefined): { open?: string; openScript?: string; group?: string } {
  if (!folder) return {}
  const target = folder.kind === 'script' ? { openScript: folder.name } : { open: folder.name }
  return folder.group ? { ...target, group: folder.group } : target
}

export function useEditor() {
  const api = useApi()
  const status = shallowRef<EditorStatus | null>(null)
  const stopping = ref(false)

  const state = computed(() => status.value?.state ?? null)
  const live = computed(() => state.value === 'starting' || state.value === 'running')
  const pollIntervalMs = computed(() =>
    state.value === 'starting' || state.value === 'stopping' ? EDITOR_TRANSITION_POLL_MS : EDITOR_IDLE_POLL_MS,
  )

  /** getEditor; background loads (polls) never toast. */
  async function load(options: { background?: boolean } = {}): Promise<EditorStatus> {
    const result = await api<EditorStatus>('/api/editor', { background: options.background ?? false })
    status.value = result
    return result
  }

  /**
   * createEditorSession: starts the editor when needed and returns a fresh one-time URL (valid 60 s, single use) that
   * lands in `folder`. Errors are not toasted; callers show them inline (429 when every editor slot is busy).
   */
  async function openSession(folder?: EditorFolder | null): Promise<EditorSession> {
    const session = await api<EditorSession>('/api/editor/session', {
      method: 'POST',
      body: editorSessionBody(folder),
      toast: false,
    })
    status.value = {
      state: session.editor.state,
      startedAt: session.editor.startedAt,
      lastActivityAt: session.editor.lastActivityAt,
      idleTimeoutMs: status.value?.idleTimeoutMs ?? 0,
      error: null,
      groups: status.value?.groups ?? [],
      restartRequired: status.value?.restartRequired ?? false,
    }
    return session
  }

  /** stopEditor, then the new state. */
  async function stop(): Promise<void> {
    stopping.value = true
    try {
      await api('/api/editor', { method: 'DELETE' })
      await load()
    } finally {
      stopping.value = false
    }
  }

  /**
   * Stops the editor and starts it again (with the caller's current groups mounted), returning a session for `folder`.
   * A start needs the stopped state, and stopEditor returns at once while another stop still tears the editor down (the
   * reaper, a membership change): the restart polls getEditor until the editor is stopped, and retries a 409
   * invalidState of a still stopping editor (createEditorSession waits only 15 s), both for EDITOR_RESTART_WAIT_MS.
   */
  async function restart(folder?: EditorFolder | null): Promise<EditorSession> {
    await stop()
    const deadline = Date.now() + EDITOR_RESTART_WAIT_MS
    for (;;) {
      while (status.value?.state !== 'stopped' && Date.now() < deadline) {
        await delay(EDITOR_TRANSITION_POLL_MS)
        await load({ background: true })
      }
      try {
        return await openSession(folder)
      } catch (cause) {
        const error = toApiError(cause)
        if (error.code !== 'invalidState' || error.details.state !== 'stopping' || Date.now() >= deadline) throw error
        await load({ background: true })
      }
    }
  }

  return { status, state, live, stopping: readonly(stopping), pollIntervalMs, load, openSession, stop, restart }
}

/** "stops after 30 min idle" from `idleTimeoutMs`. */
export function idleTimeoutText(idleTimeoutMs: number | null | undefined): string | null {
  if (!idleTimeoutMs) return null
  const minutes = Math.round(idleTimeoutMs / 60_000)
  return minutes >= 120 && minutes % 60 === 0 ? `stops after ${minutes / 60} h idle` : `stops after ${minutes} min idle`
}

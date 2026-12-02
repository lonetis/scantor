import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiError as ApiErrorClass } from '../../app/utils/errors'

// "Restart editor" (docs/ui.md §5.10): stop, wait for the stopped state, then open a session. stopEditor returns at
// once while another stop still tears the editor down, and createEditorSession waits only 15 s for a stopping editor
// before 409 invalidState, so the restart polls getEditor and retries that 409 until EDITOR_RESTART_WAIT_MS passed.

type Call = { method: string; path: string }

let ApiError: typeof ApiErrorClass

const SESSION = { url: 'https://editor.example/s/1', expiresAt: '2026-01-01T00:00:00Z', editor: { state: 'starting', startedAt: null, lastActivityAt: null } }
const stillStopping = () => new ApiError({ status: 409, code: 'invalidState', message: 'the editor is still stopping', details: { state: 'stopping' } })

let calls: Call[]
/** The states getEditor answers, one per call; the last one repeats. */
let states: string[]
/** What createEditorSession does, one per call; the last one repeats. */
let sessions: (() => unknown)[]

beforeEach(async () => {
  vi.resetModules()
  // The composable recognises the ApiError of the module graph it was imported with.
  ApiError = (await import('../../app/utils/errors')).ApiError
  vi.useFakeTimers()
  calls = []
  states = ['stopped']
  sessions = [() => SESSION]
  vi.stubGlobal('useApi', () => async (path: string, options: { method?: string } = {}) => {
    const method = options.method ?? 'GET'
    calls.push({ method, path })
    if (method === 'DELETE') return undefined
    if (method === 'POST') return (sessions.length > 1 ? sessions.shift()! : sessions[0]!)()
    const state = states.length > 1 ? states.shift()! : states[0]!
    return { state, startedAt: null, lastActivityAt: null, idleTimeoutMs: 0, error: null, groups: [], restartRequired: false }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function load() {
  const module = await import('../../app/composables/useEditor')
  return { ...module, editor: module.useEditor() }
}

const opened = () => calls.filter((call) => call.method === 'POST').length

describe('useEditor restart', () => {
  it('opens the session at once when the stop left the editor stopped', async () => {
    const { editor } = await load()
    await expect(editor.restart({ kind: 'task', name: 'echo' })).resolves.toEqual(SESSION)
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['DELETE /api/editor', 'GET /api/editor', 'POST /api/editor/session'])
  })

  it('waits until another stop finished before it opens the session', async () => {
    states = ['stopping', 'stopping', 'stopped']
    const { editor, EDITOR_TRANSITION_POLL_MS } = await load()
    const restart = editor.restart(null)
    await vi.advanceTimersByTimeAsync(EDITOR_TRANSITION_POLL_MS)
    expect(opened()).toBe(0)
    await vi.advanceTimersByTimeAsync(EDITOR_TRANSITION_POLL_MS)
    await expect(restart).resolves.toEqual(SESSION)
    expect(opened()).toBe(1)
    expect(editor.state.value).toBe('starting')
  })

  it('retries a 409 of a still stopping editor', async () => {
    states = ['stopped', 'stopping', 'stopped']
    sessions = [
      () => {
        throw stillStopping()
      },
      () => SESSION,
    ]
    const { editor, EDITOR_TRANSITION_POLL_MS } = await load()
    const restart = editor.restart(null)
    await vi.advanceTimersByTimeAsync(EDITOR_TRANSITION_POLL_MS)
    await expect(restart).resolves.toEqual(SESSION)
    expect(opened()).toBe(2)
  })

  it('gives up once the editor stayed stopping for EDITOR_RESTART_WAIT_MS', async () => {
    states = ['stopping']
    sessions = [
      () => {
        throw stillStopping()
      },
    ]
    const { editor, EDITOR_RESTART_WAIT_MS } = await load()
    const restart = editor.restart(null)
    const settled = expect(restart).rejects.toMatchObject({ code: 'invalidState', details: { state: 'stopping' } })
    await vi.advanceTimersByTimeAsync(EDITOR_RESTART_WAIT_MS)
    await settled
    expect(opened()).toBe(1)
  })

  it('does not retry other errors', async () => {
    sessions = [
      () => {
        throw new ApiError({ status: 429, code: 'tooManyRequests', message: 'every editor slot is busy' })
      },
    ]
    const { editor } = await load()
    await expect(editor.restart(null)).rejects.toMatchObject({ code: 'tooManyRequests' })
    expect(opened()).toBe(1)
  })
})

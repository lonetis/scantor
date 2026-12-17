import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCursorList } from '../../app/composables/useCursorList'
import type { Export } from '#shared/types/exports'
import { EXPORT_POLL_MS, exportPollDelay, exportRows, useExports } from '../../app/composables/useExports'
import { freshManifestUrl } from '../../app/utils/exports'

// Following an export until it is ready (docs/ui.md §5.13.6, §9): every 2 s, doubling after failures up to 60 s, and
// never after the export expired or the API refused it for good. A ready parquet export offers its download links,
// also through the tunnel URL, while its export manifest follows a presigned link like every download.

let answers: (() => unknown)[]
let reads: number
/** features.downloads of the stubbed instance info (false through the tunnel URL) */
let downloads: boolean
/** every toast the composable showed */
let toasts: { title?: string; description?: string; actions?: { label: string; onClick: () => void }[] }[]
/** every presigned URL a download followed */
let followed: string[]
/** the props of every dialog opened through useOverlay */
let opened: Record<string, unknown>[]

function exportOf(id: string, state = 'running', expiresInMs = 3_600_000) {
  return { id, scanId: 'scan', state, format: 'jsonl', rows: 0, bytes: 0, error: null, expiresAt: new Date(Date.now() + expiresInMs).toISOString() }
}

function failure(status: number): () => never {
  return () => {
    throw Object.assign(new Error(`status ${status}`), { status })
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  answers = []
  reads = 0
  downloads = true
  toasts = []
  followed = []
  opened = []
  vi.stubGlobal('useCursorList', useCursorList)
  vi.stubGlobal('apiQuery', (query: Record<string, unknown>) => query)
  vi.stubGlobal('toApiError', (cause: unknown) => cause)
  vi.stubGlobal('useToast', () => ({ add: (toast: (typeof toasts)[number]) => toasts.push(toast) }))
  vi.stubGlobal('useOverlay', () => ({
    create: () => ({
      open: async (props: Record<string, unknown>) => {
        opened.push(props)
      },
    }),
  }))
  vi.stubGlobal('freshManifestUrl', freshManifestUrl)
  vi.stubGlobal('useInstance', () => ({ features: { value: { downloads } }, downloadsAvailable: async () => downloads }))
  vi.stubGlobal('navigateToDownload', (url: string) => followed.push(url))
  vi.stubGlobal('formatCount', String)
  vi.stubGlobal('formatBytes', String)
  vi.stubGlobal('useApi', () => async (_path: string, options: { method?: string, body?: { id: string, expiresInMs?: number } } = {}) => {
    if (options.method === 'POST') return exportOf(options.body!.id, 'queued', options.body!.expiresInMs)
    reads++
    return (answers.shift() ?? failure(503))()
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Starts an export through create(), which follows it. */
async function start(id: string, expiresInMs?: number): Promise<void> {
  await useExports('scan').create('scan', { id, expiresInMs } as never)
}

describe('exportPollDelay', () => {
  it('doubles from 2 s up to 60 s', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(exportPollDelay)).toEqual([EXPORT_POLL_MS, 4000, 8000, 16_000, 32_000, 60_000, 60_000])
  })
})

describe('following an export', () => {
  it('backs off while reads fail and ends once the export settled', async () => {
    await start('e1')
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(reads).toBe(1)
    await vi.advanceTimersByTimeAsync(4000 - 1)
    expect(reads).toBe(1)
    answers.push(() => exportOf('e1', 'running'))
    await vi.advanceTimersByTimeAsync(1)
    expect(reads).toBe(2)
    // A success resets the interval to 2 s.
    answers.push(() => exportOf('e1', 'ready'))
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(reads).toBe(3)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(reads).toBe(3)
  })

  it('stops for good after a refusal that retrying cannot change', async () => {
    answers.push(failure(403))
    await start('e2')
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(reads).toBe(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(reads).toBe(1)
  })

  it('stops once the export expired', async () => {
    await start('e3', 5000)
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(reads).toBe(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(reads).toBe(1)
  })
})

describe('downloads (TUNNEL-013)', () => {
  const ready = () => ({
    ...exportOf('e4', 'ready'),
    download: { url: 'https://s3.example.com/e4?X-Amz-Signature=x', expiresAt: new Date(Date.now() + 600_000).toISOString() },
  })

  it('offers the download in the ready toast and follows its presigned link on the public URL', async () => {
    answers.push(ready)
    await start('e4')
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(toasts.map((toast) => [toast.title, toast.actions?.map((action) => action.label)])).toEqual([['Export ready', ['Download']]])
    await useExports('scan').download(ready() as never)
    expect(followed).toEqual(['https://s3.example.com/e4?X-Amz-Signature=x'])
  })

  it('only announces a ready export through the tunnel URL and never follows a presigned link there', async () => {
    downloads = false
    answers.push(ready)
    await start('e5')
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.title).toBe('Export ready')
    expect(toasts[0]!.actions).toBeUndefined()
    const before = reads
    await useExports('scan').download(exportOf('e5', 'ready') as never)
    expect(followed).toEqual([])
    expect(reads).toBe(before)
  })
})

describe('exportRows (the exports tab)', () => {
  const at = (minute: number) => `2026-10-25T10:${String(minute).padStart(2, '0')}:00.000Z`
  const item = (id: string, minute: number, state = 'ready', scanId = 'scan') => ({ id, scanId, state, createdAt: at(minute) }) as unknown as Export

  it('puts followed exports of the scan that the list lacks first, newest first', () => {
    const listed = [item('b', 20), item('a', 10)]
    const followed = new Map([['d', item('d', 40, 'running')], ['c', item('c', 30, 'queued')]])
    expect(exportRows(listed, followed, 'scan').map((row) => row.id)).toEqual(['d', 'c', 'b', 'a'])
  })

  it('shows listed exports in their followed state', () => {
    const followed = new Map([['a', item('a', 10, 'ready')]])
    expect(exportRows([item('a', 10, 'running')], followed, 'scan').map((row) => row.state)).toEqual(['ready'])
  })

  it('leaves out exports of other scans and followed exports older than the newest listed one', () => {
    const listed = [item('b', 20)]
    const followed = new Map([['other', item('other', 50, 'running', 'other-scan')], ['old', item('old', 5, 'running')]])
    expect(exportRows(listed, followed, 'scan').map((row) => row.id)).toEqual(['b'])
    expect(exportRows([], followed, 'scan').map((row) => row.id)).toEqual(['old'])
  })
})

describe('parquet exports (UI-RES-024)', () => {
  const MANIFEST = 'https://s3.example.com/p/manifest.json?X-Amz-Signature=m'

  function readyParquet(id: string, manifestExpiresInMs = 600_000, url = MANIFEST) {
    return {
      ...exportOf(id, 'ready'),
      format: 'parquet',
      rows: 3,
      bytes: 9000,
      parquet: {
        // One of the five entries is unlisted: `bytes` counts it, `listedBytes` only the four listed files.
        files: { count: 5, bytes: 1234, listed: 4, listedBytes: 1000, unlisted: 1 },
        manifest: { bytes: 800, sha256: 'a'.repeat(64), download: { url, expiresAt: new Date(Date.now() + manifestExpiresInMs).toISOString() } },
      },
    }
  }

  it('announces a ready parquet export with its listed files and their size and opens its download links from the toast', async () => {
    answers.push(() => readyParquet('p1'))
    await start('p1')
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(toasts.map((toast) => [toast.title, toast.description, toast.actions?.map((action) => action.label)])).toEqual([
      ['Export ready', '3 rows, 4 files (1000)', ['Show download links']],
    ])
    toasts[0]!.actions![0]!.onClick()
    await vi.advanceTimersByTimeAsync(0)
    expect(opened).toHaveLength(1)
    expect((opened[0]!.item as Export).id).toBe('p1')
    // The dialog reads the links itself; the toast never presigns or follows anything.
    expect(followed).toEqual([])
  })

  it('offers the download links through the tunnel URL too', async () => {
    downloads = false
    answers.push(() => readyParquet('p2'))
    await start('p2')
    await vi.advanceTimersByTimeAsync(EXPORT_POLL_MS)
    expect(toasts.map((toast) => toast.actions?.map((action) => action.label))).toEqual([['Show download links']])
    toasts[0]!.actions![0]!.onClick()
    await vi.advanceTimersByTimeAsync(0)
    expect(opened).toHaveLength(1)
  })

  it('follows the presigned link of the export manifest, read again when it expires within 30 s', async () => {
    await useExports('scan').downloadManifest(readyParquet('p3') as never)
    expect(followed).toEqual([MANIFEST])
    expect(reads).toBe(0)

    const renewed = 'https://s3.example.com/p/manifest.json?X-Amz-Signature=renewed'
    answers.push(() => readyParquet('p3', 600_000, renewed))
    await useExports('scan').downloadManifest(readyParquet('p3', 10_000) as never)
    expect(reads).toBe(1)
    expect(followed).toEqual([MANIFEST, renewed])
  })

  it('never follows the export manifest link through the tunnel URL', async () => {
    downloads = false
    await useExports('scan').downloadManifest(readyParquet('p4', 10_000) as never)
    expect(followed).toEqual([])
    expect(reads).toBe(0)
  })
})

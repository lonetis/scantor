import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DisclaimerDoc } from '../../../server/types/documents'
import { ApiError } from '../../../server/utils/errors'
import { parseConfig, setConfigForTesting } from '../../../server/utils/config'
import { FakeCollection } from '../../helpers/fake-collection'

// The disclaimer content (docs/api.md §4.24, data-model.md §4.16, security.md DSC-12): defaults before the first save,
// merges with optimistic concurrency on `revision`, the 10 s cache of the listener, getInstanceInfo and the bootstrap,
// and the preview.

const store = { meta: new FakeCollection<DisclaimerDoc>('meta') }
/** runs once before the next findOneAndUpdate: a concurrent writer */
let beforeWrite: (() => Promise<void>) | null = null
let reads = 0

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => ({
    disclaimerMeta: {
      findOne: (...args: Parameters<FakeCollection<DisclaimerDoc>['findOne']>) => {
        reads++
        return store.meta.findOne(...args)
      },
      findOneAndUpdate: async (...args: Parameters<FakeCollection<DisclaimerDoc>['findOneAndUpdate']>) => {
        const run = beforeWrite
        beforeWrite = null
        await run?.()
        return store.meta.findOneAndUpdate(...args)
      },
    },
  }),
}))

const {
  disclaimerStateOf,
  DISCLAIMER_CACHE_TTL_MS,
  invalidateDisclaimerCache,
  loadDisclaimerState,
  previewDisclaimer,
  publishedDisclaimer,
  publishedDisclaimerUrl,
  toApiDisclaimer,
  updateDisclaimer,
} = await import('../../../server/services/disclaimer/settings')

const URL_ = 'https://disclaimer.example.com'
const ADMIN = '2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33'
const OTHER_ADMIN = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'

function configure(disclaimerUrl: string | null, retentionDays = '90'): void {
  setConfigForTesting(
    parseConfig({
      SCANTOR_PUBLIC_URL: 'https://scantor.example.com',
      SCANTOR_DISCLAIMER_URL: disclaimerUrl ?? '',
      SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS: retentionDays,
    }).config,
  )
}

function doc(overrides: Partial<DisclaimerDoc> = {}): DisclaimerDoc {
  const at = new Date('2026-10-21T09:00:00Z')
  return {
    _id: 'disclaimer',
    enabled: true,
    format: 'markdown',
    title: 'T',
    content: '# Hi\n\n{{optOutForm}}',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    updatedBy: ADMIN,
    ...overrides,
  }
}

async function conflict(run: () => Promise<unknown>): Promise<ApiError> {
  const error = await run().then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(ApiError)
  return error as ApiError
}

beforeEach(() => {
  store.meta.docs.length = 0
  beforeWrite = null
  reads = 0
  configure(URL_)
  invalidateDisclaimerCache()
})

afterEach(() => {
  setConfigForTesting(null)
  vi.useRealTimers()
})

describe('disclaimerStateOf', () => {
  it.each([
    // url,  enabled, content,                       published, formActive
    [URL_, true, '# Hi\n\n{{optOutForm}}', true, true],
    [URL_, true, 'Before {{ optOutForm }} after', true, true],
    [URL_, true, '# Hi', true, false],
    [URL_, true, '{{optoutform}}', true, false],
    [URL_, true, '', false, false],
    [URL_, true, ' \n\t ', false, false],
    [URL_, false, '# Hi\n\n{{optOutForm}}', false, false],
    [null, true, '# Hi\n\n{{optOutForm}}', false, false],
  ] as const)('url %s, enabled %s, content %j: published %s, form active %s', (url, enabled, content, published, formActive) => {
    expect(disclaimerStateOf(doc({ enabled, content }), url)).toMatchObject({ published, formActive })
  })

  it('is unpublished without a document', () => {
    expect(disclaimerStateOf(null, URL_)).toEqual({ doc: null, url: URL_, published: false, formActive: false })
  })
})

describe('getDisclaimer (toApiDisclaimer of a fresh state)', () => {
  it('reads the defaults before the first save', async () => {
    expect(toApiDisclaimer(await loadDisclaimerState({ fresh: true }))).toEqual({
      url: URL_,
      enabled: false,
      format: 'markdown',
      title: '',
      content: '',
      revision: 0,
      published: false,
      formActive: false,
      updatedAt: null,
      updatedBy: null,
    })
    configure(null)
    expect(toApiDisclaimer(await loadDisclaimerState({ fresh: true })).url).toBeNull()
  })

  it('reads fresh, never the cached copy', async () => {
    await store.meta.insertOne(doc({ revision: 3 }))
    expect((await loadDisclaimerState()).doc?.revision).toBe(3)
    // Another process saves.
    await store.meta.updateOne({ _id: 'disclaimer' }, { $set: { revision: 4, title: 'New' } })
    expect((await loadDisclaimerState()).doc?.revision).toBe(3)
    expect(toApiDisclaimer(await loadDisclaimerState({ fresh: true }))).toMatchObject({ revision: 4, title: 'New', updatedAt: '2026-10-21T09:00:00.000Z' })
  })
})

describe('updateDisclaimer', () => {
  it('creates the document on the first save and merges later changes', async () => {
    const first = await updateDisclaimer(ADMIN, { enabled: true, content: '# Hi\n\n{{optOutForm}}' })
    expect(first).toMatchObject({ url: URL_, enabled: true, format: 'markdown', title: '', revision: 1, published: true, formActive: true, updatedBy: ADMIN })
    expect(first.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    expect(store.meta.docs).toHaveLength(1)
    expect(store.meta.docs[0]).toMatchObject({ _id: 'disclaimer', revision: 1, createdAt: expect.any(Date) })
    const createdAt = store.meta.docs[0]!.createdAt

    const second = await updateDisclaimer(OTHER_ADMIN, { title: 'Research scans', format: 'html', revision: 1 })
    expect(second).toMatchObject({
      enabled: true,
      format: 'html',
      title: 'Research scans',
      content: '# Hi\n\n{{optOutForm}}',
      revision: 2,
      updatedBy: OTHER_ADMIN,
    })
    expect(store.meta.docs[0]!.createdAt).toEqual(createdAt)

    const third = await updateDisclaimer(ADMIN, { content: 'no form', enabled: false })
    expect(third).toMatchObject({
      format: 'html',
      title: 'Research scans',
      content: 'no form',
      enabled: false,
      revision: 3,
      published: false,
      formActive: false,
    })
  })

  it('allows enabling without content and without a disclaimer URL (published stays false)', async () => {
    expect(await updateDisclaimer(ADMIN, { enabled: true })).toMatchObject({ enabled: true, published: false, revision: 1 })
    configure(null)
    expect(await updateDisclaimer(ADMIN, { content: '# Hi' })).toMatchObject({ url: null, enabled: true, published: false, revision: 2 })
  })

  it('answers 409 invalidState with the current revision when the given revision is not current', async () => {
    await store.meta.insertOne(doc({ revision: 5 }))
    const error = await conflict(() => updateDisclaimer(ADMIN, { title: 'x', revision: 4 }))
    expect(error.code).toBe('invalidState')
    expect(error.statusCode).toBe(409)
    expect(error.details).toEqual({ revision: 5 })
    expect(store.meta.docs[0]).toMatchObject({ revision: 5, title: 'T' })
    // Before the first save the current revision is 0.
    store.meta.docs.length = 0
    expect((await conflict(() => updateDisclaimer(ADMIN, { title: 'x', revision: 1 }))).details).toEqual({ revision: 0 })
    expect(await updateDisclaimer(ADMIN, { title: 'x', revision: 0 })).toMatchObject({ revision: 1 })
  })

  it('answers 409 when another save wins between the read and the write', async () => {
    await store.meta.insertOne(doc({ revision: 2 }))
    beforeWrite = async () => {
      await store.meta.updateOne({ _id: 'disclaimer' }, { $set: { revision: 3, title: 'theirs' } })
    }
    const error = await conflict(() => updateDisclaimer(ADMIN, { title: 'mine' }))
    expect(error.code).toBe('invalidState')
    expect(error.details).toEqual({ revision: 3 })
    expect(store.meta.docs[0]).toMatchObject({ revision: 3, title: 'theirs' })
  })

  it('answers 409 when a concurrent first save inserted the document first (duplicate key)', async () => {
    beforeWrite = async () => {
      await store.meta.insertOne(doc({ revision: 1, title: 'theirs' }))
    }
    const error = await conflict(() => updateDisclaimer(ADMIN, { title: 'mine' }))
    expect(error.code).toBe('invalidState')
    expect(error.details).toEqual({ revision: 1 })
    expect(store.meta.docs).toHaveLength(1)
    expect(store.meta.docs[0]).toMatchObject({ title: 'theirs' })
  })

  it('invalidates the cache of this process', async () => {
    await updateDisclaimer(ADMIN, { enabled: true, content: 'v1' })
    expect((await loadDisclaimerState()).doc?.content).toBe('v1')
    await updateDisclaimer(ADMIN, { content: 'v2' })
    expect((await loadDisclaimerState()).doc?.content).toBe('v2')
  })
})

describe('loadDisclaimerState cache', () => {
  it('serves the cached state for 10 s, then reads again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    await store.meta.insertOne(doc({ revision: 1 }))
    expect((await loadDisclaimerState()).doc?.revision).toBe(1)
    await store.meta.updateOne({ _id: 'disclaimer' }, { $set: { revision: 2 } })
    vi.setSystemTime(new Date(Date.parse('2030-01-01T00:00:00Z') + DISCLAIMER_CACHE_TTL_MS - 1))
    expect((await loadDisclaimerState()).doc?.revision).toBe(1)
    vi.setSystemTime(new Date(Date.parse('2030-01-01T00:00:00Z') + DISCLAIMER_CACHE_TTL_MS))
    expect((await loadDisclaimerState()).doc?.revision).toBe(2)
    expect(reads).toBe(2)
  })

  it('shares one read between concurrent loads', async () => {
    await store.meta.insertOne(doc())
    const states = await Promise.all([loadDisclaimerState(), loadDisclaimerState(), loadDisclaimerState()])
    expect(reads).toBe(1)
    expect(new Set(states).size).toBe(1)
  })

  it('never caches what a read that started before an invalidation returned', async () => {
    await store.meta.insertOne(doc({ revision: 1 }))
    const stale = loadDisclaimerState()
    invalidateDisclaimerCache()
    await store.meta.updateOne({ _id: 'disclaimer' }, { $set: { revision: 2 } })
    expect((await stale).doc?.revision).toBe(1)
    expect((await loadDisclaimerState()).doc?.revision).toBe(2)
  })
})

describe('publishedDisclaimer', () => {
  it('is the URL and the form state of a published page, else null', async () => {
    expect(await publishedDisclaimer()).toBeNull()
    expect(await publishedDisclaimerUrl()).toBeNull()
    await store.meta.insertOne(doc())
    invalidateDisclaimerCache()
    expect(await publishedDisclaimer()).toEqual({ url: URL_, formActive: true })
    expect(await publishedDisclaimerUrl()).toBe(URL_)
    await store.meta.updateOne({ _id: 'disclaimer' }, { $set: { content: 'no form' } })
    invalidateDisclaimerCache()
    expect(await publishedDisclaimer()).toEqual({ url: URL_, formActive: false })
    await store.meta.updateOne({ _id: 'disclaimer' }, { $set: { enabled: false } })
    invalidateDisclaimerCache()
    expect(await publishedDisclaimer()).toBeNull()
    await store.meta.updateOne({ _id: 'disclaimer' }, { $set: { enabled: true } })
    configure(null)
    invalidateDisclaimerCache()
    expect(await publishedDisclaimerUrl()).toBeNull()
  })
})

describe('previewDisclaimer', () => {
  it('renders unsaved content with the caller’s address, the configured URL and the live form', async () => {
    const { html } = await previewDisclaimer(
      { format: 'markdown', title: 'Preview', content: '{{visitorIp}} {{disclaimerUrl}}\n\n{{optOutForm}}' },
      '198.51.100.9',
    )
    expect(html).toContain('<title>Preview</title>')
    expect(html).toContain(`<p>198.51.100.9 ${URL_}</p>`)
    expect(html).toContain('<form class="scantor-opt-out" id="opt-out"')
    expect(html).toContain('decided requests are deleted after 90 days')
    // Nothing is saved.
    expect(store.meta.docs).toEqual([])
  })

  it('uses https://disclaimer.invalid without a disclaimer URL and renders no form without the placeholder', async () => {
    configure(null, '0')
    const { html } = await previewDisclaimer({ format: 'html', title: '', content: '<p>{{disclaimerUrl}}</p>' }, '203.0.113.1')
    expect(html).toBe('<p>https://disclaimer.invalid</p>')
    const withForm = await previewDisclaimer({ format: 'html', title: '', content: '{{optOutForm}}' }, '203.0.113.1')
    expect(withForm.html).toContain('decided requests are kept until an administrator deletes them')
  })
})

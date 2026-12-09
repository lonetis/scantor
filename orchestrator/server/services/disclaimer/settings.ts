import type { PreviewDisclaimerBody, UpdateDisclaimerBody } from '#shared/schemas/disclaimer'
import type { Disclaimer, DisclaimerPreview, PublishedDisclaimer } from '#shared/types/disclaimer'
import { hasOptOutFormPlaceholder } from '#shared/utils/disclaimer'
import type { DisclaimerDoc } from '../../types/documents'
import { useConfig } from '../../utils/config'
import { apiError, type ApiError } from '../../utils/errors'
import { useCollections } from '../../utils/mongo'
import { isoDateOrNull } from '../../utils/serialize'
import { clearDisclaimerPageCache, renderDisclaimerPage } from './render'

/*
 * The disclaimer content (docs/api.md §4.24, data-model.md §4.16): the `meta` document `disclaimer`, absent until the
 * first save, written by admins with optimistic concurrency on `revision` (security.md DSC-12). The disclaimer listener,
 * getInstanceInfo and the worker bootstrap read it through a 10 s in-process cache, so a save reaches other processes
 * within 10 s; getDisclaimer reads fresh, so the revision an admin or agent edits is current.
 */

export const DISCLAIMER_CACHE_TTL_MS = 10_000
/** The URL the admin preview shows for {{disclaimerUrl}} while SCANTOR_DISCLAIMER_URL is empty. */
export const PREVIEW_DISCLAIMER_URL = 'https://disclaimer.invalid'

const DOC_ID = 'disclaimer'

export interface DisclaimerState {
  doc: DisclaimerDoc | null
  /** SCANTOR_DISCLAIMER_URL */
  url: string | null
  /** url set && enabled && content non-empty (after trim) */
  published: boolean
  /** published && the content contains {{optOutForm}} */
  formActive: boolean
}

/** The state of a stored document (or none) under a disclaimer URL. */
export function disclaimerStateOf(doc: DisclaimerDoc | null, url: string | null): DisclaimerState {
  const published = url !== null && doc !== null && doc.enabled && doc.content.trim() !== ''
  return { doc, url, published, formActive: published && hasOptOutFormPlaceholder(doc.content) }
}

let cache: { state: DisclaimerState; expiresAt: number } | null = null
let loading: { generation: number; promise: Promise<DisclaimerState> } | null = null
/** +1 per invalidation: a read that started before one never fills the cache with what it read. */
let generation = 0

async function readState(startedIn: number): Promise<DisclaimerState> {
  const doc = await useCollections().disclaimerMeta.findOne({ _id: DOC_ID })
  const state = disclaimerStateOf(doc, useConfig().disclaimerUrl)
  if (startedIn === generation) {
    // A reload that sees another revision frees the page prepared for the old one.
    if (cache !== null && cache.state.doc?.revision !== doc?.revision) clearDisclaimerPageCache()
    cache = { state, expiresAt: Date.now() + DISCLAIMER_CACHE_TTL_MS }
  }
  return state
}

/** The disclaimer state, cached 10 s in-process (concurrent reloads share one read); `fresh` bypasses the cache. */
export async function loadDisclaimerState(options: { fresh?: boolean } = {}): Promise<DisclaimerState> {
  if (options.fresh) return readState(generation)
  if (cache !== null && cache.expiresAt > Date.now()) return cache.state
  if (loading?.generation !== generation) {
    const entry = {
      generation,
      promise: readState(generation).finally(() => {
        if (loading === entry) loading = null
      }),
    }
    loading = entry
  }
  return loading.promise
}

/** Clears the state cache and the rendered-page cache (render.ts). */
export function invalidateDisclaimerCache(): void {
  generation++
  cache = null
  loading = null
  clearDisclaimerPageCache()
}

/** `InstanceInfo.disclaimer` and the worker bootstrap: the published page or null (cached like loadDisclaimerState). */
export async function publishedDisclaimer(): Promise<PublishedDisclaimer | null> {
  const state = await loadDisclaimerState()
  return state.published && state.url !== null ? { url: state.url, formActive: state.formActive } : null
}

/** The URL task code gets (SCANTOR_DISCLAIMER_URL) while the page is published, else null. */
export async function publishedDisclaimerUrl(): Promise<string | null> {
  return (await publishedDisclaimer())?.url ?? null
}

export function toApiDisclaimer(state: DisclaimerState): Disclaimer {
  const { doc } = state
  return {
    url: state.url,
    enabled: doc?.enabled ?? false,
    format: doc?.format ?? 'markdown',
    title: doc?.title ?? '',
    content: doc?.content ?? '',
    revision: doc?.revision ?? 0,
    published: state.published,
    formActive: state.formActive,
    updatedAt: isoDateOrNull(doc?.updatedAt),
    updatedBy: doc?.updatedBy ?? null,
  }
}

function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

async function revisionConflict(): Promise<ApiError> {
  const current = await useCollections().disclaimerMeta.findOne({ _id: DOC_ID }, { projection: { revision: 1 } })
  const revision = current?.revision ?? 0
  return apiError('invalidState', `the disclaimer was saved meanwhile (revision ${revision}); read it again and apply the change to that revision`, {
    revision,
  })
}

/**
 * Merges a change into the disclaimer content (omitted fields keep their value) and saves it as the next revision.
 * The write is conditional on the revision it read, so a concurrent save is a 409 `invalidState` with the current
 * `revision`, as is a `body.revision` that is not the current one.
 */
export async function updateDisclaimer(adminId: string, body: UpdateDisclaimerBody): Promise<Disclaimer> {
  const { disclaimerMeta } = useCollections()
  const current = await disclaimerMeta.findOne({ _id: DOC_ID })
  const revision = current?.revision ?? 0
  if (body.revision !== undefined && body.revision !== revision) throw await revisionConflict()
  const now = new Date()
  const fields = {
    enabled: body.enabled ?? current?.enabled ?? false,
    format: body.format ?? current?.format ?? 'markdown',
    title: body.title ?? current?.title ?? '',
    content: body.content ?? current?.content ?? '',
  }
  let saved: DisclaimerDoc | null
  try {
    saved = await disclaimerMeta.findOneAndUpdate(
      { _id: DOC_ID, revision },
      { $set: { ...fields, revision: revision + 1, updatedAt: now, updatedBy: adminId }, $setOnInsert: { createdAt: now } },
      // Only the first save inserts; a concurrent first save makes the second insert a duplicate key.
      { upsert: current === null, returnDocument: 'after' },
    )
  } catch (error) {
    if (isDuplicateKey(error)) throw await revisionConflict()
    throw error
  }
  if (saved === null) throw await revisionConflict()
  invalidateDisclaimerCache()
  return toApiDisclaimer(disclaimerStateOf(saved, useConfig().disclaimerUrl))
}

/**
 * Renders unsaved content with the public renderer: {{visitorIp}} is the caller's client address, {{disclaimerUrl}}
 * the configured URL (PREVIEW_DISCLAIMER_URL without one), and the form shows as on the live page.
 */
export async function previewDisclaimer(body: PreviewDisclaimerBody, visitorIp: string): Promise<DisclaimerPreview> {
  const config = useConfig()
  const html = renderDisclaimerPage({
    format: body.format,
    title: body.title,
    content: body.content,
    disclaimerUrl: config.disclaimerUrl ?? PREVIEW_DISCLAIMER_URL,
    visitorIp,
    formActive: hasOptOutFormPlaceholder(body.content),
    slot: { kind: 'form' },
    retentionDays: config.optOutRequestRetentionDays,
  })
  return { html }
}

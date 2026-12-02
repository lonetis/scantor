import { createHash, randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { TERMINAL_TEST_RUN_STATES, type UploadKind } from '#shared/utils/enums'
import type { Page } from '#shared/types/common'
import type { GroupRef } from '#shared/types/groups'
import type { Upload } from '#shared/types/uploads'
import type { UploadDoc } from '../../types/documents'
import { loadOwned, referenceFilter, resolveTargetSpace, spacesOf } from '../../utils/authz'
import { ByteCap } from '../../utils/byte-cap'
import { apiError } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { type Logger, useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { findPage } from '../../utils/pagination'
import type { UserPrincipal } from '../../utils/principal'
import { copyObject, deleteObject, isS3NotFound, uploadStream } from '../../utils/s3'
import { isoDate, isoDateOrNull } from '../../utils/serialize'
import { loadGroupRefs, spaceFieldsOf } from '../groups/refs'
import { writeEvent } from '../scans/events'

// Uploaded list files for templates (docs/api.md §4.9, docs/data-model.md §4.10, security.md WS-9): the body streams
// into a temporary S3 object under SCANTOR_MAX_UPLOAD_BYTES while its SHA-256 and non-empty lines are counted; it is
// never buffered whole, and a body over the cap is not read further (413). An upload lives in a space (the caller's
// personal space or a group, docs/data-model.md §2.2) and is de-duplicated per space by content hash. Every upload has
// its own object `uploads/<uploadId>` (legacy uploads keep their stored `uploads/<userId>/<sha256>` key), so moving an
// upload to another space changes only its document, and deleting it deletes exactly its object.

export const UPLOAD_CONTENT_TYPES = ['text/plain', 'application/octet-stream'] as const

export function toApiUpload(doc: UploadDoc, refs: ReadonlyMap<string, GroupRef>): Upload {
  return {
    id: doc._id,
    userId: doc.userId,
    ...spaceFieldsOf(doc, refs),
    kind: doc.kind,
    name: doc.name,
    contentType: doc.contentType,
    bytes: doc.bytes,
    sha256: doc.sha256,
    lines: doc.lines,
    lastUsedAt: isoDateOrNull(doc.lastUsedAt),
    createdAt: isoDate(doc.createdAt),
  }
}

async function representation(doc: UploadDoc): Promise<Upload> {
  return toApiUpload(doc, await loadGroupRefs([doc.groupId]))
}

/** The S3 key of a new upload: one object per upload document. */
export function uploadKey(uploadId: string): string {
  return `uploads/${uploadId}`
}

/** Deletes an object; one that is already gone counts as deleted. */
async function deleteObjectQuietly(key: string, log: Logger): Promise<void> {
  try {
    await deleteObject(key)
  } catch (error) {
    if (!isS3NotFound(error)) throw error
    log.debug('upload object already gone', { key })
  }
}

/** The media type of an upload body, or 415 when it is not text/plain or application/octet-stream. */
export function uploadContentType(header: string | undefined): string {
  const type = (header ?? '').split(';')[0]!.trim().toLowerCase()
  if (!(UPLOAD_CONTENT_TYPES as readonly string[]).includes(type)) {
    throw apiError('unsupportedMediaType', 'the upload body must be text/plain or application/octet-stream')
  }
  return type
}

/** Counts lines that contain anything besides ASCII whitespace, across chunk boundaries. */
export class LineCounter {
  lines = 0
  private current = false

  update(chunk: Buffer): void {
    for (const byte of chunk) {
      if (byte === 0x0a) {
        if (this.current) this.lines++
        this.current = false
      } else if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d && byte !== 0x0b && byte !== 0x0c) {
        this.current = true
      }
    }
  }

  finish(): number {
    if (this.current) this.lines++
    this.current = false
    return this.lines
  }
}

function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

export interface CreateUploadInput {
  body: Readable
  contentType: string
  name: string
  kind: UploadKind
  maxBytes: number
  /** the target space: a group id or name; omitted or null is the caller's personal space */
  group?: string | null
}

/**
 * Streams an upload into S3 in the target space. Returns the upload and whether it was created (false: identical
 * content existed in that space). The target space is resolved before the body is read (404 for a group the caller is
 * not a member of).
 */
export async function createUpload(principal: UserPrincipal, input: CreateUploadInput): Promise<{ upload: Upload; created: boolean }> {
  const target = await resolveTargetSpace(principal, input.group)
  const log = useLogger('uploads')
  const tmpKey = `tmp/uploads/${randomUUID()}`
  const hash = createHash('sha256')
  const counter = new LineCounter()
  const cap = new ByteCap(input.maxBytes, (chunk) => {
    hash.update(chunk)
    counter.update(chunk)
  })
  // The request is piped, never destroyed: at the cap the pipe only pauses it, so the 413 still reaches the client.
  input.body.once('error', (error) => cap.destroy(error))
  try {
    await uploadStream(tmpKey, input.body.pipe(cap), input.contentType)
  } catch (error) {
    await deleteObject(tmpKey).catch((deleteError: unknown) => log.warn('deleting a temporary upload failed', { key: tmpKey, err: deleteError }))
    if (cap.exceeded) throw apiError('payloadTooLarge', `the upload exceeds ${input.maxBytes} bytes`, { limit: input.maxBytes })
    throw error
  }

  const bytes = cap.bytes
  const sha256 = hash.digest('hex')
  const lines = counter.finish()
  const { uploads } = useCollections()
  try {
    const existing = await uploads.findOne({ spaceId: target.spaceId, sha256 })
    if (existing) return { upload: await representation(existing), created: false }
    const id = randomUUID()
    const key = uploadKey(id)
    await copyObject(tmpKey, key)
    const now = new Date()
    const doc: UploadDoc = {
      _id: id,
      userId: principal.user.id,
      spaceId: target.spaceId,
      groupId: target.groupId,
      kind: input.kind,
      name: input.name,
      contentType: input.contentType,
      bytes,
      sha256,
      lines,
      key,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    }
    try {
      await uploads.insertOne(doc)
    } catch (error) {
      if (!isDuplicateKey(error)) throw error
      // Another request stored the same content in this space first: its document wins, this copy goes.
      await deleteObjectQuietly(key, log)
      const raced = await uploads.findOne({ spaceId: target.spaceId, sha256 })
      if (!raced) throw error
      return { upload: await representation(raced), created: false }
    }
    // deleteGroup marks the group before it counts its documents: either it counted this upload or the mark is seen here.
    if (target.groupId !== null && !(await isLiveGroup(target.groupId))) {
      await uploads.deleteOne({ _id: id })
      await deleteObjectQuietly(key, log)
      throw apiError('notFound', 'group not found')
    }
    return { upload: await representation(doc), created: true }
  } finally {
    await deleteObject(tmpKey).catch((error: unknown) => log.warn('deleting a temporary upload failed', { key: tmpKey, err: error }))
  }
}

/**
 * listUploads: the uploads of ONE space (docs/api.md §1.3), which are exactly what a scan or test run there may
 * reference: the personal space by default (admins too), a group the caller is a member of (admins: any group), or
 * with `userId` another user's personal space (admins only). Newest first.
 */
export async function listUploads(
  principal: UserPrincipal,
  query: { limit?: number; cursor?: string; group?: string; userId?: string },
): Promise<Page<Upload>> {
  const filter = await referenceFilter(principal, { group: query.group, userId: query.userId })
  const page = await findPage(useCollections().uploads, filter, query, (doc) => doc)
  const refs = await loadGroupRefs(page.items.map((doc) => doc.groupId))
  return { items: page.items.map((doc) => toApiUpload(doc, refs)), nextCursor: page.nextCursor }
}

/** `{uploadId}`: an upload of a space the caller can access (admins: any), else 404. */
export async function loadUpload(principal: UserPrincipal, uploadId: string): Promise<UploadDoc> {
  return loadOwned(useCollections().uploads, uploadId.toLowerCase(), principal, { what: 'upload' })
}

export async function getUpload(principal: UserPrincipal, uploadId: string): Promise<Upload> {
  return representation(await loadUpload(principal, uploadId))
}

const NOT_DELETED = { $ne: 'deleted' as const }

/**
 * Deletes an upload unless a scan (any state but `deleted`) references it: 409 uploadInUse with the number of those
 * scans in `details.scans`, plus `details.scanId` of one of them only when the caller can access it.
 */
export async function deleteUpload(principal: UserPrincipal, uploadId: string): Promise<void> {
  const { uploads, scans } = useCollections()
  const doc = await loadUpload(principal, uploadId)
  const referencing = await scans.countDocuments({ uploadIds: doc._id, state: NOT_DELETED })
  if (referencing > 0) {
    const visible = await scans.findOne(
      principal.isAdmin ? { uploadIds: doc._id, state: NOT_DELETED } : { uploadIds: doc._id, state: NOT_DELETED, spaceId: { $in: spacesOf(principal) } },
      { projection: { _id: 1 } },
    )
    const message = visible
      ? `scan ${visible._id} references this upload`
      : `${referencing} ${referencing === 1 ? 'scan references' : 'scans reference'} this upload`
    throw apiError('uploadInUse', message, visible ? { scans: referencing, scanId: visible._id } : { scans: referencing })
  }
  // Conditional on the space, so an upload moved meanwhile is not deleted by someone of its old space.
  const result = await uploads.deleteOne({ _id: doc._id, spaceId: doc.spaceId })
  if (result.deletedCount === 0) throw apiError('notFound', 'upload not found')
  // Every upload has its own object (one document per key, legacy keys included), so the object goes too.
  await deleteObjectQuietly(doc.key, useLogger('uploads'))
}

/**
 * moveUpload (docs/api.md §4.9): rebinds `doc` (loaded with loadUpload) to another space the caller may create in
 * (`group`; null: the caller's personal space). Metadata only: the object key does not depend on the space. No-op when
 * it is already there. 409 alreadyExists when the target space holds an upload with the same content (`details.uploadId`), 409 uploadInUse
 * while a scan (any state but deleted) or an unfinished test run outside the target space references it (counts only,
 * never ids). Writes `upload.moved` into the new space.
 */
export async function moveUpload(principal: UserPrincipal, doc: UploadDoc, group: string | null): Promise<Upload> {
  const { uploads, scans, testRuns } = useCollections()
  const target = await resolveTargetSpace(principal, group)
  if (target.spaceId === doc.spaceId) return representation(doc)
  const twin = await uploads.findOne({ spaceId: target.spaceId, sha256: doc.sha256 }, { projection: { _id: 1 } })
  if (twin) throw apiError('alreadyExists', 'the target space already holds an upload with the same content', { uploadId: twin._id })
  const outside = { $ne: target.spaceId }
  const [scanCount, testRunCount] = await Promise.all([
    scans.countDocuments({ uploadIds: doc._id, state: NOT_DELETED, spaceId: outside }),
    // test runs record the uploads their configs reference in `uploadIds`
    testRuns.countDocuments({ uploadIds: doc._id, state: { $nin: [...TERMINAL_TEST_RUN_STATES] }, spaceId: outside }),
  ])
  if (scanCount + testRunCount > 0) {
    throw apiError('uploadInUse', 'scans or test runs outside the target space reference this upload; move or delete them first', {
      scans: scanCount,
      testRuns: testRunCount,
    })
  }
  let moved: UploadDoc | null
  try {
    moved = await uploads.findOneAndUpdate(
      { _id: doc._id, spaceId: doc.spaceId },
      { $set: { spaceId: target.spaceId, groupId: target.groupId, updatedAt: new Date() } },
      { returnDocument: 'after' },
    )
  } catch (error) {
    if (isDuplicateKey(error)) throw apiError('alreadyExists', 'the target space already holds an upload with the same content')
    throw error
  }
  if (!moved) throw apiError('notFound', 'upload not found')
  if (target.groupId !== null && !(await isLiveGroup(target.groupId))) {
    await uploads
      .updateOne({ _id: doc._id, spaceId: target.spaceId }, { $set: { spaceId: doc.spaceId, groupId: doc.groupId, updatedAt: new Date() } })
      .catch((error: unknown) => useLogger('uploads').warn('rolling back an upload move failed', { uploadId: doc._id, err: error }))
    throw apiError('notFound', 'group not found')
  }
  await writeEvent({
    type: 'upload.moved',
    level: 'info',
    userId: moved.userId,
    spaceId: moved.spaceId,
    groupId: moved.groupId,
    message: `upload ${moved.name} moved`,
    data: { uploadId: moved._id, from: { groupId: doc.groupId }, to: { groupId: moved.groupId }, by: principal.user.id },
  })
  return representation(moved)
}

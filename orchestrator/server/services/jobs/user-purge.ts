import type { JobDoc } from '../../types/documents'
import { FatalJobError, type JobContext, type JobKindDefinition } from '../../utils/jobs'
import type { Logger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { deleteObject, isS3NotFound } from '../../utils/s3'
import { registerUserPurgeStep, type UserPurgeContext, userPurgeSteps } from '../../utils/user-purge'
import { deleteAuthUser } from '../../utils/users'
import { deleteExportObjects, EXPORT_DELETED, stopExportWrites } from '../exports/objects'
import { isReferencedByLiveScan } from '../uploads/orphans'

// The `userPurge` job kind (reconciler component, concurrency 1; docs/data-model.md §4.12, §5). It runs the
// registered purge steps in order; the cursor records the next step, so a job restarted after a lease expiry
// resumes there. The foundation registers the steps for exports, uploads, credentials, events, jobs and the
// better-auth user; the domain areas register theirs (server/utils/user-purge.ts).
//
// Every step deletes the user's PERSONAL space only (`spaceId: userId, groupId: null`): documents of group spaces the
// user created stay with their group (their `userId` keeps naming the deleted creator). S3 objects are deleted per
// document by their stored key, never by a `<prefix>/<userId>/` prefix: keys of group documents and of documents
// that moved may carry the creator's id too. A parquet export's stored key is its own prefix
// (`exports/<scanId>/<exportId>/`), deleted only after EXPORT_PREFIX matched (services/exports/objects.ts).

export const userPurgeJobKind: JobKindDefinition = {
  component: 'reconciler',
  concurrency: 1,
  maxAttempts: 10,
  async handler(job: JobDoc, ctx: JobContext) {
    const userId = job.subject.id
    if (job.subject.kind !== 'user') throw new FatalJobError('invalidSubject', `userPurge needs a user subject, got ${job.subject.kind}`)
    const plan = userPurgeSteps()
    const resumeAt = typeof job.cursor.step === 'string' ? plan.findIndex((step) => step.name === job.cursor.step) : 0
    const start = Math.max(0, resumeAt)
    for (let index = start; index < plan.length; index++) {
      const step = plan[index]!
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error('aborted')
      await ctx.saveCursor({ step: step.name }, { done: index, total: plan.length })
      ctx.log.info('user purge step', { step: step.name, userId })
      await step.run({ userId, job, log: ctx.log, config: ctx.config, signal: ctx.signal })
    }
    await ctx.setProgress(plan.length, plan.length)
  },
}

/** The documents of the user's personal space (docs/data-model.md §2.2). */
export function personalSpaceFilter(userId: string): { spaceId: string; groupId: null } {
  return { spaceId: userId, groupId: null }
}

/** Deletes an object; one that is already gone counts as deleted. */
async function deleteObjectQuietly(key: string, log: Logger): Promise<void> {
  try {
    await deleteObject(key)
  } catch (error) {
    if (!isS3NotFound(error)) throw error
    log.debug('object already gone', { key })
  }
}

/**
 * Step 30: the exports of the personal space (first all their writes stop: queued and running ones fail and their jobs
 * are cancelled; then per export the objects by the stored key: the object, or a parquet export's prefix; then the
 * document). Objects already gone count as deleted.
 */
export async function purgeUserExports({ userId, log, signal }: UserPurgeContext): Promise<void> {
  const { exports } = useCollections()
  await stopExportWrites(personalSpaceFilter(userId), EXPORT_DELETED)
  for (const doc of await exports.find(personalSpaceFilter(userId), { projection: { _id: 1, key: 1 } }).toArray()) {
    signal.throwIfAborted()
    await deleteExportObjects(doc, log)
    await exports.deleteOne({ _id: doc._id })
  }
}

/**
 * Step 90: the uploads of the personal space, each with its object (by key). An upload that a live scan of another
 * space still references (the scan was moved into a group after it started) stays where it is, in the personal space,
 * where only admins reach it: the scan keeps running and retrying (workers load uploads by id), a restart answers 404.
 * It is never handed to the scan's space, whose members could then read the deleted user's file. Once no live scan
 * references it any more, the scanDelete job or the purge of the scan's space deletes it (services/uploads/orphans.ts).
 */
export async function purgeUserUploads({ userId, log, signal }: UserPurgeContext): Promise<void> {
  const { uploads } = useCollections()
  for (const doc of await uploads.find(personalSpaceFilter(userId), { projection: { _id: 1, key: 1 } }).toArray()) {
    signal.throwIfAborted()
    if (await isReferencedByLiveScan(doc._id)) {
      log.info('kept an upload of a deleted user that a scan of another space references', { uploadId: doc._id })
      continue
    }
    await deleteObjectQuietly(doc.key, log)
    await uploads.deleteOne({ _id: doc._id, ...personalSpaceFilter(userId) })
  }
}

/** Registers the foundation's purge steps (server/plugins/10.components.ts). */
export function registerFoundationPurgeSteps(): void {
  registerUserPurgeStep({ name: 'exports', order: 30, run: purgeUserExports })
  registerUserPurgeStep({ name: 'uploads', order: 90, run: purgeUserUploads })
  registerUserPurgeStep({
    name: 'credentials',
    order: 100,
    async run({ userId }) {
      await useCollections().credentials.deleteMany(personalSpaceFilter(userId))
    },
  })
  registerUserPurgeStep({
    name: 'events',
    order: 110,
    async run({ userId }) {
      // Scan events went with their scans (step 40); one still in the personal space belongs to a scan that moved
      // away and stays with it (events expire by TTL).
      await useCollections().events.deleteMany({ ...personalSpaceFilter(userId), scanId: { $exists: false } })
    },
  })
  registerUserPurgeStep({
    name: 'jobs',
    order: 120,
    async run({ userId, job }) {
      // The jobs of the personal space (and the user's own notification jobs), never this purge job.
      await useCollections().jobs.deleteMany({ ...personalSpaceFilter(userId), _id: { $ne: job._id } })
    },
  })
  registerUserPurgeStep({
    name: 'user',
    order: 1000,
    async run({ userId }) {
      await deleteAuthUser(userId)
    },
  })
}

import type { GroupDoc, JobDoc } from '../../types/documents'
import { runGroupMembershipHooks } from '../../utils/groups'
import { FatalJobError, type JobContext, type JobKindDefinition } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { purgeGroupDirs } from '../helpers/ops'
import { clearGroupDeletion, groupUsage, isGroupInUse } from './index'

// Group deletion (docs/api.md deleteGroup, docs/data-model.md §4.22 `groupDelete`): the API marked the empty group
// (`deletingAt`, invisible from then on); this job (reconciler component, concurrency 1, cursor `{phase}`) checks that
// the space is still empty, runs the membership hooks of every member (`deleted`: their editors stop when they mount the
// group's workspace), purges the group workspace `groups/<id>` with a helper, deletes the finished jobs and the events
// of the space and finally the group document. Every phase is idempotent. A final failure clears the mark again, so the
// group reappears and the deletion can be requested anew.

export const GROUP_DELETE_PHASES = ['check', 'editors', 'workspace', 'history', 'group'] as const
export type GroupDeletePhase = (typeof GROUP_DELETE_PHASES)[number]

/** Runs the membership hooks of every member, all of them also after one failed; throws at the end when any failed. */
async function stopMembers(group: GroupDoc, ctx: JobContext): Promise<void> {
  const failed: string[] = []
  for (const memberId of group.memberIds) {
    ctx.signal.throwIfAborted()
    try {
      await runGroupMembershipHooks(memberId, group._id, 'deleted', ctx.log)
    } catch {
      failed.push(memberId)
    }
  }
  if (failed.length > 0) throw new Error(`group membership hooks failed for ${failed.length} member(s) of group ${group._id}`)
}

async function runPhase(phase: GroupDeletePhase, group: GroupDoc, ctx: JobContext): Promise<void> {
  const { jobs, events, groups } = useCollections()
  switch (phase) {
    case 'check': {
      // A create re-checks the mark after its insert and rolls back; anything still here was not created that way.
      const usage = await groupUsage(group._id)
      if (isGroupInUse(usage)) throw new FatalJobError('groupInUse', `group ${group._id} still holds resources: ${JSON.stringify(usage)}`)
      return
    }
    case 'editors':
      await stopMembers(group, ctx)
      return
    case 'workspace':
      await purgeGroupDirs(group._id)
      return
    case 'history':
      // finished jobs only: this job is active and stays until its TTL
      await jobs.deleteMany({ spaceId: group._id, active: false })
      await events.deleteMany({ spaceId: group._id })
      return
    case 'group': {
      const { deletedCount } = await groups.deleteOne({ _id: group._id, deletingAt: { $ne: null } })
      // the mark was cleared while the job ran (it never is while the job is active, but never delete a live group)
      if (deletedCount === 0 && (await groups.findOne({ _id: group._id }, { projection: { _id: 1 } }))) {
        throw new FatalJobError('invalidState', `group ${group._id} is no longer being deleted`)
      }
      return
    }
  }
}

export const groupDeleteJobKind: JobKindDefinition = {
  component: 'reconciler',
  concurrency: 1,
  maxAttempts: 10,
  backoff: { initialMs: 10_000, maxMs: 300_000 },
  async handler(job: JobDoc, ctx: JobContext) {
    if (job.subject.kind !== 'group') throw new FatalJobError('invalidSubject', `groupDelete needs a group subject, got ${job.subject.kind}`)
    const group = await useCollections().groups.findOne({ _id: job.subject.id })
    if (!group) return
    if (!group.deletingAt) throw new FatalJobError('invalidState', `group ${group._id} is not being deleted`)
    const resume = GROUP_DELETE_PHASES.indexOf(job.cursor.phase as GroupDeletePhase)
    for (let index = Math.max(0, resume); index < GROUP_DELETE_PHASES.length; index++) {
      const phase = GROUP_DELETE_PHASES[index]!
      ctx.signal.throwIfAborted()
      await ctx.saveCursor({ phase }, { done: index, total: GROUP_DELETE_PHASES.length })
      await runPhase(phase, group, ctx)
    }
    await ctx.setProgress(GROUP_DELETE_PHASES.length, GROUP_DELETE_PHASES.length)
    ctx.log.info('group deleted', { groupId: group._id, name: group.name })
  },
  async onFailed(job) {
    if (job.subject.kind === 'group') await clearGroupDeletion(job.subject.id)
  },
}

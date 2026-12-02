import { randomUUID } from 'node:crypto'
import type { Filter } from 'mongodb'
import type { CreateGroupBody, ListGroupsQuery, UpdateGroupBody } from '#shared/schemas/groups'
import type { JobRef, Page } from '#shared/types/common'
import type { Group, GroupMember, GroupRef, GroupSummary, GroupUsage } from '#shared/types/groups'
import type { GroupDoc, JobDoc } from '../../types/documents'
import { resolveGroup } from '../../utils/authz'
import { useConfig } from '../../utils/config'
import { type ApiError, apiError, invalidState } from '../../utils/errors'
import { GROUP_MAX_MEMBERS, runGroupMembershipHooks, USER_MAX_GROUPS } from '../../utils/groups'
import { createJob } from '../../utils/jobs'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { findPage } from '../../utils/pagination'
import type { UserPrincipal } from '../../utils/principal'
import type { UserPurgeStep } from '../../utils/user-purge'
import { toJobRef } from '../jobs/mappers'
import { toApiGroup, toGroupRef, toGroupSummary } from './mappers'

// Groups (docs/api.md §4 groups, docs/auth.md §6.5, docs/data-model.md §4.22): admin-managed sets of users that share
// a group space, without roles. Admins create, update and delete groups and manage members; members read their groups.
// A group is addressed by id or name (resolveGroup: members and admins; a group that is being deleted is 404, except
// to admins in getGroup and deleteGroup). Removing a member runs the membership hooks (the editor stops when it mounts
// the group). A group that still holds resources cannot be deleted (409 groupInUse): the deletion marks the group first
// and counts after, and creates into a group re-check the mark after their insert, so a resource never lands in a group
// that is being deleted.

const log = useLogger('groups')

function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

// ── reading ─────────────────────────────────────────────────────────────────

/** Members in `memberIds` order with their names; emails only for admins. A user that vanished keeps an empty name. */
async function membersOf(doc: GroupDoc, withEmail: boolean): Promise<GroupMember[]> {
  if (doc.memberIds.length === 0) return []
  const users = await useCollections()
    .authUsers.find({ _id: { $in: doc.memberIds } }, { projection: { _id: 1, name: 1, email: 1 } })
    .toArray()
  const byId = new Map(users.map((user) => [user._id, user]))
  return doc.memberIds.map((id) => {
    const user = byId.get(id)
    const member: GroupMember = { id, name: user?.name ?? '' }
    if (withEmail && user) member.email = user.email
    return member
  })
}

/**
 * The documents of a group space: tasks and scripts (also those being deleted or moved out, whose folder is still in
 * the group's workspace), scans (until `deleted`), uploads and credentials.
 */
export async function groupUsage(groupId: string): Promise<GroupUsage> {
  const { tasks, scripts, scans, uploads, credentials } = useCollections()
  const inSpaceOrMovingOut = { $or: [{ spaceId: groupId }, { 'moving.from.spaceId': groupId }] }
  const [taskCount, scriptCount, scanCount, uploadCount, credentialCount] = await Promise.all([
    tasks.countDocuments(inSpaceOrMovingOut),
    scripts.countDocuments(inSpaceOrMovingOut),
    scans.countDocuments({ spaceId: groupId, state: { $ne: 'deleted' } }),
    uploads.countDocuments({ spaceId: groupId }),
    credentials.countDocuments({ spaceId: groupId }),
  ])
  return { tasks: taskCount, scripts: scriptCount, scans: scanCount, uploads: uploadCount, credentials: credentialCount }
}

export function isGroupInUse(usage: GroupUsage): boolean {
  return Object.values(usage).some((count) => count > 0)
}

async function representation(principal: UserPrincipal, doc: GroupDoc): Promise<Group> {
  const members = await membersOf(doc, principal.isAdmin)
  return toApiGroup(doc, members, principal.isAdmin ? await groupUsage(doc._id) : undefined)
}

/**
 * `listGroups`: users get their own live groups; admins get every group (deleting ones included, marked `deleting`),
 * optionally those with member `userId`. `q` is a name prefix. Newest first.
 */
export async function listApiGroups(principal: UserPrincipal, query: ListGroupsQuery): Promise<Page<GroupSummary>> {
  const clauses: Filter<GroupDoc>[] = []
  const userId = query.userId?.toLowerCase()
  if (principal.isAdmin) {
    if (userId) clauses.push({ memberIds: userId })
  } else {
    if (userId && userId !== principal.user.id) throw apiError('adminRequired', "only admins may list other users' groups")
    clauses.push({ _id: { $in: principal.groupIds }, deletingAt: null })
  }
  if (query.q) clauses.push({ name: { $gte: query.q, $lt: `${query.q}￿` } })
  const filter: Filter<GroupDoc> = clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0]! : { $and: clauses }
  return findPage(useCollections().groups, filter, { limit: query.limit, cursor: query.cursor }, toGroupSummary)
}

/**
 * `getGroup`: members and admins; anything else is 404. Admins also see a group that is being deleted (`deleting`
 * true), so they can follow or resume its deletion.
 */
export async function getApiGroup(principal: UserPrincipal, ref: string): Promise<Group> {
  return representation(principal, await resolveGroup(principal, ref, { includeDeleting: true }))
}

/** The caller's live groups by name (`getAccount`), read fresh. */
export async function groupRefsOfUser(userId: string): Promise<GroupRef[]> {
  const groups = await useCollections()
    .groups.find({ memberIds: userId, deletingAt: null }, { projection: { _id: 1, name: 1 } })
    .sort({ name: 1 })
    .toArray()
  return groups.map(toGroupRef)
}

// ── members ─────────────────────────────────────────────────────────────────

/*
 * Membership writes and their bounds. GROUP_MAX_MEMBERS is part of the add's update filter. USER_MAX_GROUPS spans
 * several group documents, so it is checked before the write (a clear early answer) and again after it: a write that
 * left a user in more than USER_MAX_GROUPS groups (concurrent adds of the same user to different groups) is rolled
 * back, so concurrent adds at the limit may all be refused, but none exceeds it. The same re-check closes the race with
 * a user deletion: an add that passed the first check while the `userPurge` job was being created, and wrote after
 * purge step 5 had removed the user from every group, finds the active job (or, once it finished, no user) and rolls
 * itself back.
 */

/** How many groups the user is a member of (index `{memberIds: 1}`); groups that are being deleted count too. */
async function membershipCount(userId: string): Promise<number> {
  return useCollections().groups.countDocuments({ memberIds: userId })
}

/** The first of `userIds` that is a member of more than `limit` groups, or undefined. */
async function firstAboveLimit(userIds: string[], limit: number): Promise<string | undefined> {
  for (let start = 0; start < userIds.length; start += 25) {
    const chunk = userIds.slice(start, start + 25)
    const counts = await Promise.all(chunk.map(membershipCount))
    const index = counts.findIndex((count) => count > limit)
    if (index >= 0) return chunk[index]
  }
  return undefined
}

function tooManyGroups(userId: string): ApiError {
  return apiError('invalidState', `user ${userId} is already a member of ${USER_MAX_GROUPS} groups`, { limit: USER_MAX_GROUPS })
}

/** Users that may be members: they exist (else 404) and are not being deleted by a `userPurge` job (else 409). */
async function assertUsersJoinable(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return
  const { authUsers, jobs } = useCollections()
  const found = await authUsers.find({ _id: { $in: userIds } }, { projection: { _id: 1 } }).toArray()
  const existing = new Set(found.map((user) => user._id))
  const missing = userIds.find((id) => !existing.has(id))
  if (missing) throw apiError('notFound', `user ${missing} not found`)
  const purge = await jobs.findOne({ kind: 'userPurge', 'subject.id': { $in: userIds }, active: true }, { projection: { _id: 1 } })
  if (purge) throw invalidState('user', 'deleting', [], 'joining a group')
}

/** Before a membership write: the users may join and are below USER_MAX_GROUPS (`limit` = what they may hold now). */
async function assertMembersAddable(userIds: string[]): Promise<void> {
  await assertUsersJoinable(userIds)
  const full = await firstAboveLimit(userIds, USER_MAX_GROUPS - 1)
  if (full) throw tooManyGroups(full)
}

/** After a membership write: the users still may be members and hold at most USER_MAX_GROUPS groups. */
async function assertMembershipsValid(userIds: string[]): Promise<void> {
  await assertUsersJoinable(userIds)
  const over = await firstAboveLimit(userIds, USER_MAX_GROUPS)
  if (over) throw tooManyGroups(over)
}

/**
 * Takes `userId` out of the group again after a refused add (the re-check failed) and runs the membership hooks, in
 * case an editor mounted the group meanwhile (best effort: the editor reaper is the backstop).
 */
async function rollBackAdd(groupId: string, userId: string): Promise<void> {
  try {
    const result = await useCollections().groups.updateOne(
      { _id: groupId, memberIds: userId },
      { $pull: { memberIds: userId }, $set: { updatedAt: new Date() } },
    )
    if (result.modifiedCount > 0) await runGroupMembershipHooks(userId, groupId, 'removed').catch(() => undefined)
  } catch (error) {
    log.error('rolling back a refused group member failed', { groupId, userId, err: error })
  }
}

/**
 * `addGroupMember` (admins): idempotent; 404 for an unknown user or group, 409 invalidState for a user being deleted, a
 * full group (GROUP_MAX_MEMBERS, part of the update's filter) or a user in USER_MAX_GROUPS groups (checked before and
 * after the write, see above).
 */
export async function addGroupMember(principal: UserPrincipal, ref: string, userId: string): Promise<Group> {
  const group = await resolveGroup(principal, ref)
  const id = userId.toLowerCase()
  await assertUsersJoinable([id])
  if (group.memberIds.includes(id)) return representation(principal, group)
  await assertMembersAddable([id])
  const { groups } = useCollections()
  const updated = await groups.findOneAndUpdate(
    // not yet a member, and fewer than GROUP_MAX_MEMBERS members
    { _id: group._id, deletingAt: null, memberIds: { $ne: id }, [`memberIds.${GROUP_MAX_MEMBERS - 1}`]: { $exists: false } } as Filter<GroupDoc>,
    { $addToSet: { memberIds: id }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
  if (!updated) {
    const current = await groups.findOne({ _id: group._id, deletingAt: null })
    if (!current) throw apiError('notFound', 'group not found')
    // a concurrent add of the same user won: idempotent
    if (current.memberIds.includes(id)) return representation(principal, current)
    throw apiError('invalidState', `the group already has ${GROUP_MAX_MEMBERS} members`, { limit: GROUP_MAX_MEMBERS })
  }
  try {
    await assertMembershipsValid([id])
  } catch (error) {
    await rollBackAdd(group._id, id)
    throw error
  }
  return representation(principal, updated)
}

/**
 * `removeGroupMember` (admins): pulls the user, then runs the membership hooks (they stop an editor that mounts the
 * group). The hooks run also when the user was no longer a member, so repeating a removal whose hook failed retries it.
 */
export async function removeGroupMember(principal: UserPrincipal, ref: string, userId: string): Promise<void> {
  const group = await resolveGroup(principal, ref)
  const id = userId.toLowerCase()
  await useCollections().groups.updateOne({ _id: group._id, memberIds: id }, { $pull: { memberIds: id }, $set: { updatedAt: new Date() } })
  await runGroupMembershipHooks(id, group._id, 'removed')
}

/** User purge step 5: the user leaves every group before anything else of the user is deleted. */
export async function removeUserFromGroups(userId: string): Promise<number> {
  const result = await useCollections().groups.updateMany({ memberIds: userId }, { $pull: { memberIds: userId }, $set: { updatedAt: new Date() } })
  return result.modifiedCount
}

export const groupPurgeSteps: UserPurgeStep[] = [
  {
    name: 'group-memberships',
    order: 5,
    async run({ userId }) {
      await removeUserFromGroups(userId)
    },
  },
]

// ── admin ───────────────────────────────────────────────────────────────────

/**
 * `createGroup` (admins): 409 alreadyExists for a taken name (also while a group of that name is being deleted); the
 * members pass the same checks as `addGroupMember`, before and after the insert. A group whose members fail the second
 * check is deleted again (creates into it re-check `isLiveGroup` and roll back).
 */
export async function createGroup(principal: UserPrincipal, body: CreateGroupBody): Promise<Group> {
  const memberIds = [...new Set((body.memberIds ?? []).map((id) => id.toLowerCase()))]
  await assertMembersAddable(memberIds)
  const now = new Date()
  const doc: GroupDoc = {
    _id: randomUUID(),
    name: body.name,
    description: body.description ?? null,
    memberIds,
    canRunPrivileged: body.canRunPrivileged,
    maxWorkers: body.maxWorkers ?? useConfig().userMaxWorkers,
    deletingAt: null,
    createdBy: principal.user.id,
    createdAt: now,
    updatedAt: now,
  }
  const { groups } = useCollections()
  try {
    await groups.insertOne(doc)
  } catch (error) {
    if (isDuplicateKey(error)) throw apiError('alreadyExists', `a group named ${body.name} already exists`)
    throw error
  }
  try {
    await assertMembershipsValid(memberIds)
  } catch (error) {
    await groups.deleteOne({ _id: doc._id }).catch((cause: unknown) => log.error('deleting a refused new group failed', { groupId: doc._id, err: cause }))
    throw error
  }
  return representation(principal, doc)
}

/**
 * `updateGroup` (admins) of `group` (resolved with resolveGroup before the body is read, so an unknown group is 404
 * first): description, privileged flag and worker cap; the name never changes.
 */
export async function updateGroup(principal: UserPrincipal, group: GroupDoc, body: UpdateGroupBody): Promise<Group> {
  const patch: Partial<GroupDoc> = { updatedAt: new Date() }
  if (body.description !== undefined) patch.description = body.description
  if (body.canRunPrivileged !== undefined) patch.canRunPrivileged = body.canRunPrivileged
  if (body.maxWorkers !== undefined) patch.maxWorkers = body.maxWorkers
  const updated = await useCollections().groups.findOneAndUpdate({ _id: group._id, deletingAt: null }, { $set: patch }, { returnDocument: 'after' })
  if (!updated) throw apiError('notFound', 'group not found')
  return representation(principal, updated)
}

function usageMessage(usage: GroupUsage): string {
  const parts = Object.entries(usage)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${count === 1 ? kind.replace(/s$/, '') : kind}`)
  return `the group still holds ${parts.join(', ')}; move or delete them first`
}

/** Clears the deletion mark set at `deletingAt` (a refused or failed deletion). */
export async function clearGroupDeletion(groupId: string, deletingAt?: Date): Promise<void> {
  const filter: Filter<GroupDoc> = deletingAt ? { _id: groupId, deletingAt } : { _id: groupId, deletingAt: { $ne: null } }
  await useCollections().groups.updateOne(filter, { $set: { deletingAt: null, updatedAt: new Date() } })
}

async function activeGroupDeleteJob(groupId: string): Promise<JobDoc | null> {
  return useCollections().jobs.findOne({ kind: 'groupDelete', 'subject.id': groupId, active: true })
}

/**
 * Clears the mark `deletingAt` after a refused or failed request, unless a `groupDelete` job exists by now (a
 * concurrent request created it; its mark stays). A failure here is logged: the group stays marked, and an admin's
 * next deleteGroup resumes it.
 */
async function releaseDeletionMark(groupId: string, deletingAt: Date): Promise<void> {
  try {
    if (!(await activeGroupDeleteJob(groupId))) await clearGroupDeletion(groupId, deletingAt)
  } catch (error) {
    log.error('clearing the deletion mark of a group failed; deleteGroup resumes it', { groupId, err: error })
  }
}

/**
 * Marks the group and returns the mark: this request's, or the one a concurrent request set first (both then go on with
 * the same mark; createJob answers both with one job). 404 when the group vanished.
 */
async function markForDeletion(groupId: string): Promise<Date> {
  const { groups } = useCollections()
  for (let attempt = 0; attempt < 3; attempt++) {
    const deletingAt = new Date()
    const marked = await groups.updateOne({ _id: groupId, deletingAt: null }, { $set: { deletingAt, updatedAt: deletingAt } })
    if (marked.modifiedCount > 0) return deletingAt
    const current = await groups.findOne({ _id: groupId }, { projection: { _id: 1, deletingAt: 1 } })
    if (!current) throw apiError('notFound', 'group not found')
    if (current.deletingAt) return current.deletingAt
    // a concurrent request marked and cleared it again in between: try once more
  }
  throw apiError('invalidState', 'the group changed while it was being marked for deletion; try again')
}

async function assertGroupUnused(groupId: string): Promise<void> {
  const usage = await groupUsage(groupId)
  if (isGroupInUse(usage)) throw apiError('groupInUse', usageMessage(usage), { ...usage })
}

/**
 * `deleteGroup` (admins): counts the group's documents first; while any exists the answer is 409 groupInUse with the
 * counts and the group stays untouched (a refused request never hides an in-use group, not even briefly). An empty
 * group is then marked (from now on 404 for everyone but admins, and no create or move lands in it) and counted again
 * under the mark, which closes the race with a concurrent create (it either is counted or sees the mark and rolls
 * back); a `groupDelete` job then stops the members' editors, purges the group workspace and removes the group. The
 * second count and the job creation share one guard: a document found or any failure clears the mark again. A group
 * that is marked already (admins resolve it) answers with its active `groupDelete` job, or, when there is none (the
 * request that marked it died before creating the job, or the clearing failed), resumes: it counts under the existing
 * mark and creates the job.
 */
export async function requestGroupDeletion(principal: UserPrincipal, ref: string): Promise<JobRef> {
  const group = await resolveGroup(principal, ref, { includeDeleting: true })
  let deletingAt = group.deletingAt
  if (deletingAt) {
    const running = await activeGroupDeleteJob(group._id)
    if (running) return toJobRef(running)
  } else {
    await assertGroupUnused(group._id)
    deletingAt = await markForDeletion(group._id)
  }
  try {
    await assertGroupUnused(group._id)
    const { job } = await createJob({
      kind: 'groupDelete',
      userId: principal.user.id,
      spaceId: group._id,
      groupId: group._id,
      subject: { kind: 'group', id: group._id },
    })
    return toJobRef(job)
  } catch (error) {
    await releaseDeletionMark(group._id, deletingAt)
    throw error
  }
}

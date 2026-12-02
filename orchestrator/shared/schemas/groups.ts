import { z } from 'zod'
import { isUuid, isValidGroupName, SLUG_MAX_LENGTH, taskNameProblem } from '../utils/slug'
import { pageQueryShape, qBoolean, text } from './common'

// Request schemas of the `groups` tag and the space selectors every spaced resource shares (docs/api.md §4,
// docs/data-model.md §2). A group is addressed by its id or its immutable name.

/** Members of one group (data-model §8). */
export const GROUP_MAX_MEMBERS = 500
/** Groups one user may be a member of; bounds the `$in` of every access filter. */
export const USER_MAX_GROUPS = 100
export const GROUP_DESCRIPTION_MAX_LENGTH = 500

/** A new group's name: the task-name rules. */
export const groupName = () =>
  z.string().superRefine((value, ctx) => {
    const problem = taskNameProblem(value)
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  })

/** A group reference: its id or its name, validated before it reaches a filter. */
export const groupRefSchema = z
  .string()
  .max(SLUG_MAX_LENGTH)
  .refine((value) => isUuid(value) || isValidGroupName(value), 'must be a group id or name')

export const groupParams = z.strictObject({ group: groupRefSchema })
export const groupMemberParams = z.strictObject({ group: groupRefSchema, userId: z.uuid() })

const description = () => text(GROUP_DESCRIPTION_MAX_LENGTH).nullable()
const maxWorkers = () => z.number().int().min(0).max(100_000)

export const createGroupBody = z.strictObject({
  name: groupName(),
  description: description().optional(),
  memberIds: z.array(z.uuid()).max(GROUP_MAX_MEMBERS).optional(),
  canRunPrivileged: z.boolean().default(false),
  maxWorkers: maxWorkers().optional(),
})
export type CreateGroupBody = z.infer<typeof createGroupBody>

export const updateGroupBody = z
  .strictObject({
    description: description().optional(),
    canRunPrivileged: z.boolean().optional(),
    maxWorkers: maxWorkers().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'at least one field is required')
export type UpdateGroupBody = z.infer<typeof updateGroupBody>

export const listGroupsQuery = z.strictObject({
  ...pageQueryShape,
  /** admins: groups that have this member; users: only their own id */
  userId: z.uuid().optional(),
  /** name prefix */
  q: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/, 'must be the start of a group name')
    .optional(),
})
export type ListGroupsQuery = z.infer<typeof listGroupsQuery>

/** The body of every move route: the target group (id or name), or null for the caller's personal space. */
export const moveBody = z.strictObject({ group: groupRefSchema.nullable() })
export type MoveBody = z.infer<typeof moveBody>

/**
 * The target space field of a create body (or the `?group` of an archive upload): a group id or name; omitted or null
 * is the caller's personal space. startScan distinguishes omitted (the revision's space) from null (personal).
 */
export const createGroupField = { group: groupRefSchema.nullable().optional() }

/**
 * The space selectors of a list query: `group` (one group space), `userId` (that user's personal space; non-admins
 * only their own id) and `mine=true` (the caller's personal space and groups). At most one of them.
 */
export const spaceListQueryShape = {
  group: groupRefSchema.optional(),
  userId: z.uuid().optional(),
  mine: qBoolean().optional(),
}

export const SPACE_SELECTOR_MESSAGE = 'pass at most one of group, userId and mine'

/** True when a list query sets at most one space selector (`mine=false` sets none). */
export function hasAtMostOneSpaceSelector(query: { group?: unknown; userId?: unknown; mine?: unknown }): boolean {
  return [query.group !== undefined, query.userId !== undefined, query.mine === true].filter(Boolean).length <= 1
}

/** Adds the "at most one space selector" rule to a list query schema built with spaceListQueryShape. */
export function withSpaceSelector<T extends z.ZodType<{ group?: unknown; userId?: unknown; mine?: unknown }>>(schema: T): T {
  return schema.refine(hasAtMostOneSpaceSelector, { message: SPACE_SELECTOR_MESSAGE, path: ['group'] }) as unknown as T
}

/**
 * The space selectors of a reference list (listUploads, listCredentials), which lists exactly ONE space: `group` (a
 * group space) or `userId` (that user's personal space; non-admins only their own id, so admins can pick the
 * references of another user's task). Without either: the caller's personal space. At most one of them.
 */
export const referenceListQueryShape = {
  group: groupRefSchema.optional(),
  userId: z.uuid().optional(),
}

export const REFERENCE_SELECTOR_MESSAGE = 'pass at most one of group and userId'

/** Adds the "at most one of group and userId" rule to a reference list query built with referenceListQueryShape. */
export function withReferenceSelector<T extends z.ZodType<{ group?: unknown; userId?: unknown }>>(schema: T): T {
  return schema.refine((query) => query.group === undefined || query.userId === undefined, {
    message: REFERENCE_SELECTOR_MESSAGE,
    path: ['group'],
  }) as unknown as T
}

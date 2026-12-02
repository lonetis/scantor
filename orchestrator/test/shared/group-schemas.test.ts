import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  createGroupBody,
  createGroupField,
  groupMemberParams,
  groupParams,
  hasAtMostOneSpaceSelector,
  listGroupsQuery,
  moveBody,
  spaceListQueryShape,
  updateGroupBody,
  withSpaceSelector,
} from '#shared/schemas/groups'
import { pageQueryShape } from '#shared/schemas/common'

// Request schemas of the groups routes and the space selectors and fields every spaced resource shares
// (docs/api.md §4 groups, docs/data-model.md §2).

const GROUP = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const USER = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'

describe('group references', () => {
  it('accept a group id or a group name, nothing else', () => {
    expect(groupParams.parse({ group: GROUP })).toEqual({ group: GROUP })
    expect(groupParams.parse({ group: 'team-a' })).toEqual({ group: 'team-a' })
    for (const group of ['Team-A', 'team_a', 'a/b', '', 'x'.repeat(65), 'latest']) expect(groupParams.safeParse({ group }).success, group).toBe(false)
    expect(groupMemberParams.safeParse({ group: 'team-a', userId: 'nope' }).success).toBe(false)
  })

  it('move bodies name the target group or null for the personal space', () => {
    expect(moveBody.parse({ group: 'team-a' })).toEqual({ group: 'team-a' })
    expect(moveBody.parse({ group: null })).toEqual({ group: null })
    expect(moveBody.safeParse({}).success).toBe(false)
    expect(moveBody.safeParse({ group: 'team-a', userId: USER }).success).toBe(false)
  })

  it('create bodies take an optional target group (omitted, null or a reference)', () => {
    const body = z.strictObject({ name: z.string(), ...createGroupField })
    expect(body.parse({ name: 'x' })).toEqual({ name: 'x' })
    expect(body.parse({ name: 'x', group: null })).toEqual({ name: 'x', group: null })
    expect(body.parse({ name: 'x', group: 'team-a' })).toEqual({ name: 'x', group: 'team-a' })
    expect(body.safeParse({ name: 'x', group: 'Team A' }).success).toBe(false)
  })
})

describe('space selectors of lists', () => {
  const query = withSpaceSelector(z.strictObject({ ...pageQueryShape, ...spaceListQueryShape }))

  it('accept one selector at most', () => {
    expect(query.parse({ group: 'team-a' })).toEqual({ group: 'team-a' })
    expect(query.parse({ userId: USER, limit: '5' })).toEqual({ userId: USER, limit: 5 })
    expect(query.parse({ mine: 'true' })).toEqual({ mine: true })
    expect(query.parse({ mine: 'false', group: 'team-a' })).toEqual({ mine: false, group: 'team-a' })
    const twice = query.safeParse({ group: 'team-a', userId: USER })
    expect(twice.success).toBe(false)
    expect(twice.error?.issues[0]).toMatchObject({ path: ['group'], message: 'pass at most one of group, userId and mine' })
    expect(query.safeParse({ mine: 'true', userId: USER }).success).toBe(false)
    expect(hasAtMostOneSpaceSelector({})).toBe(true)
  })
})

describe('group bodies', () => {
  it('create: a task-style name, bounded members and worker cap', () => {
    expect(createGroupBody.parse({ name: 'team-a' })).toEqual({ name: 'team-a', canRunPrivileged: false })
    expect(createGroupBody.safeParse({ name: 'upload' }).success).toBe(false)
    expect(createGroupBody.safeParse({ name: GROUP }).success).toBe(false)
    expect(createGroupBody.safeParse({ name: 'team-a', memberIds: Array.from({ length: 501 }, () => USER) }).success).toBe(false)
    expect(createGroupBody.safeParse({ name: 'team-a', maxWorkers: -1 }).success).toBe(false)
  })

  it('update: at least one field, never the name', () => {
    expect(updateGroupBody.parse({ description: null })).toEqual({ description: null })
    expect(updateGroupBody.safeParse({}).success).toBe(false)
    expect(updateGroupBody.safeParse({ name: 'team-b' }).success).toBe(false)
  })

  it('list: a name prefix and a member filter', () => {
    expect(listGroupsQuery.parse({ q: 'team', userId: USER })).toEqual({ q: 'team', userId: USER })
    expect(listGroupsQuery.safeParse({ q: 'Team.*' }).success).toBe(false)
  })
})

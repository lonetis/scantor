import { describe, expect, it, vi } from 'vitest'
import type { GroupDoc, JobDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// Job representations and the listJobs query (docs/api.md §4.16): a job shows its subject's space (group, or the
// owner of a personal space; nothing for system jobs) and its creator; lists take at most one space selector.

const groups = new FakeCollection<GroupDoc>('groups')
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => ({ groups: groups.asCollection() }) }))

const { toApiJobs } = await import('../../../server/services/jobs/mappers')
const { listJobsQuery } = await import('#shared/schemas/jobs')

const TEAM = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

function job(overrides: Partial<JobDoc>): JobDoc {
  const at = new Date('2026-12-01T10:00:00.000Z')
  return {
    _id: 'j1',
    kind: 'export',
    userId: 'alice',
    spaceId: 'alice',
    groupId: null,
    subject: { kind: 'export', id: 'x1' },
    state: 'queued',
    active: true,
    params: { secret: 'never shown' },
    cursor: {},
    progress: { done: 0, total: null },
    attempts: 0,
    maxAttempts: 5,
    lease: null,
    notBefore: at,
    error: null,
    createdAt: at,
    startedAt: null,
    finishedAt: null,
    updatedAt: at,
    ...overrides,
  }
}

describe('toApiJobs', () => {
  it('maps the space fields with one group lookup and never shows params', async () => {
    groups.docs.push({ _id: TEAM, name: 'team-a' })
    const [personal, inGroup, system] = await toApiJobs([
      job({}),
      job({ _id: 'j2', userId: 'bob', spaceId: TEAM, groupId: TEAM }),
      job({ _id: 'j3', kind: 'userPurge', userId: null, spaceId: null, groupId: null, subject: { kind: 'user', id: 'u9' } }),
    ])
    expect(personal).toMatchObject({ id: 'j1', userId: 'alice', groupId: null, group: null, ownerId: 'alice' })
    expect(inGroup).toMatchObject({ id: 'j2', userId: 'bob', groupId: TEAM, group: { id: TEAM, name: 'team-a' }, ownerId: null })
    expect(system).toMatchObject({ id: 'j3', userId: null, groupId: null, group: null, ownerId: null })
    expect(JSON.stringify([personal, inGroup, system])).not.toContain('never shown')
    expect(groups.filters).toHaveLength(1)
  })

  it('maps a job without space fields (an older writer) into its creator’s personal space, never to undefined', async () => {
    const legacy = (overrides: Partial<JobDoc>) => {
      const doc: Partial<JobDoc> = job(overrides)
      delete doc.spaceId
      delete doc.groupId
      return doc as JobDoc
    }
    const [personal, system] = await toApiJobs([legacy({}), legacy({ _id: 'j2', userId: null })])
    expect(personal).toMatchObject({ groupId: null, group: null, ownerId: 'alice' })
    expect(system).toMatchObject({ groupId: null, group: null, ownerId: null })
  })
})

describe('listJobsQuery', () => {
  it('takes at most one of group, userId and mine', () => {
    expect(listJobsQuery.safeParse({ group: 'team-a', kind: 'export', state: 'failed' }).success).toBe(true)
    expect(listJobsQuery.safeParse({ mine: 'true' }).data).toMatchObject({ mine: true })
    expect(listJobsQuery.safeParse({ group: 'team-a', mine: 'true' }).success).toBe(false)
    expect(listJobsQuery.safeParse({ group: TEAM, userId: '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11' }).success).toBe(false)
    expect(listJobsQuery.safeParse({ group: 'Not A Group' }).success).toBe(false)
    expect(listJobsQuery.safeParse({ other: '1' }).success).toBe(false)
  })
})

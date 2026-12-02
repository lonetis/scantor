import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupDoc, UploadDoc } from '../../../server/types/documents'
import { FakeCollection } from '../../helpers/fake-collection'

// The uploads a template estimate may read (docs/api.md §4.12 estimateTemplate): those of the given spaces, or of the
// user's personal space and current groups; a scan start (no restriction) checked its uploads already.

const store = { uploads: new FakeCollection<UploadDoc>('uploads'), groups: new FakeCollection<GroupDoc>('groups') }
const commands: string[][] = []

vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => ({ uploads: store.uploads.asCollection(), groups: store.groups.asCollection() }) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => ({ scanConfirmThreshold: 1000, maxAnalysesPerScan: 1_000_000 }) }))
vi.mock('../../../server/services/pipeline/binary', () => ({ pipelineEnv: () => ({}) }))
vi.mock('../../../server/services/pipeline/command', () => ({
  runScantorCommand: async (args: string[]) => {
    commands.push(args)
    return { exitCode: 0, stdout: '{"expectedTotal": 3, "exact": true}', stderr: '', timedOut: false }
  },
}))
vi.mock('../../../server/services/catalog/templates', () => ({
  findTemplate: async () => ({ scanConfigSchema: { type: 'object', properties: { list: { type: 'string', 'x-scantor': 'upload' } } } }),
}))

const { estimateOptionsFor, estimateTemplate } = await import('../../../server/services/catalog/estimate')
type UserPrincipal = import('../../../server/utils/principal').UserPrincipal

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  commands.length = 0
  await store.groups.insertOne({ _id: 'g1', name: 'team-a', memberIds: ['u1'], deletingAt: null } as unknown as GroupDoc)
  await store.uploads.insertMany([
    { _id: 'up-group', spaceId: 'g1', groupId: 'g1', lines: 7 },
    { _id: 'up-other', spaceId: 'u9', groupId: null, lines: 9 },
  ] as unknown as UploadDoc[])
})

async function code(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? String(error)
  }
}

describe('estimateTemplate uploads', () => {
  it('reads an upload of one of the user’s groups', async () => {
    expect(await estimateTemplate('list', { list: 'up-group' }, { userId: 'u1' })).toMatchObject({ expectedTotal: 3 })
    expect(commands[0]).toContain('up-group=7')
    expect(await estimateTemplate('list', { list: 'up-group' }, { spaceIds: ['u1', 'g1'] })).toMatchObject({ expectedTotal: 3 })
  })

  it('answers 404 for an upload of a space the user cannot access', async () => {
    expect(await code(estimateTemplate('list', { list: 'up-other' }, { userId: 'u1' }))).toBe('notFound')
    expect(await code(estimateTemplate('list', { list: 'up-group' }, { spaceIds: ['u1'] }))).toBe('notFound')
    expect(commands).toEqual([])
  })

  it('reads any upload without a restriction (a scan start checked them already)', async () => {
    expect(await estimateTemplate('list', { list: 'up-other' })).toMatchObject({ expectedTotal: 3 })
  })
})

describe('estimateOptionsFor (the estimate route)', () => {
  const principal = (id: string, groupIds: string[], isAdmin = false) => ({ kind: 'user', user: { id }, isAdmin, groupIds }) as unknown as UserPrincipal

  it('restricts users to their spaces', async () => {
    const user = principal('u1', ['g1'])
    expect(estimateOptionsFor(user)).toEqual({ spaceIds: ['u1', 'g1'] })
    expect(await code(estimateTemplate('list', { list: 'up-other' }, estimateOptionsFor(user)))).toBe('notFound')
  })

  it('does not restrict admins, who may start scans in any group (also one they are not a member of)', async () => {
    const admin = principal('a1', [], true)
    expect(estimateOptionsFor(admin)).toEqual({})
    expect(await estimateTemplate('list', { list: 'up-group' }, estimateOptionsFor(admin))).toMatchObject({ expectedTotal: 3 })
    expect(await estimateTemplate('list', { list: 'up-other' }, estimateOptionsFor(admin))).toMatchObject({ expectedTotal: 3 })
  })
})

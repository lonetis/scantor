import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDoc, ScriptDoc, ScriptRunDoc } from '../../../server/types/documents'
import type { Config } from '../../../server/utils/config'
import type { JobContext } from '../../../server/utils/jobs'
import { useLogger } from '../../../server/utils/logger'
import type { UserPrincipal } from '../../../server/utils/principal'
import type { UserPurgeContext } from '../../../server/utils/user-purge'
import { FakeCollection } from '../../helpers/fake-collection'

// Script deletion (docs/scripts.md, docs/data-model.md §4.12 `scriptDelete`): the request hides the script and creates
// the job; the job cancels active runs and defers until their jobs ended, then deletes the runs' data, the images, the
// folder (in the workspace of the script's space) and the document, resuming at the phase of its cursor; a run started
// after the stop phase sends it back. The job belongs to the requester and the script's space; a script being moved
// cannot be deleted. The user purge step 65 does the same for the scripts of the user's personal space only (group
// scripts the user created stay). The script-run cleanup is a test double here.

const store = {
  scripts: new FakeCollection<ScriptDoc>('scripts', [{ keys: ['spaceId', 'name'] }]),
  scriptRuns: new FakeCollection<ScriptRunDoc>('scriptRuns'),
  jobs: new FakeCollection<JobDoc>('jobs', [{ keys: ['kind', 'subject.id'], partialFilter: { active: true } }]),
}
const effects: string[] = []
const runs = { toCancel: 0, activeJobs: 0 }

vi.mock('../../../server/utils/mongo', () => ({
  useCollections: () => Object.fromEntries(Object.entries(store).map(([name, collection]) => [name, collection.asCollection()])),
}))
vi.mock('../../../server/services/script-runs/cleanup', () => ({
  cancelActiveScriptRuns: async (filter: Record<string, string>, reason: string) => {
    effects.push(`cancel:${JSON.stringify(filter)}:${reason}`)
    const cancelled = runs.toCancel
    runs.toCancel = 0
    return cancelled
  },
  countActiveScriptRunJobs: async () => runs.activeJobs,
  deleteScriptRunsData: async (filter: { scriptId?: string; personalSpace?: string }) => {
    effects.push(`runs:${JSON.stringify(filter)}`)
    await store.scriptRuns.deleteMany(filter.scriptId ? { scriptId: filter.scriptId } : { spaceId: filter.personalSpace, groupId: null })
  },
  removeScriptImages: async (scriptId: string) => {
    effects.push(`images:${scriptId}`)
  },
}))
vi.mock('../../../server/services/script-runs/mappers', () => ({ toScriptRunSummary: () => ({}) }))
vi.mock('../../../server/services/helpers/ops', () => ({
  deleteFolder: async (target: { space: { kind: string; id: string }; actorId?: string }, folder: { script: string }) => {
    effects.push(`workspace:${target.space.kind}:${target.space.id}/.scripts/${folder.script} by ${target.actorId ?? 'system'}`)
  },
  scaffold: async () => undefined,
}))

const { scriptDeleteJobKind, SCRIPT_DELETE_PHASES, SCRIPT_DELETED, STOP_RECHECK_MS, STOP_SETTLE_MS } = await import('../../../server/services/scripts/delete')
const { purgeUserScripts, scriptPurgeSteps } = await import('../../../server/services/scripts/purge')
const { requestScriptDeletion } = await import('../../../server/services/scripts')
const { newScriptDoc } = await import('../../../server/services/scripts/store')
const { JobDeferredError } = await import('../../../server/utils/jobs')

const USER_ID = 'u1'
const MEMBER_ID = 'u3'
const GROUP_ID = 'g1'
const member = { kind: 'user', via: 'session', user: { id: MEMBER_ID }, isAdmin: false, groupIds: [GROUP_ID] } as unknown as UserPrincipal

function context(job: JobDoc) {
  const cursors: string[] = []
  const ctx: JobContext = {
    job,
    log: useLogger('test'),
    config: {} as Config,
    signal: new AbortController().signal,
    saveCursor: async (cursor) => {
      cursors.push(String(cursor.phase))
    },
    setProgress: async () => undefined,
  }
  return { ctx, cursors }
}

function deleteJob(script: ScriptDoc, cursor: Record<string, unknown> = {}): JobDoc {
  return { _id: 'j', kind: 'scriptDelete', userId: MEMBER_ID, subject: { kind: 'script', id: script._id }, cursor } as unknown as JobDoc
}

function personalScript(userId: string, name: string, source: 'scaffold' | 'upload' = 'scaffold'): ScriptDoc {
  return newScriptDoc({ userId, spaceId: userId, groupId: null, name, language: 'python', source: { kind: source } })
}

function groupScript(userId: string, name: string): ScriptDoc {
  return newScriptDoc({ userId, spaceId: GROUP_ID, groupId: GROUP_ID, name, language: 'python', source: { kind: 'upload' } })
}

async function insertRun(script: ScriptDoc, id: string): Promise<void> {
  await store.scriptRuns.insertOne({
    _id: id,
    scriptId: script._id,
    userId: script.userId,
    spaceId: script.spaceId,
    groupId: script.groupId,
    state: 'completed',
    createdAt: new Date(),
  } as unknown as ScriptRunDoc)
}

let script: ScriptDoc

beforeEach(async () => {
  for (const collection of Object.values(store)) collection.docs.length = 0
  effects.length = 0
  runs.toCancel = 0
  runs.activeJobs = 0
  script = { ...personalScript(USER_ID, 'csp'), deletingAt: new Date() }
  await store.scripts.insertOne(script)
  await insertRun(script, 'run-1')
})

describe('requestScriptDeletion', () => {
  it('hides the script at once and creates one scriptDelete job of the requester in the script’s space', async () => {
    const live = groupScript(USER_ID, 'other')
    await store.scripts.insertOne(live)
    const job = await requestScriptDeletion(member, live)
    expect(job).toMatchObject({ kind: 'scriptDelete', state: 'queued' })
    expect(store.scripts.docs.find((doc) => doc._id === live._id)?.deletingAt).toBeInstanceOf(Date)
    expect(store.jobs.docs[0]).toMatchObject({
      kind: 'scriptDelete',
      userId: MEMBER_ID,
      spaceId: GROUP_ID,
      groupId: GROUP_ID,
      subject: { kind: 'script', id: live._id },
    })
  })

  it('answers 404 for a script that is already being deleted', async () => {
    await expect(requestScriptDeletion(member, script)).rejects.toMatchObject({ code: 'notFound' })
    expect(store.jobs.docs).toHaveLength(0)
  })

  it('answers 409 invalidState for a script that is being moved', async () => {
    const live = groupScript(USER_ID, 'other')
    const moving = { ...live, moving: { from: { spaceId: GROUP_ID, groupId: GROUP_ID }, to: { spaceId: MEMBER_ID, groupId: null }, at: new Date() } }
    await store.scripts.insertOne(moving)
    await expect(requestScriptDeletion(member, moving)).rejects.toMatchObject({ code: 'invalidState', statusCode: 409 })
    // a move that began after the route resolved the script
    await expect(requestScriptDeletion(member, live)).rejects.toMatchObject({ code: 'invalidState' })
    expect(store.scripts.docs.find((doc) => doc._id === live._id)?.deletingAt).toBeNull()
    expect(store.jobs.docs).toHaveLength(0)
  })
})

describe('scriptDelete job', () => {
  it('runs every phase in order and removes all data of the script', async () => {
    const job = deleteJob(script)
    const { ctx, cursors } = context(job)
    await scriptDeleteJobKind.handler(job, ctx)
    expect(cursors).toEqual([...SCRIPT_DELETE_PHASES])
    expect(effects).toEqual([
      `cancel:{"scriptId":"${script._id}"}:${SCRIPT_DELETED}`,
      `runs:{"scriptId":"${script._id}"}`,
      `images:${script._id}`,
      `workspace:user:${USER_ID}/.scripts/csp by ${MEMBER_ID}`,
    ])
    expect(store.scriptRuns.docs).toHaveLength(0)
    expect(store.scripts.docs).toHaveLength(0)
  })

  it('defers after cancelling runs so their jobs notice, then waits for active run jobs', async () => {
    runs.toCancel = 2
    const job = deleteJob(script)
    const first = context(job)
    const settle = await scriptDeleteJobKind.handler(job, first.ctx).catch((error: unknown) => error)
    expect(settle).toBeInstanceOf(JobDeferredError)
    expect((settle as InstanceType<typeof JobDeferredError>).until.getTime()).toBeGreaterThanOrEqual(Date.now() + STOP_SETTLE_MS - 1000)
    expect(first.cursors).toEqual(['stop'])

    runs.activeJobs = 1
    const resumed = deleteJob(script, { phase: 'stop' })
    const wait = await scriptDeleteJobKind.handler(resumed, context(resumed).ctx).catch((error: unknown) => error)
    expect(wait).toBeInstanceOf(JobDeferredError)
    expect((wait as InstanceType<typeof JobDeferredError>).until.getTime()).toBeLessThanOrEqual(Date.now() + STOP_RECHECK_MS)
    expect(store.scriptRuns.docs).toHaveLength(1)

    runs.activeJobs = 0
    const done = context(resumed)
    await scriptDeleteJobKind.handler(resumed, done.ctx)
    expect(done.cursors).toEqual([...SCRIPT_DELETE_PHASES])
    expect(store.scripts.docs).toHaveLength(0)
  })

  it('resumes at the phase of its cursor', async () => {
    store.scriptRuns.docs.length = 0
    const job = deleteJob(script, { phase: 'images' })
    const { ctx, cursors } = context(job)
    await scriptDeleteJobKind.handler(job, ctx)
    expect(cursors).toEqual(['images', 'workspace', 'script'])
    expect(effects).toEqual([`images:${script._id}`, `workspace:user:${USER_ID}/.scripts/csp by ${MEMBER_ID}`])
  })

  it('deletes the folder of a group script from the group workspace', async () => {
    store.scriptRuns.docs.length = 0
    const grouped = { ...groupScript(USER_ID, 'shared'), deletingAt: new Date() }
    await store.scripts.insertOne(grouped)
    const job = deleteJob(grouped, { phase: 'workspace' })
    await scriptDeleteJobKind.handler(job, context(job).ctx)
    expect(effects).toEqual([`workspace:group:${GROUP_ID}/.scripts/shared by ${MEMBER_ID}`])
    expect(store.scripts.docs.map((doc) => doc._id)).toEqual([script._id])
  })

  it('goes back to the stop phase when a run appeared after it', async () => {
    const job = deleteJob(script, { phase: 'workspace' })
    const { ctx, cursors } = context(job)
    await expect(scriptDeleteJobKind.handler(job, ctx)).rejects.toBeInstanceOf(JobDeferredError)
    expect(cursors).toEqual(['workspace', 'script', 'stop'])
    expect(store.scripts.docs).toHaveLength(1)
  })

  it('finishes quietly when the script is already gone and refuses a script that is not being deleted', async () => {
    store.scripts.docs.length = 0
    await expect(scriptDeleteJobKind.handler(deleteJob(script), context(deleteJob(script)).ctx)).resolves.toBeUndefined()
    const live = personalScript(USER_ID, 'live')
    await store.scripts.insertOne(live)
    await expect(scriptDeleteJobKind.handler(deleteJob(live), context(deleteJob(live)).ctx)).rejects.toMatchObject({ code: 'invalidState' })
    expect(effects).toEqual([])
  })
})

describe('user purge step 65', () => {
  function purgeContext(): UserPurgeContext {
    return { userId: USER_ID, job: {} as JobDoc, log: useLogger('test'), config: {} as Config, signal: new AbortController().signal }
  }

  it('is registered at order 65', () => {
    expect(scriptPurgeSteps.map((step) => [step.name, step.order])).toEqual([['scripts', 65]])
  })

  it('deletes the runs, the images and the scripts of the user’s personal space and keeps their group scripts', async () => {
    const other = personalScript(USER_ID, 'other', 'upload')
    await store.scripts.insertOne(other)
    await store.scripts.insertOne(personalScript('u2', 'csp', 'upload'))
    const shared = groupScript(USER_ID, 'shared')
    await store.scripts.insertOne(shared)
    await insertRun(shared, 'group-run')
    await purgeUserScripts(purgeContext())
    expect(effects).toEqual([
      `cancel:{"personalSpace":"${USER_ID}"}:the user was deleted`,
      `runs:{"personalSpace":"${USER_ID}"}`,
      `images:${script._id}`,
      `images:${other._id}`,
    ])
    expect(store.scripts.docs.map((doc) => doc.name).sort()).toEqual(['csp', 'shared'])
    expect(store.scripts.docs.find((doc) => doc.name === 'csp')?.userId).toBe('u2')
    expect(store.scriptRuns.docs.map((doc) => doc._id)).toEqual(['group-run'])
  })

  it('defers the purge while run jobs of the user are active', async () => {
    runs.activeJobs = 1
    await expect(purgeUserScripts(purgeContext())).rejects.toBeInstanceOf(JobDeferredError)
    expect(store.scripts.docs).toHaveLength(1)
  })
})

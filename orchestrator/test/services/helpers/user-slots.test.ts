import type Docker from 'dockerode'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { executeHelper, setHelperRuntimeForTesting, slotKeyOf } from '../../../server/services/helpers/executor'
import { KeyedRwLock, KeyedSemaphore, Semaphore } from '../../../server/services/helpers/concurrency'
import { runHelperContainer } from '../../../server/services/helpers/runner'
import { groupSpace, personalSpace } from '../../../server/services/helpers/space'
import { parseConfig } from '../../../server/utils/config'
import { useLogger } from '../../../server/utils/logger'

// The per-user helper cap (docs/editor.md §9.8, security.md RES-8): one acting user holds at most
// SCANTOR_HELPER_CONCURRENCY_PER_USER helper slots, whatever space they work in, so slow uploads or git clones of one
// user leave the global slots to everyone else; the user over the cap waits up to 30 s and then gets 429
// tooManyRequests. Two members of one group each get their own cap, while the group space's lock serializes their
// writes to the group workspace.

vi.mock('../../../server/services/helpers/runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/services/helpers/runner')>()
  return { ...actual, runHelperContainer: vi.fn() }
})

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c12'
const GROUP = '7a2c4e6f-8b1d-4c3e-9f5a-6b7c8d9e0f12'
const run = vi.mocked(runHelperContainer)
const finishers: (() => void)[] = []
const started: string[] = []

beforeEach(() => {
  vi.useFakeTimers()
  finishers.length = 0
  started.length = 0
  const config = parseConfig({}).config
  setHelperRuntimeForTesting({
    docker: {} as Docker,
    config: { ...config, helperConcurrency: 4, helperConcurrencyPerUser: 2 },
    log: useLogger('helpers'),
    slots: new Semaphore(4),
    userSlots: new KeyedSemaphore(2),
    spaceLocks: new KeyedRwLock(),
    initialized: new Set([`user:${ALICE}`, `user:${BOB}`, `group:${GROUP}`]),
    initializing: new Map(),
    isLiveGroup: async () => true,
  })
  run.mockImplementation(async (options) => {
    const labels = options.spec.Labels as Record<string, string>
    started.push(`${labels['scantor.user']} ${labels['scantor.op']}`)
    await new Promise<void>((resolve) => finishers.push(resolve))
    return { exitCode: 0, stdout: Buffer.from('{}'), stderr: '' }
  })
})

afterEach(() => {
  vi.useRealTimers()
  setHelperRuntimeForTesting(null)
})

function list(actorId: string) {
  return executeHelper('list', { actorId, args: ['--archive'] })
}

function inGroup(op: 'list' | 'write-files', actorId: string) {
  return executeHelper(op, { space: groupSpace(GROUP), actorId, args: ['--task', 'echo'] })
}

describe('per-user helper slots', () => {
  it('lets one user hold at most its cap while other users still get slots, then answers 429', async () => {
    const alice = [list(ALICE), list(ALICE)]
    const third = list(ALICE)
    const thirdOutcome = third.then(
      () => null,
      (error: unknown) => error,
    )
    const bob = list(BOB)
    await vi.advanceTimersByTimeAsync(0)
    expect(started.sort()).toEqual([`${ALICE} list`, `${ALICE} list`, `${BOB} list`].sort())

    await vi.advanceTimersByTimeAsync(30_000)
    expect(await thirdOutcome).toMatchObject({ code: 'tooManyRequests', statusCode: 429, details: { limit: 2 } })
    for (const finish of finishers) finish()
    await Promise.all([...alice, bob])
  })

  it('runs a waiting helper as soon as one of the user’s slots frees up', async () => {
    const first = list(ALICE)
    const second = list(ALICE)
    const third = list(ALICE)
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toHaveLength(2)
    finishers[0]!()
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toHaveLength(3)
    for (const finish of finishers.slice(1)) finish()
    await Promise.all([second, third])
  })

  it('counts a user’s work in a group against the same cap as their personal work', async () => {
    const personal = executeHelper('list', { space: personalSpace(ALICE), actorId: ALICE, args: ['--task', 'echo'] })
    const grouped = inGroup('list', ALICE)
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toHaveLength(2)
    const third = list(ALICE)
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toHaveLength(2)
    for (const finish of finishers.splice(0)) finish()
    await Promise.all([personal, grouped])
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toHaveLength(3)
    for (const finish of finishers.splice(0)) finish()
    await third
  })

  it('gives two members of one group their own caps', async () => {
    const reads = [inGroup('list', ALICE), inGroup('list', ALICE), inGroup('list', BOB), inGroup('list', BOB)]
    await vi.advanceTimersByTimeAsync(0)
    expect(started.sort()).toEqual([`${ALICE} list`, `${ALICE} list`, `${BOB} list`, `${BOB} list`].sort())
    for (const finish of finishers) finish()
    await Promise.all(reads)
  })

  it('serializes two members’ writes to the group workspace with the space lock', async () => {
    const aliceWrite = inGroup('write-files', ALICE)
    const bobWrite = inGroup('write-files', BOB)
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toEqual([`${ALICE} write-files`])
    finishers[0]!()
    await aliceWrite
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toEqual([`${ALICE} write-files`, `${BOB} write-files`])
    finishers[1]!()
    await bobWrite
  })

  it('keys slots by the actor, else the space (system work)', () => {
    expect(slotKeyOf({ space: groupSpace(GROUP), actorId: ALICE })).toBe(`user:${ALICE}`)
    expect(slotKeyOf({ space: personalSpace(ALICE) })).toBe(`user:${ALICE}`)
    expect(slotKeyOf({ space: groupSpace(GROUP) })).toBe(`group:${GROUP}`)
    expect(slotKeyOf({})).toBe('system')
  })
})

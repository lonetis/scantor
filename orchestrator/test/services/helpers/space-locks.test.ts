import type Docker from 'dockerode'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { executeHelper, executeMove, type HelperRuntime, setHelperRuntimeForTesting } from '../../../server/services/helpers/executor'
import { KeyedRwLock, KeyedSemaphore, Semaphore } from '../../../server/services/helpers/concurrency'
import { runHelperContainer } from '../../../server/services/helpers/runner'
import { groupSpace, personalSpace, spaceKey, type WorkspaceSpace } from '../../../server/services/helpers/space'
import { parseConfig } from '../../../server/utils/config'
import { useLogger } from '../../../server/utils/logger'

// The workspace locks of moves (docs/editor.md §9.8): a move holds the exclusive locks of both spaces, taken in sorted
// key order, so two opposite moves never deadlock; it waits for in-flight readers (snapshots) of either space, and
// writers of either space wait for it. The target space is initialised first.

vi.mock('../../../server/services/helpers/runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/services/helpers/runner')>()
  return { ...actual, runHelperContainer: vi.fn() }
})

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const GROUP = '7a2c4e6f-8b1d-4c3e-9f5a-6b7c8d9e0f12'
const OTHER = '8a2c4e6f-8b1d-4c3e-9f5a-6b7c8d9e0f13'
const run = vi.mocked(runHelperContainer)
const finishers: (() => void)[] = []
const started: string[] = []
let rt: HelperRuntime

beforeEach(() => {
  finishers.length = 0
  started.length = 0
  rt = {
    docker: {} as Docker,
    config: { ...parseConfig({}).config, helperConcurrency: 8, helperConcurrencyPerUser: 8 },
    log: useLogger('helpers'),
    slots: new Semaphore(8),
    userSlots: new KeyedSemaphore(8),
    spaceLocks: new KeyedRwLock(),
    initialized: new Set([`user:${ALICE}`, `group:${GROUP}`]),
    initializing: new Map(),
    preparing: Promise.resolve(),
    isLiveGroup: async () => true,
  }
  setHelperRuntimeForTesting(rt)
  run.mockImplementation(async (options) => {
    const cmd = (options.spec.Cmd as string[]).slice(1)
    started.push(cmd.join(' '))
    await new Promise<void>((resolve) => finishers.push(resolve))
    return { exitCode: 0, stdout: Buffer.from('{"moved":true}'), stderr: '' }
  })
})

afterEach(() => {
  setHelperRuntimeForTesting(null)
})

/** Lets every queued microtask and timer of the fakes run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

function move(from: WorkspaceSpace, to: WorkspaceSpace) {
  return executeMove({ from, to, actorId: ALICE, args: ['--from', spaceKey(from), '--to', spaceKey(to), '--task', 'echo'] })
}

describe('move locks', () => {
  it('runs two opposite moves one after the other instead of deadlocking', async () => {
    const there = move(personalSpace(ALICE), groupSpace(GROUP))
    const back = move(groupSpace(GROUP), personalSpace(ALICE))
    await settle()
    expect(started).toHaveLength(1)
    finishers[0]!()
    await there
    await settle()
    expect(started).toHaveLength(2)
    finishers[1]!()
    await back
    expect(started.map((cmd) => cmd.split(' ').slice(0, 5).join(' '))).toEqual([
      `move --from user:${ALICE} --to group:${GROUP}`,
      `move --from group:${GROUP} --to user:${ALICE}`,
    ])
  })

  it('waits for an in-flight snapshot of the spaces, and holds back writers of both while it runs', async () => {
    const snapshot = executeHelper('snapshot', { space: groupSpace(GROUP), actorId: ALICE, args: ['--task', 'other'] })
    await settle()
    const moving = move(personalSpace(ALICE), groupSpace(GROUP))
    await settle()
    expect(started).toEqual(['snapshot --task other'])
    finishers[0]!()
    await snapshot
    await settle()
    expect(started).toHaveLength(2)
    expect(started.at(-1)).toMatch(/^move /)
    const writes = [
      executeHelper('write-files', { space: personalSpace(ALICE), actorId: ALICE, args: ['--task', 'notes'] }),
      executeHelper('write-files', { space: groupSpace(GROUP), actorId: ALICE, args: ['--task', 'notes'] }),
    ]
    await settle()
    expect(started).toHaveLength(2)
    finishers[1]!()
    await moving
    await settle()
    expect(started.slice(2)).toEqual(['write-files --task notes', 'write-files --task notes'])
    for (const finish of finishers.slice(2)) finish()
    await Promise.all(writes)
  })

  it('initialises the target space before it locks, and refuses one space twice', async () => {
    rt.initialized.delete(`group:${OTHER}`)
    const moving = move(personalSpace(ALICE), groupSpace(OTHER))
    await settle()
    expect(started).toEqual([`init --group ${OTHER}`])
    finishers[0]!()
    await settle()
    expect(started.at(-1)).toMatch(/^move /)
    finishers[1]!()
    await moving
    expect(rt.initialized.has(`group:${OTHER}`)).toBe(true)
    await expect(move(groupSpace(GROUP), groupSpace(GROUP))).rejects.toThrow(/two different spaces/)
  })
})

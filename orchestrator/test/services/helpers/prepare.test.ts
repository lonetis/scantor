import type Docker from 'dockerode'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureSpaceDirsWith, executeHelper, executeMove, type HelperRuntime, setHelperRuntimeForTesting } from '../../../server/services/helpers/executor'
import { discard } from '../../../server/services/helpers/ops'
import { groupSpace, personalSpace } from '../../../server/services/helpers/space'
import { KeyedRwLock, KeyedSemaphore, Semaphore } from '../../../server/services/helpers/concurrency'
import { runHelperContainer } from '../../../server/services/helpers/runner'
import { parseConfig } from '../../../server/utils/config'
import { useLogger } from '../../../server/utils/logger'

// The root `prepare` helper (docs/editor.md §9.4): it gives the volume roots to the helper user once per process,
// before the first `init`, `purge` or `move`, which then run as 1000:1000; concurrent first callers share one run, and a
// failed run is repeated by the next caller. `init` runs once per space (a user's or a group's) and a purge forgets it;
// it never creates the workspace of a group that is gone or being deleted (404), and a discard there is a no-op.

vi.mock('../../../server/services/helpers/runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/services/helpers/runner')>()
  return { ...actual, runHelperContainer: vi.fn() }
})

const ALICE = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const BOB = '1b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c12'
const GROUP = '7a2c4e6f-8b1d-4c3e-9f5a-6b7c8d9e0f12'
const run = vi.mocked(runHelperContainer)
const ops: string[] = []
const cmds: string[][] = []
let prepareExit = 0
let liveGroups: Set<string>
let rt: HelperRuntime

beforeEach(() => {
  ops.length = 0
  cmds.length = 0
  prepareExit = 0
  liveGroups = new Set([GROUP])
  rt = {
    docker: {} as Docker,
    config: parseConfig({}).config,
    log: useLogger('helpers'),
    slots: new Semaphore(4),
    userSlots: new KeyedSemaphore(4),
    spaceLocks: new KeyedRwLock(),
    initialized: new Set(),
    initializing: new Map(),
    isLiveGroup: async (groupId) => liveGroups.has(groupId),
  }
  setHelperRuntimeForTesting(rt)
  run.mockImplementation(async (options) => {
    const op = (options.spec.Labels as Record<string, string>)['scantor.op']!
    ops.push(`${op}:${options.spec.User}`)
    cmds.push((options.spec.Cmd as string[]).slice(1))
    if (op === 'prepare') {
      const volumes = [
        { volume: 'workspaces', shared: false },
        { volume: 'editor-home', shared: false },
      ]
      return { exitCode: prepareExit, stdout: Buffer.from(prepareExit === 0 ? JSON.stringify({ volumes }) : ''), stderr: '' }
    }
    return { exitCode: 0, stdout: Buffer.from('{"created":[],"removed":[]}'), stderr: '' }
  })
})

afterEach(() => {
  setHelperRuntimeForTesting(null)
})

describe('prepare', () => {
  it('runs once, as root, before the first init or purge of the process', async () => {
    await Promise.all([executeHelper('init', { space: personalSpace(ALICE) }), executeHelper('init', { space: personalSpace(BOB) })])
    await executeHelper('purge', { space: personalSpace(ALICE), args: ['--user', ALICE] })
    expect(ops.filter((op) => op.startsWith('prepare'))).toEqual(['prepare:0:0'])
    expect(ops.filter((op) => !op.startsWith('prepare')).sort()).toEqual(['init:1000:1000', 'init:1000:1000', 'purge:1000:1000'])
    expect(ops[0]).toBe('prepare:0:0')
  })

  it('fails the init when prepare fails and repeats prepare on the next call', async () => {
    prepareExit = 2
    await expect(executeHelper('init', { space: personalSpace(ALICE) })).rejects.toMatchObject({ code: 'internal' })
    expect(ops).toEqual(['prepare:0:0'])
    prepareExit = 0
    await executeHelper('init', { space: personalSpace(ALICE) })
    expect(ops).toEqual(['prepare:0:0', 'prepare:0:0', 'init:1000:1000'])
  })

  it('initialises each space once with its own flags: a user with --user, a group with --group', async () => {
    await Promise.all([ensureSpaceDirsWith(rt, groupSpace(GROUP)), ensureSpaceDirsWith(rt, groupSpace(GROUP))])
    await ensureSpaceDirsWith(rt, personalSpace(ALICE))
    await ensureSpaceDirsWith(rt, groupSpace(GROUP))
    expect(cmds.filter((cmd) => cmd[0] === 'init')).toEqual([
      ['init', '--group', GROUP],
      ['init', '--user', ALICE],
    ])
    expect([...rt.initialized].sort()).toEqual([`group:${GROUP}`, `user:${ALICE}`])
  })

  it('runs `init` of the space before a workspace operation, and again after a purge of that space', async () => {
    await executeHelper('list', { space: groupSpace(GROUP), actorId: ALICE, args: ['--task', 'echo'] })
    await executeHelper('purge', { space: groupSpace(GROUP), args: ['--group', GROUP] })
    expect(rt.initialized.has(`group:${GROUP}`)).toBe(false)
    await executeHelper('list', { space: groupSpace(GROUP), actorId: BOB, args: ['--task', 'echo'] })
    expect(cmds.map((cmd) => cmd[0])).toEqual(['prepare', 'init', 'list', 'purge', 'init', 'list'])
  })

  it('never recreates the workspace of a deleted group: init refuses (404), a late discard is a no-op', async () => {
    await executeHelper('extract', { space: groupSpace(GROUP), actorId: ALICE, args: ['--staging', 's1'] })
    // deleteGroup marks the group, its job purges the workspace
    liveGroups.delete(GROUP)
    await executeHelper('purge', { space: groupSpace(GROUP), args: ['--group', GROUP] })
    // the failed upload's cleanup, a member's request, a move into the group
    await expect(discard({ space: groupSpace(GROUP), actorId: ALICE }, 's1')).resolves.toBeUndefined()
    await expect(executeHelper('list', { space: groupSpace(GROUP), actorId: BOB, args: ['--task', 'echo'] })).rejects.toMatchObject({
      code: 'notFound',
      message: 'group not found',
    })
    await expect(
      executeMove({ from: personalSpace(ALICE), to: groupSpace(GROUP), actorId: ALICE, args: ['--from', `user:${ALICE}`, '--to', `group:${GROUP}`] }),
    ).rejects.toMatchObject({ code: 'notFound' })
    expect(cmds.map((cmd) => cmd[0])).toEqual(['prepare', 'init', 'extract', 'purge'])
    expect(rt.initialized.has(`group:${GROUP}`)).toBe(false)
    // personal spaces are not affected
    await executeHelper('list', { space: personalSpace(ALICE), actorId: ALICE, args: ['--task', 'echo'] })
    expect(cmds.map((cmd) => cmd[0]).slice(4)).toEqual(['init', 'list'])
  })

  it('refuses a workspace operation without a space and a move outside executeMove', async () => {
    await expect(executeHelper('list', { actorId: ALICE, args: ['--task', 'echo'] })).rejects.toThrow(/needs the space/)
    await expect(executeHelper('move', { space: groupSpace(GROUP) })).rejects.toThrow(/executeMove/)
  })
})

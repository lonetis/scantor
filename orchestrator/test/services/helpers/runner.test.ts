import { describe, expect, it } from 'vitest'
import { groupSpace, personalSpace, type WorkspaceSpace } from '../../../server/services/helpers/space'
import { helperContainerSpec, helperMountFor } from '../../../server/services/helpers/spec'
import { EXCLUSIVE_OPS, HELPER_OPS, type HelperOp } from '../../../server/services/helpers/types'

// The helper container profile per operation (docs/editor.md §9.2, security.md WS-2): one space's subpath (a user's
// `<userId>` or a group's `groups/<groupId>`), whole volumes only for prepare, init, purge and move.

const USER = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const ACTOR = '1b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c12'
const GROUP = '7a2c4e6f-8b1d-4c3e-9f5a-6b7c8d9e0f12'
const ID = '11111111-2222-4333-8444-555555555555'

function spec(
  op: HelperOp,
  args: string[] = [],
  network: 'none' | 'egress' = 'none',
  env: Record<string, string> = {},
  target: { space?: WorkspaceSpace; actorId?: string } = { space: personalSpace(USER) },
) {
  return helperContainerSpec({
    op,
    ...target,
    args,
    network,
    mount: helperMountFor(op, args),
    env,
    image: 'scantor:dev',
    memoryBytes: 512 * 1024 ** 2,
    pidsLimit: 256,
    id: ID,
  })
}

const WORKSPACE_OPS = HELPER_OPS.filter((op) => op !== 'prepare' && op !== 'init' && op !== 'purge' && op !== 'move')

describe('helper container spec', () => {
  it.each(WORKSPACE_OPS)('%s runs as 1000:1000 on the user subpath only', (op) => {
    const created = spec(op)
    expect(created.User).toBe('1000:1000')
    expect(created.HostConfig?.CapDrop).toEqual(['ALL'])
    expect(created.HostConfig?.CapAdd).toBeUndefined()
    expect(created.HostConfig?.Mounts).toEqual([{ Type: 'volume', Source: 'scantor-workspaces', Target: '/workspace', VolumeOptions: { Subpath: USER } }])
    expect(created.Labels).toMatchObject({ 'scantor.managed': 'true', 'scantor.kind': 'helper', 'scantor.user': USER, 'scantor.op': op, 'traefik.enable': 'false' })
  })

  it.each(WORKSPACE_OPS)('%s of a group space mounts only groups/<groupId> and is labelled with the acting user', (op) => {
    const created = spec(op, [], 'none', {}, { space: groupSpace(GROUP), actorId: ACTOR })
    expect(created.User).toBe('1000:1000')
    expect(created.HostConfig?.Mounts).toEqual([
      { Type: 'volume', Source: 'scantor-workspaces', Target: '/workspace', VolumeOptions: { Subpath: `groups/${GROUP}` } },
    ])
    expect(created.Labels).toMatchObject({ 'scantor.user': ACTOR, 'scantor.op': op })
  })

  it('refuses a workspace operation without a space', () => {
    expect(() => spec('list', ['--task', 'echo'], 'none', {}, { actorId: ACTOR })).toThrow(/needs the space/)
  })

  it('applies the hardening profile and limits', () => {
    const created = spec('snapshot', ['--task', 'echo'])
    expect(created).toMatchObject({
      name: `scantor-h-${ID}`,
      Image: 'scantor:dev',
      Entrypoint: ['/usr/local/bin/scantor'],
      Cmd: ['workspace', 'snapshot', '--task', 'echo'],
      Env: ['HOME=/tmp'],
      OpenStdin: true,
      StdinOnce: true,
      Tty: false,
    })
    expect(created.HostConfig).toMatchObject({
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,nosuid,nodev,noexec,size=64m' },
      SecurityOpt: ['no-new-privileges:true'],
      PidsLimit: 256,
      Memory: 512 * 1024 ** 2,
      MemorySwap: 512 * 1024 ** 2,
      NanoCpus: 1_000_000_000,
      LogConfig: { Type: 'none', Config: {} },
      AutoRemove: false,
    })
  })

  it('runs git operations on scantor-egress with the credential environment', () => {
    const created = spec('git-clone', ['--url', 'https://example.org/r.git'], 'egress', { GIT_CONFIG_COUNT: '1', HOME: '/evil' })
    expect(created.HostConfig?.NetworkMode).toBe('scantor-egress')
    expect(created.Env).toEqual(['GIT_CONFIG_COUNT=1', 'HOME=/tmp'])
  })

  it('mounts no volume for --archive reads', () => {
    for (const op of ['list', 'read'] as const) {
      expect(helperMountFor(op, ['--archive'])).toBe('none')
      const created = spec(op, ['--archive'], 'none', {}, { actorId: ACTOR })
      expect(created.HostConfig?.Mounts).toEqual([])
      expect(created.Labels).toMatchObject({ 'scantor.user': ACTOR })
    }
    expect(helperMountFor('list', ['--task', 'echo'])).toBe('space')
  })

  it('runs a user’s init and purge as 1000:1000 without capabilities on both whole volumes', () => {
    for (const op of ['init', 'purge'] as const) {
      expect(helperMountFor(op, ['--user', USER])).toBe('volumes')
      const created = spec(op, ['--user', USER])
      expect(created.User).toBe('1000:1000')
      expect(created.HostConfig?.CapDrop).toEqual(['ALL'])
      expect(created.HostConfig?.CapAdd).toBeUndefined()
      expect(created.HostConfig?.Mounts).toEqual([
        { Type: 'volume', Source: 'scantor-workspaces', Target: '/volumes/workspaces' },
        { Type: 'volume', Source: 'scantor-editor-home', Target: '/volumes/editor-home' },
      ])
    }
  })

  it('runs a group’s init and purge and every move on the whole workspaces volume only, as 1000:1000 on network none', () => {
    const cases: [HelperOp, string[], WorkspaceSpace][] = [
      ['init', ['--group', GROUP], groupSpace(GROUP)],
      ['purge', ['--group', GROUP], groupSpace(GROUP)],
      ['move', ['--from', `user:${USER}`, '--to', `group:${GROUP}`, '--task', 'echo'], groupSpace(GROUP)],
    ]
    for (const [op, args, space] of cases) {
      expect(helperMountFor(op, args)).toBe('workspacesVolume')
      const created = spec(op, args, 'none', {}, { space, actorId: op === 'move' ? ACTOR : undefined })
      expect(created.User).toBe('1000:1000')
      expect(created.HostConfig?.CapDrop).toEqual(['ALL'])
      expect(created.HostConfig?.CapAdd).toBeUndefined()
      expect(created.HostConfig?.NetworkMode).toBe('none')
      expect(created.HostConfig?.Mounts).toEqual([{ Type: 'volume', Source: 'scantor-workspaces', Target: '/volumes/workspaces' }])
    }
  })

  it('runs only prepare as root, with CHOWN and FOWNER on both whole volumes', () => {
    const created = spec('prepare', [], 'none', {}, {})
    expect(created.User).toBe('0:0')
    expect(created.Cmd).toEqual(['workspace', 'prepare'])
    expect(created.HostConfig?.CapDrop).toEqual(['ALL'])
    expect(created.HostConfig?.CapAdd).toEqual(['CHOWN', 'FOWNER'])
    expect(created.HostConfig?.NetworkMode).toBe('none')
    expect(created.HostConfig?.Mounts).toEqual([
      { Type: 'volume', Source: 'scantor-workspaces', Target: '/volumes/workspaces' },
      { Type: 'volume', Source: 'scantor-editor-home', Target: '/volumes/editor-home' },
    ])
  })

  it('takes the exclusive space lock for writers only', () => {
    expect([...EXCLUSIVE_OPS].sort()).toEqual(['commit', 'delete-files', 'init', 'move', 'purge', 'scaffold', 'write-files'])
  })
})

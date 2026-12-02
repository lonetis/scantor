import type { ContainerCreateOptions } from 'dockerode'
import { EDITOR_HOME_VOLUME, EGRESS_NETWORK, WORKSPACES_VOLUME } from '../../utils/docker'
import { managedLabels, managedNamePrefix } from '../../utils/labels'
import { spaceSubpath, type WorkspaceSpace } from './space'
import { type HelperMount, type HelperNetwork, type HelperOp, ROOT_OPS, VOLUME_OPS } from './types'

// The container profile of workspace helpers (docs/editor.md §9.2, security.md WS-2): one throwaway container per
// operation, `scantor workspace <op>` in the scantor image, uid 1000:1000 with only the workspace subpath of one space
// (`<userId>` or `groups/<groupId>`; none for `--archive`), network none (git: scantor-egress), read-only rootfs with a
// small noexec /tmp, no capabilities, no-new-privileges, pids/memory/CPU limits, no logs (output is read through
// attach) and the managed labels. `prepare` and a user's `init` and `purge` mount both whole volumes; a group's `init`
// and `purge` and `move` (a rename between two spaces, which fails with EXDEV across two subpath mounts) mount only the
// whole workspaces volume. Only `prepare`, which gives the volume roots to the helper user once per process, runs as
// root, with CHOWN and FOWNER.

export const HELPER_BINARY = '/usr/local/bin/scantor'
export const HELPER_WORKSPACE_DIR = '/workspace'
export const HELPER_VOLUMES_DIR = '/volumes'
export const HELPER_TMPFS = 'rw,nosuid,nodev,noexec,size=64m'
export const HELPER_USER = '1000:1000'
const ROOT_CAPS = ['CHOWN', 'FOWNER']

export interface HelperSpecInput {
  op: HelperOp
  /** the space whose subpath a `space` mount mounts */
  space?: WorkspaceSpace
  /** the acting user (the `scantor.user` label; a personal space's user for system work) */
  actorId?: string
  args: string[]
  network: HelperNetwork
  mount: HelperMount
  /** extra environment; HOME=/tmp is always set */
  env: Record<string, string>
  image: string
  memoryBytes: number
  pidsLimit: number
  /** container name suffix (a uuid) */
  id: string
}

/**
 * The mount layout of an operation: `--archive` reads stdin only; `move` and the group variants of `init` and `purge`
 * (`--group`) see the whole workspaces volume; `prepare` and the user variants of `init` and `purge` both whole volumes;
 * everything else the space's subpath.
 */
export function helperMountFor(op: HelperOp, args: readonly string[]): HelperMount {
  if (op === 'move') return 'workspacesVolume'
  if (VOLUME_OPS.has(op)) return args.includes('--group') ? 'workspacesVolume' : 'volumes'
  if ((op === 'list' || op === 'read') && args.includes('--archive')) return 'none'
  return 'space'
}

type VolumeMount = { Type: 'volume'; Source: string; Target: string; VolumeOptions?: { Subpath: string } }

function helperMounts(input: HelperSpecInput): VolumeMount[] {
  const workspacesVolume: VolumeMount = { Type: 'volume', Source: WORKSPACES_VOLUME, Target: `${HELPER_VOLUMES_DIR}/workspaces` }
  switch (input.mount) {
    case 'space':
      if (!input.space) throw new Error(`workspace helper ${input.op} needs the space whose workspace it mounts`)
      return [{ Type: 'volume', Source: WORKSPACES_VOLUME, Target: HELPER_WORKSPACE_DIR, VolumeOptions: { Subpath: spaceSubpath(input.space) } }]
    case 'volumes':
      return [workspacesVolume, { Type: 'volume', Source: EDITOR_HOME_VOLUME, Target: `${HELPER_VOLUMES_DIR}/editor-home` }]
    case 'workspacesVolume':
      return [workspacesVolume]
    case 'none':
      return []
  }
}

/** Engine API create options of one helper container. Pure: snapshot-tested per operation. */
export function helperContainerSpec(input: HelperSpecInput): ContainerCreateOptions {
  const root = ROOT_OPS.has(input.op)
  const mounts = helperMounts(input)
  const user = input.actorId ?? (input.space?.kind === 'user' ? input.space.id : undefined)
  const env = { ...input.env, HOME: '/tmp' }
  return {
    name: `${managedNamePrefix('helper')}${input.id}`,
    Image: input.image,
    Entrypoint: [HELPER_BINARY],
    Cmd: ['workspace', input.op, ...input.args],
    User: root ? '0:0' : HELPER_USER,
    Env: Object.entries(env)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`),
    Labels: managedLabels('helper', { 'scantor.user': user, 'scantor.op': input.op }),
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    HostConfig: {
      NetworkMode: input.network === 'egress' ? EGRESS_NETWORK : 'none',
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': HELPER_TMPFS },
      CapDrop: ['ALL'],
      CapAdd: root ? ROOT_CAPS : undefined,
      SecurityOpt: ['no-new-privileges:true'],
      PidsLimit: input.pidsLimit,
      Memory: input.memoryBytes,
      MemorySwap: input.memoryBytes,
      NanoCpus: 1_000_000_000,
      LogConfig: { Type: 'none', Config: {} },
      RestartPolicy: { Name: 'no' },
      AutoRemove: false,
      Mounts: mounts as NonNullable<ContainerCreateOptions['HostConfig']>['Mounts'],
    },
  }
}

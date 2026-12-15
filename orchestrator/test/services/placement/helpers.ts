import type { PlacementAllocation, PlacementNode, PlacementScan, PlacementSnapshot, PlacementWorker } from '../../../server/services/placement/types'

// Builders of placement snapshots (docs/nodes.md §12): plain data with readable defaults, overridden per test.

export const GiB = 1024 ** 3
export const T0 = new Date('2026-10-21T10:00:00.000Z')

export function at(seconds: number): Date {
  return new Date(T0.getTime() + seconds * 1000)
}

/** Personal spaces by default: the space of the creator (`userId`) unless `spaceId`/`groupId` are given. */
export function scan(id: string, overrides: Partial<PlacementScan> & { settings?: Partial<PlacementScan['settings']>; revision?: Partial<PlacementScan['revision']> } = {}): PlacementScan {
  const { settings, revision, ...rest } = overrides
  return {
    id,
    userId: 'user-a',
    spaceId: rest.groupId ?? rest.userId ?? 'user-a',
    groupId: null,
    state: 'running',
    createdAt: T0,
    startedAt: T0,
    schedulingState: 'running',
    ...rest,
    settings: {
      workers: 1,
      processes: 1,
      resources: { cpus: 1, memoryMiB: 512 },
      nodeSelector: { pool: 'shared', labels: {} },
      ...settings,
    },
    revision: {
      repository: `tasks/${id}`,
      digest: `sha256:${id}`,
      platform: { os: 'linux', arch: 'amd64' },
      privileged: false,
      ...revision,
    },
    nodeAllocations: rest.nodeAllocations ?? [],
  }
}

/** A node allocation (`workers`) and/or scan node limit (`maxWorkers`) of a scan on one node. */
export function allocation(nodeId: string, workers: number | null, maxWorkers: number | null = null): PlacementAllocation {
  return { nodeId, workers, maxWorkers }
}

export function worker(id: string, scanId: string, overrides: Partial<PlacementWorker> = {}): PlacementWorker {
  return {
    id,
    scanId,
    userId: 'user-a',
    spaceId: overrides.groupId ?? overrides.userId ?? 'user-a',
    groupId: null,
    role: 'runner',
    state: 'pending',
    nodeId: null,
    createdAt: T0,
    digest: `sha256:${scanId}`,
    resources: { cpus: 1, memoryMiB: 512 },
    privileged: false,
    processes: { desired: 1, assigned: 0, running: null },
    reason: null,
    reasonMessage: null,
    ...overrides,
  }
}

export function node(id: string, overrides: Partial<PlacementNode> & { info?: Partial<NonNullable<PlacementNode['info']>> | null } = {}): PlacementNode {
  const { info, ...rest } = overrides
  return {
    id,
    builtIn: false,
    state: 'online',
    cordoned: false,
    hasToken: true,
    pool: 'shared',
    labels: {},
    maxWorkers: null,
    optOut: null,
    ...rest,
    info:
      info === null
        ? null
        : {
            os: 'linux',
            arch: 'amd64',
            cpus: 8,
            memoryBytes: 32 * GiB,
            diskFreeBytes: 100 * GiB,
            dindMode: 'disabled',
            maxWorkers: 8,
            ...info,
          },
  }
}

export function snapshot(parts: Partial<PlacementSnapshot>): PlacementSnapshot {
  return {
    now: at(60),
    scans: [],
    workers: [],
    nodes: [],
    // the personal spaces of the default users exist, without a cap
    spaceMaxWorkers: { 'user-a': 0, 'user-b': 0 },
    busy: {},
    minFreeDiskBytes: 5 * GiB,
    maxConcurrentPulls: 4,
    // nothing gates by default (no opt-out of an address)
    optOutRequiredRevision: null,
    ...parts,
  }
}

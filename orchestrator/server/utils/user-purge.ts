import type { JobDoc } from '../types/documents'
import type { Config } from './config'
import type { Logger } from './logger'

/*
 * User purge steps (docs/data-model.md §5): the `userPurge` job (server/services/jobs/user-purge.ts) deletes a
 * user's data step by step, persisting the current step in its cursor, so a restarted job resumes. Steps must be
 * idempotent and must check `signal`. Domain areas register their steps from their Nitro plugin:
 *
 *   registerUserPurgeStep({ name: 'scans', order: 40, run: async ({ userId, signal }) => … })
 *
 * Every step deletes the user's PERSONAL space only (`spaceId: userId, groupId: null`) and what derives from it, never a
 * document of a group space, even one the user created (it stays with the group, its `userId` naming the deleted
 * creator), and deletes S3 objects per document by their stored key, never by a `<prefix>/<userId>/` prefix. Ban and
 * lockout hooks likewise stop only the personal space's work. Order of docs/data-model.md §5 (foundation steps
 * marked *):
 *     5 leave every group                 (groups)
 *    10 cancel the personal scans         (scans)
 *    15 cancel the personal script runs   (script runs)
 *    20 editor and editor API key         (editor)
 *    30 exports                         * (documents and their objects; their export jobs cancelled first)
 *    40 scans (scan-delete logic, analyses, files)  (scans)
 *    50 test runs                         (test runs)
 *    60 revisions and task images         (revisions)
 *    65 script runs, script images and scripts (scripts)
 *    70 tasks                             (tasks)
 *    80 workspace and editor-home directories (helper `purge`)  (workspace)
 *    90 uploads                         * (documents and their objects; one that a scan of another space still
 *                                          references is rebound to that scan's space instead)
 *   100 credentials                     *
 *   105 notification settings           (notifications)
 *   110 events                          * (scan events go with their scans in step 40)
 *   120 jobs (other than the purge job) * (also the user's notification jobs)
 *  1000 the better-auth user            *
 */

export interface UserPurgeContext {
  userId: string
  job: JobDoc
  log: Logger
  config: Config
  signal: AbortSignal
}

export interface UserPurgeStep {
  name: string
  order: number
  run(ctx: UserPurgeContext): Promise<void>
}

const globalKey = '__scantorUserPurgeSteps'
type GlobalWithSteps = typeof globalThis & { [globalKey]?: UserPurgeStep[] }

function steps(): UserPurgeStep[] {
  const global = globalThis as GlobalWithSteps
  global[globalKey] ??= []
  return global[globalKey]
}

export function registerUserPurgeStep(step: UserPurgeStep): void {
  if (steps().some((existing) => existing.name === step.name)) throw new Error(`user purge step ${step.name} is registered twice`)
  steps().push(step)
}

/** Registered steps in execution order. */
export function userPurgeSteps(): UserPurgeStep[] {
  return [...steps()].sort((a, b) => a.order - b.order)
}

export function resetUserPurgeSteps(): void {
  steps().length = 0
}

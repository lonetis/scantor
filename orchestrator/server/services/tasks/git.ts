import { randomUUID } from 'node:crypto'
import type { ImportGitBody } from '#shared/schemas/tasks'
import type { GitImportCandidate } from '#shared/types/tasks'
import type { TaskDoc } from '../../types/documents'
import { resolveTargetSpace, spaceRef } from '../../utils/authz'
import { useConfig } from '../../utils/config'
import { apiError, invalidState } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { isKnownLanguage } from '../catalog/languages'
import { credentialForGit } from '../credentials'
import { commit, discard, gitClone, gitPull, type GitHelperAccess } from '../helpers/ops'
import { HelperError, isHelperCode, mapHelperError } from '../helpers/protocol'
import { type HelperTarget, helperTarget } from '../helpers/space'
import type { GitCandidate, HelperOp, WorkspaceSummary } from '../helpers/types'
import { checkGitUrl } from './git-url'
import { applyWorkspaceSummary, assertLiveTargetSpace, assertTaskNotMoving, insertTask, newTaskDoc, spaceLabel } from './store'

// Git import and pull (docs/tasks.md §14, docs/editor.md §9.7, docs/api.md §4.8). git runs only inside helpers on
// scantor-egress; the orchestrator pre-checks the URL, passes the token of a git credential for the exact host as
// GIT_CONFIG_* variables, decides on candidates and conflicts, and commits staged folders atomically. Import and pull
// set `lastSyncSha256`; pull never publishes. A git credential is used only by tasks of its own space: an import into a
// space may name only a credential of that space, and a pull uses the stored credential only while it is in the task's
// current space (after a move of the task or the credential the pull fails until `credentialId` names one of the
// task's space, or null for none), so no member ever pulls with another member's personal token.

export interface ImportOutcome {
  imported: TaskDoc[]
  candidates: GitImportCandidate[]
}

export interface PullOutcome {
  task: TaskDoc
  previousCommit: string
  commit: string
  changed: boolean
}

/** The helper environment of a git operation, with the token of `credentialId` (a credential of `spaceId`). */
async function gitAccess(spaceId: string, credentialId: string | null | undefined, host: string): Promise<GitHelperAccess> {
  const env: Record<string, string> = {}
  const secrets: string[] = []
  const caCert = useConfig().caCert
  if (caCert) env.SCANTOR_CA_CERT = caCert
  if (credentialId) {
    const credential = await credentialForGit(spaceId, credentialId, host)
    Object.assign(env, credential.env)
    secrets.push(...credential.secrets)
  }
  return { env, secrets }
}

/** A credential referenced by an import or a pull: it must be in the space of the task, else 404. */
async function assertCredentialInSpace(credentialId: string, spaceId: string): Promise<void> {
  await spaceRef(useCollections().credentials, credentialId, spaceId, 'credential')
}

async function discardQuietly(target: HelperTarget, stagingId: string): Promise<void> {
  await discard(target, stagingId).catch((error: unknown) => useLogger('tasks').warn('discarding a staging directory failed', { stagingId, err: error }))
}

function manifestInvalid(candidate: Pick<GitCandidate, 'path' | 'errors'>): never {
  const errors = candidate.errors.length > 0 ? candidate.errors : [{ phase: 'static', file: 'scantor.yaml', message: 'invalid manifest' }]
  throw apiError('manifestInvalid', `${candidate.path}/scantor.yaml is invalid: ${errors[0]!.message}`, {
    errors: errors.map((error) => ({ phase: error.phase ?? 'static', ...error })),
  })
}

/**
 * The error of an invalid candidate (docs/editor.md §9.4, §9.5): its rejection (a symlink, special file or path rule
 * is 422 invalidPath with `details.path`, a cap 413 payloadTooLarge) mapped like a failed helper, else manifestInvalid.
 */
function invalidCandidate(candidate: Pick<GitCandidate, 'path' | 'errors' | 'rejection'>, op: HelperOp = 'git-clone'): never {
  if (candidate.rejection) throw new HelperError(op, mapHelperError(op, candidate.rejection), candidate.rejection.code, '')
  manifestInvalid(candidate)
}

/** Which candidates to import: the selected paths, or the only valid one; null = ask the caller to select. */
export function selectCandidates(candidates: GitCandidate[], select: string[] | undefined): GitCandidate[] | null {
  if (select) {
    return select.map((path) => {
      const candidate = candidates.find((entry) => entry.path === path)
      if (!candidate) throw apiError('badRequest', `no scantor.yaml was found at ${path}`)
      if (!candidate.valid) invalidCandidate(candidate)
      return candidate
    })
  }
  const valid = candidates.filter((candidate) => candidate.valid)
  if (valid.length === 1) return valid
  if (valid.length > 1) return null
  if (candidates.length > 0) invalidCandidate(candidates[0]!)
  throw apiError('manifestInvalid', 'no scantor.yaml was found under the path', {
    errors: [{ phase: 'static', file: 'scantor.yaml', message: 'no scantor.yaml was found under the given path' }],
  })
}

/** Commits one staged candidate into a new task folder, re-cloning when a previous commit consumed the staging. */
async function commitCandidate(
  target: HelperTarget,
  stagingId: string,
  candidate: GitCandidate,
  reclone: () => Promise<string>,
): Promise<{ workspace: WorkspaceSummary; stagingId: string }> {
  try {
    const result = await commit(target, { stagingId, from: candidate.path, task: candidate.name, expect: 'absent' })
    return { workspace: result.workspace, stagingId }
  } catch (error) {
    if (!isHelperCode(error, 'notFound')) throw error
    const fresh = await reclone()
    const result = await commit(target, { stagingId: fresh, from: candidate.path, task: candidate.name, expect: 'absent' })
    return { workspace: result.workspace, stagingId: fresh }
  }
}

/**
 * importGitTask (docs/tasks.md §14, docs/editor.md §9.9): into the target space (`group`, default: the caller's
 * personal space); `credentialId` must be a credential of that space.
 */
export async function importGitTask(principal: UserPrincipal, body: ImportGitBody): Promise<ImportOutcome> {
  const userId = principal.user.id
  const config = useConfig()
  const space = await resolveTargetSpace(principal, body.group)
  const helper = helperTarget(space, userId)
  const checked = await checkGitUrl(body.url, { allowPrivate: config.gitAllowPrivate })
  if (body.credentialId) await assertCredentialInSpace(body.credentialId, space.spaceId)
  const access = await gitAccess(space.spaceId, body.credentialId, checked.host)
  const clone = async (stagingId: string) => gitClone(helper, { url: checked.url, ref: body.ref, path: body.path, stagingId }, access)

  let stagingId: string = randomUUID()
  const stagings = new Set([stagingId])
  try {
    const cloned = await clone(stagingId)
    const { tasks } = useCollections()
    const names = cloned.candidates.map((candidate) => candidate.name).filter(Boolean)
    const existing = new Set(
      (await tasks.find({ spaceId: space.spaceId, name: { $in: names } }, { projection: { name: 1 } }).toArray()).map((task) => task.name),
    )
    const candidates: GitImportCandidate[] = cloned.candidates.map((candidate) => ({
      path: candidate.path,
      name: candidate.name,
      language: candidate.language,
      exists: existing.has(candidate.name),
    }))
    const selected = selectCandidates(cloned.candidates, body.select)
    if (!selected) return { imported: [], candidates }
    const taken = selected.find((candidate) => existing.has(candidate.name))
    if (taken) throw apiError('alreadyExists', `a task named ${taken.name} already exists ${spaceLabel(space.group?.name)}`)
    const duplicateName = selected.find((candidate, index) => selected.findIndex((other) => other.name === candidate.name) !== index)
    if (duplicateName) throw apiError('badRequest', `two selected folders are both named ${duplicateName.name}`)

    const imported: TaskDoc[] = []
    for (const candidate of selected) {
      if (!isKnownLanguage(candidate.language)) manifestInvalid({ path: candidate.path, errors: [{ message: `unknown language "${candidate.language}"` }] })
      const now = new Date()
      const doc = await insertTask(
        newTaskDoc({
          userId,
          spaceId: space.spaceId,
          groupId: space.groupId,
          name: candidate.name,
          language: candidate.language,
          source: {
            kind: 'git',
            git: {
              url: checked.url,
              ref: body.ref,
              path: candidate.path,
              ...(body.credentialId ? { credentialId: body.credentialId } : {}),
              commit: cloned.commit,
              packSha256: candidate.summary?.packSha256 ?? '',
              pulledAt: now,
            },
          },
        }),
        space.group?.name,
      )
      let committed: { workspace: WorkspaceSummary; stagingId: string }
      try {
        await assertLiveTargetSpace(doc)
        committed = await commitCandidate(helper, stagingId, candidate, async () => {
          const fresh = randomUUID()
          stagings.add(fresh)
          const again = await clone(fresh)
          if (again.commit !== cloned.commit) useLogger('tasks').warn('the git ref moved during a multi-task import', { url: checked.url, ref: body.ref })
          return fresh
        })
      } catch (error) {
        await tasks.deleteOne({ _id: doc._id, revisionSeq: 0 })
        throw error
      }
      stagingId = committed.stagingId
      const updated = await applyWorkspaceSummary(doc._id, committed.workspace, {
        lastSyncSha256: committed.workspace.packSha256,
        extra: { 'source.git.packSha256': committed.workspace.packSha256 },
      })
      imported.push(updated ?? doc)
    }
    return { imported, candidates: candidates.map((candidate) => (imported.some((task) => task.name === candidate.name) ? { ...candidate, exists: true } : candidate)) }
  } finally {
    for (const id of stagings) await discardQuietly(helper, id)
  }
}

/**
 * The credential a pull uses: `requested` (from the body; null = none) replaces the stored one and must be in the
 * task's space (404 otherwise). The stored one is used only while it is in the task's current space: a credential that
 * was deleted meanwhile is skipped (the pull runs without one, as before), one that still exists in another space (the
 * task or the credential moved) is 409 invalidState, so the pull never silently runs without the token it was set up
 * with, and never with another space's token.
 */
async function pullCredential(task: TaskDoc, requested: string | null | undefined): Promise<string | null> {
  if (requested === null) return null
  if (requested !== undefined) {
    await assertCredentialInSpace(requested, task.spaceId)
    return requested
  }
  const stored = task.source.git?.credentialId ?? null
  if (!stored) return null
  const { credentials } = useCollections()
  if ((await credentials.countDocuments({ _id: stored, spaceId: task.spaceId }, { limit: 1 })) > 0) return stored
  if ((await credentials.countDocuments({ _id: stored }, { limit: 1 })) === 0) return null
  throw apiError(
    'invalidState',
    `the git credential of task ${task.name} is not in the task's space; pull with credentialId set to a credential of the task's space (or null for none)`,
    { reason: 'credentialNotInSpace' },
  )
}

/**
 * pullGitTask (docs/tasks.md §14, docs/editor.md §9.7): fast-forward only unless `force`. `credentialId` (a credential
 * of the task's space, or null) replaces the stored credential; it is stored once the pull succeeded. 409 invalidState
 * while the task is being moved.
 */
export async function pullGitTask(task: TaskDoc, actorId: string, options: { force: boolean; credentialId?: string | null }): Promise<PullOutcome> {
  const git = task.source.git
  if (task.source.kind !== 'git' || !git) throw invalidState('task', task.source.kind, ['git'], 'git pull')
  assertTaskNotMoving(task)
  const config = useConfig()
  const checked = await checkGitUrl(git.url, { allowPrivate: config.gitAllowPrivate })
  const credentialId = await pullCredential(task, options.credentialId)
  const access = await gitAccess(task.spaceId, credentialId, checked.host)
  // Stored with the pull's outcome when the request replaced the credential.
  const credentialSet: Record<string, unknown> = options.credentialId === undefined ? {} : { 'source.git.credentialId': options.credentialId }
  const helper = helperTarget(task, actorId)
  const stagingId = randomUUID()
  let committed = false
  try {
    const pulled = await gitPull(helper, { task: task.name, url: checked.url, ref: git.ref, path: git.path, baseCommit: git.commit, stagingId }, access)
    if (!options.force && !pulled.fastForward) throw apiError('gitDiverged', 'remote history is not a fast-forward of the last import or pull')
    if (!options.force && pulled.current?.packSha256 !== git.packSha256) throw apiError('gitDiverged', 'local changes since the last import/pull')
    const now = new Date()
    if (!pulled.changed) {
      const updated = await useCollections().tasks.findOneAndUpdate(
        { _id: task._id },
        { $set: { 'source.git.commit': pulled.commit, 'source.git.pulledAt': now, updatedAt: now, ...credentialSet } },
        { returnDocument: 'after' },
      )
      return { task: updated ?? task, previousCommit: git.commit, commit: pulled.commit, changed: false }
    }
    if (!pulled.candidate.valid) invalidCandidate(pulled.candidate, 'git-pull')
    if (pulled.candidate.name !== task.name) {
      throw apiError('manifestInvalid', `the pulled manifest names task ${pulled.candidate.name}, not ${task.name}`, {
        errors: [{ phase: 'static', file: 'scantor.yaml', message: `name "${pulled.candidate.name}" does not match task "${task.name}"; task names are immutable` }],
      })
    }
    const expect = options.force ? 'any' : (pulled.current?.packSha256 ?? 'absent')
    const result = await commit(helper, { stagingId, from: pulled.candidate.path, task: task.name, expect })
    committed = true
    const updated = await applyWorkspaceSummary(task._id, result.workspace, {
      lastSyncSha256: result.workspace.packSha256,
      extra: { 'source.git.commit': pulled.commit, 'source.git.packSha256': result.workspace.packSha256, 'source.git.pulledAt': now, ...credentialSet },
    })
    return { task: updated ?? task, previousCommit: git.commit, commit: pulled.commit, changed: true }
  } catch (error) {
    if (error instanceof HelperError && error.code === 'workspaceDirty') {
      throw apiError('gitDiverged', 'the workspace changed during the pull; retry', error.details)
    }
    throw error
  } finally {
    if (!committed) await discardQuietly(helper, stagingId)
  }
}

